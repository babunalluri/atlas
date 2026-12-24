"""Account administration for Users and Platform screens.

Atlas is its own identity provider: accounts live in ``auth_users`` (see
``app.auth.accounts``). This client keeps the interface the admin APIs were
built against, and runs each call in its own transaction, the way a separate
identity service would, so callers can undo a created account if their own
work fails.

Passwords are only ever hashed (Argon2id). They are never logged or returned.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from sqlalchemy import delete, select

from app.auth import accounts, passwords
from app.core.settings import Settings, get_settings
from app.db import session as db_session
from app.db.email_uniqueness import EMAIL_ALREADY_IN_USE
from app.db.models import AuthExternalIdentity, AuthUser, Role

MIN_PASSWORD_LENGTH = passwords.MIN_PASSWORD_LENGTH


class IdentityProvisionError(RuntimeError):
    """Raised when an account operation fails."""

    status_code = 502


class IdentityNotConfiguredError(IdentityProvisionError):
    status_code = 503


class IdentityUserExistsError(IdentityProvisionError):
    status_code = 409


class IdentityForbiddenError(IdentityProvisionError):
    status_code = 403


class IdentityPasswordError(IdentityProvisionError):
    status_code = 400


class IdentityNotFoundError(IdentityProvisionError):
    status_code = 404


@dataclass(slots=True)
class ProvisionedIdentity:
    user_id: str
    email: str
    invite_pending: bool
    detail: str = ""
    temporary_password: str | None = None
    sign_in_url: str | None = None


@dataclass(slots=True)
class SignInLink:
    url: str
    expires_at: datetime
    emailed: bool


def pending_user_id(email: str) -> str:
    return f"pending:{email.strip().lower()}"


def is_pending_user_id(user_id: str) -> bool:
    return user_id.startswith("pending:") or user_id.startswith("invite:")


def org_role_for_atlas_role(role: Role) -> str:
    return "org:admin" if role == Role.tenant_admin else "org:member"


def validate_password(password: str, *, confirm: str | None = None) -> str:
    return passwords.validate_password(password, confirm=confirm)


def require_password(password: str, *, confirm: str | None = None) -> str:
    try:
        return validate_password(password, confirm=confirm)
    except ValueError as exc:
        raise IdentityPasswordError(str(exc)) from exc


def humanize_identity_error(message: str) -> str:
    return message.strip()


def _profile(user: AuthUser) -> dict[str, Any]:
    return {
        "id": str(user.id),
        "email": user.email,
        "username": user.email,
        "display_name": user.display_name,
        "enabled": user.is_active,
        "platform_admin": user.platform_admin,
        "has_password": bool(user.password_hash),
    }


def _account_error(exc: accounts.AccountError) -> IdentityProvisionError:
    if isinstance(exc, accounts.AccountExistsError):
        return IdentityUserExistsError(EMAIL_ALREADY_IN_USE)
    if exc.status_code == 404:
        return IdentityNotFoundError(exc.message)
    return IdentityPasswordError(exc.message)


class IdentityAdminClient:
    """Create, change and remove Atlas accounts."""

    def __init__(self, settings: Settings | None = None, **_: Any) -> None:
        self.settings = settings or get_settings()

    def configured(self) -> bool:
        # With AUTH_DISABLED (local dev headers) nobody signs in, so no accounts are made.
        return not self.settings.auth_disabled

    async def _user(
        self, db: Any, user_id: str, organization_id: str | None = None
    ) -> AuthUser:
        """The account; with ``organization_id``, only one whose home is that organization.
        An organization's admin acts on its own people's accounts, never another's."""
        user = await accounts.get_user(db, user_id)
        if user is None or (organization_id is not None and user.org_id != organization_id):
            raise IdentityNotFoundError("Identity user not found")
        return user

    async def get_user(self, user_id: str) -> dict[str, Any] | None:
        if not user_id.strip() or is_pending_user_id(user_id) or user_id.startswith("local:"):
            return None
        async with db_session.SessionFactory() as db:
            user = await accounts.get_user(db, user_id)
        return _profile(user) if user else None

    async def find_user_by_email(
        self, email: str, *, organization_id: str | None = None
    ) -> dict[str, Any] | None:
        """The account with this email; with ``organization_id``, only that organization's."""
        async with db_session.SessionFactory() as db:
            user = await accounts.find_by_email(db, email)
        if user is None or (organization_id is not None and user.org_id != organization_id):
            return None
        return _profile(user)

    async def account_states(self, user_ids: list[str]) -> dict[str, dict[str, Any]]:
        """Sign-in state for these accounts: ``pending`` (invited, never signed in) and
        ``last_login_at``. Unknown or non-account ids are left out."""
        parsed = {uid: accounts.parse_user_id(uid) for uid in user_ids}
        ids = [value for value in parsed.values() if value is not None]
        if not ids:
            return {}
        async with db_session.SessionFactory() as db:
            users = (await db.scalars(select(AuthUser).where(AuthUser.id.in_(ids)))).all()
            linked = set(
                (
                    await db.scalars(
                        select(AuthExternalIdentity.user_id).where(
                            AuthExternalIdentity.user_id.in_(ids)
                        )
                    )
                ).all()
            )
        out: dict[str, dict[str, Any]] = {}
        for user in users:
            out[str(user.id)] = {
                "pending": not user.password_hash
                and user.last_login_at is None
                and user.id not in linked,
                "last_login_at": user.last_login_at,
                "enabled": user.is_active,
            }
        return out

    async def is_platform_admin_user(self, user: dict[str, Any]) -> bool:
        return bool(user.get("platform_admin"))

    async def create_org_user(
        self,
        *,
        email: str,
        display_name: str,
        role: Role,
        organization_id: str,
        password: str | None,
        email_verified: bool = True,
    ) -> ProvisionedIdentity:
        del role  # the workspace role lives on the membership, not the account
        org = organization_id.strip()
        if not org or org == "dev":
            raise IdentityProvisionError(
                "Tenant is not linked to an organization — cannot provision users"
            )
        secret = require_password(password) if password is not None else None
        async with db_session.SessionFactory() as db:
            try:
                user = await accounts.create_user(
                    db,
                    email=email,
                    display_name=display_name,
                    password=secret,
                    org_id=org,
                    email_verified=email_verified,
                )
            except accounts.AccountError as exc:
                raise _account_error(exc) from exc
            await db.commit()
        return ProvisionedIdentity(
            user_id=str(user.id), email=user.email, invite_pending=False, detail="Account created"
        )

    async def provision_org_owner(
        self, *, email: str, display_name: str, organization_id: str, password: str
    ) -> ProvisionedIdentity:
        return await self.create_org_user(
            email=email,
            display_name=display_name,
            role=Role.tenant_admin,
            organization_id=organization_id,
            password=password,
        )

    async def provision_tenant_user(
        self,
        *,
        email: str,
        display_name: str,
        role: Role,
        organization_id: str,
        inviter_user_id: str,
        redirect_url: str,
        password: str | None = None,
    ) -> ProvisionedIdentity:
        """With a password the account is ready; without one they get an invite link."""
        del redirect_url
        created = await self.create_org_user(
            email=email,
            display_name=display_name,
            role=role,
            organization_id=organization_id,
            password=password,
            email_verified=password is not None,
        )
        if password is None:
            link = await self.create_sign_in_link(
                created.user_id, created_by=inviter_user_id, purpose="invite"
            )
            created.sign_in_url = link.url
            created.detail = (
                "Invitation emailed" if link.emailed else "Share the invite link with them"
            )
        return created

    async def provision_pending_invite(
        self,
        *,
        email: str,
        display_name: str,
        role: Role,
        organization_id: str,
        inviter_user_id: str,
        redirect_url: str,
    ) -> ProvisionedIdentity:
        """A membership waiting for an account (AUTH_DISABLED dev setups only)."""
        del display_name, role, inviter_user_id, redirect_url
        org_id = organization_id.strip()
        if not org_id or org_id == "dev":
            raise IdentityProvisionError(
                "Tenant is not linked to an organization — cannot invite users"
            )
        normalized = email.strip().lower()
        if "@" not in normalized:
            raise IdentityProvisionError("A valid email is required")
        return ProvisionedIdentity(
            user_id=pending_user_id(normalized),
            email=normalized,
            invite_pending=True,
            detail=(
                "Pending membership created. It binds to an Atlas account with this "
                "email on first sign-in."
            ),
        )

    async def delete_user(self, user_id: str) -> None:
        parsed = accounts.parse_user_id(user_id)
        if parsed is None:
            return
        async with db_session.SessionFactory() as db:
            await db.execute(delete(AuthUser).where(AuthUser.id == parsed))
            await db.commit()

    async def set_password(
        self, user_id: str, password: str, *, organization_id: str | None = None
    ) -> None:
        secret = require_password(password)
        async with db_session.SessionFactory() as db:
            user = await self._user(db, user_id, organization_id)
            if user.platform_admin:
                raise IdentityForbiddenError("Cannot edit or reset a platform administrator")
            await accounts.set_password(db, user, secret, reason="password_set_by_admin")
            await db.commit()

    async def update_org_user(
        self,
        user_id: str,
        *,
        email: str | None = None,
        display_name: str | None = None,
        role: Role | None = None,
        password: str | None = None,
        organization_id: str | None = None,
    ) -> dict[str, Any]:
        del role  # membership role; access tokens read it from the membership
        secret = require_password(password) if password else None
        async with db_session.SessionFactory() as db:
            user = await self._user(db, user_id, organization_id)
            if user.platform_admin:
                raise IdentityForbiddenError("Cannot edit or reset a platform administrator")
            if email is not None:
                try:
                    normalized = accounts.normalize_email(email)
                except accounts.AccountError as exc:
                    raise IdentityPasswordError(exc.message) from exc
                if normalized != user.email:
                    other = await accounts.find_by_email(db, normalized)
                    if other is not None and other.id != user.id:
                        raise IdentityUserExistsError(EMAIL_ALREADY_IN_USE)
                    user.email = normalized
            if display_name is not None and display_name.strip():
                user.display_name = display_name.strip()
            if secret:
                await accounts.set_password(db, user, secret, reason="password_set_by_admin")
            await db.commit()
            return _profile(user)

    async def change_password(
        self,
        *,
        user_id: str,
        username: str,
        current_password: str,
        new_password: str,
        keep_session_id: str | None = None,
    ) -> None:
        """The signed-in user changes their own password. Other devices are signed out."""
        del username
        secret = require_password(new_password)
        if not current_password:
            raise IdentityPasswordError("Current password is required")
        async with db_session.SessionFactory() as db:
            user = await self._user(db, user_id)
            if not passwords.verify_password(user.password_hash, current_password.strip()):
                raise IdentityPasswordError("Current password is incorrect")
            await accounts.set_password(
                db,
                user,
                secret,
                keep_session_id=accounts.parse_user_id(keep_session_id),
                reason="password_changed",
            )
            await db.commit()

    async def delete_if_home(self, user_id: str, *, organization_id: str) -> None:
        """Remove the account when its home workspace removes them."""
        async with db_session.SessionFactory() as db:
            user = await accounts.get_user(db, user_id)
            if user is None or user.platform_admin or user.org_id != organization_id:
                return
            await db.delete(user)
            await db.commit()

    async def set_active(self, user_id: str, active: bool, *, organization_id: str) -> None:
        """Enable or disable sign-in (home workspace only). Disabling ends every session."""
        async with db_session.SessionFactory() as db:
            user = await accounts.get_user(db, user_id)
            if user is None or user.platform_admin or user.org_id != organization_id:
                return
            if user.is_active == active:
                return
            user.is_active = active
            if not active:
                await accounts.revoke_user_sessions(db, user.id, "account_disabled")
            await db.commit()

    async def create_sign_in_link(
        self,
        user_id: str,
        *,
        created_by: str,
        purpose: str = "reset_password",
        organization_id: str | None = None,
    ) -> SignInLink:
        """A one-time link to set a password, emailed when email is set up."""
        from app.auth.mail import send_link_email
        from app.auth.session_api import link_url

        async with db_session.SessionFactory() as db:
            user = await self._user(db, user_id, organization_id)
            if user.platform_admin:
                raise IdentityForbiddenError("Cannot edit or reset a platform administrator")
            token, expires = await accounts.create_action_token(
                db, user, purpose, created_by=created_by
            )
            email = user.email
            await db.commit()
        url = link_url(self.settings, token, purpose)
        emailed = await send_link_email(
            self.settings, email, url, "invite" if purpose == "invite" else "reset"
        )
        return SignInLink(url=url, expires_at=expires, emailed=emailed)

    async def create_dev_sign_in_url(self, user_id: str, *, organization_id: str) -> str | None:
        del user_id, organization_id
        return None

    @staticmethod
    def primary_email(profile: dict) -> str | None:
        email = profile.get("email")
        if isinstance(email, str) and "@" in email:
            return email.strip().lower()
        return None


def new_user_id() -> str:
    return str(uuid.uuid4())
