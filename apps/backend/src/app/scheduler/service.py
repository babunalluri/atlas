"""Schedules: storing them, fanning them out into runs, and running them.

How a schedule fires:

1. The worker's tick claims a due schedule and moves ``next_run_at`` on (a
   compare-and-set, so two workers never fire it twice). Occurrences missed
   while Atlas was down are skipped: the schedule fires once and carries on.
2. The firing becomes one queued ``ScheduleRun`` per person in the audience.
3. The worker starts queued runs up to ``SCHEDULER_MAX_CONCURRENCY`` at a
   time, each in its own transaction, so a slow run never holds up the clock.
4. Each run checks again, as the person it is for, that they may still run
   the task. If not, the run is ``skipped`` with the reason.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import uuid
from collections.abc import Awaitable, Callable, Sequence
from datetime import UTC, datetime, timedelta
from typing import Any, cast

from fastapi import HTTPException
from sqlalchemy import func, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_runtime.factory import (
    AgentFactoryService,
    TeamFactoryService,
    TeamRuntimeRequest,
    WorkflowFactoryService,
    WorkflowRuntimeRequest,
)
from app.core.logging import get_logger
from app.core.settings import get_settings
from app.db.models import (
    Role,
    Schedule,
    ScheduleRun,
    TeamConfig,
    Tenant,
    Wing,
    WingMember,
    WingStatus,
    WorkflowConfig,
)
from app.db.session import SessionFactory
from app.scheduler.audience import TargetKind, eligible_members
from app.scheduler.timing import Timing, next_fire, parse_timing, prepare_timing
from app.tenancy.context import TenantContext

logger = get_logger(__name__)

SCHEDULER_USER = "atlas-scheduler"
MAX_PERSONAL_SCHEDULES = 20
MAX_SELECTED_USERS = 200
# Personal schedules may not loop faster than this.
PERSONAL_MIN_INTERVAL = timedelta(minutes=15)
# A schedule that runs once per person may not loop faster than this.
FANOUT_MIN_INTERVAL = timedelta(hours=1)
RUN_FAILED = "The run failed. Open its activity for details."

TargetRunner = Callable[
    [Schedule, ScheduleRun, TenantContext, uuid.UUID], Awaitable[dict[str, Any]]
]


class ScheduleError(ValueError):
    """A problem with what was asked for; the message is safe to show."""


class _Skip(Exception):  # noqa: N818 - a control-flow signal, not an error
    """The run may not start; the message says why and is shown as-is."""


def scheduler_context(tenant_id: uuid.UUID, auth_org_id: str) -> TenantContext:
    """The principal an org schedule's own runs act as."""
    return TenantContext(
        tenant_id=tenant_id,
        user_id=SCHEDULER_USER,
        role=Role.tenant_admin,
        auth_org_id=auth_org_id,
        principal_type="scheduler",
    )


def schedule_timing(schedule: Schedule) -> Timing:
    return parse_timing(schedule.timing, cron_expression=schedule.cron_expression)


