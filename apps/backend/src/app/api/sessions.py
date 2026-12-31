from __future__ import annotations

import uuid
from typing import Annotated, Any, Literal

from anyio import to_thread
from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_runtime.persistence import get_agno_db, runtime_user_id
from app.api.actor_labels import label_for, resolve_actor_labels
from app.auth.dependencies import require_tenant
from app.billing.enforcement import require_credits_for_run
from app.core.logging import get_logger
from app.db.repositories import SessionRepository
from app.db.session import tenant_session
from app.tenancy.context import TenantContext

logger = get_logger(__name__)

router = APIRouter(prefix="/api", tags=["sessions-memory"])


def _serialize(value: Any) -> dict[str, Any]:
    if hasattr(value, "to_dict"):
        result = value.to_dict()
        return result if isinstance(result, dict) else {}
    if isinstance(value, dict):
        return value
    data: dict[str, Any] = {}
    for key in (
        "memory_id",
        "id",
        "memory",
        "topics",
        "user_id",
        "input",
        "created_at",
        "updated_at",
        "feedback",
        "agent_id",
        "team_id",
    ):
        if hasattr(value, key):
            data[key] = getattr(value, key)
    return data


def _session_out(row: Any, *, user_label: str | None = None) -> dict[str, Any]:
    return {
        "id": row.external_session_id,
        "title": row.title or "New conversation",
        "target_type": row.target_type,
        "agent_config_id": str(row.agent_config_id) if row.agent_config_id else None,
        "agent_version_id": str(row.agent_version_id) if row.agent_version_id else None,
        "team_config_id": str(row.team_config_id) if row.team_config_id else None,
        "team_version_id": str(row.team_version_id) if row.team_version_id else None,
        "workflow_config_id": str(row.workflow_config_id) if row.workflow_config_id else None,
        "workflow_version_id": str(row.workflow_version_id) if row.workflow_version_id else None,
        "user_id": row.user_id,
        "user_label": user_label,
        "last_run_id": row.last_run_id,
        "status": row.status,
        "created_at": row.created_at,
        "updated_at": row.updated_at,
    }


def _assert_memory_user(context: TenantContext, user_id: str | None) -> str:
    if user_id and user_id != context.user_id and not context.can_administer():
        raise HTTPException(status_code=403, detail="Administrator role required")
    return runtime_user_id(context, user_id)


class MemoryUpsertIn(BaseModel):
    memory: str = Field(min_length=1, max_length=20_000)
    topics: list[str] = Field(default_factory=list, max_length=32)
    user_id: str | None = Field(default=None, max_length=255)


class MemoryOptimizeIn(BaseModel):
    user_id: str | None = Field(default=None, max_length=255)
    apply: bool = True
    model: str | None = Field(default=None, max_length=255)


@router.get("/sessions")
async def list_sessions(
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
    target_type: Literal["agent", "team", "workflow"] | None = None,
    target_id: uuid.UUID | None = None,
    all_users: bool = Query(False),
    limit: int = Query(default=100, ge=1, le=500),
) -> list[dict[str, Any]]:
    rows = await SessionRepository(session, context).list_for_user(
        target_type=target_type,
        target_id=target_id,
        include_all_users=all_users,
        limit=limit,
    )
    labels = await resolve_actor_labels(
        session, context, [row.user_id for row in rows]
    )
    return [
        _session_out(row, user_label=label_for(labels, row.user_id)) for row in rows
    ]


