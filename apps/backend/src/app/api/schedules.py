"""Schedules API.

``/api/admin/schedules``: admins manage org schedules, and can pause or delete
anyone's personal schedule (but not edit or run it: it runs as its owner).

``/api/me/schedules``: any workspace member schedules the teams and flows they
can run, for themselves. Every route there is scoped to the caller's own
schedules; anyone else's id is a 404.
"""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_runtime.run_access import require_run_access
from app.auth.dependencies import require_roles
from app.db.models import (
    MEMBER_ROLES,
    AuditEvent,
    Membership,
    Role,
    Schedule,
    ScheduleRun,
    TeamConfig,
    Wing,
    WingMember,
    WorkflowConfig,
)
from app.db.session import tenant_session
from app.scheduler.audience import eligible_members, member_label
from app.scheduler.service import (
    ScheduleError,
    ScheduleRepository,
    SchedulerService,
    request_dispatch,
    schedule_timing,
)
from app.scheduler.timing import describe, prepare_timing, upcoming
from app.tenancy.context import TenantContext

router = APIRouter(prefix="/api/admin/schedules", tags=["admin-schedules"])
me_router = APIRouter(prefix="/api/me/schedules", tags=["user-schedules"])
AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]
MemberContext = Annotated[TenantContext, Depends(require_roles(*MEMBER_ROLES))]
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]

NOT_FOUND = "Schedule not found"
# Any: mypy can't see the shared columns through a union of the two model classes.
TARGET_MODELS: tuple[tuple[str, Any], ...] = (
    ("team", TeamConfig),
    ("workflow", WorkflowConfig),
)
NAME_TAKEN = "A schedule with this name already exists"
ALREADY_RUNNING = "This schedule already has a run waiting or in progress"


class TimingIn(BaseModel):
    kind: Literal["minutes", "hours", "daily", "weekly", "monthly", "once", "cron"]
    every: int | None = None
    time: str | None = None
    days: list[int] | None = None
    day: int | None = None
    run_at: str | None = None
    cron: str | None = None


