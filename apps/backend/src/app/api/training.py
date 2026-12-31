"""Training (`/admin/training`): learn from activities, review examples, search them.

See ``app.training.service`` for how examples are made and ``app.training.runtime``
for how approved ones guide runs.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import require_roles
from app.core.logging import get_logger
from app.db.models import (
    ActivityFeedback,
    AgentConfig,
    ConversationSession,
    Role,
    TeamConfig,
    TrainingAnalysis,
    TrainingExample,
    Wing,
    WingMember,
)
from app.db.session import tenant_session
from app.knowledge.embeddings import EmbeddingUnavailableError
from app.tenancy.context import TenantContext
from app.training import service
from app.training.service import TrainingError, TrainingRepository

logger = get_logger(__name__)

router = APIRouter(prefix="/admin/training", tags=["admin-training"])
AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]
Target = Literal["agent", "team"]


class ExampleOut(BaseModel):
    id: uuid.UUID
    target_type: str
    target_id: uuid.UUID
    target_name: str | None
    source_activity_id: uuid.UUID | None
    question: str
    answer: str
    guidance: str
    status: str
    has_embedding: bool
    embedding_current: bool
    use_count: int
    last_used_at: datetime | None
    approved_at: datetime | None
    created_at: datetime
    updated_at: datetime


class AnalysisOut(BaseModel):
    id: uuid.UUID
    activity_id: uuid.UUID
    summary: str
    went_well: list[str]
    to_improve: list[str]
    example_count: int
    created_at: datetime


class ExampleIn(BaseModel):
    target_type: Target
    target_id: uuid.UUID
    question: str = Field(max_length=service.MAX_QUESTION)
    answer: str = Field(max_length=service.MAX_ANSWER)
    guidance: str = Field(default="", max_length=service.MAX_GUIDANCE)
    status: Literal["draft", "approved"] = "draft"


class ExamplePatch(BaseModel):
    question: str | None = Field(default=None, max_length=service.MAX_QUESTION)
    answer: str | None = Field(default=None, max_length=service.MAX_ANSWER)
    guidance: str | None = Field(default=None, max_length=service.MAX_GUIDANCE)
    status: Literal["draft", "approved"] | None = None


class IdsIn(BaseModel):
    ids: list[uuid.UUID] = Field(default_factory=list, max_length=500)


class EmbedIn(BaseModel):
    # Empty: every example still waiting for one (up to 100 at a time).
    ids: list[uuid.UUID] = Field(default_factory=list, max_length=500)


class BulkDeleteIn(IdsIn):
    # True keeps the examples and only forgets their embeddings.
    embeddings_only: bool = False


class BulkStatusIn(IdsIn):
    status: Literal["draft", "approved"]


class AnalyzeIn(BaseModel):
    activity_id: uuid.UUID
    model_id: str | None = Field(default=None, max_length=255)


class SearchIn(BaseModel):
    query: str = Field(min_length=1, max_length=4000)
    target_type: Target | None = None
    target_id: uuid.UUID | None = None
    limit: int = Field(default=10, ge=1, le=50)
    approved_only: bool = False


class SettingsIn(BaseModel):
    use_in_runs: bool
    max_examples: int = Field(ge=1, le=10)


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


def _example(row: TrainingExample, names: dict[uuid.UUID, str]) -> ExampleOut:
    return ExampleOut(
        id=row.id,
        target_type=row.target_type,
        target_id=row.target_id,
        target_name=names.get(row.target_id),
        source_activity_id=row.source_activity_id,
        question=row.question,
        answer=row.answer,
        guidance=row.guidance,
        status=row.status,
        has_embedding=row.embedding is not None,
        embedding_current=row.embedding is not None
        and row.embedded_hash == service.question_hash(row.question),
        use_count=row.use_count or 0,
        last_used_at=row.last_used_at,
        approved_at=row.approved_at,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _analysis(row: TrainingAnalysis) -> AnalysisOut:
    return AnalysisOut(
        id=row.id,
        activity_id=row.activity_id,
        summary=row.summary,
        went_well=list(row.went_well or []),
        to_improve=list(row.to_improve or []),
        example_count=row.example_count,
        created_at=row.created_at,
    )


async def _settings_out(repo: TrainingRepository) -> dict[str, Any]:
    row = await repo.settings()
    return {"use_in_runs": row.use_in_runs, "max_examples": row.max_examples}


# ---- overview -------------------------------------------------------------------------------


@router.get("/stats")
async def training_stats(context: AdminContext, session: TenantSession) -> dict[str, Any]:
    repo = TrainingRepository(session, context)
    embedder = await service.embedder_for(session, context)
    return {
        **await repo.stats(),
        "settings": await _settings_out(repo),
        "embeddings_available": embedder.available,
    }


@router.put("/settings")
async def save_settings(
    body: SettingsIn, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    repo = TrainingRepository(session, context)
    try:
        await repo.save_settings(use_in_runs=body.use_in_runs, max_examples=body.max_examples)
    except TrainingError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return await _settings_out(repo)


@router.get("/targets")
async def training_targets(context: AdminContext, session: TenantSession) -> dict[str, Any]:
    """Agents and teams, with their activities and examples (Command's persona cards)."""
    tid = context.tenant_id
    activity_counts: dict[tuple[str, uuid.UUID], tuple[int, int]] = {}
    for column, kind in (
        (ConversationSession.agent_config_id, "agent"),
        (ConversationSession.team_config_id, "team"),
    ):
        for target_id, total, completed in (
            await session.execute(
                select(
                    column,
                    func.count(),
                    func.sum(
                        case((ConversationSession.activity_status == "completed", 1), else_=0)
                    ),
                )
                .where(
                    ConversationSession.tenant_id == tid,
                    ConversationSession.run_count > 0,
                    ConversationSession.target_type == kind,
                    column.is_not(None),
                )
                .group_by(column)
            )
        ).all():
            activity_counts[(kind, target_id)] = (int(total), int(completed or 0))
    example_counts: dict[tuple[str, uuid.UUID], dict[str, int]] = {}
    for kind, target_id, status, count in (
        await session.execute(
            select(
                TrainingExample.target_type,
                TrainingExample.target_id,
                TrainingExample.status,
                func.count(),
            )
            .where(TrainingExample.tenant_id == tid)
            .group_by(
                TrainingExample.target_type, TrainingExample.target_id, TrainingExample.status
            )
        )
    ).all():
        example_counts.setdefault((kind, target_id), {})[status] = int(count)
    wings: dict[uuid.UUID, list[str]] = {}
    for team_id, wing_name in (
        await session.execute(
            select(WingMember.team_config_id, Wing.name)
            .join(Wing, (Wing.id == WingMember.wing_id) & (Wing.tenant_id == WingMember.tenant_id))
            .where(WingMember.tenant_id == tid, WingMember.team_config_id.is_not(None))
        )
    ).all():
        wings.setdefault(team_id, []).append(wing_name)
    items = []
    for kind, model in (("agent", AgentConfig), ("team", TeamConfig)):
        for config_id, name in (
            await session.execute(
                select(model.id, model.name).where(model.tenant_id == tid).order_by(model.name)
            )
        ).all():
            total, completed = activity_counts.get((kind, config_id), (0, 0))
            examples = example_counts.get((kind, config_id), {})
            items.append(
                {
                    "target_type": kind,
                    "target_id": config_id,
                    "name": name,
                    "wings": sorted(wings.get(config_id, [])),
                    "activities": total,
                    "completed": completed,
                    "approved": examples.get("approved", 0),
                    "drafts": examples.get("draft", 0),
                }
            )
    items.sort(key=lambda item: (-item["activities"], item["name"].lower()))
    return {"items": items}


@router.get("/targets/{target_type}/{target_id}/activities")
async def target_activities(
    target_type: Target,
    target_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
) -> dict[str, Any]:
    tid = context.tenant_id
    column = (
        ConversationSession.agent_config_id
        if target_type == "agent"
        else ConversationSession.team_config_id
    )
    base = select(ConversationSession).where(
        ConversationSession.tenant_id == tid,
        ConversationSession.run_count > 0,
        ConversationSession.target_type == target_type,
        column == target_id,
    )
    total = int(await session.scalar(select(func.count()).select_from(base.subquery())) or 0)
    rows = list(
        (
            await session.scalars(
                base.order_by(
                    func.coalesce(
                        ConversationSession.last_activity_at, ConversationSession.created_at
                    ).desc()
                )
                .limit(limit)
                .offset(offset)
            )
        ).all()
    )
    ids = [row.id for row in rows]
    feedback: dict[uuid.UUID, tuple[int, int]] = {}
    analyzed: set[uuid.UUID] = set()
    examples: dict[uuid.UUID, int] = {}
    if ids:
        for session_id, up, down in (
            await session.execute(
                select(
                    ActivityFeedback.session_id,
                    func.sum(case((ActivityFeedback.rating > 0, 1), else_=0)),
                    func.sum(case((ActivityFeedback.rating < 0, 1), else_=0)),
                )
                .where(ActivityFeedback.tenant_id == tid, ActivityFeedback.session_id.in_(ids))
                .group_by(ActivityFeedback.session_id)
            )
        ).all():
            feedback[session_id] = (int(up or 0), int(down or 0))
        analyzed = set(
            (
                await session.scalars(
                    select(TrainingAnalysis.activity_id).where(
                        TrainingAnalysis.tenant_id == tid, TrainingAnalysis.activity_id.in_(ids)
                    )
                )
            ).all()
        )
        for activity_id, count in (
            await session.execute(
                select(TrainingExample.source_activity_id, func.count())
                .where(
                    TrainingExample.tenant_id == tid,
                    TrainingExample.source_activity_id.in_(ids),
                )
                .group_by(TrainingExample.source_activity_id)
            )
        ).all():
            examples[activity_id] = int(count)
    return {
        "items": [
            {
                "id": row.id,
                "name": row.title or row.first_message or "New conversation",
                "channel": row.channel,
                "status": row.activity_status,
                "run_count": row.run_count,
                "created_at": row.created_at,
                "last_activity_at": row.last_activity_at,
                "thumbs_up": feedback.get(row.id, (0, 0))[0],
                "thumbs_down": feedback.get(row.id, (0, 0))[1],
                "analyzed": row.id in analyzed,
                "examples": examples.get(row.id, 0),
            }
            for row in rows
        ],
        "total": total,
    }


async def _activity(
    session: AsyncSession, context: TenantContext, activity_id: uuid.UUID
) -> ConversationSession:
    row = await session.scalar(
        select(ConversationSession).where(
            ConversationSession.tenant_id == context.tenant_id,
            ConversationSession.id == activity_id,
            ConversationSession.run_count > 0,
        )
    )
    if row is None:
        raise HTTPException(status_code=404, detail="Activity not found")
    return row


@router.get("/activities/{activity_id}")
async def activity_training(
    activity_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    """An activity's latest analysis and the examples drawn from it."""
    await _activity(session, context, activity_id)
    latest = await session.scalar(
        select(TrainingAnalysis)
        .where(
            TrainingAnalysis.tenant_id == context.tenant_id,
            TrainingAnalysis.activity_id == activity_id,
        )
        .order_by(TrainingAnalysis.created_at.desc())
        .limit(1)
    )
    rows, _ = await TrainingRepository(session, context).examples(
        limit=50, activity_id=activity_id
    )
    names = await _names(session, context)
    return {
        "analysis": _analysis(latest).model_dump() if latest else None,
        "examples": [_example(row, names).model_dump() for row in rows],
    }


@router.post("/analyze")
async def analyze(body: AnalyzeIn, context: AdminContext, session: TenantSession) -> dict[str, Any]:
    from app.billing.enforcement import require_credits_for_run

    activity = await _activity(session, context, body.activity_id)
    await require_credits_for_run(session, context, preview=True)
    try:
        analysis, drafts = await service.analyze_activity(
            session, context, activity, model_id=body.model_id
        )
    except (TrainingError, LookupError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except ValidationError as exc:
        # The model answered something other than an analysis (often a provider error).
        logger.warning("training_analysis_unreadable", errors=exc.error_count())
        raise HTTPException(
            status_code=502, detail="The model could not analyse this activity"
        ) from exc
    except ValueError as exc:  # e.g. a model this workspace may not use
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # model/provider failures: log, don't echo internals
        logger.exception("training_analysis_failed")
        raise HTTPException(
            status_code=502, detail="The model could not analyse this activity"
        ) from exc
    names = await _names(session, context)
    return {
        "analysis": _analysis(analysis).model_dump(),
        "examples": [_example(row, names).model_dump() for row in drafts],
    }


# ---- examples -------------------------------------------------------------------------------


@router.get("/examples")
async def list_examples(
    context: AdminContext,
    session: TenantSession,
    target_type: Annotated[Target | None, Query()] = None,
    target_id: Annotated[uuid.UUID | None, Query()] = None,
    status: Annotated[Literal["draft", "approved"] | None, Query()] = None,
    embedding: Annotated[Literal["all", "generated", "pending"], Query()] = "all",
    q: Annotated[str | None, Query(max_length=200)] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
) -> dict[str, Any]:
    rows, total = await TrainingRepository(session, context).examples(
        limit=limit,
        offset=offset,
        target_type=target_type,
        target_id=target_id,
        status=status,
        embedding=embedding,
        q=q,
    )
    names = await _names(session, context)
    return {"items": [_example(row, names).model_dump() for row in rows], "total": total}


@router.post("/examples", status_code=201)
async def create_example(
    body: ExampleIn, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    repo = TrainingRepository(session, context)
    try:
        row = await repo.create(
            target_type=body.target_type,
            target_id=body.target_id,
            question=body.question,
            answer=body.answer,
            guidance=body.guidance,
            status=body.status,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail="Agent or team not found") from exc
    except TrainingError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    repo.audit("training.example.create", str(row.id), {"status": row.status})
    return _example(row, await _names(session, context)).model_dump()


async def _example_or_404(repo: TrainingRepository, example_id: uuid.UUID) -> TrainingExample:
    row = await repo.get(example_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Example not found")
    return row


@router.patch("/examples/{example_id}")
async def update_example(
    example_id: uuid.UUID, body: ExamplePatch, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    repo = TrainingRepository(session, context)
    row = await _example_or_404(repo, example_id)
    try:
        await repo.update(
            row,
            question=body.question,
            answer=body.answer,
            guidance=body.guidance,
            status=body.status,
        )
    except TrainingError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _example(row, await _names(session, context)).model_dump()


@router.delete("/examples/{example_id}", status_code=204)
async def delete_example(
    example_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> None:
    repo = TrainingRepository(session, context)
    await repo.delete([await _example_or_404(repo, example_id)])


@router.delete("/examples/{example_id}/embedding")
async def delete_embedding(
    example_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    repo = TrainingRepository(session, context)
    row = await _example_or_404(repo, example_id)
    await repo.clear_embeddings([row])
    return _example(row, await _names(session, context)).model_dump()


@router.post("/examples/bulk-delete")
async def bulk_delete(
    body: BulkDeleteIn, context: AdminContext, session: TenantSession
) -> dict[str, int]:
    repo = TrainingRepository(session, context)
    rows = await repo.many(body.ids)
    if body.embeddings_only:
        return {"embeddings_deleted": await repo.clear_embeddings(rows)}
    return {"deleted": await repo.delete(rows)}


@router.post("/examples/bulk-status")
async def bulk_status(
    body: BulkStatusIn, context: AdminContext, session: TenantSession
) -> dict[str, int]:
    repo = TrainingRepository(session, context)
    rows = await repo.many(body.ids)
    return {"updated": await repo.set_status(rows, body.status)}


@router.post("/examples/embed")
async def embed_examples(
    body: EmbedIn, context: AdminContext, session: TenantSession
) -> dict[str, int]:
    repo = TrainingRepository(session, context)
    if body.ids:
        rows = await repo.many(body.ids)
    else:
        rows, _ = await repo.examples(limit=service.MAX_EMBED_BATCH, embedding="pending")
    embedder = await service.embedder_for(session, context)
    try:
        made = await repo.embed(rows, embedder)
    except EmbeddingUnavailableError as exc:
        raise HTTPException(
            status_code=409,
            detail="Embeddings need an OpenAI credential: add one in Credentials. "
            "Until then examples are matched by keywords.",
        ) from exc
    except Exception as exc:
        logger.exception("training_embed_failed")
        raise HTTPException(status_code=502, detail="Embeddings could not be made") from exc
    _, pending = await repo.examples(limit=1, embedding="pending")
    return {"generated": made, "pending": pending}


@router.post("/search")
async def search_examples(
    body: SearchIn, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    repo = TrainingRepository(session, context)
    embedder = await service.embedder_for(session, context)
    vector = None
    if embedder.available:
        try:
            vector = (await embedder.embed([body.query]))[0]
        except Exception:  # noqa: BLE001 - keywords still work
            logger.info("training_search_embedding_failed")
    ranked = await repo.rank(
        body.query,
        vector=vector,
        target_type=body.target_type,
        target_id=body.target_id,
        approved_only=body.approved_only,
        limit=body.limit,
    )
    names = await _names(session, context)
    return {
        "mode": "meaning" if vector is not None else "keywords",
        "items": [
            {
                **_example(item.example, names).model_dump(),
                "score": round(item.score, 4),
                "matched_by": item.by,
                "would_guide": item.example.status == "approved"
                and item.score
                >= (service.VECTOR_MIN if item.by == "meaning" else service.KEYWORD_MIN),
            }
            for item in ranked
        ],
    }
