"""Alerts (`/admin/alerts`): low-credit thresholds for this workspace and their status."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.alerts.service import (
    DEFAULT_THRESHOLDS,
    MAX_THRESHOLDS,
    RE_ARM_MODE,
    AlertError,
    AlertSettingsRepository,
    admin_recipients,
    available_credits,
    check_wallet,
    current_cycle,
    tenant_wallet,
)
from app.auth.dependencies import require_roles
from app.core.settings import get_settings
from app.db.models import CreditAlertEvent, Role
from app.db.session import tenant_session
from app.tenancy.context import TenantContext

router = APIRouter(prefix="/admin/alerts", tags=["admin-alerts"])

AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]


class ThresholdIn(BaseModel):
    id: str | None = Field(default=None, max_length=36)
    severity: str = Field(max_length=16)
    threshold: int = Field(ge=0, le=1_000_000_000)
    label: str = Field(default="", max_length=120)
    enabled: bool = True


class AlertsIn(BaseModel):
    enabled: bool
    thresholds: list[ThresholdIn] = Field(max_length=MAX_THRESHOLDS)


class AlertEventOut(BaseModel):
    id: uuid.UUID
    threshold_id: str
    severity: str
    threshold: int
    label: str
    available: int
    recipients: int
    created_at: datetime


def _event(row: CreditAlertEvent) -> AlertEventOut:
    return AlertEventOut(
        id=row.id,
        threshold_id=row.threshold_id,
        severity=row.severity,
        threshold=row.threshold,
        label=row.label,
        available=row.available,
        recipients=row.recipients,
        created_at=row.created_at,
    )


async def _state(session: AsyncSession, context: TenantContext) -> dict[str, Any]:
    repo = AlertSettingsRepository(session, context.tenant_id)
    row = await repo.get_or_default()
    wallet = await tenant_wallet(session, context.tenant_id)
    fired: list[CreditAlertEvent] = []
    cycle_started_at = None
    if wallet is not None:
        cycle = await current_cycle(session, wallet)
        fired = await repo.fired_this_cycle(cycle)
        cycle_started_at = cycle.started_at
    admins = await admin_recipients(session, context.tenant_id)
    settings = get_settings()
    return {
        "enabled": row.enabled,
        "thresholds": row.thresholds,
        "defaults": [dict(item, enabled=True) for item in DEFAULT_THRESHOLDS],
        "updated_at": row.updated_at if row.updated_at else None,
        "status": {
            "available": available_credits(wallet) if wallet is not None else None,
            "fired_threshold_ids": sorted({event.threshold_id for event in fired}),
            "fired_this_cycle": len(fired),
            "cycle_started_at": cycle_started_at,
            "re_arm_mode": RE_ARM_MODE,
            "active_thresholds": sum(1 for item in row.thresholds if item.get("enabled", True)),
        },
        "recipients": {
            "admins": len(admins),
            "admins_with_email": sum(1 for _, email in admins if "@" in email),
            # Only the count: the platform list's addresses aren't the workspace's to see.
            "platform": len(settings.alert_emails),
            "email_configured": bool(settings.resend_api_key.get_secret_value().strip()),
        },
        "recent": [_event(event).model_dump() for event in await repo.events()],
    }


@router.get("")
async def get_alerts(context: AdminContext, session: TenantSession) -> dict[str, Any]:
    return await _state(session, context)


@router.put("")
async def save_alerts(
    body: AlertsIn, context: AdminContext, session: TenantSession
) -> dict[str, Any]:
    try:
        await AlertSettingsRepository(session, context.tenant_id).save(
            enabled=body.enabled,
            thresholds=[item.model_dump() for item in body.thresholds],
            actor=context.user_id,
        )
    except AlertError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    # A threshold the workspace is already below fires now, not at the next run.
    wallet = await tenant_wallet(session, context.tenant_id)
    if wallet is not None:
        await check_wallet(session, wallet, auth_org_id=context.auth_org_id)
    return await _state(session, context)
