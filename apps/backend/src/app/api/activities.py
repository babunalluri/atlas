"""Activities (`/admin/activities`): every conversation and run in this workspace.

An activity is one conversation (``ConversationSession``). Its runs are the
traces recorded for it, so the transcript, token usage and execution details
come from Atlas's own tenant-scoped trace store.
"""

from __future__ import annotations

import json
import uuid
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import Select, and_, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.actor_labels import label_for, resolve_actor_labels
from app.auth.dependencies import require_roles
from app.core.logging import get_logger
from app.db.models import (
    ActivityFeedback,
    AgentConfig,
    AgentVersion,
    ApprovalBinding,
    ApprovalStatus,
    AuditEvent,
    ConversationSession,
    Role,
    TeamConfig,
    TeamVersion,
    TraceRecord,
    TraceSpan,
    Wing,
    WingMember,
    WorkflowConfig,
)
from app.db.session import tenant_session
from app.observability.repository import CHANNELS, TraceRepository, token_counts
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id

logger = get_logger(__name__)
router = APIRouter(prefix="/admin/activities", tags=["admin-activities"])
AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]

ActivityStatus = Literal["running", "needs_input", "completed", "failed", "stopped"]
Channel = Literal[
    "chat", "widget", "api", "wing", "email", "slack", "whatsapp", "telegram", "scheduled"
]
TargetType = Literal["agent", "team", "workflow"]
MAX_RUNS = 200
MAX_TEXT = 20_000
MAX_DETAIL = 4_000


class ActivityItemOut(BaseModel):
    id: uuid.UUID
    session_id: str
    name: str
    first_message: str | None
    channel: str
    status: str | None
    user_id: str
    user_label: str
    target_type: str
    target_id: uuid.UUID | None
    target_name: str | None
    run_count: int
    total_tokens: int
    duration_ms: int
    created_at: datetime
    last_activity_at: datetime | None


class ActivityPageOut(BaseModel):
    items: list[ActivityItemOut]
    total: int
    page: int
    page_size: int
    counts: dict[str, int]


class TokenUsageOut(BaseModel):
    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    reasoning_tokens: int = 0


class ExecutionStepOut(BaseModel):
    name: str
    kind: str
    status: str
    tool_name: str | None = None
    arguments: str | None = None
    result: str | None = None
    error: str | None = None
    at: datetime


class ActivityRunOut(BaseModel):
    id: uuid.UUID
    run_id: str | None
    name: str
    status: str
    message: str
    reply: str | None
    error: str | None
    started_at: datetime
    ended_at: datetime | None
    duration_ms: int | None
    model_id: str | None
    tokens: TokenUsageOut
    steps: list[ExecutionStepOut]


class FeedbackOut(BaseModel):
    id: uuid.UUID
    trace_id: uuid.UUID | None
    user_id: str
    user_label: str
    rating: int
    comment: str | None
    created_at: datetime


class ActivityDetailOut(ActivityItemOut):
    tokens: TokenUsageOut
    runs: list[ActivityRunOut]
    runs_shown: int
    feedback: list[FeedbackOut]
    pending_approvals: int


class ActivityRenameIn(BaseModel):
    name: str = Field(min_length=1, max_length=255)

    @field_validator("name")
    @classmethod
    def clean(cls, value: str) -> str:
        cleaned = " ".join(value.split())
        if not cleaned:
            raise ValueError("Name is required")
        return cleaned


class StopOut(BaseModel):
    stopped: bool
    # False when no worker had the run any more (it had already ended or crashed).
    was_running: bool


# ---- helpers ------------------------------------------------------------------------------


def _scoped(statement: Select[Any], context: TenantContext) -> Select[Any]:
    return statement.where(
        ConversationSession.tenant_id == context.tenant_id,
        ConversationSession.run_count > 0,
    )


def _target_id(row: ConversationSession) -> uuid.UUID | None:
    return row.agent_config_id or row.team_config_id or row.workflow_config_id


