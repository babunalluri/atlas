"""Workspace people: counters, Wing access, what is kept about a person, and removal.

Removing someone from a workspace takes away their access and deletes what was kept
only for them here (personal memory, impressions, connected accounts, personal secrets,
personal schedules, notifications). Activities stay, because they are the workspace's
record of what happened.
"""

from __future__ import annotations

import logging
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from anyio import to_thread
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import (
    ApiKey,
    Department,
    Impression,
    ImpressionFact,
    IntegrationConnection,
    IntegrationOAuthFlow,
    Membership,
    MemoryFact,
    MemoryIngest,
    PushSubscription,
    Role,
    Schedule,
    ServiceAccount,
    TeamAssignment,
    UserNotification,
    UserVaultEntry,
    WingAssignment,
    WorkflowAssignment,
)
from app.db.wings import WingRepository
from app.tenancy.context import TenantContext

logger = logging.getLogger(__name__)

ADMIN_ROLES = frozenset({Role.tenant_admin, Role.platform_admin})
RECENT_DAYS = 7


# ---- counters -----------------------------------------------------------------------------


async def summary(session: AsyncSession, context: TenantContext) -> dict[str, int]:
    """The Users page counters (people only; service accounts are counted apart)."""
    tenant = context.tenant_id
    rows = (
        await session.execute(
            select(Membership.role, Membership.created_at, Membership.department_id).where(
                Membership.tenant_id == tenant
            )
        )
    ).all()
    since = datetime.now(UTC) - timedelta(days=RECENT_DAYS)
    admins = sum(1 for role, _, _ in rows if role in ADMIN_ROLES)
    recent = 0
    for _, created, _ in rows:
        stamp = created if created.tzinfo else created.replace(tzinfo=UTC)
        if stamp >= since:
            recent += 1
    service_accounts = await session.scalar(
        select(func.count())
        .select_from(ServiceAccount)
        .where(ServiceAccount.tenant_id == tenant, ServiceAccount.is_active.is_(True))
    )
    return {
        "total": len(rows),
        "admins": admins,
        "regular": len(rows) - admins,
        "recent": recent,
        "departments": len({dept for _, _, dept in rows if dept is not None}),
        "service_accounts": int(service_accounts or 0),
    }


async def department_names(session: AsyncSession, context: TenantContext) -> dict[uuid.UUID, str]:
    rows = await session.execute(
        select(Department.id, Department.name).where(Department.tenant_id == context.tenant_id)
    )
    return {row.id: row.name for row in rows}


async def check_department(
    session: AsyncSession, context: TenantContext, department_id: uuid.UUID | None
) -> None:
    """LookupError unless ``department_id`` is one of this workspace's departments."""
    if department_id is None:
        return
    found = await session.scalar(
        select(Department.id).where(
            Department.tenant_id == context.tenant_id, Department.id == department_id
        )
    )
    if found is None:
        raise LookupError("Department not found")


# ---- Wing access ------------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class WingAccess:
    id: uuid.UUID
    name: str
    slug: str
    designation: str
    category: str | None
    status: str
    department: str | None
    teams: list[str]
    flows: list[str]
    tools: list[str]
    assigned: bool


async def wing_access(
    session: AsyncSession, context: TenantContext, user_id: str
) -> list[WingAccess]:
    """Every wing, with what it gives (teams, flows, tools) and whether this person has it."""
    repo = WingRepository(session, context)
    wings = await repo.list_wings()
    assigned = set(await repo.assigned_wing_ids(user_id))
    departments = await department_names(session, context)
    out: list[WingAccess] = []
    for wing in wings:
        members = await repo.list_members(wing.id)
        by_type: dict[str, list[str]] = {"team": [], "workflow": [], "tool": []}
        for member in members:
            by_type.setdefault(member.target_type, []).append(member.name)
        out.append(
            WingAccess(
                id=wing.id,
                name=wing.name,
                slug=wing.slug,
                designation=wing.designation,
                category=wing.category,
                status=wing.status.value,
                department=departments.get(wing.department_id) if wing.department_id else None,
                teams=by_type["team"],
                flows=by_type["workflow"],
                tools=by_type["tool"],
                assigned=wing.id in assigned,
            )
        )
    return out


