"""Who a schedule runs for.

A schedule's audience is one of:

- ``self``: one run. An org schedule runs as the workspace's scheduler; a
  personal schedule runs as its owner.
- ``users``: one run per selected user.
- ``org``: one run per user who holds the task.

"Holds the task" is the same grant that lets a person open it: a direct team
or flow assignment, or an active wing that contains it. When the schedule
names a wing, only that wing's people count. The list is worked out again
every time the schedule fires, and each run checks access once more before it
starts, so taking a grant away stops that person's runs.
"""

from __future__ import annotations

import uuid
from typing import Literal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import (
    Membership,
    TeamAssignment,
    Wing,
    WingAssignment,
    WingMember,
    WingStatus,
    WorkflowAssignment,
)
from app.tenancy.context import TenantContext

Audience = Literal["self", "users", "org"]
TargetKind = Literal["team", "workflow"]


async def eligible_members(
    session: AsyncSession,
    context: TenantContext,
    kind: TargetKind,
    config_id: uuid.UUID,
    *,
    wing_id: uuid.UUID | None = None,
) -> list[Membership]:
    """Active workspace members who hold this team or flow, sorted by name."""
    tenant_id = context.tenant_id
    member_column = (
        WingMember.team_config_id if kind == "team" else WingMember.workflow_config_id
    )
    via_wing = (
        select(WingAssignment.user_id)
        .join(
            Wing,
            (Wing.id == WingAssignment.wing_id) & (Wing.tenant_id == WingAssignment.tenant_id),
        )
        .join(
            WingMember,
            (WingMember.wing_id == Wing.id) & (WingMember.tenant_id == Wing.tenant_id),
        )
        .where(
            WingAssignment.tenant_id == tenant_id,
            Wing.status == WingStatus.active,
            member_column == config_id,
        )
    )
    if wing_id is not None:
        holders = set(await session.scalars(via_wing.where(Wing.id == wing_id)))
    else:
        direct = (
            select(TeamAssignment.user_id).where(
                TeamAssignment.tenant_id == tenant_id,
                TeamAssignment.team_config_id == config_id,
            )
            if kind == "team"
            else select(WorkflowAssignment.user_id).where(
                WorkflowAssignment.tenant_id == tenant_id,
                WorkflowAssignment.workflow_config_id == config_id,
            )
        )
        holders = set(await session.scalars(via_wing)) | set(await session.scalars(direct))
    if not holders:
        return []
    rows = await session.scalars(
        select(Membership)
        .where(
            Membership.tenant_id == tenant_id,
            Membership.is_active.is_(True),
            Membership.user_id.in_(holders),
        )
        .order_by(Membership.display_name, Membership.email, Membership.user_id)
    )
    return list(rows.all())


def member_label(member: Membership) -> str:
    return member.display_name or member.email or member.user_id