async def _wing_filter(session: AsyncSession, context: TenantContext, wing_id: uuid.UUID) -> Any:
    members = (
        await session.execute(
            select(WingMember.team_config_id, WingMember.workflow_config_id).where(
                WingMember.tenant_id == context.tenant_id, WingMember.wing_id == wing_id
            )
        )
    ).all()
    teams = [team for team, _ in members if team]
    flows = [flow for _, flow in members if flow]
    clauses = []
    if teams:
        clauses.append(ConversationSession.team_config_id.in_(teams))
    if flows:
        clauses.append(ConversationSession.workflow_config_id.in_(flows))
    return or_(*clauses) if clauses else ConversationSession.id.is_(None)


async def _target_names(
    session: AsyncSession, context: TenantContext, rows: list[ConversationSession]
) -> dict[uuid.UUID, str]:
    names: dict[uuid.UUID, str] = {}
    for model, column in (
        (AgentConfig, "agent_config_id"),
        (TeamConfig, "team_config_id"),
        (WorkflowConfig, "workflow_config_id"),
    ):
        ids = {getattr(row, column) for row in rows if getattr(row, column)}
        if not ids:
            continue
        for config_id, name in (
            await session.execute(
                select(model.id, model.name).where(
                    model.tenant_id == context.tenant_id, model.id.in_(ids)
                )
            )
        ).all():
            names[config_id] = name
    return names


def _item(
    row: ConversationSession, labels: dict[str, str], names: dict[uuid.UUID, str]
) -> dict[str, Any]:
    target_id = _target_id(row)
    return {
        "id": row.id,
        "session_id": row.external_session_id,
        "name": row.title or row.first_message or "New conversation",
        "first_message": row.first_message,
        "channel": row.channel,
        "status": row.activity_status,
        "user_id": row.user_id,
        "user_label": label_for(labels, row.user_id),
        "target_type": row.target_type,
        "target_id": target_id,
        "target_name": names.get(target_id) if target_id else None,
        "run_count": row.run_count,
        "total_tokens": row.total_tokens,
        "duration_ms": row.duration_ms,
        "created_at": row.created_at,
        "last_activity_at": row.last_activity_at,
    }


async def _get_row(
    session: AsyncSession, context: TenantContext, activity_id: uuid.UUID
) -> ConversationSession:
    row = await session.scalar(
        _scoped(select(ConversationSession), context).where(ConversationSession.id == activity_id)
    )
    if row is None:
        raise HTTPException(status_code=404, detail="Activity not found")
    return row


def _clip(value: Any, limit: int = MAX_DETAIL) -> str | None:
    if value is None or value == "":
        return None
    text = value if isinstance(value, str) else json.dumps(value, default=str, ensure_ascii=False)
    return text if len(text) <= limit else text[:limit] + "…"


def _step(span: TraceSpan) -> ExecutionStepOut:
    attributes = span.attributes if isinstance(span.attributes, dict) else {}
    tool = attributes.get("tool") if isinstance(attributes.get("tool"), dict) else {}
    return ExecutionStepOut(
        name=span.name,
        kind=span.kind,
        status=span.status,
        tool_name=_clip(tool.get("tool_name") or attributes.get("tool_name"), 255),
        arguments=_clip(tool.get("tool_args") or attributes.get("tool_args")),
        result=_clip(tool.get("result") if tool else (span.output or {}).get("content")),
        error=span.error or _clip(tool.get("tool_call_error") if tool else None, 2000),
        at=span.started_at,
    )


async def _models_by_version(
    session: AsyncSession, context: TenantContext, traces: list[TraceRecord]
) -> dict[uuid.UUID, str]:
    found: dict[uuid.UUID, str] = {}
    for model in (AgentVersion, TeamVersion):
        ids = {trace.version_id for trace in traces}
        for version_id, model_id in (
            await session.execute(
                select(model.id, model.model_id).where(
                    model.tenant_id == context.tenant_id, model.id.in_(ids)
                )
            )
        ).all():
            found[version_id] = model_id
    return found


def _reply(trace: TraceRecord, root: TraceSpan | None) -> str | None:
    output = trace.output if isinstance(trace.output, dict) else {}
    content = output.get("content")
    if content in (None, "") and root is not None and isinstance(root.output, dict):
        content = root.output.get("content")
    return _clip(content, MAX_TEXT)


# ---- endpoints ----------------------------------------------------------------------------