class ScheduleRepository:
    def __init__(self, session: AsyncSession, context: TenantContext) -> None:
        session_tenant = session.info.get("tenant_id")
        if session_tenant is not None and session_tenant != context.tenant_id:
            raise RuntimeError("Database session tenant does not match request tenant")
        self.session = session
        self.context = context

    # ------------------------------------------------------------- reading

    async def find(
        self, *, scope: str | None = None, owner: str | None = None
    ) -> Sequence[Schedule]:
        query = select(Schedule).where(Schedule.tenant_id == self.context.tenant_id)
        if scope is not None:
            query = query.where(Schedule.scope == scope)
        if owner is not None:
            query = query.where(Schedule.owner_user_id == owner)
        rows = await self.session.scalars(query.order_by(Schedule.updated_at.desc()))
        return rows.all()

    async def get(self, schedule_id: uuid.UUID, *, owner: str | None = None) -> Schedule | None:
        query = select(Schedule).where(
            Schedule.id == schedule_id, Schedule.tenant_id == self.context.tenant_id
        )
        if owner is not None:
            query = query.where(Schedule.scope == "user", Schedule.owner_user_id == owner)
        return await self.session.scalar(query)

    async def runs(self, schedule_id: uuid.UUID, *, limit: int = 20) -> Sequence[ScheduleRun]:
        rows = await self.session.scalars(
            select(ScheduleRun)
            .where(
                ScheduleRun.tenant_id == self.context.tenant_id,
                ScheduleRun.schedule_id == schedule_id,
            )
            .order_by(ScheduleRun.queued_at.desc(), ScheduleRun.id)
            .limit(limit)
        )
        return rows.all()

    async def get_run(self, run_id: uuid.UUID) -> ScheduleRun | None:
        return await self.session.scalar(
            select(ScheduleRun).where(
                ScheduleRun.tenant_id == self.context.tenant_id, ScheduleRun.id == run_id
            )
        )

    async def count_personal(self, owner: str) -> int:
        return int(
            await self.session.scalar(
                select(func.count(Schedule.id)).where(
                    Schedule.tenant_id == self.context.tenant_id,
                    Schedule.scope == "user",
                    Schedule.owner_user_id == owner,
                )
            )
            or 0
        )

    # ------------------------------------------------------------- writing

    async def create(
        self, values: dict[str, Any], *, scope: str = "org", owner: str = ""
    ) -> Schedule:
        """Create a schedule. ``values`` as the API sends them (see ScheduleIn)."""
        if scope == "user" and await self.count_personal(owner) >= MAX_PERSONAL_SCHEDULES:
            raise ScheduleError(f"You can have up to {MAX_PERSONAL_SCHEDULES} schedules")
        schedule = Schedule(
            id=uuid.uuid4(),
            tenant_id=self.context.tenant_id,
            scope=scope,
            owner_user_id=owner,
            created_by=self.context.user_id,
            name=values["name"],
            message=values["message"],
            input_payload=values.get("input_payload") or {},
            timezone=values.get("timezone") or "UTC",
            enabled=bool(values.get("enabled", True)),
            audience="self",
            audience_user_ids=[],
            timing={},
        )
        await self._apply(schedule, values, new=True)
        self.session.add(schedule)
        await self.session.flush()
        return schedule

    async def update(self, schedule: Schedule, values: dict[str, Any]) -> Schedule:
        for key in ("name", "message", "input_payload", "enabled"):
            if key in values and values[key] is not None:
                setattr(schedule, key, values[key])
        await self._apply(schedule, values, new=False)
        await self.session.flush()
        return schedule

    async def set_enabled(self, schedule: Schedule, enabled: bool) -> Schedule:
        schedule.next_run_at = self._first_fire(schedule) if enabled else None
        schedule.enabled = enabled
        await self.session.flush()
        return schedule

    async def delete(self, schedule: Schedule) -> None:
        await self.session.delete(schedule)
        await self.session.flush()

    async def _apply(self, schedule: Schedule, values: dict[str, Any], *, new: bool) -> None:
        """Validate the target, wing, audience and timing, and set them."""
        target_type = values.get("target_type") or schedule.target_type
        target_id = values.get("target_id") or (None if new else schedule.target_id)
        if target_type not in {"team", "workflow"} or target_id is None:
            raise ScheduleError("Pick a team or flow to run")
        wing_id = values["wing_id"] if "wing_id" in values else schedule.wing_id
        await self._set_target(schedule, target_type, target_id)
        await self._check_wing(wing_id, target_type, target_id)
        schedule.wing_id = wing_id

        audience = values.get("audience") or schedule.audience or "self"
        user_ids = (
            values["audience_user_ids"]
            if values.get("audience_user_ids") is not None
            else schedule.audience_user_ids
        )
        if schedule.scope == "user" and audience != "self":
            raise ScheduleError("A personal schedule runs only for its owner")
        if audience == "users":
            user_ids = sorted({str(user_id) for user_id in user_ids or [] if str(user_id)})
            if not user_ids:
                raise ScheduleError("Pick at least one user")
            if len(user_ids) > MAX_SELECTED_USERS:
                raise ScheduleError(f"Pick up to {MAX_SELECTED_USERS} users")
            allowed = {
                member.user_id
                for member in await eligible_members(
                    self.session,
                    self.context,
                    cast(TargetKind, target_type),
                    target_id,
                    wing_id=wing_id,
                )
            }
            if not set(user_ids) <= allowed:
                raise ScheduleError("Some of the selected users can't run this task")
        else:
            user_ids = []
        schedule.audience = audience
        schedule.audience_user_ids = user_ids

        timezone = values.get("timezone") or schedule.timezone
        timing_changed = new or "timing" in values or timezone != schedule.timezone
        if timing_changed:
            raw = values.get("timing")
            if raw is None:
                raw = schedule_timing(schedule).as_dict()
            try:
                timing = prepare_timing(raw, timezone)
            except ValueError as exc:
                raise ScheduleError(str(exc)) from exc
            schedule.timing = timing.as_dict()
            schedule.cron_expression = timing.cron
            schedule.timezone = timezone
        timing = schedule_timing(schedule)
        step = timing.interval()
        if schedule.scope == "user":
            if timing.kind == "cron":
                raise ScheduleError("Pick a frequency; cron is for admins")
            if step is not None and step < PERSONAL_MIN_INTERVAL:
                raise ScheduleError("A personal schedule can run at most every 15 minutes")
        if audience != "self" and step is not None and step < FANOUT_MIN_INTERVAL:
            raise ScheduleError("A schedule for several users can run at most once an hour")
        if timing_changed or "enabled" in values:
            schedule.next_run_at = self._first_fire(schedule) if schedule.enabled else None

    def _first_fire(self, schedule: Schedule) -> datetime:
        fire = next_fire(schedule_timing(schedule), schedule.timezone, after=datetime.now(UTC))
        if fire is None:
            raise ScheduleError("This one-time schedule has already run. Pick a new time.")
        return fire

    async def _set_target(
        self, schedule: Schedule, target_type: str, target_id: uuid.UUID
    ) -> None:
        model: type[TeamConfig] | type[WorkflowConfig] = (
            TeamConfig if target_type == "team" else WorkflowConfig
        )
        version_id = await self.session.scalar(
            select(model.published_version_id).where(
                model.tenant_id == self.context.tenant_id, model.id == target_id
            )
        )
        if version_id is None:
            raise ScheduleError("Pick a published team or flow")
        for column in (
            "agent_config_id",
            "agent_version_id",
            "team_config_id",
            "team_version_id",
            "workflow_config_id",
            "workflow_version_id",
        ):
            setattr(schedule, column, None)
        schedule.target_type = target_type
        setattr(schedule, f"{target_type}_config_id", target_id)
        setattr(schedule, f"{target_type}_version_id", version_id)

    async def _check_wing(
        self, wing_id: uuid.UUID | None, target_type: str, target_id: uuid.UUID
    ) -> None:
        if wing_id is None:
            return
        column = (
            WingMember.team_config_id if target_type == "team" else WingMember.workflow_config_id
        )
        found = await self.session.scalar(
            select(WingMember.id)
            .join(Wing, (Wing.id == WingMember.wing_id) & (Wing.tenant_id == WingMember.tenant_id))
            .where(
                Wing.tenant_id == self.context.tenant_id,
                Wing.id == wing_id,
                column == target_id,
            )
        )
        if found is None:
            raise ScheduleError("That team or flow isn't part of this wing")

    # ------------------------------------------------------------- the clock

    async def claim_due(self, now: datetime) -> list[tuple[Schedule, datetime]]:
        """Due schedules, each with the time it was due; their clocks move on."""
        due = await self.session.scalars(
            select(Schedule)
            .where(
                Schedule.tenant_id == self.context.tenant_id,
                Schedule.enabled.is_(True),
                Schedule.next_run_at <= now,
            )
            .order_by(Schedule.next_run_at)
            .limit(50)
        )
        claimed: list[tuple[Schedule, datetime]] = []
        for schedule in due.all():
            stored = schedule.next_run_at
            assert stored is not None
            # SQLite hands back naive datetimes; they are UTC.
            fired_at = stored if stored.tzinfo else stored.replace(tzinfo=UTC)
            try:
                timing = schedule_timing(schedule)
                # From now, not from the missed time: missed occurrences fire once.
                following = (
                    None
                    if timing.kind == "once"
                    else next_fire(timing, schedule.timezone, after=max(now, fired_at))
                )
            except ValueError as exc:
                logger.error(
                    "schedule_timing_invalid", schedule_id=str(schedule.id), error=str(exc)
                )
                following = None
            result: Any = await self.session.execute(
                update(Schedule)
                .where(
                    Schedule.id == schedule.id,
                    Schedule.tenant_id == self.context.tenant_id,
                    Schedule.enabled.is_(True),
                    Schedule.next_run_at == stored,
                )
                .values(
                    next_run_at=following,
                    # A one-time schedule is done once it fires.
                    enabled=following is not None,
                    last_status="queued",
                    last_error=None,
                )
                .execution_options(synchronize_session=False)
            )
            if result.rowcount:
                await self.session.refresh(schedule)
                claimed.append((schedule, fired_at))
        return claimed

    async def start_queued(self, *, limit: int) -> list[uuid.UUID]:
        """Mark up to ``limit`` queued runs as running, oldest first."""
        if limit <= 0:
            return []
        queued = await self.session.scalars(
            select(ScheduleRun.id)
            .where(
                ScheduleRun.tenant_id == self.context.tenant_id,
                ScheduleRun.status == "queued",
            )
            .order_by(ScheduleRun.queued_at, ScheduleRun.id)
            .limit(limit)
        )
        started: list[uuid.UUID] = []
        for run_id in queued.all():
            if await self.mark_running(run_id):
                started.append(run_id)
        return started

    async def mark_running(self, run_id: uuid.UUID) -> bool:
        result: Any = await self.session.execute(
            update(ScheduleRun)
            .where(
                ScheduleRun.tenant_id == self.context.tenant_id,
                ScheduleRun.id == run_id,
                ScheduleRun.status == "queued",
            )
            .values(status="running", started_at=datetime.now(UTC))
            .execution_options(synchronize_session=False)
        )
        return bool(result.rowcount)

    async def fail_running(
        self,
        *,
        started_before: datetime,
        error: str,
        run_ids: Sequence[uuid.UUID] | None = None,
    ) -> int:
        """End runs left ``running`` by a worker that stopped or crashed."""
        query = update(ScheduleRun).where(
            ScheduleRun.tenant_id == self.context.tenant_id,
            ScheduleRun.status == "running",
            ScheduleRun.started_at < started_before,
        )
        if run_ids is not None:
            query = query.where(ScheduleRun.id.in_(list(run_ids)))
        result: Any = await self.session.execute(
            query.values(
                status="error", error=error, completed_at=datetime.now(UTC)
            ).execution_options(synchronize_session=False)
        )
        return int(result.rowcount or 0)


