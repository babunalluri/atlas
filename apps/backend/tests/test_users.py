"""Users: the builder role, departments and designations, counters, sign-in links, Wing access,
what is kept about a person, and removing someone cleanly."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)

from app.auth.identity_admin import ProvisionedIdentity, SignInLink
from app.core.after_commit import drain
from app.db.models import (
    AuditEvent,
    Department,
    Impression,
    ImpressionFact,
    IntegrationConnection,
    Membership,
    MemoryFact,
    MemoryGroup,
    Role,
    Schedule,
    Tenant,
    UserVaultEntry,
    WingAssignment,
)
from app.main import app

OTHER_TENANT = uuid.UUID("22222222-2222-2222-2222-222222222222")
PASSWORD = "member-pass-1"  # noqa: S105


def _client():
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


class Accounts:
    """Stands in for the account store: accounts by id, sign-in state, and links."""

    def __init__(self) -> None:
        self.users: dict[str, dict] = {}
        self.signed_in: set[str] = set()
        self.links: list[tuple[str, str]] = []

    def configured(self) -> bool:
        return True

    async def provision_tenant_user(self, **kwargs):
        user_id = str(uuid.uuid4())
        self.users[user_id] = {
            "id": user_id,
            "email": kwargs["email"],
            "has_password": bool(kwargs.get("password")),
            "platform_admin": False,
        }
        if kwargs.get("password"):
            self.signed_in.add(user_id)
        return ProvisionedIdentity(
            user_id=user_id,
            email=kwargs["email"],
            invite_pending=False,
            sign_in_url=None if kwargs.get("password") else "http://test/invite",
        )

    async def get_user(self, user_id: str):
        return self.users.get(user_id)

    async def find_user_by_email(self, email: str, *, organization_id=None):
        return next((row for row in self.users.values() if row["email"] == email), None)

    async def account_states(self, user_ids):
        return {
            uid: {
                "pending": uid not in self.signed_in,
                "last_login_at": datetime.now(UTC) if uid in self.signed_in else None,
            }
            for uid in user_ids
            if uid in self.users
        }

    async def create_sign_in_link(
        self, user_id: str, *, created_by: str, purpose: str, organization_id=None
    ):
        self.links.append((user_id, purpose))
        return SignInLink(url=f"http://test/{purpose}", expires_at=datetime.now(UTC), emailed=False)

    async def update_org_user(self, user_id, **kwargs):
        return self.users.get(user_id) or {}

    async def set_active(self, user_id, active, *, organization_id):
        return None

    async def delete_if_home(self, user_id, *, organization_id):
        self.users.pop(user_id, None)

    async def delete_user(self, user_id):
        self.users.pop(user_id, None)


@pytest.fixture
def accounts(monkeypatch):
    store = Accounts()
    monkeypatch.setattr("app.api.users.IdentityAdminClient", lambda settings=None: store)
    return store


async def _department(factory, tenant_id, name="Sales") -> uuid.UUID:
    async with factory() as session:
        row = Department(id=uuid.uuid4(), tenant_id=tenant_id, name=name)
        session.add(row)
        await session.commit()
        return row.id


async def _create(client, tenant_id, email, **extra):
    body = {"email": email, "display_name": email.split("@")[0].title(), **extra}
    response = await client.post("/admin/users", json=body, headers=_headers(tenant_id))
    assert response.status_code == 201, response.text
    return response.json()


# ---- builder ----------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_builders_build_but_do_not_manage_people(http_db, accounts):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    builder = _headers(tenant_id, "builder-1", Role.builder)
    member = _headers(tenant_id, "member-1", Role.end_user)
    async with _client() as client:
        for path in (
            "/admin/agents",
            "/admin/teams",
            "/admin/workflows",
            "/admin/tools",
            "/admin/llms",
            "/admin/wings",
            "/admin/departments",
            "/admin/knowledge/bases",
            "/admin/storages",
            "/admin/credentials",
            "/admin/memory/dropdown",
        ):
            ok = await client.get(path, headers=builder)
            assert ok.status_code == 200, (path, ok.text)
            refused = await client.get(path, headers=member)
            assert refused.status_code == 403, path

        for path in (
            "/admin/users",
            "/admin/users/summary",
            "/admin/memory/groups",
            "/admin/impressions/people",
            "/admin/activities",
            "/admin/alerts",
            "/admin/schedules",
            "/admin/service-accounts",
        ):
            refused = await client.get(path, headers=builder)
            assert refused.status_code == 403, path

        wing = await client.post(
            "/admin/wings",
            json={"name": "Collections Officer", "slug": "collections-officer"},
            headers=builder,
        )
        assert wing.status_code == 201, wing.text
        wing_id = wing.json()["id"]
        # Choosing who may use a wing or a flow stays with admins.
        people = await client.put(
            f"/admin/wings/{wing_id}/users", json={"user_ids": []}, headers=builder
        )
        assert people.status_code == 403
        flow_people = await client.put(
            f"/admin/workflows/{uuid.uuid4()}/assignments", json={"user_ids": []}, headers=builder
        )
        assert flow_people.status_code == 403
        department = await client.post(
            "/admin/departments", json={"name": "Collections"}, headers=builder
        )
        assert department.status_code == 201
        gone = await client.delete(f"/admin/departments/{department.json()['id']}", headers=builder)
        assert gone.status_code == 403

        info = (await client.get("/admin/workspace", headers=builder)).json()
        assert info["can_build"] is True and info["can_administer"] is False
        info = (await client.get("/admin/workspace", headers=member)).json()
        assert info["can_build"] is False


# ---- people ------------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_people_with_departments_status_and_counters(http_db, accounts):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    factory = http_db["factory"]
    sales = await _department(factory, tenant_id, "Sales")
    async with factory() as session:
        session.add(Tenant(id=OTHER_TENANT, auth_org_id="org_other", slug="other", name="O"))
        await session.commit()
    foreign = await _department(factory, OTHER_TENANT, "Theirs")
    admin = _headers(tenant_id)
    async with _client() as client:
        ready = await _create(
            client,
            tenant_id,
            "asha@acme.test",
            role="builder",
            department_id=str(sales),
            designation="  Solutions   Engineer ",
            password=PASSWORD,
            password_confirm=PASSWORD,
        )
        assert ready["role"] == "builder"
        assert ready["department_name"] == "Sales"
        assert ready["designation"] == "Solutions Engineer"
        assert ready["status"] == "active"

        invited = await _create(client, tenant_id, "ravi@acme.test")
        assert invited["status"] == "pending" and invited["sign_in_url"]

        bad = await client.post(
            "/admin/users",
            json={
                "email": "x@acme.test",
                "display_name": "X",
                "department_id": str(foreign),
            },
            headers=admin,
        )
        assert bad.status_code == 422 and bad.json()["detail"] == "Department not found"

        listed = {
            row["email"]: row for row in (await client.get("/admin/users", headers=admin)).json()
        }
        assert listed["ravi@acme.test"]["status"] == "pending"
        assert listed["asha@acme.test"]["last_login_at"] is not None

        # Clearing the department needs an explicit null; leaving it out keeps it.
        kept = await client.patch(
            f"/admin/users/{ready['id']}", json={"designation": "Lead"}, headers=admin
        )
        assert kept.json()["department_name"] == "Sales" and kept.json()["designation"] == "Lead"
        cleared = await client.patch(
            f"/admin/users/{ready['id']}", json={"department_id": None}, headers=admin
        )
        assert cleared.json()["department_id"] is None

        off = await client.patch(
            f"/admin/users/{invited['id']}", json={"is_active": False}, headers=admin
        )
        assert off.json()["status"] == "disabled"

        async with factory() as session:
            row = await session.get(Membership, uuid.UUID(invited["id"]))
            row.created_at = datetime.now(UTC) - timedelta(days=30)
            row.department_id = sales
            await session.commit()
        counts = (await client.get("/admin/users/summary", headers=admin)).json()
        assert counts == {
            "total": 2,
            "admins": 0,
            "regular": 2,
            "recent": 1,
            "departments": 1,
            "service_accounts": 0,
        }


@pytest.mark.asyncio
async def test_invitations_and_password_resets_fit_the_account(http_db, accounts):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    admin = _headers(tenant_id)
    async with _client() as client:
        invited = await _create(client, tenant_id, "ravi@acme.test")
        ready = await _create(
            client, tenant_id, "asha@acme.test", password=PASSWORD, password_confirm=PASSWORD
        )
        again = await client.post(f"/admin/users/{invited['id']}/invite", headers=admin)
        assert again.status_code == 200 and again.json()["url"].endswith("/invite")
        wrong = await client.post(f"/admin/users/{invited['id']}/password-reset", headers=admin)
        assert wrong.status_code == 409
        reset = await client.post(f"/admin/users/{ready['id']}/password-reset", headers=admin)
        assert reset.status_code == 200 and reset.json()["url"].endswith("/reset_password")
        wrong = await client.post(f"/admin/users/{ready['id']}/invite", headers=admin)
        assert wrong.status_code == 409
        member = await client.post(
            f"/admin/users/{ready['id']}/password-reset",
            headers=_headers(tenant_id, "member-1", Role.end_user),
        )
        assert member.status_code == 403
        builder = await client.post(
            f"/admin/users/{ready['id']}/password-reset",
            headers=_headers(tenant_id, "builder-1", Role.builder),
        )
        assert builder.status_code == 403

        await client.patch(f"/admin/users/{ready['id']}", json={"is_active": False}, headers=admin)
        disabled = await client.post(f"/admin/users/{ready['id']}/password-reset", headers=admin)
        assert disabled.status_code == 409
    assert [purpose for _, purpose in accounts.links] == ["invite", "reset_password"]

    async with http_db["factory"]() as session:
        actions = (
            await session.scalars(
                select(AuditEvent.details).where(AuditEvent.action == "user.sign_in_link")
            )
        ).all()
    assert [item["purpose"] for item in actions] == ["invite", "reset_password"]


@pytest.mark.asyncio
async def test_admins_cannot_lock_themselves_out(http_db, accounts):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    factory = http_db["factory"]
    async with factory() as session:
        me = Membership(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            user_id="admin-1",
            display_name="Ada",
            email="ada@acme.test",
            role=Role.tenant_admin,
        )
        session.add(me)
        await session.commit()
    admin = _headers(tenant_id)
    async with _client() as client:
        demote = await client.patch(
            f"/admin/users/{me.id}", json={"role": "end_user"}, headers=admin
        )
        assert demote.status_code == 403
        disable = await client.patch(
            f"/admin/users/{me.id}", json={"is_active": False}, headers=admin
        )
        assert disable.status_code == 403
        remove = await client.delete(f"/admin/users/{me.id}", headers=admin)
        assert remove.status_code == 403
        fine = await client.patch(
            f"/admin/users/{me.id}", json={"designation": "Owner"}, headers=admin
        )
        assert fine.status_code == 200 and fine.json()["designation"] == "Owner"


# ---- access and what is kept --------------------------------------------------------------------


@pytest.mark.asyncio
async def test_wing_access_and_removal_forgets_what_was_kept(
    http_db,  # noqa: F811
    accounts,
    monkeypatch,
):
    tenant_id = http_db["tenant_id"]
    factory = http_db["factory"]
    admin = _headers(tenant_id)

    async def no_agent_memories(*_args, **_kwargs):
        return 2

    forgotten: list[str] = []

    async def forget(_context, user_id):
        forgotten.append(user_id)
        return 0

    monkeypatch.setattr("app.users.service.agent_memory_count", no_agent_memories)
    monkeypatch.setattr("app.users.service.forget_agent_memories", forget)

    async with _client() as client:
        person = await _create(
            client, tenant_id, "asha@acme.test", password=PASSWORD, password_confirm=PASSWORD
        )
        other = await _create(
            client, tenant_id, "ravi@acme.test", password=PASSWORD, password_confirm=PASSWORD
        )
        user_id = person["user_id"]
        wing = (
            await client.post(
                "/admin/wings",
                json={"name": "Collections Officer", "slug": "collections-officer"},
                headers=admin,
            )
        ).json()
        await client.post(
            "/admin/wings", json={"name": "Front Desk", "slug": "front-desk"}, headers=admin
        )
        given = await client.patch(
            f"/admin/users/{person['id']}", json={"wing_ids": [wing["id"]]}, headers=admin
        )
        assert given.json()["wing_ids"] == [wing["id"]]
        access = (await client.get(f"/admin/users/{person['id']}/wings", headers=admin)).json()
        assert {(row["name"], row["assigned"]) for row in access} == {
            ("Collections Officer", True),
            ("Front Desk", False),
        }

        async with factory() as session:
            session.info["tenant_id"] = tenant_id
            group = MemoryGroup(
                id=uuid.uuid4(), tenant_id=tenant_id, slug="workspace", name="W", is_default=True
            )
            session.add(group)
            await session.flush()

            def fact(text, scope, owner=None, share="none"):
                return MemoryFact(
                    id=uuid.uuid4(),
                    tenant_id=tenant_id,
                    group_id=group.id,
                    fact=text,
                    fact_key=text,
                    kind="note",
                    scope=scope,
                    owner_user_id=owner,
                    origin="learned" if owner else "admin",
                    share_status=share,
                )

            session.add_all(
                [
                    fact("Prefers Hindi.", "personal", user_id),
                    fact("Refunds take 5 days.", "personal", user_id, share="requested"),
                    fact("Ravi likes tea.", "personal", other["user_id"]),
                    fact("Office opens at 9.", "shared"),
                ]
            )
            impression = Impression(
                id=uuid.uuid4(),
                tenant_id=tenant_id,
                target_type="agent",
                target_id=uuid.uuid4(),
                user_id=user_id,
            )
            session.add(impression)
            await session.flush()
            session.add(
                ImpressionFact(
                    id=uuid.uuid4(),
                    tenant_id=tenant_id,
                    impression_id=impression.id,
                    fact="Short answers.",
                )
            )
            session.add(
                IntegrationConnection(
                    id=uuid.uuid4(),
                    tenant_id=tenant_id,
                    user_id=user_id,
                    integration_key="gmail",
                    access_token_encrypted="sealed",  # noqa: S106
                )
            )
            session.add(
                UserVaultEntry(
                    id=uuid.uuid4(),
                    tenant_id=tenant_id,
                    user_id=user_id,
                    name="CRM_TOKEN",
                    kind="secret",
                    encrypted_value="sealed",
                )
            )
            for name, owner, audience, people in (
                ("Mine", user_id, "self", []),
                ("Shared run", "admin-1", "users", [user_id, other["user_id"]]),
            ):
                session.add(
                    Schedule(
                        id=uuid.uuid4(),
                        tenant_id=tenant_id,
                        name=name,
                        owner_user_id=owner,
                        audience=audience,
                        audience_user_ids=people,
                        target_type="agent",
                        agent_config_id=uuid.uuid4(),
                        agent_version_id=uuid.uuid4(),
                        message="hi",
                        created_by="admin-1",
                    )
                )
            await session.commit()

        kept = (await client.get(f"/admin/users/{person['id']}/kept", headers=admin)).json()
        assert kept["memory_facts"] == 2 and kept["memory_waiting"] == 1
        assert kept["impressions"] == 1 and kept["impression_facts"] == 1
        assert kept["agent_memories"] == 2
        assert kept["connected_apps"] == 1 and kept["personal_secrets"] == 1
        assert kept["personal_schedules"] == 1
        assert "Prefers Hindi." not in str(kept)

        other_tenant = await client.get(
            f"/admin/users/{person['id']}/kept", headers=_headers(OTHER_TENANT)
        )
        assert other_tenant.status_code == 404

        removed = await client.delete(f"/admin/users/{person['id']}", headers=admin)
        assert removed.status_code == 204, removed.text
    await drain()
    assert forgotten == [user_id]

    async with factory() as session:
        facts = (await session.scalars(select(MemoryFact.fact))).all()
        assert sorted(facts) == ["Office opens at 9.", "Ravi likes tea."]
        assert (await session.scalars(select(Impression))).all() == []
        assert (await session.scalars(select(ImpressionFact))).all() == []
        assert (await session.scalars(select(IntegrationConnection))).all() == []
        assert (await session.scalars(select(UserVaultEntry))).all() == []
        assert (await session.scalars(select(WingAssignment))).all() == []
        schedules = {row.name: row for row in (await session.scalars(select(Schedule))).all()}
        assert set(schedules) == {"Shared run"}
        assert schedules["Shared run"].audience_user_ids == [other["user_id"]]
        audit = await session.scalar(
            select(AuditEvent.details).where(AuditEvent.action == "user.forget")
        )
        assert audit["removed"]["memory_facts"] == 2 and audit["removed"]["impressions"] == 1