@router.get("", response_model=ActivityPageOut)
async def list_activities(
    context: AdminContext,
    session: TenantSession,
    channel: Channel | None = None,
    status: ActivityStatus | None = None,
    user_id: str | None = Query(default=None, max_length=255),
    target_type: TargetType | None = None,
    target_id: uuid.UUID | None = None,
    wing_id: uuid.UUID | None = None,
    start: datetime | None = None,
    end: datetime | None = None,
    q: str | None = Query(default=None, max_length=200),
    page: int = Query(default=1, ge=1, le=10_000),
    page_size: int = Query(default=25, ge=1, le=100),
) -> ActivityPageOut:
    filters: list[Any] = []
    if channel:
        filters.append(ConversationSession.channel == channel)
    if user_id:
        filters.append(ConversationSession.user_id == user_id)
    if target_type:
        filters.append(ConversationSession.target_type == target_type)
    if target_id:
        filters.append(
            or_(
                ConversationSession.agent_config_id == target_id,
                ConversationSession.team_config_id == target_id,
                ConversationSession.workflow_config_id == target_id,
            )
        )
    if wing_id:
        filters.append(await _wing_filter(session, context, wing_id))
    if start:
        filters.append(ConversationSession.last_activity_at >= start)
    if end:
        filters.append(ConversationSession.created_at <= end)
    if q and q.strip():
        pattern = f"%{q.strip().lower()}%"
        filters.append(
            or_(
                func.lower(ConversationSession.title).like(pattern),
                func.lower(ConversationSession.first_message).like(pattern),
            )
        )

    counted = (
        await session.execute(
            _scoped(
                select(ConversationSession.activity_status, func.count()),
                context,
            )
            .where(*filters)
            .group_by(ConversationSession.activity_status)
        )
    ).all()
    counts = {key: 0 for key in ("running", "needs_input", "completed", "failed", "stopped")}
    for key, count in counted:
        if key in counts:
            counts[key] = int(count)
    counts["total"] = sum(int(count) for _, count in counted)

    if status:
        filters.append(ConversationSession.activity_status == status)
    total = int(
        await session.scalar(
            _scoped(select(func.count()).select_from(ConversationSession), context).where(
                *filters
            )
        )
        or 0
    )
    rows = list(
        (
            await session.scalars(
                _scoped(select(ConversationSession), context)
                .where(*filters)
                .order_by(
                    ConversationSession.last_activity_at.desc(),
                    ConversationSession.created_at.desc(),
                )
                .offset((page - 1) * page_size)
                .limit(page_size)
            )
        ).all()
    )
    labels = await resolve_actor_labels(session, context, [row.user_id for row in rows])
    names = await _target_names(session, context, rows)
    return ActivityPageOut(
        items=[ActivityItemOut(**_item(row, labels, names)) for row in rows],
        total=total,
        page=page,
        page_size=page_size,
        counts=counts,
    )


@router.get("/filters")
async def activity_filters(context: AdminContext, session: TenantSession) -> dict[str, Any]:
    """Choices for the filter bar: people with activity, agents, teams, flows and wings."""
    user_ids = list(
        (
            await session.scalars(
                _scoped(select(ConversationSession.user_id).distinct(), context).limit(500)
            )
        ).all()
    )
    labels = await resolve_actor_labels(session, context, user_ids)
    targets: list[dict[str, Any]] = []
    for kind, model in (("agent", AgentConfig), ("team", TeamConfig), ("workflow", WorkflowConfig)):
        for config_id, name in (
            await session.execute(
                select(model.id, model.name)
                .where(model.tenant_id == context.tenant_id)
                .order_by(model.name)
            )
        ).all():
            targets.append({"type": kind, "id": str(config_id), "name": name})
    wings = [
        {"id": str(wing_id), "name": name}
        for wing_id, name in (
            await session.execute(
                select(Wing.id, Wing.name)
                .where(Wing.tenant_id == context.tenant_id)
                .order_by(Wing.name)
            )
        ).all()
    ]
    return {
        "users": sorted(
            ({"id": user, "label": label_for(labels, user)} for user in user_ids),
            key=lambda item: item["label"].lower(),
        ),
        "targets": targets,
        "wings": wings,
        "channels": list(CHANNELS),
    }


