"""Support Mode: a platform admin signs in as someone, for support work.

The admin picks an organization, one of its people and where to land (the workspace or
the admin console), and says why. Atlas makes a one-time link:

- The link's token is random, kept only as a SHA-256 hash, works once and only for
  ``LINK_MINUTES``. It travels in the URL fragment, so it never reaches a server log.
- The session it starts is marked as a support session, lasts at most
  ``SESSION_LIFETIME`` and can be ended by the admin (Support Mode page) or by the
  person (their signed-in devices).
- Only active members of an active organization, signed in to their home organization,
  can be chosen. Never a platform admin: Support Mode can't lead to more power than the
  admin already has.
- A support session can't make anything that outlives it, or touch the person's own
  sign-in: see ``SUPPORT_REFUSED_PREFIXES``.
- Every link, sign-in and end is in the platform audit log, and the sign-in is also in
  the organization's own audit log.
"""

from __future__ import annotations

import secrets
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import accounts
from app.db.models import (
    AuditEvent,
    AuthSession,
    AuthSupportGrant,
    AuthUser,
    Membership,
    PlatformAuditEvent,
    Role,
    Tenant,
)
from app.db.session import apply_tenant_guc
from app.tenancy.ids import new_id

METHOD = "support"
LINK_MINUTES = 10
SESSION_LIFETIME = timedelta(hours=1)
TARGETS = ("user", "admin")
# Roles that open the admin console (the support desk is part of it).
ADMIN_UI_ROLES = frozenset({Role.tenant_admin, Role.builder, Role.support_l1, Role.support_l2})
# Writes a support session may not make: nothing that outlives it (keys, connected
# accounts, push devices), and nothing about the person's own sign-in or secrets.
SUPPORT_REFUSED_PREFIXES = (
    "/admin/api-keys",
    "/admin/service-accounts",
    "/admin/users/me/password",
    "/api/me/vault",
    "/api/me/integrations",
    "/api/me/notifications/push",
)
# Anyone's sign-in: passwords, reset and invitation links, the account a
# membership is bound to. (The endpoints refuse these too.)
SUPPORT_REFUSED_USER_ACTIONS = (
    "/password",
    "/sign-in-link",
    "/invite",
    "/password-reset",
    "/sync-identity",
)
READ_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
REFUSED = "Not allowed in a support session"


