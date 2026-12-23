"""Who may run, or resume, an agent, team or flow.

Admins run anything in their tenant. Everyone else needs a grant that is
checked on every call, so taking a grant away cuts access off at once:

- teams and flows: assigned directly or through an active wing;
- agents: only from a wing dashboard that lists the agent as a target, in a
  wing the user may open. Agents have no direct user assignments and no
  end-user chat surface, so naming an agent id is never enough on its own.
"""

from __future__ import annotations

import uuid
from typing import Literal

from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import WingStatus
from app.db.repositories import MembershipRepository, TeamRepository, WorkflowRepository
from app.db.wings import WingDashboardRepository, WingRepository
from app.tenancy.context import TenantContext

RunKind = Literal["agent", "team", "workflow"]


def _uuid(value: str | None) -> uuid.UUID | None:
    if not value:
        return None
    try:
        return uuid.UUID(str(value))
    except ValueError:
        return None


async def agent_allowed_by_dashboard(
    session: AsyncSession,
    context: TenantContext,
    agent_config_id: uuid.UUID,
    *,
    wing_id: str | None,
    dashboard_id: str | None,
) -> bool:
    wing_uuid, dashboard_uuid = _uuid(wing_id), _uuid(dashboard_id)
    if wing_uuid is None or dashboard_uuid is None:
        return False
    wings = WingRepository(session, context)
    wing = await wings.get(wing_uuid)
    if wing is None or wing.status != WingStatus.active:
        return False
    if context.user_id not in await wings.assigned_user_ids(wing_uuid):
        return False
    dashboard = await WingDashboardRepository(session, context).get(wing_uuid, dashboard_uuid)
    if dashboard is None:
        return False
    return any(
        target.get("type") == "agent" and target.get("id") == str(agent_config_id)
        for target in dashboard.allowed_targets or []
    )


async def require_run_access(
    session: AsyncSession,
    context: TenantContext,
    kind: RunKind,
    config_id: uuid.UUID,
    *,
    wing_id: str | None = None,
    dashboard_id: str | None = None,
) -> None:
    """Raise PermissionError unless this principal may run ``config_id``."""
    if context.can_administer():
        return
    membership = await MembershipRepository(session, context).get_by_user_id(context.user_id)
    if membership is not None and not membership.is_active:
        raise PermissionError("User account is inactive")
    if kind == "team":
        if not await TeamRepository(session, context).is_assigned(config_id, context.user_id):
            raise PermissionError("Team is not assigned to this user")
        return
    if kind == "workflow":
        if not await WorkflowRepository(session, context).is_assigned(config_id, context.user_id):
            raise PermissionError("Flow is not assigned to this user")
        return
    if not await agent_allowed_by_dashboard(
        session, context, config_id, wing_id=wing_id, dashboard_id=dashboard_id
    ):
        raise PermissionError(
            "Agents can be run only by admins or from a wing dashboard that allows them"
        )