class ScheduleIn(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    wing_id: uuid.UUID | None = None
    target_type: Literal["team", "workflow"]
    target_id: uuid.UUID
    audience: Literal["self", "users", "org"] = "self"
    audience_user_ids: list[str] = Field(default_factory=list, max_length=500)
    timing: TimingIn
    timezone: str = Field(default="UTC", min_length=1, max_length=100)
    message: str = Field(min_length=1, max_length=20_000)
    input_payload: dict[str, Any] = Field(default_factory=dict)
    enabled: bool = True


class ScheduleUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    # Send wing_id: null to take a schedule out of its wing.
    wing_id: uuid.UUID | None = None
    target_type: Literal["team", "workflow"] | None = None
    target_id: uuid.UUID | None = None
    audience: Literal["self", "users", "org"] | None = None
    audience_user_ids: list[str] | None = Field(default=None, max_length=500)
    timing: TimingIn | None = None
    timezone: str | None = Field(default=None, min_length=1, max_length=100)
    message: str | None = Field(default=None, min_length=1, max_length=20_000)
    input_payload: dict[str, Any] | None = None
    enabled: bool | None = None


class PersonalScheduleIn(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    target_type: Literal["team", "workflow"]
    target_id: uuid.UUID
    timing: TimingIn
    timezone: str = Field(default="UTC", min_length=1, max_length=100)
    message: str = Field(min_length=1, max_length=20_000)
    enabled: bool = True


class PersonalScheduleUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    target_type: Literal["team", "workflow"] | None = None
    target_id: uuid.UUID | None = None
    timing: TimingIn | None = None
    timezone: str | None = Field(default=None, min_length=1, max_length=100)
    message: str | None = Field(default=None, min_length=1, max_length=20_000)
    enabled: bool | None = None


class StateIn(BaseModel):
    enabled: bool


class PreviewIn(BaseModel):
    timing: TimingIn
    timezone: str = Field(default="UTC", min_length=1, max_length=100)


# --------------------------------------------------------------- serializing


async def _names(
    session: AsyncSession, context: TenantContext, schedules: Sequence[Schedule]
) -> dict[str, dict[Any, str]]:
    """Target, wing and owner names for a page of schedules, in three queries."""
    team_ids = {s.team_config_id for s in schedules if s.team_config_id}
    flow_ids = {s.workflow_config_id for s in schedules if s.workflow_config_id}
    wing_ids = {s.wing_id for s in schedules if s.wing_id}
    owners = {s.owner_user_id for s in schedules if s.owner_user_id}
    names: dict[str, dict[Any, str]] = {"target": {}, "wing": {}, "owner": {}}
    models: tuple[tuple[type[TeamConfig] | type[WorkflowConfig], set[uuid.UUID]], ...] = (
        (TeamConfig, team_ids),
        (WorkflowConfig, flow_ids),
    )
    for model, ids in models:
        if ids:
            rows = await session.execute(
                select(model.id, model.name).where(
                    model.tenant_id == context.tenant_id, model.id.in_(ids)
                )
            )
            names["target"].update(dict(rows.tuples().all()))
    if wing_ids:
        rows = await session.execute(
            select(Wing.id, Wing.name).where(
                Wing.tenant_id == context.tenant_id, Wing.id.in_(wing_ids)
            )
        )
        names["wing"].update(dict(rows.tuples().all()))
    if owners:
        members = await session.scalars(
            select(Membership).where(
                Membership.tenant_id == context.tenant_id, Membership.user_id.in_(owners)
            )
        )
        names["owner"].update({m.user_id: member_label(m) for m in members})
    return names


def _schedule_out(schedule: Schedule, names: dict[str, dict[Any, str]]) -> dict[str, Any]:
    try:
        timing = schedule_timing(schedule)
        timing_out: dict[str, Any] = timing.as_dict()
        label = describe(timing)
    except ValueError:
        timing_out, label = {}, "Invalid timing"
    audience_label = {
        "self": "Runs as the schedule" if schedule.scope == "org" else "Owner",
        "users": f"{len(schedule.audience_user_ids or [])} selected user"
        + ("" if len(schedule.audience_user_ids or []) == 1 else "s"),
        "org": "Everyone who holds the task",
    }.get(schedule.audience, schedule.audience)
    return {
        "id": schedule.id,
        "name": schedule.name,
        "scope": schedule.scope,
        "owner": (
            {
                "user_id": schedule.owner_user_id,
                "name": names["owner"].get(schedule.owner_user_id, "Former member"),
            }
            if schedule.owner_user_id
            else None
        ),
        "wing": (
            {"id": schedule.wing_id, "name": names["wing"].get(schedule.wing_id, "")}
            if schedule.wing_id
            else None
        ),
        "target": {
            "type": schedule.target_type,
            "id": schedule.target_id,
            "name": names["target"].get(schedule.target_id, "Deleted"),
        },
        "audience": schedule.audience,
        "audience_user_ids": list(schedule.audience_user_ids or []),
        "audience_label": audience_label,
        "timing": timing_out,
        "timing_label": label,
        "timezone": schedule.timezone,
        "message": schedule.message,
        "input_payload": schedule.input_payload or {},
        "enabled": schedule.enabled,
        "next_run_at": schedule.next_run_at,
        "last_run_at": schedule.last_run_at,
        "last_status": schedule.last_status,
        "last_error": schedule.last_error,
        "created_by": schedule.created_by,
        "created_at": schedule.created_at,
        "updated_at": schedule.updated_at,
    }


async def _one(session: AsyncSession, context: TenantContext, schedule: Schedule) -> dict[str, Any]:
    # Writes leave server-set columns (updated_at) expired: load them before reading.
    await session.flush()
    await session.refresh(schedule)
    return _schedule_out(schedule, await _names(session, context, [schedule]))


def _reply(run: ScheduleRun) -> str | None:
    content = (run.output or {}).get("content")
    if isinstance(content, str) and content.strip():
        return content.strip()[:600]
    return None


async def _runs_out(
    session: AsyncSession, context: TenantContext, runs: Sequence[ScheduleRun]
) -> list[dict[str, Any]]:
    user_ids = {run.user_id for run in runs if run.user_id}
    labels: dict[str, str] = {}
    if user_ids:
        members = await session.scalars(
            select(Membership).where(
                Membership.tenant_id == context.tenant_id, Membership.user_id.in_(user_ids)
            )
        )
        labels = {m.user_id: member_label(m) for m in members}
    return [
        {
            "id": run.id,
            "trigger": run.trigger,
            "status": run.status,
            "user": (
                {"user_id": run.user_id, "name": labels.get(run.user_id, "Former member")}
                if run.user_id
                else None
            ),
            "activity_id": run.activity_id,
            "error": run.error,
            "reply": _reply(run),
            "scheduled_for": run.scheduled_for,
            "queued_at": run.queued_at,
            "started_at": run.started_at,
            "completed_at": run.completed_at,
        }
        for run in runs
    ]


def _audit(
    session: AsyncSession,
    context: TenantContext,
    action: str,
    schedule: Schedule,
    **details: Any,
) -> None:
    session.add(
        AuditEvent(
            id=uuid.uuid4(),
            tenant_id=context.tenant_id,
            actor_id=context.user_id,
            action=f"schedule.{action}",
            resource_type="schedule",
            resource_id=str(schedule.id),
            details={"name": schedule.name, "scope": schedule.scope, **details},
        )
    )


def _timing(value: TimingIn | None) -> dict[str, Any] | None:
    return value.model_dump(exclude_none=True) if value is not None else None


def _preview(body: PreviewIn) -> dict[str, Any]:
    try:
        timing = prepare_timing(body.timing.model_dump(exclude_none=True), body.timezone)
    except ValueError as exc:
        return {"valid": False, "error": str(exc), "label": None, "next_runs": []}
    return {
        "valid": True,
        "error": None,
        "label": describe(timing),
        "next_runs": upcoming(timing, body.timezone, after=datetime.now(UTC), count=5),
    }


async def _run_now(
    session: AsyncSession, context: TenantContext, schedule: Schedule
) -> list[dict[str, Any]]:
    busy = await session.scalar(
        select(ScheduleRun.id)
        .where(
            ScheduleRun.tenant_id == context.tenant_id,
            ScheduleRun.schedule_id == schedule.id,
            ScheduleRun.status.in_(("queued", "running")),
        )
        .limit(1)
    )
    if busy is not None:
        raise HTTPException(status_code=409, detail=ALREADY_RUNNING)
    runs = await SchedulerService(session, context).enqueue(schedule, trigger="manual")
    if not runs:
        raise HTTPException(status_code=400, detail="Nobody in the audience can run this task")
    _audit(session, context, "run", schedule, runs=len(runs))
    await session.flush()
    # The worker in this process (if it leads) starts them now; otherwise at its next poll.
    request_dispatch()
    return await _runs_out(session, context, runs)


# --------------------------------------------------------------- admin


async def _admin_get(
    session: AsyncSession, context: TenantContext, schedule_id: uuid.UUID
) -> Schedule:
    schedule = await ScheduleRepository(session, context).get(schedule_id)
    if schedule is None:
        raise HTTPException(status_code=404, detail=NOT_FOUND)
    return schedule


def _org_only(schedule: Schedule) -> None:
    if schedule.scope != "org":
        raise HTTPException(
            status_code=403, detail="A personal schedule can only be paused or deleted"
        )


@router.get("")
async def list_schedules(
    context: AdminContext,
    session: TenantSession,
    scope: Literal["org", "user"] = "org",
) -> list[dict[str, Any]]:
    schedules = await ScheduleRepository(session, context).find(scope=scope)
    names = await _names(session, context, schedules)
    return [_schedule_out(schedule, names) for schedule in schedules]


@router.get("/targets/catalog")
async def schedule_catalog(context: AdminContext, session: TenantSession) -> dict[str, Any]:
    """Published teams and flows, and the wings that hold them."""
    targets: list[dict[str, Any]] = []
    for target_type, model in TARGET_MODELS:
        rows = await session.scalars(
            select(model)
            .where(model.tenant_id == context.tenant_id, model.published_version_id.is_not(None))
            .order_by(model.name)
        )
        targets.extend(
            {"target_type": target_type, "target_id": row.id, "name": row.name, "wing_ids": []}
            for row in rows
        )
    wings = (
        await session.scalars(
            select(Wing).where(Wing.tenant_id == context.tenant_id).order_by(Wing.name)
        )
    ).all()
    members = (
        await session.scalars(
            select(WingMember).where(
                WingMember.tenant_id == context.tenant_id, WingMember.target_type != "tool"
            )
        )
    ).all()
    by_target = {(t["target_type"], t["target_id"]): t for t in targets}
    for member in members:
        key = (
            ("team", member.team_config_id)
            if member.target_type == "team"
            else ("workflow", member.workflow_config_id)
        )
        if key in by_target:
            by_target[key]["wing_ids"].append(member.wing_id)
    return {
        "wings": [{"id": w.id, "name": w.name, "status": w.status.value} for w in wings],
        "targets": targets,
    }


@router.get("/eligible-users")
async def eligible_users(
    context: AdminContext,
    session: TenantSession,
    target_type: Literal["team", "workflow"],
    target_id: uuid.UUID,
    wing_id: uuid.UUID | None = None,
) -> list[dict[str, Any]]:
    """Users who hold the task (in the wing, if one is given): the ones a schedule can run for."""
    members = await eligible_members(session, context, target_type, target_id, wing_id=wing_id)
    return [
        {"user_id": m.user_id, "name": member_label(m), "email": m.email} for m in members
    ]


@router.post("/preview")
async def preview_timing(body: PreviewIn, context: AdminContext) -> dict[str, Any]:
    return _preview(body)


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_schedule(
    body: ScheduleIn, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    values = body.model_dump(mode="python")
    values["timing"] = _timing(body.timing)
    try:
        async with session.begin_nested():
            schedule = await ScheduleRepository(session, context).create(values)
    except ScheduleError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except IntegrityError as exc:
        raise HTTPException(status_code=409, detail=NAME_TAKEN) from exc
    _audit(session, context, "create", schedule)
    return await _one(session, context, schedule)


@router.get("/{schedule_id}")
async def get_schedule(
    schedule_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    return await _one(session, context, await _admin_get(session, context, schedule_id))


@router.patch("/{schedule_id}")
async def update_schedule(
    schedule_id: uuid.UUID, body: ScheduleUpdate, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    schedule = await _admin_get(session, context, schedule_id)
    _org_only(schedule)
    values = body.model_dump(exclude_unset=True, mode="python")
    if body.timing is not None:
        values["timing"] = _timing(body.timing)
    try:
        async with session.begin_nested():
            await ScheduleRepository(session, context).update(schedule, values)
    except ScheduleError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except IntegrityError as exc:
        raise HTTPException(status_code=409, detail=NAME_TAKEN) from exc
    _audit(session, context, "update", schedule, fields=sorted(values))
    return await _one(session, context, schedule)


@router.delete("/{schedule_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_schedule(
    schedule_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> Response:
    schedule = await _admin_get(session, context, schedule_id)
    _audit(session, context, "delete", schedule, owner=schedule.owner_user_id or None)
    await ScheduleRepository(session, context).delete(schedule)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{schedule_id}/state")
async def set_schedule_state(
    schedule_id: uuid.UUID, body: StateIn, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    schedule = await _admin_get(session, context, schedule_id)
    try:
        await ScheduleRepository(session, context).set_enabled(schedule, body.enabled)
    except ScheduleError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    _audit(session, context, "resume" if body.enabled else "pause", schedule)
    return await _one(session, context, schedule)


@router.post("/{schedule_id}/run", status_code=status.HTTP_202_ACCEPTED)
async def run_schedule_now(
    schedule_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> list[dict[str, Any]]:
    schedule = await _admin_get(session, context, schedule_id)
    _org_only(schedule)
    return await _run_now(session, context, schedule)


@router.get("/{schedule_id}/runs")
async def list_schedule_runs(
    schedule_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
) -> list[dict[str, Any]]:
    schedule = await _admin_get(session, context, schedule_id)
    runs = await ScheduleRepository(session, context).runs(schedule.id, limit=limit)
    return await _runs_out(session, context, runs)


# --------------------------------------------------------------- personal


async def _mine(
    session: AsyncSession, context: TenantContext, schedule_id: uuid.UUID
) -> Schedule:
    schedule = await ScheduleRepository(session, context).get(
        schedule_id, owner=context.user_id
    )
    if schedule is None:
        raise HTTPException(status_code=404, detail=NOT_FOUND)
    return schedule


async def _check_can_run(
    session: AsyncSession, context: TenantContext, target_type: str, target_id: uuid.UUID
) -> None:
    try:
        await require_run_access(session, context, target_type, target_id)  # type: ignore[arg-type]
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail="You can't run this task") from exc


@me_router.get("")
async def list_my_schedules(context: MemberContext, session: TenantSession) -> list[dict[str, Any]]:
    schedules = await ScheduleRepository(session, context).find(
        scope="user", owner=context.user_id
    )
    names = await _names(session, context, schedules)
    return [_schedule_out(schedule, names) for schedule in schedules]


@me_router.get("/targets")
async def my_schedule_targets(
    context: MemberContext, session: TenantSession
) -> list[dict[str, Any]]:
    """Published teams and flows the caller may run."""
    targets: list[dict[str, Any]] = []
    for target_type, model in TARGET_MODELS:
        rows = await session.scalars(
            select(model)
            .where(model.tenant_id == context.tenant_id, model.published_version_id.is_not(None))
            .order_by(model.name)
        )
        for row in rows:
            try:
                await require_run_access(session, context, target_type, row.id)  # type: ignore[arg-type]
            except PermissionError:
                continue
            targets.append({"target_type": target_type, "target_id": row.id, "name": row.name})
    return targets


@me_router.post("/preview")
async def my_preview_timing(body: PreviewIn, context: MemberContext) -> dict[str, Any]:
    return _preview(body)


@me_router.post("", status_code=status.HTTP_201_CREATED)
async def create_my_schedule(
    body: PersonalScheduleIn, context: MemberContext, session: TenantSession
) -> dict[str, Any]:
    await _check_can_run(session, context, body.target_type, body.target_id)
    values = body.model_dump(mode="python")
    values["timing"] = _timing(body.timing)
    try:
        async with session.begin_nested():
            schedule = await ScheduleRepository(session, context).create(
                values, scope="user", owner=context.user_id
            )
    except ScheduleError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except IntegrityError as exc:
        raise HTTPException(status_code=409, detail=NAME_TAKEN) from exc
    _audit(session, context, "create", schedule)
    return await _one(session, context, schedule)


@me_router.patch("/{schedule_id}")
async def update_my_schedule(
    schedule_id: uuid.UUID,
    body: PersonalScheduleUpdate,
    context: MemberContext,
    session: TenantSession,
) -> dict[str, Any]:
    schedule = await _mine(session, context, schedule_id)
    values = body.model_dump(exclude_unset=True, mode="python")
    if body.timing is not None:
        values["timing"] = _timing(body.timing)
    if body.target_id is not None:
        await _check_can_run(
            session, context, body.target_type or schedule.target_type, body.target_id
        )
    try:
        async with session.begin_nested():
            await ScheduleRepository(session, context).update(schedule, values)
    except ScheduleError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except IntegrityError as exc:
        raise HTTPException(status_code=409, detail=NAME_TAKEN) from exc
    _audit(session, context, "update", schedule, fields=sorted(values))
    return await _one(session, context, schedule)


@me_router.delete("/{schedule_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_my_schedule(
    schedule_id: uuid.UUID, context: MemberContext, session: TenantSession
) -> Response:
    schedule = await _mine(session, context, schedule_id)
    _audit(session, context, "delete", schedule)
    await ScheduleRepository(session, context).delete(schedule)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@me_router.post("/{schedule_id}/state")
async def set_my_schedule_state(
    schedule_id: uuid.UUID, body: StateIn, context: MemberContext, session: TenantSession
) -> dict[str, Any]:
    schedule = await _mine(session, context, schedule_id)
    try:
        await ScheduleRepository(session, context).set_enabled(schedule, body.enabled)
    except ScheduleError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    _audit(session, context, "resume" if body.enabled else "pause", schedule)
    return await _one(session, context, schedule)


@me_router.post("/{schedule_id}/run", status_code=status.HTTP_202_ACCEPTED)
async def run_my_schedule_now(
    schedule_id: uuid.UUID, context: MemberContext, session: TenantSession
) -> list[dict[str, Any]]:
    schedule = await _mine(session, context, schedule_id)
    await _check_can_run(session, context, schedule.target_type, schedule.target_id)
    return await _run_now(session, context, schedule)


@me_router.get("/{schedule_id}/runs")
async def list_my_schedule_runs(
    schedule_id: uuid.UUID,
    context: MemberContext,
    session: TenantSession,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
) -> list[dict[str, Any]]:
    schedule = await _mine(session, context, schedule_id)
    runs = await ScheduleRepository(session, context).runs(schedule.id, limit=limit)
    return await _runs_out(session, context, runs)
