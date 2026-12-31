"""Impressions (`/admin/impressions`, `/api/me/impressions`).

Admins see and edit what each agent or team has learned about each person in
the workspace. Everyone can see what agents and teams remember about them, and
make them forget a fact or the whole impression.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.actor_labels import label_for, resolve_actor_labels
from app.auth.dependencies import require_roles, require_tenant
from app.core.logging import get_logger
from app.db.models import (
    AgentConfig,
    ConversationSession,
    Impression,
    ImpressionFact,
    Membership,
    Role,
    TeamConfig,
)
from app.db.session import tenant_session
from app.impressions import service
from app.impressions.service import (
    MAX_FACT,
    MAX_TEXT,
    ImpressionError,
    ImpressionRepository,
    can_be_remembered,
)
from app.tenancy.context import TenantContext

logger = get_logger(__name__)

router = APIRouter(prefix="/admin/impressions", tags=["admin-impressions"])
me_router = APIRouter(prefix="/api/me/impressions", tags=["user-impressions"])
AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]
MemberContext = Annotated[TenantContext, Depends(require_tenant)]
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]
TargetType = Literal["agent", "team"]


# ---- shapes ---------------------------------------------------------------------------------


class FactOut(BaseModel):
    id: uuid.UUID
    fact: str
    origin: str
    source_activity_id: uuid.UUID | None
    source_activity_name: str | None
    created_at: datetime
    updated_at: datetime


class ImpressionOut(BaseModel):
    id: uuid.UUID
    target_type: str
    target_id: uuid.UUID
    target_name: str | None
    user_id: str
    user_label: str
    impression: str
    feedback: str
    facts_count: int
    learned_at: datetime | None
    created_at: datetime
    updated_at: datetime


class ImpressionDetailOut(ImpressionOut):
    facts: list[FactOut]
    impressions_on: bool


class ImpressionPage(BaseModel):
    items: list[ImpressionOut]
    total: int


class StatsOut(BaseModel):
    total: int
    with_impression: int
    with_feedback: int
    recent: int
    facts: int


class ImpressionIn(BaseModel):
    target_type: TargetType
    target_id: uuid.UUID
    # Left out: the admin creating it.
    user_id: str | None = Field(default=None, max_length=255)
    impression: str = Field(default="", max_length=MAX_TEXT * 2)
    feedback: str = Field(default="", max_length=MAX_TEXT * 2)


class ImpressionUpdateIn(BaseModel):
    impression: str | None = Field(default=None, max_length=MAX_TEXT * 2)
    feedback: str | None = Field(default=None, max_length=MAX_TEXT * 2)


class FactIn(BaseModel):
    fact: str = Field(min_length=1, max_length=MAX_FACT * 2)


class LearnIn(BaseModel):
    activity_id: uuid.UUID
    model_id: str | None = Field(default=None, max_length=255)


class TargetOut(BaseModel):
    target_type: str
    target_id: uuid.UUID
    name: str
    impressions_on: bool


class PersonOut(BaseModel):
    user_id: str
    label: str
    email: str | None


# ---- helpers --------------------------------------------------------------------------------


async def _names(session: AsyncSession, context: TenantContext) -> dict[uuid.UUID, str]:
    names: dict[uuid.UUID, str] = {}
    for model in (AgentConfig, TeamConfig):
        for config_id, name in (
            await session.execute(
                select(model.id, model.name).where(model.tenant_id == context.tenant_id)
            )
        ).all():
            names[config_id] = name
    return names


async def _out(
    session: AsyncSession, context: TenantContext, rows: list[Impression]
) -> list[ImpressionOut]:
    repo = ImpressionRepository(session, context)
    names = await _names(session, context)
    labels = await resolve_actor_labels(session, context, [row.user_id for row in rows])
    counts = await repo.fact_counts([row.id for row in rows])
    return [
        ImpressionOut(
            id=row.id,
            target_type=row.target_type,
            target_id=row.target_id,
            target_name=names.get(row.target_id),
            user_id=row.user_id,
            user_label=label_for(labels, row.user_id),
            impression=row.impression,
            feedback=row.feedback,
            facts_count=counts.get(row.id, 0),
            learned_at=row.learned_at,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )
        for row in rows
    ]


async def _published_switch(
    session: AsyncSession, context: TenantContext, target_type: str, target_id: uuid.UUID
) -> bool:
    from app.db.models import AgentVersion, TeamVersion

    config: Any = AgentConfig if target_type == "agent" else TeamConfig
    version: Any = AgentVersion if target_type == "agent" else TeamVersion
    version_id = await session.scalar(
        select(config.published_version_id).where(
            config.tenant_id == context.tenant_id, config.id == target_id
        )
    )
    if version_id is None:
        return False
    settings = await session.scalar(
        select(version.settings).where(
            version.tenant_id == context.tenant_id, version.id == version_id
        )
    )
    return bool((settings or {}).get("impressions"))


async def _detail(
    session: AsyncSession, context: TenantContext, row: Impression
) -> ImpressionDetailOut:
    [summary] = await _out(session, context, [row])
    facts = await ImpressionRepository(session, context).facts(row.id)
    activity_ids = {item.source_activity_id for item in facts if item.source_activity_id}
    titles: dict[uuid.UUID, str] = {}
    if activity_ids:
        for activity_id, title, first in (
            await session.execute(
                select(
                    ConversationSession.id,
                    ConversationSession.title,
                    ConversationSession.first_message,
                ).where(
                    ConversationSession.tenant_id == context.tenant_id,
                    ConversationSession.id.in_(activity_ids),
                )
            )
        ).all():
            titles[activity_id] = title or first or "Conversation"
    return ImpressionDetailOut(
        **summary.model_dump(),
        facts=[_fact(item, titles) for item in facts],
        impressions_on=await _published_switch(session, context, row.target_type, row.target_id),
    )


def _fact(item: ImpressionFact, titles: dict[uuid.UUID, str]) -> FactOut:
    return FactOut(
        id=item.id,
        fact=item.fact,
        origin=item.origin,
        source_activity_id=item.source_activity_id,
        source_activity_name=titles.get(item.source_activity_id)
        if item.source_activity_id
        else None,
        created_at=item.created_at,
        updated_at=item.updated_at,
    )


async def _impression_or_404(
    session: AsyncSession, context: TenantContext, impression_id: uuid.UUID
) -> Impression:
    row = await ImpressionRepository(session, context).get(impression_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Impression not found")
    return row


# ---- admin ----------------------------------------------------------------------------------


@router.get("/stats", response_model=StatsOut)
async def stats(context: AdminContext, session: TenantSession) -> StatsOut:
    return StatsOut(**await ImpressionRepository(session, context).stats())


@router.get("", response_model=ImpressionPage)
async def list_impressions(
    context: AdminContext,
    session: TenantSession,
    q: str | None = Query(default=None, max_length=200),
    target_type: TargetType | None = None,
    target_id: uuid.UUID | None = None,
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> ImpressionPage:
    """Search matches the person (name or email) or the agent or team (name).

    With ``target_id`` the list is that agent's or team's, and ``q`` matches people.
    """
    user_ids: list[str] | None = None
    target_ids: list[uuid.UUID] | None = None
    text = (q or "").strip()
    if text:
        like = f"%{text}%"
        user_ids = list(
            (
                await session.scalars(
                    select(Membership.user_id).where(
                        Membership.tenant_id == context.tenant_id,
                        or_(Membership.display_name.ilike(like), Membership.email.ilike(like)),
                    )
                )
            ).all()
        )
        if target_id is None:
            target_ids = []
            for model in (AgentConfig, TeamConfig):
                target_ids += list(
                    (
                        await session.scalars(
                            select(model.id).where(
                                model.tenant_id == context.tenant_id, model.name.ilike(like)
                            )
                        )
                    ).all()
                )
    rows, total = await ImpressionRepository(session, context).search(
        user_ids=user_ids,
        target_ids=target_ids,
        target_type=target_type,
        target_id=target_id,
        limit=limit,
        offset=offset,
    )
    return ImpressionPage(items=await _out(session, context, rows), total=total)


@router.get("/targets", response_model=list[TargetOut])
async def targets(context: AdminContext, session: TenantSession) -> list[TargetOut]:
    """Agents and teams, and whether their published version has Impressions on."""
    out: list[TargetOut] = []
    for target_type, model in (("agent", AgentConfig), ("team", TeamConfig)):
        for config_id, name in (
            await session.execute(
                select(model.id, model.name)
                .where(model.tenant_id == context.tenant_id)
                .order_by(model.name)
            )
        ).all():
            out.append(
                TargetOut(
                    target_type=target_type,
                    target_id=config_id,
                    name=name,
                    impressions_on=await _published_switch(
                        session, context, target_type, config_id
                    ),
                )
            )
    return out


@router.get("/people", response_model=list[PersonOut])
async def people(context: AdminContext, session: TenantSession) -> list[PersonOut]:
    rows = (
        await session.scalars(
            select(Membership)
            .where(Membership.tenant_id == context.tenant_id)
            .order_by(Membership.display_name, Membership.email)
        )
    ).all()
    labels = await resolve_actor_labels(session, context, [row.user_id for row in rows])
    return [
        PersonOut(user_id=row.user_id, label=label_for(labels, row.user_id), email=row.email)
        for row in rows
    ]


@router.post("", response_model=ImpressionDetailOut, status_code=201)
async def create(body: ImpressionIn, context: AdminContext, session: TenantSession) -> Any:
    repo = ImpressionRepository(session, context)
    try:
        row = await repo.create(
            target_type=body.target_type,
            target_id=body.target_id,
            user_id=(body.user_id or context.user_id).strip(),
            impression=body.impression,
            feedback=body.feedback,
        )
    except LookupError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except ImpressionError as exc:
        status = 409 if "already has" in str(exc) else 422
        raise HTTPException(status_code=status, detail=str(exc)) from exc
    repo.audit(
        "impression.create",
        str(row.id),
        {"target_type": row.target_type, "target_id": str(row.target_id), "user_id": row.user_id},
    )
    return await _detail(session, context, row)


@router.post("/learn", response_model=ImpressionDetailOut)
async def learn(body: LearnIn, context: AdminContext, session: TenantSession) -> Any:
    """Learn from one activity now, whatever the agent's or team's switch says."""
    from app.billing.enforcement import require_credits_for_run

    activity = await session.scalar(
        select(ConversationSession).where(
            ConversationSession.tenant_id == context.tenant_id,
            ConversationSession.id == body.activity_id,
        )
    )
    if activity is None:
        raise HTTPException(status_code=404, detail="Activity not found")
    if activity.target_type not in service.TARGET_TYPES:
        raise HTTPException(status_code=422, detail="Flows learn through their agents and teams")
    if not await service.is_member(session, context.tenant_id, activity.user_id):
        raise HTTPException(
            status_code=422,
            detail="Only conversations of people in this workspace build impressions",
        )
    await require_credits_for_run(session, context, preview=True)
    try:
        row = await service.learn_from_activity(
            session,
            context,
            activity,
            now_please=True,
            respect_switch=False,
            model_id=body.model_id,
        )
    except ValidationError as exc:
        logger.warning("impression_learning_unreadable", errors=exc.error_count())
        raise HTTPException(
            status_code=502, detail="The model could not read this activity"
        ) from exc
    except ValueError as exc:  # e.g. a model this workspace may not use
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # model/provider failures: log, don't echo internals
        logger.exception("impression_learning_failed")
        raise HTTPException(
            status_code=502, detail="The model could not read this activity"
        ) from exc
    if row is None:
        raise HTTPException(
            status_code=409,
            detail="Nothing to learn: the activity has no messages, or it was just learned from",
        )
    return await _detail(session, context, row)


@router.get("/{impression_id}", response_model=ImpressionDetailOut)
async def get_impression(
    impression_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> Any:
    return await _detail(
        session, context, await _impression_or_404(session, context, impression_id)
    )


@router.patch("/{impression_id}", response_model=ImpressionDetailOut)
async def update_impression(
    impression_id: uuid.UUID,
    body: ImpressionUpdateIn,
    context: AdminContext,
    session: TenantSession,
) -> Any:
    repo = ImpressionRepository(session, context)
    row = await _impression_or_404(session, context, impression_id)
    try:
        row = await repo.update(row, impression=body.impression, feedback=body.feedback)
    except ImpressionError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    repo.audit("impression.update", str(row.id), {"fields": sorted(body.model_fields_set)})
    return await _detail(session, context, row)


@router.delete("/{impression_id}", status_code=204)
async def delete_impression(
    impression_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> Response:
    repo = ImpressionRepository(session, context)
    row = await _impression_or_404(session, context, impression_id)
    repo.audit(
        "impression.delete",
        str(row.id),
        {"target_type": row.target_type, "target_id": str(row.target_id), "user_id": row.user_id},
    )
    await repo.delete(row)
    return Response(status_code=204)


@router.post("/{impression_id}/facts", response_model=FactOut, status_code=201)
async def add_fact(
    impression_id: uuid.UUID, body: FactIn, context: AdminContext, session: TenantSession
) -> FactOut:
    repo = ImpressionRepository(session, context)
    row = await _impression_or_404(session, context, impression_id)
    try:
        fact = await repo.add_fact(row, body.fact)
    except ImpressionError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    repo.audit("impression.fact.add", str(row.id), {"fact_id": str(fact.id)})
    return _fact(fact, {})


@router.patch("/{impression_id}/facts/{fact_id}", response_model=FactOut)
async def update_fact(
    impression_id: uuid.UUID,
    fact_id: uuid.UUID,
    body: FactIn,
    context: AdminContext,
    session: TenantSession,
) -> FactOut:
    repo = ImpressionRepository(session, context)
    await _impression_or_404(session, context, impression_id)
    fact = await repo.get_fact(impression_id, fact_id)
    if fact is None:
        raise HTTPException(status_code=404, detail="Fact not found")
    try:
        fact = await repo.update_fact(fact, body.fact)
    except ImpressionError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    repo.audit("impression.fact.update", str(impression_id), {"fact_id": str(fact.id)})
    return _fact(fact, {})


@router.delete("/{impression_id}/facts/{fact_id}", status_code=204)
async def delete_fact(
    impression_id: uuid.UUID, fact_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> Response:
    repo = ImpressionRepository(session, context)
    await _impression_or_404(session, context, impression_id)
    fact = await repo.get_fact(impression_id, fact_id)
    if fact is None:
        raise HTTPException(status_code=404, detail="Fact not found")
    repo.audit("impression.fact.delete", str(impression_id), {"fact_id": str(fact.id)})
    await repo.delete_fact(fact)
    return Response(status_code=204)


# ---- the person themselves ------------------------------------------------------------------


async def _mine(
    session: AsyncSession, context: TenantContext, impression_id: uuid.UUID
) -> Impression:
    row = await ImpressionRepository(session, context).get(impression_id)
    # Someone else's impression answers exactly like a missing one.
    if row is None or row.user_id != context.user_id:
        raise HTTPException(status_code=404, detail="Impression not found")
    return row


@me_router.get("", response_model=list[ImpressionDetailOut])
async def my_impressions(context: MemberContext, session: TenantSession) -> list[Any]:
    if not can_be_remembered(context):
        return []
    rows, _ = await ImpressionRepository(session, context).search(
        only_user=context.user_id, limit=200
    )
    return [await _detail(session, context, row) for row in rows]


@me_router.delete("/{impression_id}", status_code=204)
async def forget_me(
    impression_id: uuid.UUID, context: MemberContext, session: TenantSession
) -> Response:
    repo = ImpressionRepository(session, context)
    row = await _mine(session, context, impression_id)
    repo.audit(
        "impression.forget",
        str(row.id),
        {"target_type": row.target_type, "target_id": str(row.target_id)},
    )
    await repo.delete(row)
    return Response(status_code=204)


@me_router.delete("/{impression_id}/facts/{fact_id}", status_code=204)
async def forget_fact(
    impression_id: uuid.UUID, fact_id: uuid.UUID, context: MemberContext, session: TenantSession
) -> Response:
    repo = ImpressionRepository(session, context)
    await _mine(session, context, impression_id)
    fact = await repo.get_fact(impression_id, fact_id)
    if fact is None:
        raise HTTPException(status_code=404, detail="Fact not found")
    repo.audit("impression.fact.forget", str(impression_id), {"fact_id": str(fact.id)})
    await repo.delete_fact(fact)
    return Response(status_code=204)