class SupportError(ValueError):
    """A request an admin can fix; the message is safe to show."""

    def __init__(self, message: str, status_code: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code


def refusal(support: bool, method: str, path: str) -> str | None:
    if not support or method.upper() in READ_METHODS:
        return None
    if path.startswith(SUPPORT_REFUSED_PREFIXES):
        return REFUSED
    if path.startswith("/admin/users/") and path.rstrip("/").endswith(SUPPORT_REFUSED_USER_ACTIONS):
        return REFUSED
    return None


@dataclass(slots=True)
class Person:
    user: AuthUser
    role: Role
    name: str

    @property
    def admin_ui(self) -> bool:
        return self.role in ADMIN_UI_ROLES


async def _reset_guc(db: AsyncSession) -> None:
    if db.bind and db.bind.dialect.name == "postgresql":
        await db.execute(text("SELECT set_config('app.tenant_id', '', true)"))
    db.info.pop("tenant_id", None)


async def people(db: AsyncSession, tenant: Tenant) -> list[Person]:
    """Who Support Mode can sign in as in this organization."""
    await apply_tenant_guc(db, tenant.id)
    try:
        members = (
            await db.scalars(
                select(Membership).where(
                    Membership.tenant_id == tenant.id, Membership.is_active.is_(True)
                )
            )
        ).all()
    finally:
        await _reset_guc(db)
    by_id = {}
    for member in members:
        parsed = accounts.parse_user_id(member.user_id)
        if parsed is not None:
            by_id[parsed] = member
    if not by_id:
        return []
    users = (
        await db.scalars(
            select(AuthUser).where(
                AuthUser.id.in_(list(by_id)),
                AuthUser.is_active.is_(True),
                AuthUser.platform_admin.is_(False),
                AuthUser.org_id == tenant.auth_org_id,
            )
        )
    ).all()
    found = [
        Person(user, by_id[user.id].role, by_id[user.id].display_name or user.display_name)
        for user in users
    ]
    return sorted(found, key=lambda person: (person.name or person.user.email).lower())


async def person(db: AsyncSession, tenant: Tenant, user_id: uuid.UUID) -> Person | None:
    return next((item for item in await people(db, tenant) if item.user.id == user_id), None)


async def create_link(
    db: AsyncSession,
    *,
    admin_id: str,
    admin_email: str,
    tenant: Tenant,
    user_id: uuid.UUID,
    target: str,
    reason: str,
) -> tuple[str, AuthSupportGrant, Person]:
    """A new one-time link. Returns the plain token (shown once), the grant and the person."""
    if not tenant.is_active:
        raise SupportError("This organization is turned off")
    if target not in TARGETS:
        raise SupportError("Pick the workspace or the admin console")
    reason = " ".join(reason.split())
    if len(reason) < 5:
        raise SupportError("Say why, in a few words: it goes in the audit log")
    chosen = await person(db, tenant, user_id)
    if chosen is None:
        raise SupportError("That person can't be chosen here", 404)
    if str(chosen.user.id) == admin_id:
        raise SupportError("You can't sign in as yourself")
    if target == "admin" and not chosen.admin_ui:
        raise SupportError("This person can't open the admin console")
    plain = secrets.token_urlsafe(32)
    at = accounts.now()
    grant = AuthSupportGrant(
        id=new_id(),
        token_hash=accounts.token_hash(plain),
        admin_user_id=admin_id,
        admin_email=admin_email[:320],
        user_id=chosen.user.id,
        tenant_id=tenant.id,
        target=target,
        reason=reason[:500],
        created_at=at,
        expires_at=at + timedelta(minutes=LINK_MINUTES),
    )
    db.add(grant)
    db.add(
        PlatformAuditEvent(
            id=new_id(),
            actor_id=admin_id,
            action="support.link",
            tenant_id=tenant.id,
            details={
                "grant": str(grant.id),
                "user_id": str(chosen.user.id),
                "email": chosen.user.email,
                "target": target,
                "reason": grant.reason,
            },
        )
    )
    await db.flush()
    return plain, grant, chosen


def _usable(grant: AuthSupportGrant | None, at: datetime) -> bool:
    expires = accounts.aware(grant.expires_at) if grant else None
    return bool(
        grant
        and grant.used_at is None
        and grant.cancelled_at is None
        and expires
        and at < expires
    )


async def _grant(db: AsyncSession, plain: str) -> AuthSupportGrant | None:
    return await db.scalar(
        select(AuthSupportGrant).where(AuthSupportGrant.token_hash == accounts.token_hash(plain))
    )


async def peek(db: AsyncSession, plain: str) -> dict[str, Any] | None:
    """What a still-usable link signs in as, without using it."""
    grant = await _grant(db, plain)
    if not _usable(grant, accounts.now()):
        return None
    assert grant is not None
    tenant = await db.get(Tenant, grant.tenant_id)
    chosen = await person(db, tenant, grant.user_id) if tenant else None
    if tenant is None or chosen is None:
        return None
    return {
        "email": chosen.user.email,
        "name": chosen.name or chosen.user.email,
        "org": tenant.name,
        "target": grant.target,
        "by": grant.admin_email,
    }


async def redeem(
    db: AsyncSession, plain: str, *, user_agent: str | None, ip: str | None
) -> tuple[accounts.IssuedSession, AuthSupportGrant]:
    """Use a link once: a short support session as its person."""
    at = accounts.now()
    grant = await _grant(db, plain)
    if not _usable(grant, at):
        raise SupportError("This support link has expired or was already used", 410)
    assert grant is not None
    claimed = await db.execute(
        update(AuthSupportGrant)
        .where(AuthSupportGrant.id == grant.id, AuthSupportGrant.used_at.is_(None))
        .values(used_at=at)
        .execution_options(synchronize_session=False)
    )
    if claimed.rowcount != 1:  # type: ignore[attr-defined]
        raise SupportError("This support link has expired or was already used", 410)
    # Who they are may have changed since the link was made: check again.
    tenant = await db.get(Tenant, grant.tenant_id)
    chosen = await person(db, tenant, grant.user_id) if tenant and tenant.is_active else None
    if tenant is None or chosen is None or (grant.target == "admin" and not chosen.admin_ui):
        raise SupportError("This person can no longer be signed in as", 410)
    # Not their own sign-in: keep their last-login time as it was.
    last_login = chosen.user.last_login_at
    issued = await accounts.start_session(
        db,
        chosen.user,
        method=METHOD,
        user_agent=user_agent,
        ip=ip,
        lifetime=SESSION_LIFETIME,
    )
    issued.session.support_grant_id = grant.id
    chosen.user.last_login_at = last_login
    db.add(
        PlatformAuditEvent(
            id=new_id(),
            actor_id=grant.admin_user_id,
            action="support.sign_in",
            tenant_id=tenant.id,
            details={
                "grant": str(grant.id),
                "session": str(issued.session.id),
                "user_id": str(chosen.user.id),
                "email": chosen.user.email,
                "ip": (ip or "")[:64],
            },
        )
    )
    await apply_tenant_guc(db, tenant.id)
    db.add(
        AuditEvent(
            id=new_id(),
            tenant_id=tenant.id,
            actor_id=grant.admin_user_id,
            action="support.sign_in",
            resource_type="membership",
            resource_id=str(chosen.user.id),
            details={"by": grant.admin_email, "reason": grant.reason, "target": grant.target},
        )
    )
    await db.flush()
    await _reset_guc(db)
    return issued, grant


async def grant_for_session(db: AsyncSession, session: AuthSession) -> AuthSupportGrant | None:
    if session.method != METHOD or session.support_grant_id is None:
        return None
    return await db.get(AuthSupportGrant, session.support_grant_id)


def status(grant: AuthSupportGrant, session: AuthSession | None, at: datetime) -> str:
    if session is not None:
        live = session.revoked_at is None and at < (accounts.aware(session.expires_at) or at)
        live = live and at < (accounts.aware(session.idle_expires_at) or at)
        return "active" if live else "ended"
    if grant.cancelled_at is not None:
        return "cancelled"
    if grant.used_at is not None:
        return "ended"
    return "waiting" if _usable(grant, at) else "expired"


async def end(db: AsyncSession, grant: AuthSupportGrant, admin_id: str) -> str:
    """Cancel an unused link, or end the session it started. Returns what happened."""
    at = accounts.now()
    session = await db.scalar(
        select(AuthSession).where(AuthSession.support_grant_id == grant.id)
    )
    if session is not None:
        await accounts.revoke_session(db, session.id, "support_ended")
        happened = "ended"
    elif grant.used_at is None and grant.cancelled_at is None:
        grant.cancelled_at = at
        happened = "cancelled"
    else:
        return "unchanged"
    db.add(
        PlatformAuditEvent(
            id=new_id(),
            actor_id=admin_id,
            action=f"support.{happened}",
            tenant_id=grant.tenant_id,
            details={"grant": str(grant.id)},
        )
    )
    await db.flush()
    return happened
