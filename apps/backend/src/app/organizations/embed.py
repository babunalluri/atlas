"""Embedding the workspace in another app (the organization's Embed tab).

The host page frames ``/<locale>/embed/workspace/<org>`` and hands it a token by
``postMessage``. The embedded page only listens to the organization's allowed origins.
Atlas then checks the token one of two ways:

- **Token sign-in**: Atlas calls the host's verify URL with the token (https, public
  address, no redirects, a time limit). 401 or 403 means not signed in. The user id
  comes from a field of the JSON answer, or a template such as ``{user}@{domain}``.
- **OIDC id_token sign-in**: the token is checked against the organization's OIDC
  settings (signature, issuer, audience, expiry).

Either way the person must already be an active member of this organization, matched
by email (or Atlas user id). Embedded sessions get no refresh cookie, last at most
``SESSION_HOURS`` and end at once when the embed settings are removed.
"""

from __future__ import annotations

import json
import re
import uuid
from datetime import timedelta
from typing import Any
from urllib.parse import urlsplit

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import AuthUser, Membership, OrgEmbedSettings, Tenant
from app.db.session import apply_tenant_guc
from app.organizations.outbound import FetchFailed, SafeClient, UnsafeUrl, require_https

SESSION_HOURS = 8
SESSION_LIFETIME = timedelta(hours=SESSION_HOURS)
EMBED_METHOD = "embed"
MAX_ORIGINS = 20
MAX_HEADERS = 10
_TEMPLATE_FIELD = re.compile(r"\{([A-Za-z_][A-Za-z0-9_]{0,63})\}")
_LOCAL_HOSTS = {"localhost", "127.0.0.1", "[::1]"}
_BLOCKED_HEADERS = {"host", "content-length", "connection", "transfer-encoding", "authorization"}


class EmbedError(ValueError):
    """Settings an admin can fix, or a verify call that failed (message safe to show admins)."""


def clean_origins(values: list[str]) -> list[str]:
    """Origins only: scheme, host and optional port. https, except on localhost."""
    cleaned: list[str] = []
    for value in values:
        text = value.strip().rstrip("/")
        if not text:
            continue
        parts = urlsplit(text)
        host = (parts.hostname or "").lower()
        if (
            parts.scheme not in {"https", "http"}
            or not host
            or parts.path
            or parts.query
            or parts.fragment
            or parts.username
            or "*" in text
        ):
            raise EmbedError(f"{text} is not an origin (like https://app.example.com)")
        netloc_host = f"[{host}]" if ":" in host else host
        if parts.scheme == "http" and netloc_host not in _LOCAL_HOSTS:
            raise EmbedError(f"{text} must use https (http only on localhost)")
        origin = f"{parts.scheme}://{netloc_host}" + (f":{parts.port}" if parts.port else "")
        if origin not in cleaned:
            cleaned.append(origin)
    if len(cleaned) > MAX_ORIGINS:
        raise EmbedError(f"Up to {MAX_ORIGINS} origins")
    return cleaned


def clean_headers(values: dict[str, str]) -> dict[str, str]:
    cleaned: dict[str, str] = {}
    for key, value in values.items():
        name = key.strip()
        if not name:
            continue
        if not re.fullmatch(r"[A-Za-z0-9-]{1,64}", name) or name.lower() in _BLOCKED_HEADERS:
            raise EmbedError(f"{name} can't be sent as a header")
        if len(value) > 2000 or "\n" in value or "\r" in value:
            raise EmbedError(f"{name} value is not allowed")
        cleaned[name] = value
    if len(cleaned) > MAX_HEADERS:
        raise EmbedError(f"Up to {MAX_HEADERS} headers")
    return cleaned


def clean_template(value: str) -> str:
    text = value.strip()
    if text and not _TEMPLATE_FIELD.search(text):
        raise EmbedError("The template must use at least one {field}")
    if "{" in _TEMPLATE_FIELD.sub("", text) or "}" in _TEMPLATE_FIELD.sub("", text):
        raise EmbedError("Template fields look like {user}")
    return text


def check_verify_url(value: str) -> str:
    try:
        return require_https(value)
    except UnsafeUrl as exc:
        raise EmbedError(f"Verify URL: {exc}") from exc


def user_id_from_answer(row: OrgEmbedSettings, answer: Any) -> str | None:
    """The user id the verify answer names, or None."""
    if not isinstance(answer, dict):
        return None
    if row.user_id_template:
        values: dict[str, str] = {}
        for name in _TEMPLATE_FIELD.findall(row.user_id_template):
            value = answer.get(name)
            if not isinstance(value, str | int) or isinstance(value, bool) or str(value) == "":
                return None
            values[name] = str(value)
        user_id = _TEMPLATE_FIELD.sub(lambda match: values[match.group(1)], row.user_id_template)
    else:
        current: Any = answer
        for part in (row.user_id_field or "sub").split("."):
            if not isinstance(current, dict):
                return None
            current = current.get(part)
        if not isinstance(current, str | int) or isinstance(current, bool):
            return None
        user_id = str(current)
    user_id = user_id.strip()
    if row.lowercase_user_id:
        user_id = user_id.lower()
    return user_id[:320] or None


async def verify_host_token(
    row: OrgEmbedSettings,
    token: str,
    headers: dict[str, str],
    client: SafeClient | None = None,
) -> str | None:
    """The user id the host vouches for; None when the host says the token isn't signed in."""
    if not row.verify_url:
        raise EmbedError("No verify URL")
    client = client or SafeClient(timeout=float(max(1, min(10, row.timeout_seconds))))
    sent = {**headers, "Authorization": f"Bearer {token}"}
    try:
        reply = await client.request(
            row.verify_method,
            row.verify_url,
            headers=sent,
            json_body={"token": token} if row.verify_method == "POST" else None,
        )
    except (FetchFailed, UnsafeUrl) as exc:
        raise EmbedError(f"Verify URL: {exc}") from exc
    if reply.status in (401, 403):
        return None
    if reply.status != 200:
        raise EmbedError(f"Verify URL answered {reply.status}")
    try:
        answer = reply.json()
    except FetchFailed as exc:
        raise EmbedError("Verify URL did not answer JSON") from exc
    return user_id_from_answer(row, answer)


async def member_for(
    db: AsyncSession, tenant: Tenant, user_id: str
) -> tuple[AuthUser, Membership] | None:
    """An active member of this organization (with an active account) for the id or email."""
    await apply_tenant_guc(db, tenant.id)
    value = user_id.strip()
    membership = await db.scalar(
        select(Membership).where(
            Membership.tenant_id == tenant.id,
            Membership.is_active.is_(True),
            or_(func.lower(Membership.email) == value.lower(), Membership.user_id == value),
        )
    )
    if membership is None:
        return None
    try:
        account_id = uuid.UUID(membership.user_id)
    except ValueError:
        return None
    user = await db.get(AuthUser, account_id)
    if user is None or not user.is_active or user.platform_admin:
        return None
    if user.org_id != tenant.auth_org_id:
        return None
    return user, membership


def encode_headers(values: dict[str, str]) -> str:
    return json.dumps(values, separators=(",", ":"), sort_keys=True)


def decode_headers(value: str) -> dict[str, str]:
    try:
        loaded = json.loads(value)
    except ValueError:
        return {}
    return {str(k): str(v) for k, v in loaded.items()} if isinstance(loaded, dict) else {}
