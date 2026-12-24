"""Memory (`/admin/memory`, `/api/me/memory`).

Admins manage memory groups (their facts, people and things, and settings),
decide share requests and read the memory audit. Everyone can see the personal
facts agents and teams learned about them, and make them forget any of them.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.actor_labels import label_for, resolve_actor_labels
from app.auth.dependencies import require_roles, require_tenant
from app.core.logging import get_logger
from app.db.models import (
    BUILD_ROLES,
    AgentConfig,
    AuditEvent,
    ConversationSession,
    MemoryFact,
    MemoryGroup,
    Role,
    TeamConfig,
)
from app.db.session import tenant_session
from app.memory import learning
from app.memory.service import (
    FACT_KINDS,
    MAX_FACT_CHARS,
    MAX_NOTE_CHARS,
    MemoryProblem,
    MemoryRepository,
    used_by,
)
from app.memory.settings import DEFAULTS, GroupSettings, effective
from app.tenancy.context import TenantContext

logger = get_logger(__name__)

router = APIRouter(prefix="/admin/memory", tags=["admin-memory"])
me_router = APIRouter(prefix="/api/me/memory", tags=["user-memory"])
AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]
BuildContext = Annotated[TenantContext, Depends(require_roles(*BUILD_ROLES))]
MemberContext = Annotated[TenantContext, Depends(require_tenant)]
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]


# ---- shapes ---------------------------------------------------------------------------------


class UserOf(BaseModel):
    id: uuid.UUID
    name: str
    kind: str
    learning: bool
    retrieval: bool


class GroupOut(BaseModel):
    id: uuid.UUID
    slug: str
    name: str
    description: str
    is_default: bool
    shared_facts: int
    personal_facts: int
    requested: int
    outdated: int
    entities: int
    people: int
    used_by: int
    customized: bool
    created_at: datetime
    updated_at: datetime


class GroupDetailOut(GroupOut):
    used_by_list: list[UserOf]


class GroupOption(BaseModel):
    id: uuid.UUID
    slug: str
    name: str
    is_default: bool


class GroupIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    slug: str | None = Field(default=None, max_length=63)
    description: str = Field(default="", max_length=2000)


class GroupUpdateIn(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=80)
    description: str | None = Field(default=None, max_length=2000)


class SettingsOut(BaseModel):
    values: GroupSettings
    defaults: GroupSettings
    changed: list[str]


class FactOut(BaseModel):
    id: uuid.UUID
    group_id: uuid.UUID
    fact: str
    kind: str
    subject: str | None
    relation: str
    object: str | None
    scope: str
    owner_user_id: str | None
    owner_label: str | None
    origin: str
    source_type: str | None
    source_id: uuid.UUID | None
    source_name: str | None
    source_activity_id: uuid.UUID | None
    share_status: str
    share_note: str
    replaces_id: uuid.UUID | None
    replaces_fact: str | None
    share_requested_at: datetime | None
    share_decided_by: str | None
    share_decided_at: datetime | None
    valid_at: datetime
    invalid_at: datetime | None
    embedded: bool
    use_count: int
    last_used_at: datetime | None
    created_by: str
    created_at: datetime
    updated_at: datetime


class RequestOut(FactOut):
    group_name: str


class FactPage(BaseModel):
    items: list[FactOut]
    total: int


class RequestPage(BaseModel):
    items: list[RequestOut]
    total: int


class FactIn(BaseModel):
    fact: str = Field(min_length=1, max_length=MAX_FACT_CHARS * 2)
    kind: str = Field(default="other", max_length=16)
    subject: str = Field(default="", max_length=200)
    relation: str = Field(default="", max_length=64)
    object: str = Field(default="", max_length=200)


class FactUpdateIn(BaseModel):
    fact: str | None = Field(default=None, min_length=1, max_length=MAX_FACT_CHARS * 2)
    kind: str | None = Field(default=None, max_length=16)


class DecisionIn(BaseModel):
    note: str = Field(default="", max_length=MAX_NOTE_CHARS * 2)


class EntityOut(BaseModel):
    id: uuid.UUID
    name: str
    kind: str
    summary: str
    facts: int
    updated_at: datetime


class EntityPage(BaseModel):
    items: list[EntityOut]
    total: int


class AuditOut(BaseModel):
    id: uuid.UUID
    action: str
    actor_id: str
    actor_label: str
    resource_type: str
    resource_id: str | None
    group_id: str | None
    group_name: str | None
    details: dict[str, Any]
    created_at: datetime


class AuditPage(BaseModel):
    items: list[AuditOut]
    total: int


class LearnIn(BaseModel):
    activity_id: uuid.UUID
    # Left out: the group the agent or team uses (the default when it uses none).
    group_id: uuid.UUID | None = None


class LearnOut(BaseModel):
    added: int
    requested: int
    outdated: int


class EmbedOut(BaseModel):
    embedded: int


class MyFactOut(BaseModel):
    id: uuid.UUID
    fact: str
    kind: str
    group_name: str
    source_name: str | None
    share_status: str
    created_at: datetime


# ---- helpers --------------------------------------------------------------------------------


def _problem(exc: MemoryProblem) -> HTTPException:
    return HTTPException(status_code=exc.status, detail=str(exc))


async def _target_names(session: AsyncSession, context: TenantContext) -> dict[uuid.UUID, str]:
    names: dict[uuid.UUID, str] = {}
    for model in (AgentConfig, TeamConfig):
        for config_id, name in (
            await session.execute(
                select(model.id, model.name).where(model.tenant_id == context.tenant_id)
            )
        ).all():
            names[config_id] = name
    return names


async def _facts_out(
    session: AsyncSession, context: TenantContext, rows: list[MemoryFact]
) -> list[dict[str, Any]]:
    repo = MemoryRepository(session, context)
    entity_names = await repo.entity_names(
        [row.subject_id for row in rows] + [row.object_id for row in rows]
    )
    people = [row.owner_user_id for row in rows if row.owner_user_id]
    people += [row.share_decided_by for row in rows if row.share_decided_by]
    people += [row.created_by for row in rows if row.created_by not in ("", "learning")]
    labels = await resolve_actor_labels(session, context, people)
    targets = await _target_names(session, context)
    replaced_ids = [row.replaces_id for row in rows if row.replaces_id]
    replaced: dict[uuid.UUID, str] = {}
    if replaced_ids:
        replaced = {
            fact_id: text
            for fact_id, text in (
                await session.execute(
                    select(MemoryFact.id, MemoryFact.fact).where(
                        MemoryFact.tenant_id == context.tenant_id,
                        MemoryFact.id.in_(replaced_ids),
                    )
                )
            ).all()
        }
    out: list[dict[str, Any]] = []
    for row in rows:
        out.append(
            {
                "id": row.id,
                "group_id": row.group_id,
                "fact": row.fact,
                "kind": row.kind,
                "subject": entity_names.get(row.subject_id) if row.subject_id else None,
                "relation": row.relation,
                "object": entity_names.get(row.object_id) if row.object_id else None,
                "scope": row.scope,
                "owner_user_id": row.owner_user_id,
                "owner_label": label_for(labels, row.owner_user_id) if row.owner_user_id else None,
                "origin": row.origin,
                "source_type": row.source_type,
                "source_id": row.source_id,
                "source_name": targets.get(row.source_id) if row.source_id else None,
                "source_activity_id": row.source_activity_id,
                "share_status": row.share_status,
                "share_note": row.share_note,
                "replaces_id": row.replaces_id,
                "replaces_fact": replaced.get(row.replaces_id) if row.replaces_id else None,
                "share_requested_at": row.share_requested_at,
                "share_decided_by": (
                    label_for(labels, row.share_decided_by) if row.share_decided_by else None
                ),
                "share_decided_at": row.share_decided_at,
                "valid_at": row.valid_at,
                "invalid_at": row.invalid_at,
                "embedded": row.embedding is not None,
                "use_count": int(row.use_count or 0),
                "last_used_at": row.last_used_at,
                "created_by": (
                    "Learning"
                    if row.created_by == "learning"
                    else label_for(labels, row.created_by)
                ),
                "created_at": row.created_at,
                "updated_at": row.updated_at,
            }
        )
    return out


async def _groups_out(
    session: AsyncSession, context: TenantContext, rows: list[MemoryGroup]
) -> list[dict[str, Any]]:
    repo = MemoryRepository(session, context)
    counts = await repo.counts([row.id for row in rows])
    out = []
    for row in rows:
        users = await used_by(session, context, row)
        bucket = counts[row.id]
        out.append(
            {
                "id": row.id,
                "slug": row.slug,
                "name": row.name,
                "description": row.description,
                "is_default": row.is_default,
                "shared_facts": bucket["shared"],
                "personal_facts": bucket["personal"],
                "requested": bucket["requested"],
                "outdated": bucket["outdated"],
                "entities": bucket["entities"],
                "people": bucket["people"],
                "used_by": len(users),
                "used_by_list": users,
                "customized": bool(row.settings),
                "created_at": row.created_at,
                "updated_at": row.updated_at,
            }
        )
    return out


async def _group_or_404(repo: MemoryRepository, group_id: uuid.UUID) -> MemoryGroup:
    row = await repo.get(group_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Memory group not found")
    return row


async def _fact_or_404(repo: MemoryRepository, fact_id: uuid.UUID) -> MemoryFact:
    row = await repo.fact(fact_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Fact not found")
    return row


def _settings_out(row: MemoryGroup) -> SettingsOut:
    values = effective(row.settings)
    defaults = DEFAULTS.model_dump()
    return SettingsOut(
        values=values,
        defaults=DEFAULTS,
        changed=sorted(key for key, value in values.model_dump().items() if defaults[key] != value),
    )


# ---- groups ---------------------------------------------------------------------------------


@router.get("/groups", response_model=list[GroupOut])
async def list_groups(context: AdminContext, session: TenantSession) -> list[Any]:
    repo = MemoryRepository(session, context)
    return await _groups_out(session, context, await repo.groups())


@router.get("/dropdown", response_model=list[GroupOption])
async def dropdown(context: BuildContext, session: TenantSession) -> list[Any]:
    """Group names for the agent and team editors (builders pick a group there too)."""
    repo = MemoryRepository(session, context)
    return [
        GroupOption(id=row.id, slug=row.slug, name=row.name, is_default=row.is_default)
        for row in await repo.groups()
    ]


@router.post("/groups", response_model=GroupDetailOut, status_code=201)
async def create_group(body: GroupIn, context: AdminContext, session: TenantSession) -> Any:
    repo = MemoryRepository(session, context)
    try:
        row = await repo.create(name=body.name, slug=body.slug, description=body.description)
    except MemoryProblem as exc:
        raise _problem(exc) from exc
    return (await _groups_out(session, context, [row]))[0]


@router.get("/groups/{group_id}", response_model=GroupDetailOut)
async def get_group(group_id: uuid.UUID, context: AdminContext, session: TenantSession) -> Any:
    repo = MemoryRepository(session, context)
    await repo.ensure_default()
    row = await _group_or_404(repo, group_id)
    return (await _groups_out(session, context, [row]))[0]


@router.patch("/groups/{group_id}", response_model=GroupDetailOut)
async def update_group(
    group_id: uuid.UUID, body: GroupUpdateIn, context: AdminContext, session: TenantSession
) -> Any:
    repo = MemoryRepository(session, context)
    row = await _group_or_404(repo, group_id)
    try:
        row = await repo.update(row, name=body.name, description=body.description)
    except MemoryProblem as exc:
        raise _problem(exc) from exc
    return (await _groups_out(session, context, [row]))[0]


@router.delete("/groups/{group_id}", status_code=204)
async def delete_group(
    group_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> Response:
    repo = MemoryRepository(session, context)
    row = await _group_or_404(repo, group_id)
    try:
        await repo.delete(row)
    except MemoryProblem as exc:
        raise _problem(exc) from exc
    return Response(status_code=204)


@router.get("/groups/{group_id}/settings", response_model=SettingsOut)
async def get_settings(
    group_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> SettingsOut:
    repo = MemoryRepository(session, context)
    return _settings_out(await _group_or_404(repo, group_id))


@router.put("/groups/{group_id}/settings", response_model=SettingsOut)
async def save_settings(
    group_id: uuid.UUID, body: GroupSettings, context: AdminContext, session: TenantSession
) -> SettingsOut:
    repo = MemoryRepository(session, context)
    row = await repo.set_settings(await _group_or_404(repo, group_id), body)
    return _settings_out(row)


@router.delete("/groups/{group_id}/settings", response_model=SettingsOut)
async def restore_defaults(
    group_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> SettingsOut:
    repo = MemoryRepository(session, context)
    row = await repo.set_settings(await _group_or_404(repo, group_id), None)
    return _settings_out(row)


@router.post("/groups/{group_id}/embed", response_model=EmbedOut)
async def embed(group_id: uuid.UUID, context: AdminContext, session: TenantSession) -> EmbedOut:
    from app.training.service import embedder_for

    repo = MemoryRepository(session, context)
    row = await _group_or_404(repo, group_id)
    embedder = await embedder_for(session, context)
    if not embedder.available:
        raise HTTPException(
            status_code=409,
            detail="Add an OpenAI credential to recall by meaning; keywords work meanwhile",
        )
    try:
        count = await repo.embed_missing(row, embedder)
    except Exception as exc:  # provider failures: log, don't echo internals
        logger.warning("memory_embed_failed", error=str(exc)[:300])
        raise HTTPException(status_code=502, detail="Embedding failed; try again later") from exc
    return EmbedOut(embedded=count)


# ---- facts and entities ---------------------------------------------------------------------


@router.get("/groups/{group_id}/facts", response_model=FactPage)
async def list_facts(
    group_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
    q: str = Query(default="", max_length=200),
    scope: Literal["all", "shared", "personal", "requested", "outdated"] = "all",
    person: str | None = Query(default=None, max_length=255),
    entity_id: uuid.UUID | None = None,
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> Any:
    repo = MemoryRepository(session, context)
    row = await _group_or_404(repo, group_id)
    rows, total = await repo.facts(
        row,
        q=q,
        scope=None if scope == "all" else scope,
        person=person,
        entity_id=entity_id,
        include_outdated=scope == "outdated",
        limit=limit,
        offset=offset,
    )
    return {"items": await _facts_out(session, context, rows), "total": total}


@router.post("/groups/{group_id}/facts", response_model=FactOut, status_code=201)
async def add_fact(
    group_id: uuid.UUID, body: FactIn, context: AdminContext, session: TenantSession
) -> Any:
    repo = MemoryRepository(session, context)
    group = await _group_or_404(repo, group_id)
    if body.kind not in FACT_KINDS:
        raise HTTPException(status_code=422, detail="Unknown kind of fact")
    try:
        row = await repo.add_fact(
            group,
            text=body.fact,
            kind=body.kind,
            subject=body.subject,
            relation=body.relation,
            obj=body.object,
        )
    except MemoryProblem as exc:
        raise _problem(exc) from exc
    return (await _facts_out(session, context, [row]))[0]


@router.patch("/facts/{fact_id}", response_model=FactOut)
async def update_fact(
    fact_id: uuid.UUID, body: FactUpdateIn, context: AdminContext, session: TenantSession
) -> Any:
    repo = MemoryRepository(session, context)
    row = await _fact_or_404(repo, fact_id)
    if body.kind is not None and body.kind not in FACT_KINDS:
        raise HTTPException(status_code=422, detail="Unknown kind of fact")
    try:
        row = await repo.edit_fact(row, text=body.fact, kind=body.kind)
    except MemoryProblem as exc:
        raise _problem(exc) from exc
    return (await _facts_out(session, context, [row]))[0]


@router.post("/facts/{fact_id}/outdated", response_model=FactOut)
async def mark_outdated(fact_id: uuid.UUID, context: AdminContext, session: TenantSession) -> Any:
    repo = MemoryRepository(session, context)
    row = await repo.mark_outdated(await _fact_or_404(repo, fact_id))
    return (await _facts_out(session, context, [row]))[0]


@router.post("/facts/{fact_id}/restore", response_model=FactOut)
async def restore_fact(fact_id: uuid.UUID, context: AdminContext, session: TenantSession) -> Any:
    repo = MemoryRepository(session, context)
    try:
        row = await repo.restore(await _fact_or_404(repo, fact_id))
    except MemoryProblem as exc:
        raise _problem(exc) from exc
    return (await _facts_out(session, context, [row]))[0]


@router.delete("/facts/{fact_id}", status_code=204)
async def delete_fact(
    fact_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> Response:
    repo = MemoryRepository(session, context)
    await repo.delete_fact(await _fact_or_404(repo, fact_id))
    return Response(status_code=204)


@router.get("/groups/{group_id}/entities", response_model=EntityPage)
async def list_entities(
    group_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
    q: str = Query(default="", max_length=200),
    limit: int = Query(default=100, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> Any:
    repo = MemoryRepository(session, context)
    rows, total = await repo.entities(
        await _group_or_404(repo, group_id), q=q, limit=limit, offset=offset
    )
    return {
        "items": [
            EntityOut(
                id=row.id,
                name=row.name,
                kind=row.kind,
                summary=row.summary,
                facts=count,
                updated_at=row.updated_at,
            )
            for row, count in rows
        ],
        "total": total,
    }


# ---- share requests and audit ---------------------------------------------------------------


@router.get("/requests", response_model=RequestPage)
async def list_requests(
    context: AdminContext,
    session: TenantSession,
    status: Literal["requested", "approved", "rejected"] = "requested",
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> Any:
    repo = MemoryRepository(session, context)
    rows, total = await repo.requests(status=status, limit=limit, offset=offset)
    groups = {row.id: row.name for row in await repo.groups()}
    items = await _facts_out(session, context, rows)
    for item in items:
        item["group_name"] = groups.get(item["group_id"], "")
    return {"items": items, "total": total}


async def _decide(
    fact_id: uuid.UUID,
    approve: bool,
    body: DecisionIn,
    context: TenantContext,
    session: AsyncSession,
) -> dict[str, Any]:
    repo = MemoryRepository(session, context)
    row = await _fact_or_404(repo, fact_id)
    try:
        row = await repo.decide(row, approve=approve, note=body.note)
    except MemoryProblem as exc:
        raise _problem(exc) from exc
    item = (await _facts_out(session, context, [row]))[0]
    group = await repo.get(row.group_id)
    item["group_name"] = group.name if group else ""
    return item


@router.post("/requests/{fact_id}/approve", response_model=RequestOut)
async def approve(
    fact_id: uuid.UUID, body: DecisionIn, context: AdminContext, session: TenantSession
) -> Any:
    return await _decide(fact_id, True, body, context, session)


@router.post("/requests/{fact_id}/reject", response_model=RequestOut)
async def reject(
    fact_id: uuid.UUID, body: DecisionIn, context: AdminContext, session: TenantSession
) -> Any:
    return await _decide(fact_id, False, body, context, session)


@router.get("/audit", response_model=AuditPage)
async def audit(
    context: AdminContext,
    session: TenantSession,
    group_id: uuid.UUID | None = None,
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> Any:
    repo = MemoryRepository(session, context)
    rows, total = await repo.audit_log(group_id=group_id, limit=limit, offset=offset)
    labels = await resolve_actor_labels(session, context, [row.actor_id for row in rows])
    groups = {str(row.id): row.name for row in await repo.groups()}

    def group_of(row: AuditEvent) -> str | None:
        if row.resource_type == "memory_group":
            return row.resource_id
        value = (row.details or {}).get("group_id")
        return str(value) if value else None

    return {
        "items": [
            AuditOut(
                id=row.id,
                action=row.action,
                actor_id=row.actor_id,
                actor_label=label_for(labels, row.actor_id),
                resource_type=row.resource_type,
                resource_id=row.resource_id,
                group_id=group_of(row),
                group_name=groups.get(group_of(row) or ""),
                details=row.details or {},
                created_at=row.created_at,
            )
            for row in rows
        ],
        "total": total,
    }


@router.post("/learn", response_model=LearnOut)
async def learn(body: LearnIn, context: AdminContext, session: TenantSession) -> Any:
    """Learn from one activity now, whatever the agent's or team's switch says."""
    from app.billing.enforcement import require_credits_for_run
    from app.impressions.service import is_member

    activity = await session.scalar(
        select(ConversationSession).where(
            ConversationSession.tenant_id == context.tenant_id,
            ConversationSession.id == body.activity_id,
        )
    )
    if activity is None:
        raise HTTPException(status_code=404, detail="Activity not found")
    if activity.target_type not in learning.TARGET_TYPES:
        raise HTTPException(status_code=422, detail="Flows learn through their agents and teams")
    if not await is_member(session, context.tenant_id, activity.user_id):
        raise HTTPException(
            status_code=422, detail="Only conversations of people in this workspace are learned"
        )
    repo = MemoryRepository(session, context)
    if body.group_id is None:
        values = await learning.switches(session, context.tenant_id, activity)
        group = await repo.resolve(learning._group_id(values.get("memory_group_id")))  # noqa: SLF001
    else:
        group = await repo.get(body.group_id)
    if group is None:
        raise HTTPException(status_code=404, detail="Memory group not found")
    await require_credits_for_run(session, context, preview=True)
    try:
        result = await learning.learn_from_activity(
            session, context, activity, now_please=True, group=group
        )
    except ValidationError as exc:
        logger.warning("memory_learning_unreadable", errors=exc.error_count())
        raise HTTPException(
            status_code=502, detail="The model could not read this activity"
        ) from exc
    except ValueError as exc:  # e.g. no model this workspace may use
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # model/provider failures: log, don't echo internals
        logger.exception("memory_learning_failed")
        raise HTTPException(
            status_code=502, detail="The model could not read this activity"
        ) from exc
    if result is None:
        raise HTTPException(
            status_code=409,
            detail="Nothing to learn: the activity has no messages, or it was just learned from",
        )
    return result


# ---- a person's own memories ----------------------------------------------------------------


@me_router.get("", response_model=list[MyFactOut])
async def my_memory(context: MemberContext, session: TenantSession) -> list[Any]:
    repo = MemoryRepository(session, context)
    rows = await repo.mine(context.user_id)
    groups = {
        row_id: name
        for row_id, name in (
            await session.execute(
                select(MemoryGroup.id, MemoryGroup.name).where(
                    MemoryGroup.tenant_id == context.tenant_id
                )
            )
        ).all()
    }
    targets = await _target_names(session, context)
    return [
        MyFactOut(
            id=row.id,
            fact=row.fact,
            kind=row.kind,
            group_name=groups.get(row.group_id, ""),
            source_name=targets.get(row.source_id) if row.source_id else None,
            share_status=row.share_status,
            created_at=row.created_at,
        )
        for row in rows
    ]


@me_router.delete("/{fact_id}", status_code=204)
async def forget(fact_id: uuid.UUID, context: MemberContext, session: TenantSession) -> Response:
    repo = MemoryRepository(session, context)
    row = await repo.fact(fact_id)
    # Only the person's own personal facts; anything else looks like it doesn't exist.
    if row is None or row.scope != "personal" or row.owner_user_id != context.user_id:
        raise HTTPException(status_code=404, detail="Not found")
    await repo.delete_fact(row, action="memory.fact.forget")
    return Response(status_code=204)
