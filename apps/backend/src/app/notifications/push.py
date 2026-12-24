"""Web Push: notifications on a person's devices, even when Atlas isn't open.

A browser that turns on notifications hands Atlas a push subscription: an
endpoint at its vendor's push service (Google, Mozilla, Apple, Microsoft)
and two keys. To push, Atlas encrypts the message for that browser
(RFC 8291, aes128gcm) and posts it to the endpoint, signed with Atlas's VAPID
key (RFC 8292) so the push service knows who is sending.

Only endpoints at known push services are accepted, so a subscription can't
be used to make Atlas call an arbitrary URL. Endpoints the push service says
are gone (404/410) are deleted; ones that keep failing are dropped too.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import time
import uuid
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlsplit

import http_ece  # type: ignore[import-untyped]
import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from sqlalchemy import delete, select
from sqlalchemy import event as sa_event
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logging import get_logger
from app.core.settings import Settings, get_settings
from app.credentials.provider import EncryptedEnvelope, LocalFernetCipher
from app.db import session as db_session
from app.db.models import Membership, PushSubscription, Tenant, UserNotification, WebPushKey

logger = get_logger(__name__)

# Push services browsers use. Anything else is refused at subscribe time.
PUSH_HOSTS = (
    "fcm.googleapis.com",
    "updates.push.services.mozilla.com",
    "web.push.apple.com",
)
PUSH_HOST_SUFFIXES = (
    ".push.services.mozilla.com",
    ".notify.windows.com",
    ".push.apple.com",
)
MAX_FAILURES = 5
TTL_SECONDS = 24 * 3600
_SEND_TIMEOUT = httpx.Timeout(10.0)


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def b64url_decode(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def push_endpoint_allowed(endpoint: str) -> bool:
    try:
        parts = urlsplit(endpoint)
    except ValueError:
        return False
    host = (parts.hostname or "").lower()
    if parts.scheme != "https" or parts.username or parts.password:
        return False
    if parts.port not in (None, 443):
        return False
    return host in PUSH_HOSTS or any(host.endswith(suffix) for suffix in PUSH_HOST_SUFFIXES)


# ----------------------------------------------------------------- VAPID key


@dataclass(frozen=True)
class VapidKey:
    private_key: ec.EllipticCurvePrivateKey
    public_key: str  # base64url of the uncompressed P-256 point, as browsers want it


_vapid: VapidKey | None = None
_vapid_lock = asyncio.Lock()


def _cipher(settings: Settings) -> LocalFernetCipher:
    return LocalFernetCipher(
        settings.encryption_key.get_secret_value(),
        settings.encryption_key_version,
        previous_keys=settings.encryption_previous_keys,
    )


def _public_b64(private: ec.EllipticCurvePrivateKey) -> str:
    return b64url(
        private.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
    )


async def vapid_key(settings: Settings | None = None) -> VapidKey:
    """Atlas's VAPID key, made (and stored encrypted) the first time it is needed."""
    global _vapid
    if _vapid is not None:
        return _vapid
    settings = settings or get_settings()
    async with _vapid_lock:
        if _vapid is not None:
            return _vapid
        async with db_session.SessionFactory() as session:
            row = await session.scalar(select(WebPushKey).order_by(WebPushKey.id.desc()))
            if row is None:
                private = ec.generate_private_key(ec.SECP256R1())
                pem = private.private_bytes(
                    serialization.Encoding.PEM,
                    serialization.PrivateFormat.PKCS8,
                    serialization.NoEncryption(),
                ).decode()
                envelope = _cipher(settings).encrypt(pem)
                row = WebPushKey(
                    public_key=_public_b64(private),
                    private_key_encrypted=envelope.ciphertext,
                    key_version=envelope.key_version,
                    created_at=datetime.now(UTC),
                )
                session.add(row)
                await session.commit()
            pem = _cipher(settings).decrypt(
                EncryptedEnvelope(row.private_key_encrypted, row.key_version)
            )
            loaded = serialization.load_pem_private_key(pem.encode(), password=None)
            assert isinstance(loaded, ec.EllipticCurvePrivateKey)
            _vapid = VapidKey(loaded, row.public_key)
        return _vapid


def reset_vapid_cache() -> None:
    global _vapid
    _vapid = None


def _contact(settings: Settings) -> str:
    """VAPID ``sub``: who to contact about these pushes. Apple wants https or mailto."""
    url = settings.app_public_url.strip().rstrip("/")
    return url if url.startswith("https://") else "mailto:noreply@atlas.local"


def vapid_authorization(endpoint: str, key: VapidKey, settings: Settings) -> str:
    parts = urlsplit(endpoint)
    header = b64url(json.dumps({"typ": "JWT", "alg": "ES256"}).encode())
    claims = b64url(
        json.dumps(
            {
                "aud": f"{parts.scheme}://{parts.netloc}",
                "exp": int(time.time()) + 12 * 3600,
                "sub": _contact(settings),
            }
        ).encode()
    )
    signing_input = f"{header}.{claims}".encode()
    der = key.private_key.sign(signing_input, ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der)
    signature = b64url(r.to_bytes(32, "big") + s.to_bytes(32, "big"))
    return f"vapid t={header}.{claims}.{signature}, k={key.public_key}"


def encrypt_payload(payload: bytes, *, p256dh: str, auth: str) -> bytes:
    """RFC 8291 message encryption for one browser (aes128gcm)."""
    server_key = ec.generate_private_key(ec.SECP256R1())
    return bytes(
        http_ece.encrypt(
            payload,
            salt=os.urandom(16),
            private_key=server_key,
            dh=b64url_decode(p256dh),
            auth_secret=b64url_decode(auth),
            version="aes128gcm",
        )
    )


