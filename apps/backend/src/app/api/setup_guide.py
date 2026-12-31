"""Setup guide (the Onboarding wizard): how far this workspace is through setting up.

The steps follow Atlas's hierarchy: Wing → Teams and Flows → Agents → Tools, then LLMs,
People and access, and Integrations. Each step reports whether it looks done, how many
there are, and the newest few, so the wizard can show them without loading every list.

Admins and builders can open it. People and Integrations are admin work: for a builder
those steps come back locked, with no counts.
"""

from __future__ import annotations

import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import require_roles
from app.auth.identity_admin import is_pending_user_id
from app.db.models import (
    BUILD_ROLES,
    AgentConfig,
    ChannelBinding,
    IntegrationSettings,
    Membership,
    Role,
    TeamConfig,
    TenantLLM,
    ToolDefinition,
    Wing,
    WingMember,
    WorkflowConfig,
)
from app.db.session import tenant_session
from app.tenancy.context import TenantContext

router = APIRouter(prefix="/admin/setup", tags=["setup-guide"])

BuildContext = Annotated[TenantContext, Depends(require_roles(*BUILD_ROLES))]
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]
SHOWN = 8
StepKey = Literal["wings", "flows", "agents", "tools", "llms", "people", "integrations"]


class StepItem(BaseModel):
    id: uuid.UUID
    name: str
    detail: str = ""
    # active | draft | inactive | published | not_published | default
    status: str = ""


class StepOut(BaseModel):
    key: StepKey
    done: bool
    count: int
    # A builder can't do this step; an admin does.
    locked: bool = False
    items: list[StepItem] = []
    # Extra numbers a step shows (people: admins, pending; integrations: apps, channels).
    stats: dict[str, int] = {}


class SetupOut(BaseModel):
    steps: list[StepOut]
    done: int
    total: int


async def _count(session: AsyncSession, model: type, *where: object) -> int:
    statement = select(func.count()).select_from(model)
    for clause in where:
        statement = statement.where(clause)  # type: ignore[arg-type]
    return int(await session.scalar(statement) or 0)


async def _wings(session: AsyncSession, tenant: uuid.UUID) -> StepOut:
    rows = (
        await session.scalars(
            select(Wing).where(Wing.tenant_id == tenant).order_by(Wing.created_at.desc())
        )
    ).all()
    sizes: dict[uuid.UUID, int] = {
        wing_id: int(total)
        for wing_id, total in (
            await session.execute(
                select(WingMember.wing_id, func.count())
                .where(WingMember.tenant_id == tenant)
                .group_by(WingMember.wing_id)
            )
        ).all()
    }
    items = [
        StepItem(
            id=row.id,
            name=row.name,
            detail=" · ".join(
                part
                for part in (
                    row.category or "",
                    f"{sizes.get(row.id, 0)} {'item' if sizes.get(row.id, 0) == 1 else 'items'}",
                )
                if part
            ),
            status=row.status.value,
        )
        for row in rows[:SHOWN]
    ]
    return StepOut(key="wings", done=bool(rows), count=len(rows), items=items)


async def _flows(session: AsyncSession, tenant: uuid.UUID) -> StepOut:
    teams = (
        await session.scalars(
            select(TeamConfig)
            .where(TeamConfig.tenant_id == tenant)
            .order_by(TeamConfig.created_at.desc())
        )
    ).all()
    flows = (
        await session.scalars(
            select(WorkflowConfig)
            .where(WorkflowConfig.tenant_id == tenant)
            .order_by(WorkflowConfig.created_at.desc())
        )
    ).all()
    mixed = sorted(
        [("Team", row) for row in teams] + [("Flow", row) for row in flows],
        key=lambda pair: pair[1].created_at,
        reverse=True,
    )
    published = sum(1 for _, row in mixed if row.published_version_id)
    items = [
        StepItem(
            id=row.id,
            name=row.name,
            detail=kind,
            status="published" if row.published_version_id else "not_published",
        )
        for kind, row in mixed[:SHOWN]
    ]
    return StepOut(
        key="flows",
        done=published > 0,
        count=len(mixed),
        items=items,
        stats={"teams": len(teams), "flows": len(flows), "published": published},
    )


