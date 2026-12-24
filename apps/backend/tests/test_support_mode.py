"""Support Mode: a platform admin signs in as someone through a one-time link."""

# ruff: noqa: S106

from __future__ import annotations

import uuid
from datetime import datetime, timedelta

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from app.auth import accounts, support
from app.db.models import (
    AuditEvent,
    AuthSupportGrant,
    AuthUser,
    Membership,
    PlatformAuditEvent,
    Role,
    Tenant,
)
from app.db.session import apply_tenant_guc
from app.main import app

AUTH = {"x-atlas-auth": "1"}
ACME = uuid.UUID("11111111-1111-1111-1111-111111111111")
GLOBEX = uuid.UUID("22222222-2222-2222-2222-222222222222")
PASSWORD = "correct-horse-1"  # noqa: S105
BASE = "/admin/platform/support-mode"


async def _user(
    factory,
    email,
    *,
    role=Role.end_user,
    org="org_demo_acme",
    tenant=ACME,
    platform_admin=False,
    active=True,
):
    async with factory() as db:
        user = await accounts.create_user(
            db,
            email=email,
            display_name=email.split("@")[0].title(),
            password=PASSWORD,
            org_id=org,
            platform_admin=platform_admin,
        )
        await apply_tenant_guc(db, tenant)
        db.add(
            Membership(
                tenant_id=tenant,
                user_id=str(user.id),
                display_name=user.display_name,
                email=email,
                role=role,
                is_active=active,
            )
        )
        await db.commit()
        return user


def _client() -> AsyncClient:
    return AsyncClient(transport=ASGITransport(app=app), base_url="https://api.example.test")


async def _token(client: AsyncClient, email: str) -> str:
    signed = await client.post(
        "/auth/login", json={"username": email, "password": PASSWORD}, headers=AUTH
    )
    assert signed.status_code == 200, signed.text
    return signed.json()["access_token"]


def _bearer(token: str) -> dict[str, str]:
    return {"authorization": f"Bearer {token}", **AUTH}


async def _setup(factory):
    async with factory() as db:
        db.add(
            Tenant(
                id=GLOBEX, auth_org_id="org_demo_globex", slug="globex", name="Globex", branding={}
            )
        )
        await db.commit()
    people = {
        "root": await _user(
            factory, "root@atlas.test", role=Role.tenant_admin, platform_admin=True
        ),
        "ops": await _user(factory, "ops@acme.test", role=Role.tenant_admin),
        "member": await _user(factory, "member@acme.test"),
        "off": await _user(factory, "off@acme.test", active=False),
        "boss": await _user(factory, "boss@acme.test", platform_admin=True),
        "globex": await _user(factory, "g@globex.test", org="org_demo_globex", tenant=GLOBEX),
    }
    return people


def _token_of(url: str) -> str:
    assert url.startswith("https://app.example.test/support-sign-in#token="), url
    return url.split("#token=", 1)[1]