@router.get("/sessions/{external_session_id}")
async def get_session(
    external_session_id: str,
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> dict[str, Any]:
    row = await SessionRepository(session, context).get_accessible(external_session_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Session not found")
    native = await to_thread.run_sync(
        lambda: get_agno_db().get_session(
            row.runtime_session_id,
            user_id=row.runtime_user_id,
        )
    )
    labels = await resolve_actor_labels(session, context, [row.user_id])
    result = _session_out(row, user_label=label_for(labels, row.user_id))
    result["history"] = _serialize(native) if native is not None else {"runs": []}
    return result


class FeedbackIn(BaseModel):
    rating: Literal[-1, 1]
    comment: str | None = Field(default=None, max_length=2000)
    # The run being rated; the latest run when left out.
    run_id: str | None = Field(default=None, max_length=255)


@router.post("/sessions/{external_session_id}/feedback")
async def give_feedback(
    external_session_id: str,
    body: FeedbackIn,
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> dict[str, Any]:
    """Thumbs up or down on a reply, by the person who had the conversation."""
    from sqlalchemy import select

    from app.db.models import ActivityFeedback, TraceRecord
    from app.tenancy.ids import new_id

    row = await SessionRepository(session, context).get_accessible(
        external_session_id, allow_admin=False
    )
    if row is None:
        raise HTTPException(status_code=404, detail="Session not found")
    statement = select(TraceRecord).where(
        TraceRecord.tenant_id == context.tenant_id, TraceRecord.session_id == row.id
    )
    if body.run_id:
        statement = statement.where(TraceRecord.run_id == body.run_id)
    trace = await session.scalar(statement.order_by(TraceRecord.started_at.desc()).limit(1))
    if trace is None:
        raise HTTPException(status_code=404, detail="Run not found")
    comment = (body.comment or "").strip() or None
    existing = await session.scalar(
        select(ActivityFeedback).where(
            ActivityFeedback.tenant_id == context.tenant_id,
            ActivityFeedback.trace_id == trace.id,
            ActivityFeedback.user_id == context.user_id,
        )
    )
    if existing is None:
        existing = ActivityFeedback(
            id=new_id(),
            tenant_id=context.tenant_id,
            session_id=row.id,
            trace_id=trace.id,
            user_id=context.user_id,
            rating=body.rating,
            comment=comment,
        )
        session.add(existing)
    else:
        existing.rating = body.rating
        existing.comment = comment
    await session.flush()
    if row.user_id == context.user_id:
        # Impressions: their feedback is worth learning from straight away.
        from app.core.after_commit import run_after_commit
        from app.impressions.service import learn_after_run

        run_after_commit(
            session,
            lambda: learn_after_run(context, external_session_id, feedback=True),
            name="impressions.learn",
        )
        from app.memory.learning import learn_after_run as learn_memory

        run_after_commit(
            session,
            lambda: learn_memory(context, external_session_id, feedback=True),
            name="memory.learn",
        )
    return {"id": str(existing.id), "run_id": trace.run_id, "rating": existing.rating}


class SessionTicketIn(BaseModel):
    message: str | None = Field(default=None, max_length=2000)


def _requester_ticket(ticket: Any, events: list[Any]) -> dict[str, Any]:
    # What the person who raised it sees: progress, not support's internal notes.
    return {
        "id": str(ticket.id),
        "number": ticket.number,
        "status": ticket.status,
        "message": ticket.message,
        "resolution": ticket.resolution,
        "created_at": ticket.created_at.isoformat(),
        "resolved_at": ticket.resolved_at.isoformat() if ticket.resolved_at else None,
        "history": [
            {"kind": event.kind, "at": event.created_at.isoformat()} for event in events
        ],
    }


@router.get("/sessions/{external_session_id}/tickets")
async def list_session_tickets(
    external_session_id: str,
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> list[dict[str, Any]]:
    """Support tickets on this conversation, for the person who had it."""
    from sqlalchemy import select

    from app.db.models import SupportTicket, SupportTicketEvent

    row = await SessionRepository(session, context).get_accessible(
        external_session_id, allow_admin=False
    )
    if row is None:
        raise HTTPException(status_code=404, detail="Session not found")
    tickets = list(
        (
            await session.scalars(
                select(SupportTicket)
                .where(
                    SupportTicket.tenant_id == context.tenant_id,
                    SupportTicket.session_id == row.id,
                )
                .order_by(SupportTicket.created_at.desc())
            )
        ).all()
    )
    events: dict[uuid.UUID, list[Any]] = {ticket.id: [] for ticket in tickets}
    if tickets:
        for event in (
            await session.scalars(
                select(SupportTicketEvent)
                .where(
                    SupportTicketEvent.tenant_id == context.tenant_id,
                    SupportTicketEvent.ticket_id.in_(list(events)),
                )
                .order_by(SupportTicketEvent.created_at, SupportTicketEvent.id)
            )
        ).all():
            events[event.ticket_id].append(event)
    return [_requester_ticket(ticket, events[ticket.id]) for ticket in tickets]


@router.post("/sessions/{external_session_id}/tickets", status_code=201)
async def raise_session_ticket(
    external_session_id: str,
    body: SessionTicketIn,
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> dict[str, Any]:
    """Ask support for help with this conversation (owner only)."""
    from app.support import tickets as desk

    row = await SessionRepository(session, context).get_accessible(
        external_session_id, allow_admin=False
    )
    if row is None:
        raise HTTPException(status_code=404, detail="Session not found")
    try:
        ticket = await desk.create_ticket(session, context, row, body.message)
    except desk.TicketError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
    from sqlalchemy import select

    from app.db.models import SupportTicketEvent

    # The same view as the list: the new ticket's history starts with "created".
    events = (
        await session.scalars(
            select(SupportTicketEvent)
            .where(
                SupportTicketEvent.tenant_id == context.tenant_id,
                SupportTicketEvent.ticket_id == ticket.id,
            )
            .order_by(SupportTicketEvent.created_at, SupportTicketEvent.id)
        )
    ).all()
    return _requester_ticket(ticket, list(events))


@router.delete("/sessions/{external_session_id}", status_code=204)
async def delete_session(
    external_session_id: str,
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> Response:
    repo = SessionRepository(session, context)
    row = await repo.get_accessible(external_session_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Session not found")
    await to_thread.run_sync(
        lambda: get_agno_db().delete_session(
            row.runtime_session_id,
            user_id=row.runtime_user_id,
        )
    )
    await repo.delete(external_session_id)
    return Response(status_code=204)


@router.get("/memories")
async def list_memories(
    context: Annotated[TenantContext, Depends(require_tenant)],
    user_id: str | None = None,
) -> list[dict[str, Any]]:
    scoped_user = _assert_memory_user(context, user_id)
    rows = await to_thread.run_sync(
        lambda: get_agno_db().get_user_memories(user_id=scoped_user, limit=100)
    )
    return [_serialize(row) for row in rows]


@router.post("/memories", status_code=201)
async def create_memory(
    body: MemoryUpsertIn,
    context: Annotated[TenantContext, Depends(require_tenant)],
) -> dict[str, Any]:
    from agno.db.schemas import UserMemory

    scoped_user = _assert_memory_user(context, body.user_id)
    memory = UserMemory(
        memory=body.memory,
        topics=body.topics or None,
        user_id=scoped_user,
    )
    saved = await to_thread.run_sync(lambda: get_agno_db().upsert_user_memory(memory))
    return _serialize(saved)


@router.patch("/memories/{memory_id}")
async def update_memory(
    memory_id: str,
    body: MemoryUpsertIn,
    context: Annotated[TenantContext, Depends(require_tenant)],
) -> dict[str, Any]:
    from agno.db.schemas import UserMemory

    scoped_user = _assert_memory_user(context, body.user_id)
    existing = await to_thread.run_sync(
        lambda: get_agno_db().get_user_memory(memory_id, user_id=scoped_user)
    )
    if existing is None:
        raise HTTPException(status_code=404, detail="Memory not found")
    memory = UserMemory(
        memory_id=memory_id,
        memory=body.memory,
        topics=body.topics or None,
        user_id=scoped_user,
    )
    saved = await to_thread.run_sync(lambda: get_agno_db().upsert_user_memory(memory))
    return _serialize(saved)


async def _memory_model(
    session: AsyncSession, context: TenantContext, requested: str | None
) -> Any:
    from types import SimpleNamespace

    from app.agent_runtime.factory import AgentFactoryService
    from app.llms.service import assist_model_id, check_model_choice

    model_id = await assist_model_id(session, context, requested)
    try:
        await check_model_choice(session, context, model_id)
        return await AgentFactoryService(session, context)._build_model(  # noqa: SLF001
            SimpleNamespace(model_id=model_id, temperature=0.2)  # type: ignore[arg-type]
        )
    except (ValueError, LookupError) as exc:
        raise HTTPException(status_code=400, detail="Model is not available") from exc


@router.post("/memories/optimize")
async def optimize_memories(
    body: MemoryOptimizeIn,
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> dict[str, Any]:
    from agno.memory import MemoryManager
    from agno.memory.strategies.types import MemoryOptimizationStrategyType

    scoped_user = _assert_memory_user(context, body.user_id)
    db = get_agno_db()
    before = await to_thread.run_sync(
        lambda: db.get_user_memories(user_id=scoped_user, limit=500)
    )
    if not before:
        raise HTTPException(status_code=404, detail="No memories found for user")

    # A model call like any other run: the workspace's own models (or the allowlist), its
    # own key before the platform's, and only while it has credits.
    await require_credits_for_run(session, context)
    manager = MemoryManager(db=db, model=await _memory_model(session, context, body.model))
    try:
        optimized = await to_thread.run_sync(
            lambda: manager.optimize_memories(
                user_id=scoped_user,
                strategy=MemoryOptimizationStrategyType.SUMMARIZE,
                apply=body.apply,
            )
        )
    except Exception as exc:  # model/provider failures: log, don't echo internals
        logger.exception("memory_optimize_failed")
        raise HTTPException(
            status_code=502, detail="The model could not summarize these memories"
        ) from exc
    return {
        "user_id": body.user_id or context.user_id,
        "memories_before": len(before),
        "memories_after": len(optimized or []),
        "memories": [_serialize(row) for row in (optimized or [])],
        "applied": body.apply,
    }


@router.delete("/memories/{memory_id}", status_code=204)
async def delete_memory(
    memory_id: str,
    context: Annotated[TenantContext, Depends(require_tenant)],
    user_id: str | None = None,
) -> Response:
    scoped_user = _assert_memory_user(context, user_id)
    rows = await to_thread.run_sync(
        lambda: get_agno_db().get_user_memories(user_id=scoped_user, limit=100)
    )
    if not any(
        str(_serialize(row).get("memory_id") or _serialize(row).get("id")) == memory_id
        for row in rows
    ):
        raise HTTPException(status_code=404, detail="Memory not found")
    await to_thread.run_sync(
        lambda: get_agno_db().delete_user_memory(memory_id, user_id=scoped_user)
    )
    return Response(status_code=204)