# ---- what is kept about a person ------------------------------------------------------------


async def kept_about(session: AsyncSession, context: TenantContext, user_id: str) -> dict[str, Any]:
    """Counts of what is kept only for this person here. Never the contents."""
    tenant = context.tenant_id
    facts = await session.scalar(
        select(func.count())
        .select_from(MemoryFact)
        .where(
            MemoryFact.tenant_id == tenant,
            MemoryFact.scope == "personal",
            MemoryFact.owner_user_id == user_id,
            MemoryFact.invalid_at.is_(None),
        )
    )
    waiting = await session.scalar(
        select(func.count())
        .select_from(MemoryFact)
        .where(
            MemoryFact.tenant_id == tenant,
            MemoryFact.owner_user_id == user_id,
            MemoryFact.share_status == "requested",
            MemoryFact.invalid_at.is_(None),
        )
    )
    impression_ids = select(Impression.id).where(
        Impression.tenant_id == tenant, Impression.user_id == user_id
    )
    impressions = await session.scalar(select(func.count()).select_from(impression_ids.subquery()))
    impression_facts = await session.scalar(
        select(func.count())
        .select_from(ImpressionFact)
        .where(ImpressionFact.tenant_id == tenant, ImpressionFact.impression_id.in_(impression_ids))
    )
    connections = await session.scalar(
        select(func.count())
        .select_from(IntegrationConnection)
        .where(IntegrationConnection.tenant_id == tenant, IntegrationConnection.user_id == user_id)
    )
    secrets = await session.scalar(
        select(func.count())
        .select_from(UserVaultEntry)
        .where(UserVaultEntry.tenant_id == tenant, UserVaultEntry.user_id == user_id)
    )
    schedules = await session.scalar(
        select(func.count())
        .select_from(Schedule)
        .where(Schedule.tenant_id == tenant, Schedule.owner_user_id == user_id)
    )
    api_keys = await session.scalar(
        select(func.count())
        .select_from(ApiKey)
        .where(
            ApiKey.tenant_id == tenant,
            ApiKey.subject_type == "user",
            ApiKey.subject_id == user_id,
        )
    )
    last_learned = await session.scalar(
        select(func.max(MemoryFact.created_at)).where(
            MemoryFact.tenant_id == tenant,
            MemoryFact.owner_user_id == user_id,
            MemoryFact.origin == "learned",
        )
    )
    return {
        "memory_facts": int(facts or 0),
        "memory_waiting": int(waiting or 0),
        "impressions": int(impressions or 0),
        "impression_facts": int(impression_facts or 0),
        "agent_memories": await agent_memory_count(context, user_id),
        "connected_apps": int(connections or 0),
        "personal_secrets": int(secrets or 0),
        "personal_schedules": int(schedules or 0),
        "api_keys": int(api_keys or 0),
        "last_learned_at": last_learned,
    }


def _agno_user(context: TenantContext, user_id: str) -> str:
    from app.agent_runtime.persistence import runtime_user_id

    return runtime_user_id(context, user_id)


async def agent_memory_count(context: TenantContext, user_id: str) -> int | None:
    """How many per-person agent (Agno) memories exist, or None when that store is unreachable."""
    from app.agent_runtime.persistence import get_agno_db

    scoped = _agno_user(context, user_id)
    try:
        rows = await to_thread.run_sync(
            lambda: get_agno_db().get_user_memories(user_id=scoped, limit=500)
        )
    except Exception:  # noqa: BLE001 - a summary must not fail because that store is down
        logger.warning("Could not count agent memories", exc_info=True)
        return None
    return len(rows or [])


# ---- removal ------------------------------------------------------------------------------------


