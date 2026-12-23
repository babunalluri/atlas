"""Account administration behind the Users and Platform screens."""

# ruff: noqa: S106

from __future__ import annotations

import pytest

from app.auth import accounts, passwords
from app.auth.identity_admin import (
    IdentityAdminClient,
    IdentityForbiddenError,
    IdentityPasswordError,
    IdentityProvisionError,
    IdentityUserExistsError,
    validate_password,
)
from app.core.settings import get_settings
from app.db.models import AuthUser, Role

PASSWORD = "first-pass-1"  # noqa: S105


def _client() -> IdentityAdminClient:
    return IdentityAdminClient(get_settings())


async def _create(email="member@acme.test", password: str | None = PASSWORD):
    return await _client().create_org_user(
        email=email,
        display_name="Member",
        role=Role.end_user,
        organization_id="org_demo_acme",
        password=password,
    )


def test_validate_password_min_length():
    with pytest.raises(ValueError, match="at least 8"):
        validate_password("short")
    assert validate_password("  long-enough  ") == "long-enough"


def test_not_configured_while_auth_disabled():
    assert IdentityAdminClient(get_settings()).configured() is False


@pytest.mark.asyncio
async def test_create_user_hashes_password_and_rejects_duplicates(own_auth):
    created = await _create("Member@Acme.test")
    async with own_auth() as db:
        row = await db.get(AuthUser, accounts.parse_user_id(created.user_id))
    assert row.email == "member@acme.test" and row.org_id == "org_demo_acme"
    assert row.password_hash.startswith("$argon2id$") and PASSWORD not in row.password_hash
    with pytest.raises(IdentityUserExistsError):
        await _create("member@acme.test")
    with pytest.raises(IdentityProvisionError, match="not linked"):
        await _client().create_org_user(
            email="x@acme.test", display_name="X", role=Role.end_user,
            organization_id="dev", password=PASSWORD,
        )


@pytest.mark.asyncio
async def test_invite_without_password_returns_one_time_link(own_auth, monkeypatch):
    async def fake_send(*_args, **_kwargs):
        return False

    monkeypatch.setattr("app.auth.mail.send_link_email", fake_send)
    invited = await _client().provision_tenant_user(
        email="new@acme.test",
        display_name="New",
        role=Role.end_user,
        organization_id="org_demo_acme",
        inviter_user_id="admin-1",
        redirect_url="",
        password=None,
    )
    assert invited.sign_in_url.startswith("https://app.example.test/reset-password?invite=1#token=")
    token = invited.sign_in_url.split("#token=", 1)[1]
    async with own_auth() as db:
        user = await accounts.redeem_action_token(db, token, "chosen-pass-1")
        await db.commit()
    assert user.email_verified and passwords.verify_password(user.password_hash, "chosen-pass-1")


@pytest.mark.asyncio
async def test_change_password_checks_current_and_keeps_this_session(own_auth):
    created = await _create()
    settings = get_settings()
    async with own_auth() as db:
        user = await accounts.get_user(db, created.user_id)
        here = await accounts.start_session(
            db, user, method="password", user_agent=None, ip=None, settings=settings
        )
        there = await accounts.start_session(
            db, user, method="password", user_agent=None, ip=None, settings=settings
        )
        await db.commit()
    client = _client()
    with pytest.raises(IdentityPasswordError, match="incorrect"):
        await client.change_password(
            user_id=created.user_id, username="", current_password="wrong-pass-1",
            new_password="second-pass-1",
        )
    await client.change_password(
        user_id=created.user_id, username="", current_password=PASSWORD,
        new_password="second-pass-1", keep_session_id=str(here.session.id),
    )
    async with own_auth() as db:
        assert await accounts.live_session(db, str(here.session.id), created.user_id)
        assert await accounts.live_session(db, str(there.session.id), created.user_id) is None
        row = await accounts.get_user(db, created.user_id)
        assert passwords.verify_password(row.password_hash, "second-pass-1")


@pytest.mark.asyncio
async def test_platform_admins_are_off_limits(own_auth):
    async with own_auth() as db:
        admin = await accounts.create_user(
            db, email="root@atlas.test", display_name="Root", password=PASSWORD,
            org_id="org_demo_acme", platform_admin=True,
        )
        await db.commit()
    client = _client()
    with pytest.raises(IdentityForbiddenError):
        await client.set_password(str(admin.id), "another-pass-1")
    with pytest.raises(IdentityForbiddenError):
        await client.update_org_user(str(admin.id), display_name="Mallory")
    with pytest.raises(IdentityForbiddenError):
        await client.create_sign_in_link(str(admin.id), created_by="x")


@pytest.mark.asyncio
async def test_update_profile_email_and_password(own_auth):
    created = await _create()
    await _create("taken@acme.test")
    client = _client()
    with pytest.raises(IdentityUserExistsError):
        await client.update_org_user(created.user_id, email="taken@acme.test")
    profile = await client.update_org_user(
        created.user_id, email="Moved@Acme.test", display_name="Moved", password="moved-pass-1"
    )
    assert profile["email"] == "moved@acme.test" and profile["display_name"] == "Moved"
    assert (await client.find_user_by_email("moved@acme.test"))["id"] == created.user_id


@pytest.mark.asyncio
async def test_remove_and_disable_only_from_home_workspace(own_auth):
    created = await _create()
    client = _client()
    await client.set_active(created.user_id, False, organization_id="org_other")
    await client.delete_if_home(created.user_id, organization_id="org_other")
    assert (await client.get_user(created.user_id))["enabled"] is True

    await client.set_active(created.user_id, False, organization_id="org_demo_acme")
    assert (await client.get_user(created.user_id))["enabled"] is False
    await client.delete_if_home(created.user_id, organization_id="org_demo_acme")
    assert await client.get_user(created.user_id) is None


@pytest.mark.asyncio
async def test_imported_keycloak_hash_is_upgraded_on_sign_in(own_auth):
    import base64
    import hashlib

    salt = b"0123456789abcdef"
    digest = hashlib.pbkdf2_hmac("sha256", b"legacy-pass-1", salt, 27500, dklen=64)
    stored = passwords.legacy_hash(
        "pbkdf2-sha256", 27500, base64.b64encode(salt).decode(), base64.b64encode(digest).decode()
    )
    async with own_auth() as db:
        await accounts.create_user(
            db, email="old@acme.test", display_name="Old", password=None,
            org_id="org_demo_acme", password_hash=stored,
        )
        await db.commit()
    async with own_auth() as db:
        with pytest.raises(accounts.InvalidCredentialsError):
            await accounts.authenticate(db, "old@acme.test", "wrong-pass-1", get_settings())
        await db.rollback()
        user = await accounts.authenticate(db, "old@acme.test", "legacy-pass-1", get_settings())
        await db.commit()
        assert user.password_hash.startswith("$argon2id$")