@pytest.mark.asyncio
async def test_link_sign_in_limits_and_end(own_auth):
    people = await _setup(own_auth)
    async with _client() as admin_client, _client() as support_client, _client() as own_client:
        root = await _token(admin_client, "root@atlas.test")
        ops = await _token(own_client, "ops@acme.test")

        assert (await own_client.get(f"{BASE}/orgs", headers=_bearer(ops))).status_code == 403
        orgs = {
            row["slug"]: row
            for row in (await admin_client.get(f"{BASE}/orgs", headers=_bearer(root))).json()
        }
        # Disabled people, platform admins and other orgs' people can't be chosen.
        assert orgs["acme"]["people"] == 2 and orgs["globex"]["people"] == 1
        listed = (
            await admin_client.get(f"{BASE}/orgs/{ACME}/people", headers=_bearer(root))
        ).json()
        assert {(row["email"], row["admin_ui"]) for row in listed} == {
            ("ops@acme.test", True),
            ("member@acme.test", False),
        }

        def link(user, target="user", reason="Ticket 42: can't see the Sales wing", org=ACME):
            return admin_client.post(
                f"{BASE}/links",
                headers=_bearer(root),
                json={
                    "org_id": str(org),
                    "user_id": str(people[user].id),
                    "target": target,
                    "reason": reason,
                },
            )

        assert (await link("member", "admin")).status_code == 400
        assert (await link("member", reason="  hi ")).status_code == 400
        for nobody in ("off", "boss", "globex", "root"):
            assert (await link(nobody)).status_code == 404, nobody
        assert (await link("globex", org=GLOBEX)).status_code == 201
        assert (await link("member", org=uuid.uuid4())).status_code == 404

        made = await link("member")
        assert made.status_code == 201, made.text
        token = _token_of(made.json()["url"])

        no_csrf = await support_client.post("/auth/support/check", json={"token": token})
        assert no_csrf.status_code == 403
        peeked = (
            await support_client.post("/auth/support/check", json={"token": token}, headers=AUTH)
        ).json()
        assert peeked == {
            "valid": True,
            "email": "member@acme.test",
            "name": "Member",
            "org": "Acme Corp",
            "target": "user",
            "by": "root@atlas.test",
        }
        waiting = (await admin_client.get(f"{BASE}/grants", headers=_bearer(root))).json()
        assert waiting[0]["status"] == "waiting" and waiting[0]["user_email"] == "member@acme.test"

        async with own_auth() as db:
            before = (await db.get(AuthUser, people["member"].id)).last_login_at
        signed = await support_client.post(
            "/auth/support/sign-in", json={"token": token}, headers=AUTH
        )
        assert signed.status_code == 200, signed.text
        body = signed.json()
        assert body["go"] == "/" and body["user"]["email"] == "member@acme.test"
        assert body["support"]["by"] == "root@atlas.test" and body["support"]["target"] == "user"
        ends = accounts.aware(datetime.fromisoformat(body["support"]["ends_at"]))
        assert ends - accounts.now() <= support.SESSION_LIFETIME
        assert "atlas_rt=" in signed.headers["set-cookie"]
        access = body["access_token"]
        async with own_auth() as db:
            assert (await db.get(AuthUser, people["member"].id)).last_login_at == before

        async with _client() as other:
            again = await other.post("/auth/support/sign-in", json={"token": token}, headers=AUTH)
        assert again.status_code == 410
        gone = (
            await support_client.post("/auth/support/check", json={"token": token}, headers=AUTH)
        ).json()
        assert gone == {"valid": False}

        # Working as the person.
        assert (
            await support_client.get("/api/me/vault", headers=_bearer(access))
        ).status_code == 200
        refused = await support_client.put(
            "/api/me/vault/X", json={"value": "y"}, headers=_bearer(access)
        )
        assert refused.status_code == 403 and refused.json()["detail"] == support.REFUSED
        assert (
            await support_client.post("/auth/sessions/revoke-others", headers=_bearer(access))
        ).status_code == 403
        refreshed = await support_client.post("/auth/refresh", headers=AUTH)
        assert refreshed.json()["support"]["by"] == "root@atlas.test"

        # The person sees the support session among their devices, and who started it.
        async with _client() as member_client:
            mine = await _token(member_client, "member@acme.test")
            devices = (await member_client.get("/auth/sessions", headers=_bearer(mine))).json()
            supported = [row for row in devices if row["method"] == "support"]
            assert supported and supported[0]["support_by"] == "root@atlas.test"
            # Support can't sign the person's own devices out.
            own_sid = next(row["id"] for row in devices if row["current"])
            blocked = await support_client.delete(
                f"/auth/sessions/{own_sid}", headers=_bearer(access)
            )
            assert blocked.status_code == 403
            assert (
                await member_client.get("/auth/sessions", headers=_bearer(mine))
            ).status_code == 200

        active = (await admin_client.get(f"{BASE}/grants", headers=_bearer(root))).json()
        row = next(item for item in active if item["user_email"] == "member@acme.test")
        assert row["status"] == "active" and row["session_ends_at"]
        ended = await admin_client.post(f"{BASE}/grants/{row['id']}/end", headers=_bearer(root))
        assert ended.json()["status"] == "ended"
        assert (
            await support_client.get("/api/me/vault", headers=_bearer(access))
        ).status_code == 401
        assert (await support_client.post("/auth/refresh", headers=AUTH)).status_code == 401

    async with own_auth() as db:
        actions = [
            row.action
            for row in (
                await db.scalars(select(PlatformAuditEvent).order_by(PlatformAuditEvent.created_at))
            ).all()
        ]
        assert {"support.link", "support.sign_in", "support.ended"} <= set(actions)
        await apply_tenant_guc(db, ACME)
        org_audit = (
            await db.scalars(select(AuditEvent).where(AuditEvent.action == "support.sign_in"))
        ).all()
        assert len(org_audit) == 1
        assert org_audit[0].details["reason"] == "Ticket 42: can't see the Sales wing"


