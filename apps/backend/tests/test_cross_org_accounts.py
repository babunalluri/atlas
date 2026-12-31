"""An organization's admin acts on its own people's accounts, never another org's.

An email typed into a membership used to reach any account with that email: sync it,
then set its password, and the admin had someone else's sign-in.
"""

from __future__ import annotations

import pytest
from sqlalchemy import select
from test_auth_session import AUTH, TENANT_ID, _bearer, _client, _login, _make_user

from app.auth import accounts
from app.auth.identity_admin import IdentityAdminClient, IdentityNotFoundError, pending_user_id
from app.core.settings import get_settings
from app.db.models import AuthUser, Membership, Role

VICTIM = "victim@other.test"


async def _victim(factory) -> AuthUser:
    async with factory() as db:
        user = await accounts.create_user(
            db,
            email=VICTIM,
            display_name="Victim",
            password="victim-pass-1",  # noqa: S106
            org_id="org_other",
        )
        await db.commit()
        return user


@pytest.mark.asyncio
async def test_account_writes_stay_in_the_organization(own_auth):
    victim = await _victim(own_auth)
    client = IdentityAdminClient(get_settings())
    acme = "org_demo_acme"
    assert await client.find_user_by_email(VICTIM, organization_id=acme) is None
    for write in (
        client.set_password(str(victim.id), "taken-over-1", organization_id=acme),
        client.update_org_user(str(victim.id), display_name="Owned", organization_id=acme),
        client.create_sign_in_link(str(victim.id), created_by="x", organization_id=acme),
    ):
        with pytest.raises(IdentityNotFoundError):
            await write
    # Their own organization (and a platform admin, who passes none) still can.
    assert (await client.find_user_by_email(VICTIM, organization_id="org_other")) is not None
    await client.set_password(str(victim.id), "new-victim-pass-1", organization_id="org_other")


@pytest.mark.asyncio
async def test_admin_cannot_take_over_another_orgs_account_by_email(own_auth):
    await _make_user(own_auth)  # ops@acme.test, Acme's admin
    victim = await _victim(own_auth)
    async with own_auth() as db:
        membership = Membership(
            tenant_id=TENANT_ID,
            user_id=pending_user_id(VICTIM),
            display_name="Victim",
            email=VICTIM,
            role=Role.end_user,
            is_active=True,
        )
        db.add(membership)
        await db.commit()
    async with _client() as client:
        admin = _bearer((await _login(client)).json()["access_token"])
        synced = await client.post(
            f"/admin/users/{membership.id}/sync-identity", headers={**admin, **AUTH}
        )
        assert synced.status_code == 400
        reset = await client.post(
            f"/admin/users/{membership.id}/password",
            json={"password": "taken-over-1"},
            headers={**admin, **AUTH},
        )
        assert reset.status_code in (400, 404)
    async with own_auth() as db:
        row = await db.scalar(select(Membership).where(Membership.id == membership.id))
        assert row.user_id == pending_user_id(VICTIM)
        stored = await db.get(AuthUser, victim.id)
        assert accounts.passwords.verify_password(stored.password_hash, "victim-pass-1")