@router.get("/{activity_id}", response_model=ActivityDetailOut)
async def get_activity(
    activity_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> ActivityDetailOut:
    row = await _get_row(session, context, activity_id)
    return await build_activity_detail(session, context, row)


async def build_activity_detail(
    session: AsyncSession, context: TenantContext, row: ConversationSession
) -> ActivityDetailOut:
    """The full activity view. Callers must have checked access to ``row``."""
    traces = list(
        (
            await session.scalars(
                select(TraceRecord)
                .where(
                    TraceRecord.tenant_id == context.tenant_id,
                    TraceRecord.session_id == row.id,
                )
                .order_by(TraceRecord.started_at.desc())
                .limit(MAX_RUNS)
            )
        ).all()
    )
    traces.reverse()
    spans_by_trace: dict[uuid.UUID, list[TraceSpan]] = {trace.id: [] for trace in traces}
    if traces:
        for span in (
            await session.scalars(
                select(TraceSpan)
                .where(
                    TraceSpan.tenant_id == context.tenant_id,
                    TraceSpan.trace_id.in_(list(spans_by_trace)),
                )
                .order_by(TraceSpan.sequence, TraceSpan.started_at)
            )
        ).all():
            spans_by_trace[span.trace_id].append(span)
    models = await _models_by_version(session, context, traces)
    runs: list[ActivityRunOut] = []
    for trace in traces:
        spans = spans_by_trace[trace.id]
        root = next((span for span in spans if span.parent_span_id is None), None)
        output = trace.output if isinstance(trace.output, dict) else {}
        runs.append(
            ActivityRunOut(
                id=trace.id,
                run_id=trace.run_id,
                name=trace.name,
                status=trace.status,
                message=_clip((trace.input or {}).get("message"), MAX_TEXT) or "",
                reply=_reply(trace, root),
                error=_clip(output.get("error"), 2000),
                started_at=trace.started_at,
                ended_at=trace.ended_at,
                duration_ms=trace.duration_ms,
                model_id=models.get(trace.version_id),
                tokens=TokenUsageOut(**token_counts(output.get("metrics"))),
                steps=[_step(span) for span in spans if span is not root],
            )
        )
    feedback_rows = list(
        (
            await session.scalars(
                select(ActivityFeedback)
                .where(
                    ActivityFeedback.tenant_id == context.tenant_id,
                    ActivityFeedback.session_id == row.id,
                )
                .order_by(ActivityFeedback.created_at.desc())
            )
        ).all()
    )
    pending = int(
        await session.scalar(
            select(func.count())
            .select_from(ApprovalBinding)
            .where(
                ApprovalBinding.tenant_id == context.tenant_id,
                ApprovalBinding.session_id == row.id,
                ApprovalBinding.status == ApprovalStatus.pending,
            )
        )
        or 0
    )
    labels = await resolve_actor_labels(
        session, context, [row.user_id, *(item.user_id for item in feedback_rows)]
    )
    names = await _target_names(session, context, [row])
    return ActivityDetailOut(
        **_item(row, labels, names),
        tokens=TokenUsageOut(**{key: getattr(row, key) or 0 for key in TokenUsageOut.model_fields}),
        runs=runs,
        runs_shown=len(runs),
        feedback=[
            FeedbackOut(
                id=item.id,
                trace_id=item.trace_id,
                user_id=item.user_id,
                user_label=label_for(labels, item.user_id),
                rating=item.rating,
                comment=item.comment,
                created_at=item.created_at,
            )
            for item in feedback_rows
        ],
        pending_approvals=pending,
    )


@router.get("/{activity_id}/logs")
async def activity_logs(
    activity_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> dict[str, str]:
    """The run log as plain text: one line per recorded event."""
    row = await _get_row(session, context, activity_id)
    rows = (
        await session.execute(
            select(TraceRecord, TraceSpan)
            .join(
                TraceSpan,
                and_(
                    TraceSpan.tenant_id == TraceRecord.tenant_id,
                    TraceSpan.trace_id == TraceRecord.id,
                ),
            )
            .where(TraceRecord.tenant_id == context.tenant_id, TraceRecord.session_id == row.id)
            .order_by(TraceRecord.started_at, TraceSpan.sequence, TraceSpan.started_at)
            .limit(5_000)
        )
    ).all()
    lines: list[str] = []
    for trace, span in rows:
        step = _step(span)
        detail = step.tool_name or ""
        if step.error:
            detail = f"{detail} error={step.error}".strip()
        stamp = span.started_at.isoformat(timespec="milliseconds")
        lines.append(
            f"{stamp} [{trace.run_id or trace.id}] {span.kind:<6} {span.name} "
            f"{span.status}{' ' + detail if detail else ''}"
        )
    return {"text": "\n".join(lines) or "No log lines recorded for this activity."}


@router.get("/{activity_id}/export")
async def export_activity(
    activity_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    """The activity as JSON (activity_id, messages, total_count, artifacts)."""
    detail = await get_activity(activity_id, context, session)
    messages: list[dict[str, Any]] = []
    for run in detail.runs:
        messages.append(
            {"role": "user", "content": run.message, "created_at": run.started_at.isoformat()}
        )
        messages.append(
            {
                "role": "assistant",
                "content": run.reply,
                "status": run.status,
                "error": run.error,
                "run_id": run.run_id,
                "model_id": run.model_id,
                "tokens": run.tokens.model_dump(),
                "duration_ms": run.duration_ms,
                "created_at": (run.ended_at or run.started_at).isoformat(),
                "tools": [
                    step.model_dump(mode="json")
                    for step in run.steps
                    if step.tool_name or step.kind == "tool"
                ],
            }
        )
    return {
        "activity_id": str(detail.id),
        "messages": messages,
        "total_count": len(messages),
        "artifacts": [],
    }


@router.patch("/{activity_id}", response_model=ActivityItemOut)
async def rename_activity(
    activity_id: uuid.UUID, body: ActivityRenameIn, context: AdminContext, session: TenantSession
) -> ActivityItemOut:
    row = await _get_row(session, context, activity_id)
    row.title = body.name
    session.add(
        AuditEvent(
            id=new_id(),
            tenant_id=context.tenant_id,
            actor_id=context.user_id,
            action="activity.rename",
            resource_type="conversation_session",
            resource_id=str(row.id),
            details={},
        )
    )
    await session.flush()
    labels = await resolve_actor_labels(session, context, [row.user_id])
    names = await _target_names(session, context, [row])
    return ActivityItemOut(**_item(row, labels, names))


@router.post("/{activity_id}/stop", response_model=StopOut)
async def stop_activity(
    activity_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> StopOut:
    """Cancel the activity's running run."""
    from agno.run.cancel import acancel_run

    row = await _get_row(session, context, activity_id)
    trace = await session.scalar(
        select(TraceRecord)
        .where(
            TraceRecord.tenant_id == context.tenant_id,
            TraceRecord.session_id == row.id,
            TraceRecord.status == "running",
        )
        .order_by(TraceRecord.started_at.desc())
        .limit(1)
    )
    if trace is None:
        raise HTTPException(status_code=409, detail="Nothing is running in this activity")
    if not trace.run_id:
        raise HTTPException(
            status_code=409, detail="The run has not started yet. Try again in a moment."
        )
    try:
        was_running = bool(await acancel_run(trace.run_id))
    except Exception as exc:  # report it; don't leak internals
        logger.exception("activity_stop_failed", activity_id=str(row.id))
        raise HTTPException(status_code=502, detail="The run could not be stopped") from exc
    # Not registered with the cancellation manager: no worker is running it, so
    # the trace is stale. Close it as stopped either way.
    await TraceRepository(session, context).record_event(
        trace.id, {"event": "RunCancelled", "run_id": trace.run_id}
    )
    session.add(
        AuditEvent(
            id=new_id(),
            tenant_id=context.tenant_id,
            actor_id=context.user_id,
            action="activity.stop",
            resource_type="conversation_session",
            resource_id=str(row.id),
            details={"run_id": trace.run_id, "was_running": was_running},
        )
    )
    await session.flush()
    return StopOut(stopped=True, was_running=was_running)
