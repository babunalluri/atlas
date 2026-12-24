"""API keys: minting, hashing, and turning a presented key into a TenantContext.

A key acts as one person (personal) or one service account. Every request re-checks
the key (active, not expired), the subject (still a member and turned on, or a service
account that is turned on) and caps the key's role at what the subject holds now, so
taking access away from a person or account takes it away from their keys at once.
"""

from __future__ import annotations

import base64
import hashlib
import secrets
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from sqlalchemy import select, text

from app.db.models import ApiKey, AuthUser, Membership, Role, ServiceAccount, Tenant
from app.db.session import SessionFactory
from app.tenancy.context import TenantContext

PAT_PREFIX = "agno_pat_"
SUBJECT_USER = "user"
SUBJECT_SERVICE_ACCOUNT = "service_account"
# The only scopes a key carries: MCP is reached by scope rather than by role.
MCP_SCOPES = ("mcp:access", "mcp:read", "mcp:run", "mcp:sessions:read")
# Roles a service account may hold (support desks are for people).
SERVICE_ACCOUNT_ROLES = (Role.end_user, Role.builder, Role.tenant_admin)
_LAST_USED_EVERY = timedelta(seconds=60)

_KEY_ROLES: dict[Role, tuple[Role, ...]] = {
    Role.end_user: (Role.end_user,),
    Role.support_l1: (Role.end_user, Role.support_l1),
    Role.support_l2: (Role.end_user, Role.support_l1, Role.support_l2),
    Role.builder: (Role.end_user, Role.builder),
    Role.tenant_admin: (
        Role.end_user,
        Role.builder,
        Role.support_l1,
        Role.support_l2,
        Role.tenant_admin,
    ),
}


def key_roles_for(subject_role: Role | None, subject_type: str = SUBJECT_USER) -> tuple[Role, ...]:
    """The roles a key may carry for a subject holding ``subject_role``.

    Never more than the subject holds; never platform admin (a key is for one workspace).
    """
    if subject_role is None:
        return ()
    if subject_role == Role.platform_admin:
        subject_role = Role.tenant_admin
    roles = _KEY_ROLES.get(subject_role, (Role.end_user,))
    if subject_type == SUBJECT_SERVICE_ACCOUNT:
        roles = tuple(role for role in roles if role in SERVICE_ACCOUNT_ROLES)
    return roles


@dataclass(frozen=True, slots=True)
class MintedKey:
    token: str
    key_prefix: str
    key_hash: str


def hash_api_key(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def mint_api_key(tenant_id: uuid.UUID) -> MintedKey:
    tenant_hint = base64.urlsafe_b64encode(tenant_id.bytes).decode("ascii").rstrip("=")
    secret = secrets.token_urlsafe(32)
    token = f"{PAT_PREFIX}{tenant_hint}_{secret}"
    return MintedKey(
        token=token,
        # Enough to tell keys apart in a list; the tenant part is the same for all.
        key_prefix=f"{PAT_PREFIX}…{secret[:8]}",
        key_hash=hash_api_key(token),
    )


# A tenant id is 16 bytes: always 22 characters of unpadded URL-safe base64. Those
# characters include "_" and "-", so the key is split by length, never on "_".
_TENANT_HINT_LENGTH = 22


def _tenant_id_from_token(token: str) -> uuid.UUID:
    if not token.startswith(PAT_PREFIX):
        raise ValueError("Not an API key")
    rest = token[len(PAT_PREFIX) :]
    tenant_hint, separator, secret = (
        rest[:_TENANT_HINT_LENGTH],
        rest[_TENANT_HINT_LENGTH : _TENANT_HINT_LENGTH + 1],
        rest[_TENANT_HINT_LENGTH + 1 :],
    )
    if len(tenant_hint) != _TENANT_HINT_LENGTH or separator != "_" or not secret:
        raise ValueError("Malformed API key")
    raw = base64.urlsafe_b64decode((tenant_hint + "==").encode("ascii"))
    if len(raw) != 16:
        raise ValueError("Malformed tenant hint")
    return uuid.UUID(bytes=raw)


def aware(value: datetime | None) -> datetime | None:
    if value is not None and value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value


def key_expired(key: ApiKey, now: datetime | None = None) -> bool:
    expires_at = aware(key.expires_at)
    return expires_at is not None and expires_at <= (now or datetime.now(UTC))


async def authenticate_api_key(token: str) -> TenantContext | None:
    """The context a key acts with, or None when it must be refused."""
    try:
        tenant_id = _tenant_id_from_token(token)
    except (ValueError, TypeError):
        return None

    key_hash = hash_api_key(token)
    now = datetime.now(UTC)
    async with SessionFactory() as session:
        if session.bind and session.bind.dialect.name == "postgresql":
            await session.execute(
                text("SELECT set_config('app.tenant_id', :tenant_id, true)"),
                {"tenant_id": str(tenant_id)},
            )
        key = await session.scalar(
            select(ApiKey).where(ApiKey.tenant_id == tenant_id, ApiKey.key_hash == key_hash)
        )
        if key is None or not key.is_active or key_expired(key, now):
            return None
        tenant = await session.scalar(
            select(Tenant).where(Tenant.id == tenant_id, Tenant.is_active.is_(True))
        )
        if tenant is None:
            return None

        subject_role: Role | None = None
        if key.subject_type == SUBJECT_SERVICE_ACCOUNT:
            try:
                account_id = uuid.UUID(key.subject_id)
            except ValueError:
                return None
            account = await session.scalar(
                select(ServiceAccount).where(
                    ServiceAccount.tenant_id == tenant_id,
                    ServiceAccount.id == account_id,
                )
            )
            if account is None or not account.is_active:
                return None
            subject_role = account.role
            user_id = f"sa:{account.id}"
            principal_type = "service_account"
        elif key.subject_type == SUBJECT_USER:
            membership = await session.scalar(
                select(Membership).where(
                    Membership.tenant_id == tenant_id,
                    Membership.user_id == key.subject_id,
                )
            )
            if membership is None or not membership.is_active:
                return None
            try:
                account_uuid = uuid.UUID(key.subject_id)
            except ValueError:
                account_uuid = None
            if account_uuid is not None:
                person = await session.get(AuthUser, account_uuid)
                if person is not None and not person.is_active:
                    return None
            subject_role = membership.role
            user_id = key.subject_id
            principal_type = "user"
        else:
            return None

        allowed = key_roles_for(subject_role, key.subject_type)
        role = key.role if key.role in allowed else Role.end_user
        last_used = aware(key.last_used_at)
        if last_used is None or now - last_used >= _LAST_USED_EVERY:
            key.last_used_at = now
            await session.commit()
        return TenantContext(
            tenant_id=tenant.id,
            user_id=user_id,
            role=role,
            auth_org_id=tenant.auth_org_id,
            scopes=tuple(scope for scope in key.scopes or [] if scope in MCP_SCOPES),
            principal_type=principal_type,
            api_key_id=key.id,
            read_only=bool(key.read_only),
        )