async def forget_member(
    session: AsyncSession, context: TenantContext, user_id: str
) -> dict[str, int]:
    """Delete what this workspace kept only for ``user_id`` (their activities stay)."""
    tenant = context.tenant_id
    removed: dict[str, int] = {}

    async def wipe(label: str, statement: Any) -> None:
        result = await session.execute(statement)
        removed[label] = int(getattr(result, "rowcount", 0) or 0)

    await wipe(
        "wing_access",
        delete(WingAssignment).where(
            WingAssignment.tenant_id == tenant, WingAssignment.user_id == user_id
        ),
    )
    await wipe(
        "team_access",
        delete(TeamAssignment).where(
            TeamAssignment.tenant_id == tenant, TeamAssignment.user_id == user_id
        ),
    )
    await wipe(
        "flow_access",
        delete(WorkflowAssignment).where(
            WorkflowAssignment.tenant_id == tenant, WorkflowAssignment.user_id == user_id
        ),
    )
    # Their personal API keys die with them.
    await wipe(
        "api_keys",
        delete(ApiKey).where(
            ApiKey.tenant_id == tenant,
            ApiKey.subject_type == "user",
            ApiKey.subject_id == user_id,
        ),
    )
    # Personal memory, including facts still waiting to be shared. Shared facts stay.
    await wipe(
        "memory_facts",
        delete(MemoryFact).where(
            MemoryFact.tenant_id == tenant,
            MemoryFact.scope == "personal",
            MemoryFact.owner_user_id == user_id,
        ),
    )
    await wipe(
        "memory_ingests",
        delete(MemoryIngest).where(
            MemoryIngest.tenant_id == tenant, MemoryIngest.user_id == user_id
        ),
    )
    impression_ids = select(Impression.id).where(
        Impression.tenant_id == tenant, Impression.user_id == user_id
    )
    await wipe(
        "impression_facts",
        delete(ImpressionFact).where(
            ImpressionFact.tenant_id == tenant, ImpressionFact.impression_id.in_(impression_ids)
        ),
    )
    await wipe(
        "impressions",
        delete(Impression).where(Impression.tenant_id == tenant, Impression.user_id == user_id),
    )
    # Linked accounts: the stored tokens go with them.
    await wipe(
        "connected_apps",
        delete(IntegrationConnection).where(
            IntegrationConnection.tenant_id == tenant, IntegrationConnection.user_id == user_id
        ),
    )
    await wipe(
        "connect_flows",
        delete(IntegrationOAuthFlow).where(
            IntegrationOAuthFlow.tenant_id == tenant, IntegrationOAuthFlow.user_id == user_id
        ),
    )
    await wipe(
        "personal_secrets",
        delete(UserVaultEntry).where(
            UserVaultEntry.tenant_id == tenant, UserVaultEntry.user_id == user_id
        ),
    )
    await wipe(
        "push_devices",
        delete(PushSubscription).where(
            PushSubscription.tenant_id == tenant, PushSubscription.user_id == user_id
        ),
    )
    await wipe(
        "notifications",
        delete(UserNotification).where(
            UserNotification.tenant_id == tenant,
            UserNotification.user_id == user_id,
            UserNotification.audience == "user",
        ),
    )
    await wipe(
        "personal_schedules",
        delete(Schedule).where(Schedule.tenant_id == tenant, Schedule.owner_user_id == user_id),
    )
    # Schedules that ran for several people stop running for this one.
    listed = (
        await session.scalars(
            select(Schedule).where(Schedule.tenant_id == tenant, Schedule.audience == "users")
        )
    ).all()
    dropped = 0
    for schedule in listed:
        people = list(schedule.audience_user_ids or [])
        if user_id in people:
            schedule.audience_user_ids = [item for item in people if item != user_id]
            dropped += 1
    removed["schedule_audiences"] = dropped
    await session.flush()
    return removed


async def forget_agent_memories(context: TenantContext, user_id: str) -> int:
    """Delete the person's per-person agent (Agno) memories. Best effort, after commit."""
    from app.agent_runtime.persistence import get_agno_db

    scoped = _agno_user(context, user_id)

    def run() -> int:
        db = get_agno_db()
        rows = db.get_user_memories(user_id=scoped, limit=1000) or []
        count = 0
        for row in rows:
            memory_id = getattr(row, "memory_id", None) or (
                row.get("memory_id") if isinstance(row, dict) else None
            )
            if memory_id:
                db.delete_user_memory(memory_id, user_id=scoped)
                count += 1
        return count

    try:
        return await to_thread.run_sync(run)
    except Exception:  # noqa: BLE001 - removal already happened; log and move on
        logger.warning("Could not delete agent memories", exc_info=True)
        return 0
