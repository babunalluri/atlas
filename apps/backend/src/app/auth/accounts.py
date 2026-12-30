"""Atlas accounts: users, sign-in, sessions, refresh tokens and one-time links.

Everything here works on the global ``auth_*`` tables. Secrets never leave this
module in a form that could be replayed from the database: passwords are
Argon2id hashes, refresh tokens and one-time links are SHA-256 hashes.
"""

from __future__ import annotations

import hashlib
import secrets
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import passwords
from app.auth.tokens import mint_access_token
from app.core.settings import Settings, get_settings
from app.db.models import (
    AuthActionToken,
    AuthExternalIdentity,
    AuthRefreshToken,
    AuthSession,
    AuthSupportGrant,
    AuthUser,
    Membership,
    Role,
    Tenant,
)
from app.db.session import apply_tenant_guc

# A refresh token used again within this window is treated as two tabs refreshing
# at once, not theft: the session continues on a new token instead of ending.
REFRESH_REUSE_GRACE_SECONDS = 20
RESET_TTL = timedelta(minutes=30)
INVITE_TTL = timedelta(days=7)


class AccountError(Exception):
    def __init__(self, message: str, status_code: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code


class AccountExistsError(AccountError):
    def __init__(self) -> None:
        super().__init__("This email is already in use.", 409)


class InvalidCredentialsError(AccountError):
    def __init__(self) -> None:
        super().__init__("Invalid username or password", 401)


class SessionEndedError(AccountError):
    def __init__(self) -> None:
        super().__init__("Session expired", 401)


@dataclass(slots=True)
class IssuedSession:
    session: AuthSession
    user: AuthUser
    refresh_token: str


def now() -> datetime:
    return datetime.now(UTC)


def aware(value: datetime | None) -> datetime | None:
    """SQLite hands back naive datetimes; every stored time is UTC."""
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def normalize_email(email: str) -> str:
    cleaned = (email or "").strip().lower()
    if "@" not in cleaned or len(cleaned) > 320:
        raise AccountError("A valid email is required")
    return cleaned


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def parse_user_id(user_id: str | uuid.UUID | None) -> uuid.UUID | None:
    if isinstance(user_id, uuid.UUID):
        return user_id
    try:
        return uuid.UUID(str(user_id))
    except (TypeError, ValueError):
        return None


# ---- users ---------------------------------------------------------------------------------


async def get_user(db: AsyncSession, user_id: str | uuid.UUID | None) -> AuthUser | None:
    parsed = parse_user_id(user_id)
    return await db.get(AuthUser, parsed) if parsed else None


async def find_by_email(db: AsyncSession, email: str) -> AuthUser | None:
    try:
        normalized = normalize_email(email)
    except AccountError:
        return None
    return await db.scalar(select(AuthUser).where(AuthUser.email == normalized))


async def organization_off(db: AsyncSession, user: AuthUser) -> bool:
    """Whether the person's organization has been made inactive (platform admins excepted).

    An organization that has no workspace yet is not "off": its people sign in to set one up.
    """
    if user.platform_admin or not user.org_id:
        return False
    active = await db.scalar(select(Tenant.is_active).where(Tenant.auth_org_id == user.org_id))
    return active is False


async def create_user(
    db: AsyncSession,
    *,
    email: str,
    display_name: str,
    password: str | None,
    org_id: str | None,
    platform_admin: bool = False,
    email_verified: bool = True,
    user_id: uuid.UUID | None = None,
    password_hash: str | None = None,
) -> AuthUser:
    normalized = normalize_email(email)
    if await find_by_email(db, normalized) is not None:
        raise AccountExistsError()
    if password is not None:
        try:
            secret = passwords.validate_password(password)
        except ValueError as exc:
            raise AccountError(str(exc)) from exc
        password_hash = passwords.hash_password(secret)
    user = AuthUser(
        id=user_id or uuid.uuid4(),
        email=normalized,
        display_name=(display_name or "").strip() or normalized.split("@", 1)[0],
        password_hash=password_hash,
        org_id=(org_id or "").strip() or None,
        platform_admin=platform_admin,
        is_active=True,
        email_verified=email_verified,
        password_changed_at=now() if password_hash else None,
    )
    db.add(user)
    await db.flush()
    return user


async def set_password(
    db: AsyncSession,
    user: AuthUser,
    password: str,
    *,
    keep_session_id: uuid.UUID | None = None,
    reason: str = "password_changed",
) -> None:
    """Replace the password and end every other session (they may know the old one)."""
    try:
        secret = passwords.validate_password(password)
    except ValueError as exc:
        raise AccountError(str(exc)) from exc
    user.password_hash = passwords.hash_password(secret)
    user.password_changed_at = now()
    user.failed_logins = 0
    user.locked_until = None
    await revoke_user_sessions(db, user.id, reason, keep_session_id=keep_session_id)
    await db.flush()


# Wrong passwords lock an account for the address they came from. Locking it for
# everyone takes this many times as many, from all addresses together: enough to stop
# guessing spread over many machines, too many for one stranger to lock someone out.
ACCOUNT_LOCK_FACTOR = 10


async def authenticate(
    db: AsyncSession,
    email: str,
    password: str,
    settings: Settings | None = None,
    *,
    source: str | None = None,
) -> AuthUser:
    """The user for these credentials, or ``InvalidCredentialsError``.

    Unknown accounts, wrong passwords, disabled and locked accounts, and people whose
    organization is inactive all fail the same way and take the same time, so the answer
    reveals nothing. ``source`` (the
    caller's address) keeps one address's failures from locking the account for all.
    """
    from app.core.rate_limit import limiter

    settings = settings or get_settings()
    user = await find_by_email(db, email)
    candidate = password.strip()
    if user is None:
        passwords.verify_password(None, candidate)
        raise InvalidCredentialsError()
    window = settings.auth_lockout_minutes * 60
    source_key = f"auth-fail:{user.id}:{source}" if source else None
    source_locked = (
        source_key is not None
        and await limiter.async_count(source_key, window_seconds=window)
        >= settings.auth_max_failed_logins
    )
    locked = aware(user.locked_until)
    if source_locked or (locked is not None and locked > now()):
        passwords.verify_password(None, candidate)
        raise InvalidCredentialsError()
    if not passwords.verify_password(user.password_hash, candidate) or not user.is_active:
        if source_key is not None:
            await limiter.async_count(source_key, window_seconds=window, add=True)
        user.failed_logins = (user.failed_logins or 0) + 1
        limit = settings.auth_max_failed_logins * (ACCOUNT_LOCK_FACTOR if source_key else 1)
        if user.failed_logins >= limit:
            user.locked_until = now() + timedelta(minutes=settings.auth_lockout_minutes)
            user.failed_logins = 0
        await db.flush()
        raise InvalidCredentialsError()
    if await organization_off(db, user):
        raise InvalidCredentialsError()
    if user.password_hash and passwords.needs_rehash(user.password_hash):
        user.password_hash = passwords.hash_password(candidate)
    user.failed_logins = 0
    user.locked_until = None
    return user


# ---- sessions ------------------------------------------------------------------------------


def _new_refresh(session: AuthSession) -> tuple[str, AuthRefreshToken]:
    plain = secrets.token_urlsafe(48)
    return plain, AuthRefreshToken(
        id=uuid.uuid4(), session_id=session.id, token_hash=token_hash(plain), created_at=now()
    )


async def start_session(
    db: AsyncSession,
    user: AuthUser,
    *,
    method: str,
    user_agent: str | None,
    ip: str | None,
    settings: Settings | None = None,
    lifetime: timedelta | None = None,
) -> IssuedSession:
    """A new signed-in session. ``lifetime`` caps it below the usual maximum (embedding)."""
    settings = settings or get_settings()
    started = now()
    expires = started + timedelta(days=settings.auth_session_max_days)
    if lifetime is not None:
        expires = min(expires, started + lifetime)
    session = AuthSession(
        id=uuid.uuid4(),
        user_id=user.id,
        method=method,
        user_agent=(user_agent or "")[:255] or None,
        ip=(ip or "")[:64] or None,
        created_at=started,
        last_seen_at=started,
        idle_expires_at=min(expires, started + timedelta(days=settings.auth_session_idle_days)),
        expires_at=expires,
    )
    db.add(session)
    # No ORM relationship orders these inserts: write the session before its token.
    await db.flush()
    plain, row = _new_refresh(session)
    db.add(row)
    user.last_login_at = started
    await db.flush()
    return IssuedSession(session, user, plain)


def _session_live(session: AuthSession | None, at: datetime) -> bool:
    if session is None or session.revoked_at is not None:
        return False
    expires = aware(session.expires_at)
    idle = aware(session.idle_expires_at)
    return bool(expires and idle and at < expires and at < idle)


async def rotate_refresh(
    db: AsyncSession, refresh_token: str, settings: Settings | None = None
) -> IssuedSession:
    """Swap a refresh token for a new one. A replayed old token ends the session."""
    settings = settings or get_settings()
    row = await db.scalar(
        select(AuthRefreshToken).where(AuthRefreshToken.token_hash == token_hash(refresh_token))
    )
    if row is None:
        raise SessionEndedError()
    session = await db.get(AuthSession, row.session_id)
    at = now()
    if not _session_live(session, at):
        raise SessionEndedError()
    assert session is not None
    user = await db.get(AuthUser, session.user_id)
    if user is None or not user.is_active:
        await revoke_session(db, session.id, "user_disabled")
        raise SessionEndedError()
    used = aware(row.used_at)
    if used is not None:
        if (at - used).total_seconds() > REFRESH_REUSE_GRACE_SECONDS:
            # Someone already traded this token in a while ago: likely a stolen copy.
            await revoke_session(db, session.id, "refresh_token_reuse")
            raise SessionEndedError()
    else:
        claimed = await db.execute(
            update(AuthRefreshToken)
            .where(AuthRefreshToken.id == row.id, AuthRefreshToken.used_at.is_(None))
            .values(used_at=at)
            .execution_options(synchronize_session=False)
        )
        if claimed.rowcount != 1:
            # Another request redeemed this token a moment ago: two tabs opening at once,
            # or a page that moved on while its refresh was on the way. That is a reuse
            # inside the grace window, not a stolen copy, so it gets a sibling the same way.
            used = aware(
                await db.scalar(
                    select(AuthRefreshToken.used_at).where(AuthRefreshToken.id == row.id)
                )
            )
            if used is None or (at - used).total_seconds() > REFRESH_REUSE_GRACE_SECONDS:
                raise SessionEndedError()
        else:
            # A token reused inside the grace window got a sibling of its own. Redeeming
            # any token uses up the others, so the session keeps one chain: a sibling that
            # turns up later (a copy taken while two tabs refreshed) counts as reuse and
            # ends it.
            await db.execute(
                update(AuthRefreshToken)
                .where(
                    AuthRefreshToken.session_id == session.id,
                    AuthRefreshToken.id != row.id,
                    AuthRefreshToken.used_at.is_(None),
                )
                .values(used_at=at)
                .execution_options(synchronize_session=False)
            )
    plain, fresh = _new_refresh(session)
    db.add(fresh)
    session.last_seen_at = at
    session.idle_expires_at = min(
        aware(session.expires_at) or at, at + timedelta(days=settings.auth_session_idle_days)
    )
    await db.flush()
    return IssuedSession(session, user, plain)


async def session_for_refresh(db: AsyncSession, refresh_token: str) -> AuthSession | None:
    row = await db.scalar(
        select(AuthRefreshToken).where(AuthRefreshToken.token_hash == token_hash(refresh_token))
    )
    return await db.get(AuthSession, row.session_id) if row else None


async def revoke_session(db: AsyncSession, session_id: uuid.UUID, reason: str) -> None:
    await db.execute(
        update(AuthSession)
        .where(AuthSession.id == session_id, AuthSession.revoked_at.is_(None))
        .values(revoked_at=now(), revoke_reason=reason[:64])
        .execution_options(synchronize_session=False)
    )


async def revoke_user_sessions(
    db: AsyncSession,
    user_id: uuid.UUID,
    reason: str,
    *,
    keep_session_id: uuid.UUID | None = None,
) -> None:
    statement = update(AuthSession).where(
        AuthSession.user_id == user_id, AuthSession.revoked_at.is_(None)
    )
    if keep_session_id is not None:
        statement = statement.where(AuthSession.id != keep_session_id)
    await db.execute(
        statement.values(revoked_at=now(), revoke_reason=reason[:64]).execution_options(
            synchronize_session=False
        )
    )


async def live_session(
    db: AsyncSession, session_id: str | None, user_id: str | None
) -> tuple[AuthSession, AuthUser] | None:
    """The session behind an access token, if it is still signed in."""
    sid, uid = parse_user_id(session_id), parse_user_id(user_id)
    if sid is None or uid is None:
        return None
    session = await db.get(AuthSession, sid)
    if session is None or session.user_id != uid or not _session_live(session, now()):
        return None
    user = await db.get(AuthUser, uid)
    if user is None or not user.is_active:
        return None
    return session, user


async def list_sessions(db: AsyncSession, user_id: uuid.UUID) -> list[AuthSession]:
    at = now()
    rows = (
        await db.scalars(
            select(AuthSession)
            .where(AuthSession.user_id == user_id, AuthSession.revoked_at.is_(None))
            .order_by(AuthSession.last_seen_at.desc())
        )
    ).all()
    return [row for row in rows if _session_live(row, at)]


# ---- tokens for the browser ----------------------------------------------------------------


async def org_role_for(db: AsyncSession, user: AuthUser) -> str:
    """``org:admin`` when the user administers their home workspace."""
    if not user.org_id:
        return "org:member"
    tenant = await db.scalar(
        select(Tenant).where(Tenant.auth_org_id == user.org_id, Tenant.is_active.is_(True))
    )
    if tenant is None:
        return "org:member"
    await apply_tenant_guc(db, tenant.id)
    membership = await db.scalar(
        select(Membership).where(
            Membership.tenant_id == tenant.id, Membership.user_id == str(user.id)
        )
    )
    if membership is not None and membership.is_active and membership.role == Role.tenant_admin:
        return "org:admin"
    return "org:member"


async def session_payload(
    db: AsyncSession, issued: IssuedSession, settings: Settings | None = None
) -> dict[str, Any]:
    """What ``/auth/login`` and ``/auth/refresh`` return: an access token and the user."""
    settings = settings or get_settings()
    user = issued.user
    org_role = await org_role_for(db, user)
    token, expires_at = await mint_access_token(
        user_id=user.id,
        session_id=issued.session.id,
        email=user.email,
        name=user.display_name,
        org_id=user.org_id,
        org_role=org_role,
        platform_admin=user.platform_admin,
        settings=settings,
    )
    payload: dict[str, Any] = {
        "access_token": token,
        "expires_at": expires_at,
        "user": {
            "id": str(user.id),
            "email": user.email,
            "name": user.display_name or user.email,
            "org_id": user.org_id,
            "org_role": org_role,
            "platform_admin": user.platform_admin,
        },
    }
    support = await support_info(db, issued.session)
    if support is not None:
        payload["support"] = support
    return payload


async def support_info(db: AsyncSession, session: AuthSession) -> dict[str, Any] | None:
    """For a Support Mode session: who started it and when it ends (shown in a banner)."""
    if session.method != "support":
        return None
    grant = (
        await db.get(AuthSupportGrant, session.support_grant_id)
        if session.support_grant_id
        else None
    )
    expires = aware(session.expires_at)
    return {
        "by": grant.admin_email if grant else "",
        "target": grant.target if grant else "user",
        "ends_at": expires.isoformat() if expires else None,
    }


# ---- one-time links (reset password, invitations) ------------------------------------------


async def create_action_token(
    db: AsyncSession,
    user: AuthUser,
    purpose: str,
    *,
    created_by: str | None,
    ttl: timedelta | None = None,
) -> tuple[str, datetime]:
    """A one-time link token. Earlier unused links of the same kind stop working."""
    at = now()
    await db.execute(
        update(AuthActionToken)
        .where(
            AuthActionToken.user_id == user.id,
            AuthActionToken.purpose == purpose,
            AuthActionToken.used_at.is_(None),
        )
        .values(used_at=at)
        .execution_options(synchronize_session=False)
    )
    plain = secrets.token_urlsafe(32)
    expires = at + (ttl or (INVITE_TTL if purpose == "invite" else RESET_TTL))
    db.add(
        AuthActionToken(
            id=uuid.uuid4(),
            user_id=user.id,
            purpose=purpose,
            token_hash=token_hash(plain),
            created_by=created_by,
            created_at=at,
            expires_at=expires,
        )
    )
    await db.flush()
    return plain, expires


async def peek_action_token(
    db: AsyncSession, plain: str
) -> tuple[AuthActionToken, AuthUser] | None:
    row = await db.scalar(
        select(AuthActionToken).where(AuthActionToken.token_hash == token_hash(plain))
    )
    if row is None or row.used_at is not None:
        return None
    expires = aware(row.expires_at)
    if expires is None or expires <= now():
        return None
    user = await db.get(AuthUser, row.user_id)
    if user is None or not user.is_active:
        return None
    return row, user


async def redeem_action_token(db: AsyncSession, plain: str, password: str) -> AuthUser:
    """Set the password from a reset or invite link. The link works once."""
    found = await peek_action_token(db, plain)
    if found is None:
        raise AccountError("This link has expired or was already used. Ask for a new one.", 410)
    row, user = found
    claimed = await db.execute(
        update(AuthActionToken)
        .where(AuthActionToken.id == row.id, AuthActionToken.used_at.is_(None))
        .values(used_at=now())
        .execution_options(synchronize_session=False)
    )
    if claimed.rowcount != 1:
        raise AccountError("This link has expired or was already used. Ask for a new one.", 410)
    await set_password(db, user, password, reason="password_reset")
    user.email_verified = True  # they received the link at this address
    await db.flush()
    return user


# ---- linked Google / Microsoft accounts ----------------------------------------------------


async def user_for_identity(db: AsyncSession, provider: str, subject: str) -> AuthUser | None:
    link = await db.scalar(
        select(AuthExternalIdentity).where(
            AuthExternalIdentity.provider == provider, AuthExternalIdentity.subject == subject
        )
    )
    if link is None:
        return None
    link.last_login_at = now()
    return await db.get(AuthUser, link.user_id)


async def link_identity(
    db: AsyncSession, user: AuthUser, provider: str, subject: str, email: str | None
) -> None:
    db.add(
        AuthExternalIdentity(
            id=uuid.uuid4(),
            user_id=user.id,
            provider=provider,
            subject=subject,
            email=email,
            last_login_at=now(),
        )
    )
    await db.flush()
