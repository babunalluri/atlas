"""Which Atlas account an organization's own sign-in (OIDC, SAML, embed) becomes.

An organization's identity provider is trusted for that organization only. It can sign
in the organization's own members, never someone from another organization and never a
platform admin, whatever email it claims. In order:

1. the account already linked to this provider and subject, if it is still an active
   member here;
2. the account with that email, when the provider vouches for the email and the account
   belongs to this organization (it is then linked);
3. a new account and membership, when the organization lets that email domain sign up
   and nobody anywhere uses the email yet.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import accounts
from app.db.email_uniqueness import email_taken_across_tenants
from app.db.models import AuditEvent, AuthUser, Membership, Role, Tenant
from app.db.repositories import MembershipRepository
from app.db.session import apply_tenant_guc
from app.organizations import SIGNUP_ROLES, email_domain
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id


@dataclass(frozen=True, slots=True)
class SignupRule:
    domains: Sequence[str]
    role: Role


async def active_member(db: AsyncSession, tenant: Tenant, user: AuthUser) -> Membership | None:
    await apply_tenant_guc(db, tenant.id)
    return await db.scalar(
        select(Membership).where(
            Membership.tenant_id == tenant.id,
            Membership.user_id == str(user.id),
            Membership.is_active.is_(True),
        )
    )


async def create_member_account(
    db: AsyncSession,
    tenant: Tenant,
    *,
    email: str,
    name: str,
    role: Role,
    provider: str,
    subject: str,
) -> AuthUser | None:
    """A new account in this organization, linked to the provider; None if not allowed."""
    if role not in SIGNUP_ROLES or await email_taken_across_tenants(db, email):
        return None
    try:
        user = await accounts.create_user(
            db,
            email=email,
            display_name=name,
            password=None,
            org_id=tenant.auth_org_id,
            email_verified=True,
        )
    except accounts.AccountError:
        return None
    await accounts.link_identity(db, user, provider, subject, email)
    await apply_tenant_guc(db, tenant.id)
    context = TenantContext(tenant.id, str(user.id), role, tenant.auth_org_id)
    await MembershipRepository(db, context).create(
        user_id=str(user.id),
        display_name=user.display_name,
        email=user.email,
        role=role,
        timezone=tenant.timezone,
    )
    db.add(
        AuditEvent(
            id=new_id(),
            tenant_id=tenant.id,
            actor_id=str(user.id),
            action="member.signup",
            resource_type="membership",
            resource_id=str(user.id),
            details={"provider": provider.split(":", 1)[0], "domain": email_domain(email)},
        )
    )
    await db.flush()
    return user


async def resolve_org_user(
    db: AsyncSession,
    tenant: Tenant,
    *,
    provider: str,
    subject: str,
    email: str | None,
    email_trusted: bool,
    name: str,
    signup: SignupRule | None = None,
) -> AuthUser | None:
    linked = await accounts.user_for_identity(db, provider, subject)
    if linked is not None:
        # Checked again on every sign-in: the person may since have become a platform admin
        # or moved to another organization.
        if (
            linked.platform_admin
            or linked.org_id != tenant.auth_org_id
            or await active_member(db, tenant, linked) is None
        ):
            return None
        return linked
    if not email or not email_trusted:
        return None
    try:
        email = accounts.normalize_email(email)
    except accounts.AccountError:
        return None
    existing = await accounts.find_by_email(db, email)
    if existing is not None:
        if (
            existing.platform_admin
            or existing.org_id != tenant.auth_org_id
            or await active_member(db, tenant, existing) is None
        ):
            return None
        await accounts.link_identity(db, existing, provider, subject, email)
        return existing
    if signup is None or email_domain(email) not in set(signup.domains):
        return None
    return await create_member_account(
        db, tenant, email=email, name=name, role=signup.role, provider=provider, subject=subject
    )