async def _agents(session: AsyncSession, tenant: uuid.UUID) -> StepOut:
    rows = (
        await session.scalars(
            select(AgentConfig)
            .where(AgentConfig.tenant_id == tenant)
            .order_by(AgentConfig.created_at.desc())
        )
    ).all()
    items = [
        StepItem(
            id=row.id,
            name=row.name,
            detail=row.category or "",
            status="published" if row.published_version_id else "not_published",
        )
        for row in rows[:SHOWN]
    ]
    return StepOut(key="agents", done=bool(rows), count=len(rows), items=items)


async def _tools(session: AsyncSession, tenant: uuid.UUID) -> StepOut:
    rows = (
        await session.scalars(
            select(ToolDefinition)
            .where(ToolDefinition.tenant_id == tenant)
            .order_by(ToolDefinition.created_at.desc())
        )
    ).all()
    active = [row for row in rows if row.active]
    items = [
        StepItem(
            id=row.id,
            name=row.name,
            detail=row.kind.replace("_", " "),
            status="active" if row.active else "inactive",
        )
        for row in rows[:SHOWN]
    ]
    return StepOut(key="tools", done=bool(active), count=len(rows), items=items)


async def _llms(session: AsyncSession, tenant: uuid.UUID) -> StepOut:
    rows = (
        await session.scalars(
            select(TenantLLM).where(TenantLLM.tenant_id == tenant).order_by(TenantLLM.nickname)
        )
    ).all()
    items = [
        StepItem(
            id=row.id,
            name=row.nickname,
            detail=f"{row.provider} · {row.model_name}",
            status="default" if row.is_default else ("active" if row.active else "inactive"),
        )
        for row in rows[:SHOWN]
    ]
    return StepOut(
        key="llms", done=any(row.active for row in rows), count=len(rows), items=items
    )


async def _people(session: AsyncSession, tenant: uuid.UUID) -> StepOut:
    rows = (
        await session.scalars(
            select(Membership).where(
                Membership.tenant_id == tenant, Membership.is_active.is_(True)
            )
        )
    ).all()
    pending = sum(1 for row in rows if is_pending_user_id(row.user_id))
    admins = sum(1 for row in rows if row.role == Role.tenant_admin)
    # Done once someone besides the first admin has been added.
    return StepOut(
        key="people",
        done=len(rows) > 1,
        count=len(rows),
        stats={"admins": admins, "pending": pending, "others": len(rows) - admins},
    )


async def _integrations(session: AsyncSession, tenant: uuid.UUID) -> StepOut:
    settings = await session.scalar(
        select(IntegrationSettings).where(IntegrationSettings.tenant_id == tenant)
    )
    apps = len(settings.enabled_keys or []) if settings else 0
    channels = await _count(
        session,
        ChannelBinding,
        ChannelBinding.tenant_id == tenant,
        ChannelBinding.active.is_(True),
    )
    return StepOut(
        key="integrations",
        done=apps > 0 or channels > 0,
        count=apps + channels,
        stats={"apps": apps, "channels": channels},
    )


@router.get("", response_model=SetupOut)
async def setup_progress(context: BuildContext, session: TenantSession) -> SetupOut:
    tenant = context.tenant_id
    steps = [
        await _wings(session, tenant),
        await _flows(session, tenant),
        await _agents(session, tenant),
        await _tools(session, tenant),
        await _llms(session, tenant),
    ]
    if context.can_administer():
        steps += [await _people(session, tenant), await _integrations(session, tenant)]
    else:
        steps += [
            StepOut(key="people", done=False, count=0, locked=True),
            StepOut(key="integrations", done=False, count=0, locked=True),
        ]
    done = sum(1 for step in steps if step.done)
    return SetupOut(steps=steps, done=done, total=len(steps))
