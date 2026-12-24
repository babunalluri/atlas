"""API keys: personal and service account keys, roles capped by their subject, read-only keys,
expiry and extension, turning keys and accounts off, and what dies with whom."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)

from app.db.models import ApiKey, AuditEvent, Membership, Role, WingAssignment, WingStatus
from app.db.wings import WingRepository
from app.main import app
from app.tenancy.context import TenantContext
from app.users import service as people


def _client():
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


def _bearer(key: str) -> dict[str, str]:
    return {"authorization": f"Bearer {key}"}


@pytest.fixture
def keys_db(http_db, monkeypatch):  # noqa: F811
    monkeypatch.setattr("app.auth.api_keys.SessionFactory", http_db["factory"])
    return http_db


async def _members(factory, tenant_id, *rows: tuple[str, Role]) -> dict[str, uuid.UUID]:
    ids = {}
    async with factory() as session:
        for user_id, role in rows:
            member = Membership(
                tenant_id=tenant_id,
                user_id=user_id,
                display_name=user_id.title(),
                email=f"{user_id}@acme.test",
                role=role,
            )
            session.add(member)
            await session.flush()
            ids[user_id] = member.id
        await session.commit()
    return ids


@pytest.mark.asyncio
async def test_service_account_keys_act_within_the_account(keys_db):
    tenant_id, factory = keys_db["tenant_id"], keys_db["factory"]
    await _members(factory, tenant_id, ("admin-1", Role.tenant_admin))
    admin = _headers(tenant_id)
    async with _client() as http:
        made = await http.post(
            "/admin/service-accounts",
            headers=admin,
            json={"name": "Billing Sync", "role": "builder", "purpose": "Nightly sync"},
        )
        assert made.status_code == 201, made.text
        account = made.json()
        assert account["handle"] == "svc-billing-sync"
        assert (account["role"], account["keys"], account["is_active"]) == ("builder", 0, True)

        subjects = (await http.get("/admin/api-keys/subjects", headers=admin)).json()
        assert subjects[0]["kind"] == "personal"
        assert "tenant_admin" in subjects[0]["allowed_roles"]
        robot = next(s for s in subjects if s["id"] == account["id"])
        assert robot["allowed_roles"] == ["end_user", "builder"]

        body = {
            "kind": "service_account",
            "service_account_id": account["id"],
            "description": "Sync job",
            "role": "tenant_admin",
        }
        too_much = await http.post("/admin/api-keys", headers=admin, json=body)
        assert too_much.status_code == 403
        created = await http.post(
            "/admin/api-keys", headers=admin, json={**body, "role": "builder"}
        )
        assert created.status_code == 201, created.text
        row = created.json()
        key = row["key"]
        assert key.startswith("agno_pat_") and row["key_prefix"].endswith(key[32:40])
        assert (row["acts_as"], row["status"], row["expires_at"]) == (
            "Billing Sync",
            "active",
            None,
        )
        listed = (await http.get("/admin/api-keys", headers=admin)).json()
        assert [item["id"] for item in listed] == [row["id"]]
        assert "key" not in listed[0]

        # The key builds, but can't manage people or keys.
        assert (await http.get("/admin/agents", headers=_bearer(key))).status_code == 200
        assert (await http.get("/admin/users", headers=_bearer(key))).status_code == 403
        refused = await http.post("/admin/api-keys", headers=_bearer(key), json=body)
        assert refused.status_code == 403
        async with factory() as session:
            stored = await session.scalar(select(ApiKey).where(ApiKey.id == uuid.UUID(row["id"])))
            assert stored.last_used_at is not None
            assert key not in (stored.key_hash, stored.key_prefix)

        # Turning the account off stops its keys; on again, they work.
        url = f"/admin/service-accounts/{account['id']}"
        await http.patch(url, headers=admin, json={"is_active": False})
        assert (await http.get("/admin/agents", headers=_bearer(key))).status_code == 401
        await http.patch(url, headers=admin, json={"is_active": True})
        assert (await http.get("/admin/agents", headers=_bearer(key))).status_code == 200

        # Lowering the account lowers its keys at once.
        await http.patch(url, headers=admin, json={"role": "end_user"})
        assert (await http.get("/admin/agents", headers=_bearer(key))).status_code == 403
        await http.patch(url, headers=admin, json={"role": "builder"})

        # Read-only keys only read.
        reader = await http.post(
            "/admin/api-keys",
            headers=admin,
            json={**body, "role": "builder", "read_only": True, "description": "Reader"},
        )
        reader_key = reader.json()["key"]
        assert (await http.get("/admin/agents", headers=_bearer(reader_key))).status_code == 200
        write = await http.post(
            "/admin/agents", headers=_bearer(reader_key), json={"slug": "x", "name": "X"}
        )
        assert write.status_code == 403
        assert write.json()["detail"] == "This API key is read only"

        # Inactivate, edit back on, delete.
        revoked = await http.post(f"/admin/api-keys/{row['id']}/revoke", headers=admin)
        assert revoked.json()["status"] == "inactive"
        assert (await http.get("/admin/agents", headers=_bearer(key))).status_code == 401
        back = await http.patch(
            f"/admin/api-keys/{row['id']}", headers=admin, json={"is_active": True}
        )
        assert back.json()["status"] == "active"
        assert (await http.delete(f"/admin/api-keys/{row['id']}", headers=admin)).status_code == 204
        assert (await http.get("/admin/agents", headers=_bearer(key))).status_code == 401

        keys = (await http.get(f"{url}/keys", headers=admin)).json()
        assert [k["description"] for k in keys] == ["Reader"]

        # Deleting the account deletes its keys.
        assert (await http.delete(url, headers=admin)).status_code == 204
        assert (await http.get("/admin/agents", headers=_bearer(reader_key))).status_code == 401
        assert (await http.get("/admin/api-keys", headers=admin)).json() == []

    async with factory() as session:
        actions = set(
            (
                await session.scalars(
                    select(AuditEvent.action).where(AuditEvent.tenant_id == tenant_id)
                )
            ).all()
        )
    assert {
        "service_account.create",
        "service_account.update",
        "service_account.delete",
        "api_key.create",
        "api_key.update",
        "api_key.delete",
    } <= actions


@pytest.mark.asyncio
async def test_expiry_extend_and_edit(keys_db):
    tenant_id, factory = keys_db["tenant_id"], keys_db["factory"]
    await _members(factory, tenant_id, ("admin-1", Role.tenant_admin))
    admin = _headers(tenant_id)
    async with _client() as http:
        forever = await http.post("/admin/api-keys", headers=admin, json={"description": "Forever"})
        assert forever.status_code == 201
        never = await http.post(
            f"/admin/api-keys/{forever.json()['id']}/extend", headers=admin, json={"days": 5}
        )
        assert never.status_code == 409

        timed = (
            await http.post(
                "/admin/api-keys",
                headers=admin,
                json={"description": "Month", "expires_in_days": 30, "mcp": True},
            )
        ).json()
        assert timed["mcp"] is True and timed["role"] == "end_user"
        first = datetime.fromisoformat(timed["expires_at"])
        extended = await http.post(
            f"/admin/api-keys/{timed['id']}/extend", headers=admin, json={"days": 10}
        )
        later = datetime.fromisoformat(extended.json()["expires_at"])
        assert timedelta(days=9, hours=23) < later - first < timedelta(days=10, hours=1)
        assert (
            await http.post(
                f"/admin/api-keys/{timed['id']}/extend", headers=admin, json={"days": 0}
            )
        ).status_code == 422

        past = (datetime.now(UTC) - timedelta(days=1)).isoformat()
        assert (
            await http.patch(
                f"/admin/api-keys/{timed['id']}", headers=admin, json={"expires_at": past}
            )
        ).status_code == 422
        edited = await http.patch(
            f"/admin/api-keys/{timed['id']}",
            headers=admin,
            json={"description": "Renamed", "role": "builder", "mcp": False, "expires_at": None},
        )
        assert edited.status_code == 200, edited.text
        out = edited.json()
        assert (out["description"], out["role"], out["mcp"], out["expires_at"]) == (
            "Renamed",
            "builder",
            False,
            None,
        )

        # An expired key is refused and shows as expired.
        async with factory() as session:
            stored = await session.get(ApiKey, uuid.UUID(timed["id"]))
            stored.expires_at = datetime.now(UTC) - timedelta(minutes=1)
            await session.commit()
        row = next(
            k
            for k in (await http.get("/admin/api-keys", headers=admin)).json()
            if k["id"] == timed["id"]
        )
        assert row["status"] == "expired"


@pytest.mark.asyncio
async def test_personal_keys_follow_the_person(keys_db):
    tenant_id, factory = keys_db["tenant_id"], keys_db["factory"]
    ids = await _members(
        factory, tenant_id, ("admin-1", Role.tenant_admin), ("lead-1", Role.tenant_admin)
    )
    lead = _headers(tenant_id, user_id="lead-1")
    admin = _headers(tenant_id)
    async with _client() as http:
        made = await http.post(
            "/admin/api-keys",
            headers=lead,
            json={"description": "Lead's laptop", "role": "tenant_admin"},
        )
        assert made.status_code == 201, made.text
        key = made.json()["key"]
        assert made.json()["acts_as"] == "Lead-1"
        assert (await http.get("/admin/users", headers=_bearer(key))).status_code == 200

        # Lowered to member: the key is a member key now.
        await http.patch(f"/admin/users/{ids['lead-1']}", headers=admin, json={"role": "end_user"})
        assert (await http.get("/admin/users", headers=_bearer(key))).status_code == 403
        assert (await http.get("/api/me/vault", headers=_bearer(key))).status_code != 401

        # Turned off: the key stops.
        await http.patch(f"/admin/users/{ids['lead-1']}", headers=admin, json={"is_active": False})
        assert (await http.get("/api/wings/available", headers=_bearer(key))).status_code == 401
        kept = (await http.get(f"/admin/users/{ids['lead-1']}/kept", headers=admin)).json()
        assert kept["api_keys"] == 1

    # Removed from the workspace: their keys go with them.
    ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with factory() as session:
        session.info["tenant_id"] = tenant_id
        removed = await people.forget_member(session, ctx, "lead-1")
        await session.commit()
        assert removed["api_keys"] == 1
        assert (await session.scalars(select(ApiKey))).all() == []


@pytest.mark.asyncio
async def test_service_accounts_get_only_their_wings(keys_db):
    tenant_id, factory = keys_db["tenant_id"], keys_db["factory"]
    await _members(factory, tenant_id, ("admin-1", Role.tenant_admin))
    ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with factory() as session:
        session.info["tenant_id"] = tenant_id
        wings = WingRepository(session, ctx)
        mine = await wings.create(slug="mine", name="Mine", status=WingStatus.active)
        await wings.create(slug="theirs", name="Theirs", status=WingStatus.active)
        await session.commit()
    admin = _headers(tenant_id)
    async with _client() as http:
        account = (
            await http.post(
                "/admin/service-accounts",
                headers=admin,
                json={"name": "Robot", "wing_ids": [str(mine.id)]},
            )
        ).json()
        assert account["wing_ids"] == [str(mine.id)]
        access = (
            await http.get(f"/admin/service-accounts/{account['id']}/wings", headers=admin)
        ).json()
        assert {w["slug"]: w["assigned"] for w in access} == {"mine": True, "theirs": False}
        key = (
            await http.post(
                "/admin/api-keys",
                headers=admin,
                json={
                    "kind": "service_account",
                    "service_account_id": account["id"],
                    "description": "Robot key",
                },
            )
        ).json()["key"]
        listed = await http.get("/v1/wings", headers=_bearer(key))
        assert [w["slug"] for w in listed.json()] == ["mine"]
        assert (await http.get("/v1/wings/theirs", headers=_bearer(key))).status_code == 404
        # No personal space for service accounts.
        assert (await http.get("/api/me/vault", headers=_bearer(key))).status_code == 403

        # Service accounts appear in the Users counters while on.
        summary = (await http.get("/admin/users/summary", headers=admin)).json()
        assert summary["service_accounts"] == 1

        assert (
            await http.delete(f"/admin/service-accounts/{account['id']}", headers=admin)
        ).status_code == 204
    async with factory() as session:
        left = (
            await session.scalars(
                select(WingAssignment).where(WingAssignment.user_id == f"sa:{account['id']}")
            )
        ).all()
        assert left == []


@pytest.mark.parametrize("seed", range(40))
def test_keys_parse_for_any_tenant(seed):
    """Tenant ids whose base64 holds "_" or "-" must work too."""
    from app.auth.api_keys import _tenant_id_from_token, mint_api_key

    tenant_id = uuid.UUID(int=(seed * 0x9E3779B97F4A7C15F39CC0605CEDC835) % (1 << 128))
    minted = mint_api_key(tenant_id)
    assert _tenant_id_from_token(minted.token) == tenant_id
    assert minted.token[32:40] in minted.key_prefix
    for broken in (minted.token[:30], minted.token.replace("_", "-", 2)[:31] + "x"):
        with pytest.raises(ValueError):
            _tenant_id_from_token(broken)