async def send_one(
    client: httpx.AsyncClient,
    subscription: PushSubscription,
    payload: dict[str, Any],
    key: VapidKey,
    settings: Settings,
) -> int:
    """Post one push. Returns the push service's HTTP status (0 if it couldn't be reached)."""
    if not push_endpoint_allowed(subscription.endpoint):
        return 410
    body = encrypt_payload(
        json.dumps(payload).encode(), p256dh=subscription.p256dh, auth=subscription.auth
    )
    try:
        response = await client.post(
            subscription.endpoint,
            content=body,
            headers={
                "Authorization": vapid_authorization(subscription.endpoint, key, settings),
                "Content-Encoding": "aes128gcm",
                "Content-Type": "application/octet-stream",
                "TTL": str(TTL_SECONDS),
                "Urgency": "normal",
            },
        )
    except httpx.HTTPError as exc:
        logger.warning("web_push_unreachable", host=urlsplit(subscription.endpoint).hostname,
                       error=type(exc).__name__)
        return 0
    return response.status_code


# ----------------------------------------------------------------- delivery


def open_path(
    notification: UserNotification, *, tenant_slug: str, admin: bool
) -> str:
    """Where opening the notification goes, as an in-app path."""
    if notification.link:
        return notification.link
    if notification.activity_id:
        if admin:
            return f"/admin/activities/{notification.activity_id}"
        return f"/t/{tenant_slug}/chat?activity={notification.activity_id}"
    return "/admin" if admin else f"/t/{tenant_slug}/chat"


async def deliver(tenant_id: uuid.UUID, notification_ids: Sequence[uuid.UUID]) -> int:
    """Push these notifications to their recipients' devices. Returns pushes accepted."""
    settings = get_settings()
    if not settings.web_push_enabled or not notification_ids:
        return 0
    async with db_session.SessionFactory() as session, session.begin():
        await db_session.apply_tenant_guc(session, tenant_id)
        rows = (
            await session.scalars(
                select(UserNotification).where(
                    UserNotification.tenant_id == tenant_id,
                    UserNotification.id.in_(list(notification_ids)),
                )
            )
        ).all()
        by_user: dict[str, list[UserNotification]] = defaultdict(list)
        for row in rows:
            by_user[row.user_id].append(row)
        if not by_user:
            return 0
        subscriptions = (
            await session.scalars(
                select(PushSubscription).where(
                    PushSubscription.tenant_id == tenant_id,
                    PushSubscription.user_id.in_(list(by_user)),
                )
            )
        ).all()
        if not subscriptions:
            return 0
        key = await vapid_key(settings)
        slug = await session.scalar(select(Tenant.slug).where(Tenant.id == tenant_id)) or ""
        admins = set(
            await session.scalars(
                select(Membership.user_id).where(
                    Membership.tenant_id == tenant_id,
                    Membership.user_id.in_(list(by_user)),
                    Membership.role.in_(("tenant_admin", "platform_admin")),
                )
            )
        )
        accepted = 0
        gone: list[uuid.UUID] = []
        async with httpx.AsyncClient(timeout=_SEND_TIMEOUT, follow_redirects=False) as client:
            for subscription in subscriptions:
                for row in by_user[subscription.user_id]:
                    payload = {
                        "id": str(row.id),
                        "title": row.title[:80],
                        "body": row.body[:240],
                        "url": open_path(
                            row, tenant_slug=slug, admin=subscription.user_id in admins
                        ),
                    }
                    status = await send_one(client, subscription, payload, key, settings)
                    if status in (404, 410):
                        gone.append(subscription.id)
                        break
                    if 200 <= status < 300:
                        accepted += 1
                        subscription.failures = 0
                        subscription.last_sent_at = datetime.now(UTC)
                    else:
                        subscription.failures += 1
                if subscription.failures >= MAX_FAILURES:
                    gone.append(subscription.id)
        if gone:
            await session.execute(
                delete(PushSubscription).where(
                    PushSubscription.tenant_id == tenant_id, PushSubscription.id.in_(gone)
                )
            )
        return accepted


# ----------------------------------------------------------------- after commit

_tasks: set[asyncio.Task[Any]] = set()


def push_after_commit(
    session: AsyncSession, tenant_id: uuid.UUID, ids: Sequence[uuid.UUID]
) -> None:
    """Push these notifications once (and only if) the transaction commits."""
    pending: dict[uuid.UUID, list[uuid.UUID]] = session.info.setdefault("push_pending", {})
    first = not pending
    pending.setdefault(tenant_id, []).extend(ids)
    if not first:
        return

    def _after_commit(_sync_session: Any) -> None:
        batches = session.info.pop("push_pending", {})
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        for tenant, notification_ids in batches.items():
            task = loop.create_task(_deliver_safely(tenant, list(notification_ids)))
            _tasks.add(task)
            task.add_done_callback(_tasks.discard)

    def _after_rollback(_sync_session: Any) -> None:
        session.info.pop("push_pending", None)

    sa_event.listen(session.sync_session, "after_commit", _after_commit, once=True)
    sa_event.listen(session.sync_session, "after_rollback", _after_rollback, once=True)


async def _deliver_safely(tenant_id: uuid.UUID, ids: list[uuid.UUID]) -> None:
    try:
        await deliver(tenant_id, ids)
    except Exception as exc:  # a failed push never breaks the request that caused it
        logger.warning("web_push_delivery_failed", error=str(exc)[:300])


async def drain_pending() -> None:
    """Wait for pushes started by recent commits (tests and shutdown)."""
    if _tasks:
        await asyncio.gather(*list(_tasks), return_exceptions=True)