@pytest.mark.asyncio
async def test_admin_target_expiry_cancel_and_changed_person(own_auth):
    people = await _setup(own_auth)
    async with _client() as admin_client, _client() as support_client:
        root = await _token(admin_client, "root@atlas.test")

        async def link(user="ops", target="admin"):
            made = await admin_client.post(
                f"{BASE}/links",
                headers=_bearer(root),
                json={
                    "org_id": str(ACME),
                    "user_id": str(people[user].id),
                    "target": target,
                    "reason": "Checking their alerts",
                },
            )
            assert made.status_code == 201, made.text
            return made.json()["id"], _token_of(made.json()["url"])

        def sign_in(token):
            return support_client.post("/auth/support/sign-in", json={"token": token}, headers=AUTH)

        _, token = await link()
        signed = await sign_in(token)
        assert signed.json()["go"] == "/admin"
        access = signed.json()["access_token"]
        # An admin's support session can look at keys but never make one.
        assert (
            await support_client.get("/admin/api-keys", headers=_bearer(access))
        ).status_code == 200
        minted = await support_client.post(
            "/admin/api-keys", json={"name": "x"}, headers=_bearer(access)
        )
        assert minted.status_code == 403 and minted.json()["detail"] == support.REFUSED
        # It can't reach the platform either.
        assert (
            await support_client.get(f"{BASE}/orgs", headers=_bearer(access))
        ).status_code == 403

        # Expired link.
        grant_id, token = await link()
        async with own_auth() as db:
            grant = await db.get(AuthSupportGrant, uuid.UUID(grant_id))
            grant.expires_at = accounts.now() - timedelta(seconds=1)
            await db.commit()
        assert (await sign_in(token)).status_code == 410

        # Cancelled link.
        grant_id, token = await link()
        cancelled = await admin_client.post(f"{BASE}/grants/{grant_id}/end", headers=_bearer(root))
        assert cancelled.json()["status"] == "cancelled"
        assert (await sign_in(token)).status_code == 410

        # The person was turned off after the link was made.
        _, token = await link()
        async with own_auth() as db:
            await apply_tenant_guc(db, ACME)
            member = await db.scalar(
                select(Membership).where(Membership.user_id == str(people["ops"].id))
            )
            member.is_active = False
            await db.commit()
        assert (await sign_in(token)).status_code == 410

        statuses = {
            row["status"]
            for row in (await admin_client.get(f"{BASE}/grants", headers=_bearer(root))).json()
        }
        assert {"active", "expired", "cancelled", "ended"} <= statuses


def test_refusal_rules():
    assert support.refusal(True, "POST", "/admin/api-keys") == support.REFUSED
    assert support.refusal(True, "GET", "/admin/api-keys") is None
    assert support.refusal(False, "POST", "/admin/api-keys") is None
    assert support.refusal(True, "PUT", "/api/me/vault/X") == support.REFUSED
    assert support.refusal(True, "POST", "/api/me/notifications/push/subscription")
    assert support.refusal(True, "POST", "/api/me/schedules") is None