class SchedulerService:
    def __init__(
        self,
        session: AsyncSession,
        context: TenantContext,
        *,
        runner: TargetRunner | None = None,
    ) -> None:
        self.session = session
        self.context = context
        self.repo = ScheduleRepository(session, context)
        self.runner = runner or self._run_target

    async def enqueue(
        self,
        schedule: Schedule,
        *,
        trigger: str,
        scheduled_for: datetime | None = None,
    ) -> list[ScheduleRun]:
        """Queue one run per person in the schedule's audience."""
        recipients: list[str | None]
        if schedule.audience == "self":
            recipients = [schedule.owner_user_id or None]
        elif schedule.audience == "users":
            recipients = list(schedule.audience_user_ids or [])
        else:
            members = await eligible_members(
                self.session,
                self.context,
                schedule.target_type,  # type: ignore[arg-type]
                schedule.target_id,
                wing_id=schedule.wing_id,
            )
            cap = get_settings().scheduler_max_audience
            if len(members) > cap:
                logger.warning(
                    "schedule_audience_capped",
                    schedule_id=str(schedule.id),
                    audience=len(members),
                    cap=cap,
                )
            recipients = [member.user_id for member in members[:cap]]
        now = datetime.now(UTC)
        runs = [
            ScheduleRun(
                id=uuid.uuid4(),
                tenant_id=self.context.tenant_id,
                schedule_id=schedule.id,
                trigger=trigger,
                status="queued",
                user_id=user_id,
                session_id=f"schedule-{schedule.id}-{uuid.uuid4()}",
                scheduled_for=scheduled_for or now,
                queued_at=now,
                output={},
            )
            for user_id in recipients
        ]
        if runs:
            schedule.last_status = "queued"
            schedule.last_error = None
        else:
            schedule.last_status = "skipped"
            schedule.last_error = "Nobody in the audience can run this task"
        self.session.add_all(runs)
        await self.session.flush()
        return runs

    async def run(self, schedule_id: uuid.UUID, *, trigger: str = "manual") -> ScheduleRun:
        """Queue and run a schedule here and now; returns its last run.

        The worker runs queued work itself. This is for callers that want the
        result in the same transaction (tests and tooling).
        """
        schedule = await self.repo.get(schedule_id)
        if schedule is None:
            raise LookupError("Schedule not found")
        runs = await self.enqueue(schedule, trigger=trigger)
        if not runs:
            raise ScheduleError("Nobody in the audience can run this task")
        for run in runs:
            await self.repo.mark_running(run.id)
            await self.session.refresh(run)
            await self.execute(run)
        return runs[-1]

    async def execute(self, run: ScheduleRun) -> ScheduleRun:
        """Run one started run and record how it ended."""
        schedule = await self.repo.get(run.schedule_id)
        if schedule is None:
            raise LookupError("Schedule not found")
        settings = get_settings()
        try:
            principal = await self._principal(schedule, run)
            version_id = await self._published_version(schedule)
            if schedule.wing_id is not None:
                status = await self.session.scalar(
                    select(Wing.status).where(
                        Wing.tenant_id == self.context.tenant_id, Wing.id == schedule.wing_id
                    )
                )
                if status != WingStatus.active:
                    raise _Skip("The wing is not active")
            result = await asyncio.wait_for(
                self.runner(schedule, run, principal, version_id),
                timeout=settings.scheduler_run_timeout_seconds,
            )
            run.output = result
            run.run_id = str(result["run_id"]) if result.get("run_id") else None
            failed = str(result.get("status") or "").lower().endswith("error")
            run.status = "error" if failed else "completed"
            run.error = RUN_FAILED if failed else None
        except _Skip as reason:
            run.status = "skipped"
            run.error = str(reason)
        except TimeoutError:
            run.status = "error"
            run.error = f"Stopped after {settings.scheduler_run_timeout_seconds} seconds"
            logger.error("scheduled_run_timeout", schedule_id=str(schedule.id), run=str(run.id))
        except HTTPException as exc:
            # Raised by the credit check before the run starts.
            run.status = "error"
            run.error = str(exc.detail)[:2000]
        except Exception as exc:
            run.status = "error"
            run.error = RUN_FAILED
            logger.exception("scheduled_run_failed", schedule_id=str(schedule.id), error=str(exc))
        run.completed_at = datetime.now(UTC)
        schedule.last_run_at = run.completed_at
        schedule.last_status = run.status
        schedule.last_error = run.error
        await self.session.flush()
        await self._notify(schedule, run)
        return run

    async def _notify(self, schedule: Schedule, run: ScheduleRun) -> None:
        """Tell the run's person how it went; with no person, tell the creator of a failure."""
        from app.notifications.service import notify

        if run.user_id is not None:
            if run.status == "skipped" and schedule.scope != "user":
                return  # they lost access to an org schedule: nothing for them to act on
            recipient = run.user_id
        elif run.status != "completed":
            recipient = schedule.created_by
        else:
            return
        if run.status == "completed":
            title = f"{schedule.name} finished"
            body = "Your scheduled task ran. Open it to see the result."
        elif run.status == "skipped":
            title, body = f"{schedule.name} was skipped", run.error or "The schedule couldn't run."
        else:
            title, body = f"{schedule.name} failed", run.error or RUN_FAILED
        link = None
        if run.user_id is None:
            link = f"/admin/schedules?schedule={schedule.id}"
        await notify(
            self.session,
            self.context,
            [recipient],
            type="schedule" if run.status == "completed" else "alert",
            title=title,
            body=body,
            activity_id=run.activity_id if run.user_id is not None else None,
            link=link,
        )

    async def _principal(self, schedule: Schedule, run: ScheduleRun) -> TenantContext:
        """Who the run acts as, checked now rather than when it was queued."""
        from app.agent_runtime.run_access import require_run_access
        from app.db.repositories import MembershipRepository

        if run.user_id is None:
            return scheduler_context(self.context.tenant_id, self.context.auth_org_id)
        member = await MembershipRepository(self.session, self.context).get_by_user_id(
            run.user_id
        )
        if member is None or not member.is_active:
            raise _Skip("The user is no longer active in this workspace")
        principal = TenantContext(
            tenant_id=self.context.tenant_id,
            user_id=run.user_id,
            role=member.role,
            auth_org_id=self.context.auth_org_id,
            principal_type="scheduler",
        )
        try:
            await require_run_access(
                self.session,
                principal,
                schedule.target_type,  # type: ignore[arg-type]
                schedule.target_id,
            )
        except PermissionError as exc:
            raise _Skip("The user can no longer run this task") from exc
        return principal

    async def _published_version(self, schedule: Schedule) -> uuid.UUID:
        """Runs follow the task's current published version."""
        model: type[TeamConfig] | type[WorkflowConfig] = (
            TeamConfig if schedule.target_type == "team" else WorkflowConfig
        )
        version_id = await self.session.scalar(
            select(model.published_version_id).where(
                model.tenant_id == self.context.tenant_id, model.id == schedule.target_id
            )
        )
        if version_id is None:
            raise _Skip("The task is no longer published")
        setattr(schedule, f"{schedule.target_type}_version_id", version_id)
        return version_id

    async def _run_target(
        self,
        schedule: Schedule,
        run: ScheduleRun,
        principal: TenantContext,
        version_id: uuid.UUID,
    ) -> dict[str, Any]:
        from app.billing.enforcement import record_output_billing, require_credits_for_run

        await require_credits_for_run(self.session, principal, scheduler=True)
        factory = AgentFactoryService(self.session, principal)
        message = schedule.message
        if schedule.input_payload:
            message = (
                f"{message}\n\nStructured input:\n"
                f"{json.dumps(schedule.input_payload, sort_keys=True)}"
            )
        if schedule.target_type == "team":
            target: Any = await TeamFactoryService(factory).create(
                TeamRuntimeRequest(version_id=version_id, session_id=run.session_id, preview=False)
            )
        else:
            target = await WorkflowFactoryService(factory).create(
                WorkflowRuntimeRequest(
                    version_id=version_id, session_id=run.session_id, preview=False
                )
            )
        trace_id = await self._start_trace(schedule, run, principal, version_id, message)
        try:
            if hasattr(target, "arun"):
                output = await target.arun(message, stream=False)
            else:
                output = target.run(message, stream=False)
        except asyncio.CancelledError:
            await self._end_trace(
                principal, trace_id, {"event": "RunError", "error": "Scheduled run timed out"}
            )
            raise
        except Exception as exc:
            await self._end_trace(
                principal, trace_id, {"event": "RunError", "error": str(exc)[:2000]}
            )
            raise
        result: dict[str, Any] | None = None
        for method in ("to_dict", "model_dump"):
            if result is None and hasattr(output, method):
                value = output.to_dict() if method == "to_dict" else output.model_dump(mode="json")
                if isinstance(value, dict):
                    result = value
        if result is None:
            result = {"content": str(output)}
        await self._end_trace(principal, trace_id, self._terminal_event(result))
        await record_output_billing(self.session, principal, result)
        return result

    async def _start_trace(
        self,
        schedule: Schedule,
        run: ScheduleRun,
        principal: TenantContext,
        version_id: uuid.UUID,
        message: str,
    ) -> uuid.UUID | None:
        """Scheduled runs show up in Activities like any other run."""
        from app.db.repositories import SessionRepository
        from app.observability.repository import TraceRepository

        conversation = await SessionRepository(self.session, principal).get_by_external(
            run.session_id
        )
        if conversation is None:
            return None
        run.activity_id = conversation.id
        trace = await TraceRepository(self.session, principal).start(
            conversation=conversation,
            target_id=schedule.target_id,
            version_id=version_id,
            name=f"Scheduled: {schedule.name}"[:255],
            message=message,
            metadata={"schedule_id": str(schedule.id), "schedule_run_id": str(run.id)},
            channel="scheduled",
        )
        return trace.id

    async def _end_trace(
        self, principal: TenantContext, trace_id: uuid.UUID | None, event: dict[str, Any]
    ) -> None:
        if trace_id is None:
            return
        from app.observability.repository import TraceRepository

        try:
            await TraceRepository(self.session, principal).record_event(trace_id, event)
        except Exception as exc:  # the run result matters more than its trace
            logger.warning("scheduled_trace_update_failed", error=str(exc))

    @staticmethod
    def _terminal_event(result: dict[str, Any]) -> dict[str, Any]:
        status = str(result.get("status") or "").lower()
        if status.endswith("error"):
            return {"event": "RunError", "error": str(result.get("content") or "Run failed")}
        if status.endswith("paused"):
            return {"event": "RunPaused", "run_id": result.get("run_id")}
        event: dict[str, Any] = {"event": "RunCompleted"}
        for key in ("content", "run_id", "metrics"):
            if result.get(key) is not None:
                event[key] = result[key]
        if event.get("content") is not None and not isinstance(event["content"], str):
            event["content"] = json.dumps(event["content"], default=str)[:20_000]
        return event


