"""Notifications: what Atlas tells people, in the bell and on their devices.

Admins send them by hand (see ``app.api.notifications``). Atlas sends some
itself, through :func:`notify`: a personal schedule finished or failed, a
support ticket needs someone, a tool call waits for approval. Every
notification is stored first; pushing it to devices happens after the
transaction commits, so a rolled-back change never notifies anyone.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable, Sequence
from datetime import UTC, datetime

from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logging import get_logger
from app.core.settings import get_settings
from app.db.models import Membership, PushSubscription, Role, UserNotification
from app.db.repositories import UserNotificationRepository
from app.notifications.push import push_after_commit, push_endpoint_allowed
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id

logger = get_logger(__name__)

# type -> label shown in the admin console and on badges.
NOTIFICATION_TYPES: dict[str, str] = {
    "general": "General",
    "announcement": "Announcement",
    "persona_message": "Wing message",
    "greeting": "Greeting",
    "reminder": "Reminder",
    "schedule": "Schedule",
    "support": "Support",
    "alert": "Alert",
    "approval_request": "Approval request",
    "platform": "Platform",
}
# Types an admin may pick when sending by hand.
ADMIN_TYPES = ("general", "announcement", "persona_message", "greeting", "reminder", "alert")
TITLE_MAX = 80
BODY_MAX = 240
MAX_DEVICES_PER_USER = 10


def safe_link(link: str | None) -> str | None:
    """Only in-app paths: "/admin/…", never "//host" or "https://…". Browsers read "\\"
    as "/" and drop tabs and newlines, so those would turn "/\\host" into "//host"."""
    if not link:
        return None
    link = link.strip()
    if not link.startswith("/") or link.startswith("//") or "\\" in link:
        return None
    if any(ord(char) < 0x20 or ord(char) == 0x7F for char in link):
        return None
    return link[:500]


async def notify(
    session: AsyncSession,
    context: TenantContext,
    user_ids: Iterable[str],
    *,
    type: str,
    title: str,
    body: str,
    activity_id: uuid.UUID | None = None,
    link: str | None = None,
    source: str = "system",
    created_by: str | None = None,
) -> list[UserNotification]:
    """Store a notification for each person and push it to their devices after commit.

    Never raises: a notification that can't be sent must not undo what caused it.
    """
    wanted = [uid for uid in dict.fromkeys(user_ids) if uid and not uid.startswith("invite:")]
    if not wanted:
        return []
    active = set(
        await session.scalars(
            select(Membership.user_id).where(
                Membership.tenant_id == context.tenant_id,
                Membership.user_id.in_(wanted),
                Membership.is_active.is_(True),
            )
        )
    )
    recipients = [uid for uid in wanted if uid in active]
    if not recipients:
        return []
    try:
        async with session.begin_nested():
            _, rows = await UserNotificationRepository(session, context).create_batch(
                title=title.strip()[:TITLE_MAX],
                body=body.strip()[:BODY_MAX] or title.strip()[:TITLE_MAX],
                created_by=created_by or "atlas",
                audience="user" if len(recipients) == 1 else "all",
                recipient_user_ids=recipients[: UserNotificationRepository.MAX_FANOUT],
                type=type if type in NOTIFICATION_TYPES else "general",
                source=source,
                activity_id=activity_id,
                link=safe_link(link),
            )
    except Exception as exc:
        logger.warning("notification_failed", type=type, error=str(exc)[:200])
        return []
    if get_settings().web_push_enabled:
        push_after_commit(session, context.tenant_id, [row.id for row in rows])
    return rows


async def members_with_roles(
    session: AsyncSession, context: TenantContext, roles: Sequence[Role]
) -> list[str]:
    rows = await session.scalars(
        select(Membership.user_id).where(
            Membership.tenant_id == context.tenant_id,
            Membership.is_active.is_(True),
            Membership.role.in_(list(roles)),
            Membership.user_id.not_like("invite:%"),
        )
    )
    return list(rows)


# ------------------------------------------------------------ push subscriptions


class SubscriptionError(ValueError):
    pass


class PushSubscriptionRepository:
    """People's devices, scoped to the tenant (and to the person where it matters)."""

    def __init__(self, session: AsyncSession, context: TenantContext) -> None:
        self.session = session
        self.context = context

    async def upsert(
        self, user_id: str, *, endpoint: str, p256dh: str, auth: str, label: str | None
    ) -> PushSubscription:
        if not push_endpoint_allowed(endpoint):
            raise SubscriptionError("This browser's push service isn't supported")
        if not (40 <= len(p256dh) <= 200) or not (8 <= len(auth) <= 64):
            raise SubscriptionError("Invalid subscription keys")
        row = await self.session.scalar(
            select(PushSubscription).where(
                PushSubscription.tenant_id == self.context.tenant_id,
                PushSubscription.endpoint == endpoint,
            )
        )
        if row is None:
            count = await self.session.scalar(
                select(func.count())
                .select_from(PushSubscription)
                .where(
                    PushSubscription.tenant_id == self.context.tenant_id,
                    PushSubscription.user_id == user_id,
                )
            )
            if int(count or 0) >= MAX_DEVICES_PER_USER:
                oldest = await self.session.scalar(
                    select(PushSubscription)
                    .where(
                        PushSubscription.tenant_id == self.context.tenant_id,
                        PushSubscription.user_id == user_id,
                    )
                    .order_by(PushSubscription.updated_at.asc())
                    .limit(1)
                )
                if oldest is not None:
                    await self.session.delete(oldest)
            row = PushSubscription(
                id=new_id(),
                tenant_id=self.context.tenant_id,
                user_id=user_id,
                endpoint=endpoint,
                p256dh=p256dh,
                auth=auth,
            )
            self.session.add(row)
        # A browser belongs to whoever signed in on it last.
        row.user_id = user_id
        row.p256dh = p256dh
        row.auth = auth
        row.label = (label or "").strip()[:120]
        row.failures = 0
        row.updated_at = datetime.now(UTC)
        await self.session.flush()
        return row

    async def remove_endpoint(self, user_id: str, endpoint: str) -> int:
        result = await self.session.execute(
            delete(PushSubscription).where(
                PushSubscription.tenant_id == self.context.tenant_id,
                PushSubscription.user_id == user_id,
                PushSubscription.endpoint == endpoint,
            )
        )
        return int(result.rowcount or 0)  # type: ignore[attr-defined]

    async def list(self, user_id: str | None = None) -> Sequence[PushSubscription]:
        statement = select(PushSubscription).where(
            PushSubscription.tenant_id == self.context.tenant_id
        )
        if user_id is not None:
            statement = statement.where(PushSubscription.user_id == user_id)
        rows = await self.session.scalars(statement.order_by(PushSubscription.updated_at.desc()))
        return rows.all()

    async def get(self, subscription_id: uuid.UUID) -> PushSubscription | None:
        return await self.session.scalar(
            select(PushSubscription).where(
                PushSubscription.tenant_id == self.context.tenant_id,
                PushSubscription.id == subscription_id,
            )
        )

    async def count(self, user_ids: Sequence[str] | None = None) -> int:
        statement = (
            select(func.count())
            .select_from(PushSubscription)
            .where(PushSubscription.tenant_id == self.context.tenant_id)
        )
        if user_ids is not None:
            statement = statement.where(PushSubscription.user_id.in_(list(user_ids)))
        return int(await self.session.scalar(statement) or 0)
