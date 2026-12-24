"""User Signup: someone new joins an organization through Google or Microsoft sign-in.

Only when the provider vouches for the email, the email's domain is on exactly one
active organization's sign-up list, and nobody in any organization uses that email
yet. They join with the organization's sign-up role (Member or Builder).
"""

from __future__ import annotations

from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.sso import ExternalAccount
from app.db.models import AuthUser
from app.organizations import signup_tenant_for
from app.organizations.accounts import create_member_account


async def sign_up(db: AsyncSession, account: ExternalAccount) -> AuthUser | None:
    """A new account and membership, or None when this person may not sign themselves up."""
    if not account.email or not account.email_trusted:
        return None
    tenant = await signup_tenant_for(db, account.email)
    if tenant is None:
        return None
    return await create_member_account(
        db,
        tenant,
        email=account.email,
        name=account.name,
        role=tenant.signup_role,
        provider=account.provider,
        subject=account.subject,
    )
