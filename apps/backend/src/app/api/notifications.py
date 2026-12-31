"""Notifications: admins send them, members read them, browsers receive them as pushes.

Admin (``/admin/notifications``): send to one person (optionally about one of
their activities) or to everyone, browse and delete what was sent, and see or
remove the devices that receive pushes.

Member (``/api/me/notifications``): their own inbox, and turning pushes on or
off for the browser they're using. Everything is scoped to the caller: another
person's notification or device answers 404.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import require_roles
from app.core.settings import get_settings
from app.db.models import MEMBER_ROLES, ConversationSession, Membership, Role, UserNotification
from app.db.repositories import MembershipRepository, UserNotificationRepository
from app.db.session import tenant_session
from app.notifications.push import push_after_commit, vapid_key
from app.notifications.service import (
    ADMIN_TYPES,
    BODY_MAX,
    NOTIFICATION_TYPES,
    TITLE_MAX,
    PushSubscriptionRepository,
    SubscriptionError,
)
from app.tenancy.context import TenantContext

admin_router = APIRouter(prefix="/admin/notifications", tags=["admin-notifications"])
me_router = APIRouter(prefix="/api/me/notifications", tags=["user-notifications"])

AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]
MeContext = Annotated[TenantContext, Depends(require_roles(*MEMBER_ROLES))]
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]
NOT_FOUND = "Notification not found"


def _required(value: str) -> str:
    cleaned = value.strip()
    if not cleaned:
        raise ValueError("Value is required")
    return cleaned


class NotificationCreateIn(BaseModel):
    title: str = Field(min_length=1, max_length=TITLE_MAX)
    body: str = Field(min_length=1, max_length=BODY_MAX)
    user_id: str | None = Field(
        default=None,
        max_length=255,
        description="Target one user; omit or null to notify all active members.",
    )
    type: str = Field(default="general", max_length=32)
    activity_id: uuid.UUID | None = None

    @field_validator("title", "body")
    @classmethod
    def strip_required(cls, value: str) -> str:
        return _required(value)

    @field_validator("user_id")
    @classmethod
    def strip_user_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return value.strip() or None

    @field_validator("type")
    @classmethod
    def known_type(cls, value: str) -> str:
        if value not in ADMIN_TYPES:
            raise ValueError("Unknown notification type")
        return value


class NotificationOut(BaseModel):
    id: uuid.UUID
    batch_id: uuid.UUID
    title: str
    body: str
    audience: Literal["user", "all"]
    type: str
    source: str
    activity_id: uuid.UUID | None
    link: str | None
    created_by: str
    read_at: datetime | None
    created_at: datetime


class AdminNotificationOut(NotificationOut):
    user_id: str
    user_name: str | None = None


class NotificationPageOut(BaseModel):
    items: list[AdminNotificationOut]
    total: int
    counts: dict[str, int]


class NotificationBatchOut(BaseModel):
    batch_id: uuid.UUID
    title: str
    body: str
    audience: Literal["user", "all"]
    created_by: str
    recipient_count: int
    created_at: datetime


class NotificationSendOut(BaseModel):
    batch_id: uuid.UUID
    audience: Literal["user", "all"]
    recipient_count: int
    devices: int
    title: str


class NotificationTypeOut(BaseModel):
    value: str
    label: str
    can_send: bool


class EstimateOut(BaseModel):
    recipients: int
    devices: int


class DeviceOut(BaseModel):
    id: uuid.UUID
    user_id: str
    user_name: str | None = None
    label: str
    push_service: str
    last_sent_at: datetime | None
    failures: int
    created_at: datetime


class UnreadCountOut(BaseModel):
    count: int


class MarkAllReadOut(BaseModel):
    updated: int


class PushConfigOut(BaseModel):
    enabled: bool
    public_key: str | None


class SubscriptionKeys(BaseModel):
    p256dh: str = Field(min_length=40, max_length=200)
    auth: str = Field(min_length=8, max_length=64)


class SubscriptionIn(BaseModel):
    endpoint: str = Field(min_length=12, max_length=1000)
    keys: SubscriptionKeys
    label: str | None = Field(default=None, max_length=120)


class SubscriptionRemoveIn(BaseModel):
    endpoint: str = Field(min_length=12, max_length=1000)


def _out(row: UserNotification) -> dict[str, Any]:
    return {
        "id": row.id,
        "batch_id": row.batch_id,
        "title": row.title,
        "body": row.body,
        "audience": row.audience,
        "type": row.type,
        "source": row.source,
        "activity_id": row.activity_id,
        "link": row.link,
        "created_by": row.created_by,
        "read_at": row.read_at,
        "created_at": row.created_at,
    }


async def _names(
    session: AsyncSession, context: TenantContext, user_ids: set[str]
) -> dict[str, str]:
    if not user_ids:
        return {}
    rows = await session.execute(
        select(Membership.user_id, Membership.display_name, Membership.email).where(
            Membership.tenant_id == context.tenant_id, Membership.user_id.in_(list(user_ids))
        )
    )
    return {uid: (name or email or uid) for uid, name, email in rows.all()}


def _push_service(endpoint: str) -> str:
    host = endpoint.split("/")[2] if endpoint.count("/") >= 2 else ""
    if "google" in host:
        return "Chrome / Edge (Google)"
    if "mozilla" in host:
        return "Firefox"
    if "apple" in host:
        return "Safari"
    if "windows" in host:
        return "Windows"
    return host


# ------------------------------------------------------------------- admin


async def _recipients(
    session: AsyncSession, context: TenantContext, user_id: str | None
) -> tuple[list[str], Literal["user", "all"]]:
    memberships = MembershipRepository(session, context)
    if user_id is not None:
        membership = await memberships.get_by_user_id(user_id)
        if membership is None or not membership.is_active or user_id.startswith("invite:"):
            raise HTTPException(status_code=404, detail="Active user not found")
        return [membership.user_id], "user"
    rows = await memberships.list_users()
    return [
        row.user_id
        for row in rows
        if row.is_active and row.user_id and not row.user_id.startswith("invite:")
    ], "all"


@admin_router.get("/types", response_model=list[NotificationTypeOut])
async def notification_types(context: AdminContext) -> list[NotificationTypeOut]:
    return [
        NotificationTypeOut(value=value, label=label, can_send=value in ADMIN_TYPES)
        for value, label in NOTIFICATION_TYPES.items()
    ]


@admin_router.get("/estimate", response_model=EstimateOut)
async def delivery_estimate(
    context: AdminContext,
    session: TenantSession,
    user_id: Annotated[str | None, Query(max_length=255)] = None,
) -> EstimateOut:
    """How many people a send reaches, and how many of their devices get a push."""
    recipients, _ = await _recipients(session, context, (user_id or "").strip() or None)
    devices = await PushSubscriptionRepository(session, context).count(recipients)
    return EstimateOut(recipients=len(recipients), devices=devices)


@admin_router.post("", response_model=NotificationSendOut)
async def send_notification(
    body: NotificationCreateIn,
    context: AdminContext,
    session: TenantSession,
) -> NotificationSendOut:
    recipients, audience = await _recipients(session, context, body.user_id)
    if body.activity_id is not None:
        if audience != "user":
            raise HTTPException(status_code=400, detail="Pick one person to attach an activity")
        owner = await session.scalar(
            select(ConversationSession.user_id).where(
                ConversationSession.tenant_id == context.tenant_id,
                ConversationSession.id == body.activity_id,
            )
        )
        # The activity must be the recipient's own, so a notification can't point anyone at
        # someone else's conversation.
        if owner != recipients[0]:
            raise HTTPException(status_code=404, detail="Activity not found for this person")
    try:
        batch_id, created = await UserNotificationRepository(session, context).create_batch(
            title=body.title,
            body=body.body,
            created_by=context.user_id,
            audience=audience,
            recipient_user_ids=recipients,
            type=body.type,
            source="admin",
            activity_id=body.activity_id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    devices = 0
    if get_settings().web_push_enabled:
        devices = await PushSubscriptionRepository(session, context).count(recipients)
        push_after_commit(session, context.tenant_id, [row.id for row in created])
    return NotificationSendOut(
        batch_id=batch_id,
        audience=audience,
        recipient_count=len(created),
        devices=devices,
        title=body.title,
    )


@admin_router.get("", response_model=NotificationPageOut)
async def list_notifications(
    context: AdminContext,
    session: TenantSession,
    state: Annotated[Literal["all", "unread", "read"], Query()] = "all",
    type: Annotated[str | None, Query(max_length=32)] = None,
    q: Annotated[str | None, Query(max_length=200)] = None,
    user_id: Annotated[str | None, Query(max_length=255)] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
) -> NotificationPageOut:
    repo = UserNotificationRepository(session, context)
    rows, total = await repo.list_all(
        state=state, type=type or None, query=(q or "").strip() or None,
        user_id=user_id or None, limit=limit, offset=offset,
    )
    counts = await repo.counts()
    counts["devices"] = await PushSubscriptionRepository(session, context).count()
    names = await _names(session, context, {row.user_id for row in rows})
    return NotificationPageOut(
        items=[
            AdminNotificationOut(**_out(row), user_id=row.user_id, user_name=names.get(row.user_id))
            for row in rows
        ],
        total=total,
        counts=counts,
    )


@admin_router.get("/batches", response_model=list[NotificationBatchOut])
async def list_sent_batches(
    context: AdminContext,
    session: TenantSession,
    limit: Annotated[int, Query(ge=1, le=100)] = 40,
) -> list[NotificationBatchOut]:
    rows = await UserNotificationRepository(session, context).list_sent_batches(limit=limit)
    return [NotificationBatchOut(**row) for row in rows]


@admin_router.get("/devices", response_model=list[DeviceOut])
async def list_devices(
    context: AdminContext,
    session: TenantSession,
    user_id: Annotated[str | None, Query(max_length=255)] = None,
) -> list[DeviceOut]:
    rows = await PushSubscriptionRepository(session, context).list(user_id or None)
    names = await _names(session, context, {row.user_id for row in rows})
    return [_device(row, names) for row in rows]


@admin_router.delete("/devices/{device_id}", status_code=204)
async def remove_device(
    device_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> Response:
    repo = PushSubscriptionRepository(session, context)
    row = await repo.get(device_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Device not found")
    await session.delete(row)
    await UserNotificationRepository(session, context).audit(
        action="notification.device_remove",
        resource_type="push_subscription",
        resource_id=str(device_id),
        details={"user_id": row.user_id},
    )
    await session.flush()
    return Response(status_code=204)


@admin_router.delete("/{notification_id}", status_code=204)
async def delete_notification(
    notification_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> Response:
    repo = UserNotificationRepository(session, context)
    row = await repo.get(notification_id)
    if row is None:
        raise HTTPException(status_code=404, detail=NOT_FOUND)
    await repo.delete(row)
    return Response(status_code=204)


def _device(row: Any, names: dict[str, str]) -> DeviceOut:
    return DeviceOut(
        id=row.id,
        user_id=row.user_id,
        user_name=names.get(row.user_id),
        label=row.label,
        push_service=_push_service(row.endpoint),
        last_sent_at=row.last_sent_at,
        failures=row.failures,
        created_at=row.created_at,
    )


# ------------------------------------------------------------------- member


@me_router.get("", response_model=list[NotificationOut])
async def list_my_notifications(
    context: MeContext,
    session: TenantSession,
    unread_only: Annotated[bool, Query()] = False,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> list[NotificationOut]:
    rows = await UserNotificationRepository(session, context).list_for_user(
        context.user_id, unread_only=unread_only, limit=limit
    )
    return [NotificationOut(**_out(row)) for row in rows]


@me_router.get("/unread-count", response_model=UnreadCountOut)
async def my_unread_count(context: MeContext, session: TenantSession) -> UnreadCountOut:
    count = await UserNotificationRepository(session, context).unread_count(context.user_id)
    return UnreadCountOut(count=count)


@me_router.post("/read-all", response_model=MarkAllReadOut)
async def mark_all_notifications_read(
    context: MeContext, session: TenantSession
) -> MarkAllReadOut:
    updated = await UserNotificationRepository(session, context).mark_all_read(context.user_id)
    return MarkAllReadOut(updated=updated)


@me_router.get("/push", response_model=PushConfigOut)
async def push_config(context: MeContext) -> PushConfigOut:
    if not get_settings().web_push_enabled:
        return PushConfigOut(enabled=False, public_key=None)
    key = await vapid_key()
    return PushConfigOut(enabled=True, public_key=key.public_key)


@me_router.get("/push/devices", response_model=list[DeviceOut])
async def my_devices(context: MeContext, session: TenantSession) -> list[DeviceOut]:
    rows = await PushSubscriptionRepository(session, context).list(context.user_id)
    return [_device(row, {}) for row in rows]


@me_router.post("/push/subscription", response_model=DeviceOut)
async def subscribe(
    body: SubscriptionIn, context: MeContext, session: TenantSession
) -> DeviceOut:
    if not get_settings().web_push_enabled:
        raise HTTPException(status_code=409, detail="Push notifications are turned off")
    try:
        row = await PushSubscriptionRepository(session, context).upsert(
            context.user_id,
            endpoint=body.endpoint.strip(),
            p256dh=body.keys.p256dh,
            auth=body.keys.auth,
            label=body.label,
        )
    except SubscriptionError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    await session.refresh(row)
    return _device(row, {})


@me_router.post("/push/unsubscribe", status_code=204)
async def unsubscribe(
    body: SubscriptionRemoveIn, context: MeContext, session: TenantSession
) -> Response:
    await PushSubscriptionRepository(session, context).remove_endpoint(
        context.user_id, body.endpoint.strip()
    )
    return Response(status_code=204)


@me_router.delete("/push/devices/{device_id}", status_code=204)
async def remove_my_device(
    device_id: uuid.UUID, context: MeContext, session: TenantSession
) -> Response:
    repo = PushSubscriptionRepository(session, context)
    row = await repo.get(device_id)
    if row is None or row.user_id != context.user_id:
        raise HTTPException(status_code=404, detail="Device not found")
    await session.delete(row)
    await session.flush()
    return Response(status_code=204)


@me_router.post("/{notification_id}/read", response_model=NotificationOut)
async def mark_notification_read(
    notification_id: uuid.UUID, context: MeContext, session: TenantSession
) -> NotificationOut:
    row = await UserNotificationRepository(session, context).mark_read(
        context.user_id, notification_id
    )
    if row is None:
        raise HTTPException(status_code=404, detail=NOT_FOUND)
    return NotificationOut(**_out(row))


@me_router.delete("/{notification_id}", status_code=204)
async def delete_my_notification(
    notification_id: uuid.UUID, context: MeContext, session: TenantSession
) -> Response:
    repo = UserNotificationRepository(session, context)
    row = await repo.get_for_user(context.user_id, notification_id)
    if row is None:
        raise HTTPException(status_code=404, detail=NOT_FOUND)
    await repo.delete(row, audit=False)
    return Response(status_code=204)