async def _tenant_session(session: AsyncSession, tenant_id: uuid.UUID) -> None:
    if session.bind and session.bind.dialect.name == "postgresql":
        await session.execute(
            text("SELECT set_config('app.tenant_id', :tenant_id, true)"),
            {"tenant_id": str(tenant_id)},
        )
    session.info["tenant_id"] = tenant_id


_active_worker: SchedulerWorker | None = None


def request_dispatch() -> None:
    """Ask this process's worker to look for queued runs now, not at its next poll."""
    if _active_worker is not None:
        _active_worker.kick()


class SchedulerWorker:
    """The scheduler's clock and run queue.

    It goes tenant by tenant because Atlas tables use FORCE RLS. Agno 2.7.4's
    own schedule table and routes have no tenant key, and its executor only
    forwards an internal bearer token, so Atlas keeps this loop instead of
    turning on AgentOS ``scheduler=True``.

    Only the Redis leader ticks; the compare-and-set claims are a second guard
    against firing twice.
    """

    def __init__(self) -> None:
        settings = get_settings()
        self._task: asyncio.Task[None] | None = None
        self._stop = asyncio.Event()
        self._kick = asyncio.Event()
        self.poll_seconds = settings.scheduler_poll_seconds
        self.max_concurrency = settings.scheduler_max_concurrency
        self._running: dict[uuid.UUID, tuple[uuid.UUID, asyncio.Task[None]]] = {}
        from app.scheduler.leader import SchedulerLeaderLock

        self._leader = SchedulerLeaderLock()

    def start(self) -> None:
        global _active_worker
        if self._task is None:
            _active_worker = self
            self._task = asyncio.create_task(self._loop())

    def kick(self) -> None:
        self._kick.set()

    async def stop(self) -> None:
        global _active_worker
        self._stop.set()
        self._kick.set()
        if self._task is not None:
            await self._task
        if _active_worker is self:
            _active_worker = None
        await self._drain()
        await self._leader.release()

    async def _drain(self, grace_seconds: float = 10) -> None:
        """Give running runs a moment, then stop them and record why."""
        if not self._running:
            return
        tasks = [task for _, task in self._running.values()]
        _, pending = await asyncio.wait(tasks, timeout=grace_seconds)
        if not pending:
            return
        interrupted: dict[uuid.UUID, list[uuid.UUID]] = {}
        for run_id, (tenant_id, task) in list(self._running.items()):
            if task in pending:
                task.cancel()
                interrupted.setdefault(tenant_id, []).append(run_id)
        await asyncio.gather(*pending, return_exceptions=True)
        for tenant_id, run_ids in interrupted.items():
            with contextlib.suppress(Exception):
                async with SessionFactory() as session, session.begin():
                    await _tenant_session(session, tenant_id)
                    await ScheduleRepository(
                        session, scheduler_context(tenant_id, "")
                    ).fail_running(
                        started_before=datetime.now(UTC) + timedelta(seconds=1),
                        error="Interrupted: the server stopped",
                        run_ids=run_ids,
                    )

    async def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                if await self._leader.try_acquire():
                    renew_task = asyncio.create_task(self._renew_while_running())
                    try:
                        await self.tick()
                    finally:
                        renew_task.cancel()
                        with contextlib.suppress(asyncio.CancelledError):
                            await renew_task
                        await self._leader.renew()
            except Exception as exc:
                logger.exception("scheduler_tick_failed", error=str(exc))
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._kick.wait(), timeout=self.poll_seconds)
            self._kick.clear()

    async def _renew_while_running(self) -> None:
        while True:
            await asyncio.sleep(max(5, self.poll_seconds // 2))
            if not await self._leader.renew():
                return

    async def tick(self) -> None:
        """Fire due schedules, then start queued runs while there is room."""
        settings = get_settings()
        async with SessionFactory() as session:
            tenants = (
                await session.execute(
                    select(Tenant.id, Tenant.auth_org_id).where(Tenant.is_active.is_(True))
                )
            ).all()
        stale = timedelta(seconds=settings.scheduler_run_timeout_seconds + 120)
        for tenant_id, auth_org_id in tenants:
            context = scheduler_context(tenant_id, auth_org_id)
            async with SessionFactory() as session, session.begin():
                await _tenant_session(session, tenant_id)
                repo = ScheduleRepository(session, context)
                now = datetime.now(UTC)
                await repo.fail_running(
                    started_before=now - stale, error="Interrupted before it finished"
                )
                service = SchedulerService(session, context)
                for schedule, fired_at in await repo.claim_due(now):
                    await service.enqueue(schedule, trigger="cron", scheduled_for=fired_at)
                started = await repo.start_queued(
                    limit=self.max_concurrency - len(self._running)
                )
            for run_id in started:
                self._running[run_id] = (
                    tenant_id,
                    asyncio.create_task(self._execute(tenant_id, auth_org_id, run_id)),
                )

    async def _execute(self, tenant_id: uuid.UUID, auth_org_id: str, run_id: uuid.UUID) -> None:
        context = scheduler_context(tenant_id, auth_org_id)
        try:
            async with SessionFactory() as session, session.begin():
                await _tenant_session(session, tenant_id)
                service = SchedulerService(session, context)
                run = await service.repo.get_run(run_id)
                if run is not None and run.status == "running":
                    await service.execute(run)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.exception("scheduled_run_crashed", run_id=str(run_id), error=str(exc))
            with contextlib.suppress(Exception):
                async with SessionFactory() as session, session.begin():
                    await _tenant_session(session, tenant_id)
                    await ScheduleRepository(session, context).fail_running(
                        started_before=datetime.now(UTC) + timedelta(seconds=1),
                        error=RUN_FAILED,
                        run_ids=[run_id],
                    )
        finally:
            self._running.pop(run_id, None)
            # A slot is free: start the next queued run without waiting for the poll.
            self.kick()
