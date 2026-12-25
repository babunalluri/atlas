"""Wings sit above teams: an active wing grants its teams and workflows."""

from __future__ import annotations

import uuid

import pytest
from httpx import ASGITransport, AsyncClient

from app.db.models import Base, Role, Tenant, WingStatus
from app.db.repositories import (
    AgentRepository,
    MembershipRepository,
    TeamRepository,
    WorkflowRepository,
)
from app.db.wings import WingRepository, WingTarget
from app.main import app
from app.tenancy.context import TenantContext


async def _published_team(session, tenant, slug: str):
    session.info["tenant_id"] = tenant.tenant_id
    agents = AgentRepository(session, tenant)
    agent = await agents.create_config(slug=f"{slug}-agent", name=f"{slug} agent")
    agent_version = await agents.create_draft(
        config_id=agent.id,
        instructions="help",
        model_id="openai:gpt-4.1-mini",
        temperature=0.1,
    )
    await agents.publish(agent_version.id)
    teams = TeamRepository(session, tenant)
    config = await teams.create_config(slug=slug, name=slug.title())
    version = await teams.create_draft(
        config_id=config.id,
        instructions="Coordinate",
        mode="coordinate",
        model_id="openai:gpt-4.1-mini",
        temperature=0.1,
        member_config_ids=[agent.id],
    )
    await teams.publish(version.id)
    return config, agent


async def _published_workflow(session, tenant, slug: str, agent_id):
    repo = WorkflowRepository(session, tenant)
    config = await repo.create_config(slug=slug, name=slug.title())
    version = await repo.create_draft(
        config_id=config.id,
        mode="sequential",
        steps=[{"name": "Run", "target_type": "agent", "target_config_id": agent_id}],
    )
    await repo.publish(version.id)
    return config


async def _member(session, tenant, user_id: str) -> None:
    await MembershipRepository(session, tenant).create(
        user_id=user_id,
        display_name=user_id,
        email=f"{user_id}@example.test",
        role=Role.end_user,
    )


@pytest.mark.asyncio
async def test_active_wing_grants_its_teams_and_workflows(session, tenant_a):
    team, agent = await _published_team(session, tenant_a, "collections-team")
    flow = await _published_workflow(session, tenant_a, "reminder-flow", agent.id)
    await _member(session, tenant_a, "officer-1")

    wings = WingRepository(session, tenant_a)
    wing = await wings.create(slug="collections-officer", name="Collections Officer")
    await wings.set_members(
        wing.id,
        [WingTarget("team", team.id), WingTarget("workflow", flow.id)],
    )
    await wings.set_assignments(wing.id, ["officer-1"])

    teams = TeamRepository(session, tenant_a)
    workflows = WorkflowRepository(session, tenant_a)

    # Draft wings grant nothing.
    assert not await teams.is_assigned(team.id, "officer-1")
    assert await workflows.list_available_for_user("officer-1") == []

    await wings.update(wing.id, status=WingStatus.active)
    assert await teams.is_assigned(team.id, "officer-1")
    assert await workflows.is_assigned(flow.id, "officer-1")
    assert [row.id for row in await teams.list_available_for_user("officer-1")] == [team.id]
    assert [row.id for row in await workflows.list_available_for_user("officer-1")] == [flow.id]
    assert not await teams.is_assigned(team.id, "someone-else")

    # Inactive wings stop granting access.
    await wings.update(wing.id, status=WingStatus.inactive)
    assert not await teams.is_assigned(team.id, "officer-1")


@pytest.mark.asyncio
async def test_direct_and_wing_access_do_not_duplicate(session, tenant_a):
    team, _ = await _published_team(session, tenant_a, "support-team")
    await _member(session, tenant_a, "agent-1")
    teams = TeamRepository(session, tenant_a)
    await teams.replace_user_assignments("agent-1", [team.id])

    wings = WingRepository(session, tenant_a)
    wing = await wings.create(slug="support-desk", name="Support", status=WingStatus.active)
    await wings.set_members(wing.id, [WingTarget("team", team.id)])
    await wings.set_assignments(wing.id, ["agent-1"])

    assert [row.id for row in await teams.list_available_for_user("agent-1")] == [team.id]

    # Deleting the wing leaves the direct assignment in place.
    assert await wings.delete(wing.id)
    assert await teams.is_assigned(team.id, "agent-1")


@pytest.mark.asyncio
async def test_wing_access_is_tenant_scoped(session, tenant_a, tenant_b):
    team, _ = await _published_team(session, tenant_a, "scoped-team")
    await _member(session, tenant_a, "shared-user")
    wings = WingRepository(session, tenant_a)
    wing = await wings.create(slug="scoped", name="Scoped", status=WingStatus.active)
    await wings.set_members(wing.id, [WingTarget("team", team.id)])
    await wings.set_assignments(wing.id, ["shared-user"])

    session.info["tenant_id"] = tenant_b.tenant_id
    other_teams = TeamRepository(session, tenant_b)
    other_wings = WingRepository(session, tenant_b)
    assert not await other_teams.is_assigned(team.id, "shared-user")
    assert await other_wings.get(wing.id) is None
    other_wing = await other_wings.create(slug="theirs", name="Theirs")
    with pytest.raises(LookupError):
        await other_wings.set_members(other_wing.id, [WingTarget("team", team.id)])


@pytest.mark.asyncio
async def test_wing_assignments_require_workspace_members(session, tenant_a):
    wings = WingRepository(session, tenant_a)
    session.info["tenant_id"] = tenant_a.tenant_id
    wing = await wings.create(slug="needs-members", name="Needs members")
    with pytest.raises(LookupError, match="ghost"):
        await wings.set_assignments(wing.id, ["ghost"])


@pytest.mark.asyncio
async def test_duplicate_copies_members_but_not_users(session, tenant_a):
    team, _ = await _published_team(session, tenant_a, "dup-team")
    await _member(session, tenant_a, "dup-user")
    wings = WingRepository(session, tenant_a)
    wing = await wings.create(
        slug="dup",
        name="Dup",
        status=WingStatus.active,
        kpis=[{"name": "CSAT", "description": "Customer satisfaction", "criteria": "0-10"}],
    )
    await wings.set_members(wing.id, [WingTarget("team", team.id)])
    await wings.set_assignments(wing.id, ["dup-user"])

    copy = await wings.duplicate(wing.id)
    assert copy is not None
    assert copy.slug == "dup-copy"
    assert copy.status == WingStatus.draft
    assert copy.kpis == wing.kpis
    assert [m.config_id for m in await wings.list_members(copy.id)] == [team.id]
    assert await wings.assigned_user_ids(copy.id) == []


@pytest.mark.asyncio
async def test_kpis_need_name_and_description(session, tenant_a):
    session.info["tenant_id"] = tenant_a.tenant_id
    wings = WingRepository(session, tenant_a)
    with pytest.raises(ValueError, match="KPI"):
        await wings.create(slug="bad-kpi", name="Bad", kpis=[{"name": "x"}])


@pytest.mark.asyncio
async def test_departments_are_deduplicated_case_insensitively(session, tenant_a):
    session.info["tenant_id"] = tenant_a.tenant_id
    wings = WingRepository(session, tenant_a)
    first = await wings.ensure_department("Collections")
    again = await wings.ensure_department("  collections ")
    assert first.id == again.id
    wing = await wings.create(slug="w", name="W", department_id=first.id)
    assert wing.department_id == first.id
    with pytest.raises(LookupError):
        await wings.create(slug="w2", name="W2", department_id=uuid.uuid4())


# ---- HTTP ----------------------------------------------------------------


@pytest.fixture
async def http_db(monkeypatch):
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

    eng = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with eng.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(eng, expire_on_commit=False, class_=AsyncSession)
    tenant = Tenant(
        id=uuid.UUID("11111111-1111-1111-1111-111111111111"),
        auth_org_id="org_demo_acme",
        slug="acme",
        name="Acme Corp",
        branding={},
    )
    async with factory() as session:
        session.add(tenant)
        await session.commit()
    for target in (
        "app.db.session.SessionFactory",
        "app.auth.dependencies.SessionFactory",
        "app.agent_runtime.agent_os.SessionFactory",
    ):
        monkeypatch.setattr(target, factory)
    yield {"factory": factory, "tenant_id": tenant.id}
    await eng.dispose()


def _headers(tenant_id, user_id: str, role: Role) -> dict[str, str]:
    return {
        "x-dev-tenant-id": str(tenant_id),
        "x-dev-user-id": user_id,
        "x-dev-role": role.value,
    }


@pytest.mark.asyncio
async def test_wing_http_flow_and_end_user_portal(http_db):
    tenant_id = http_db["tenant_id"]
    admin_ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        team, _ = await _published_team(session, admin_ctx, "front-desk")
        draft_team = await TeamRepository(session, admin_ctx).create_config(
            slug="draft-team", name="Draft team"
        )
        await _member(session, admin_ctx, "end-1")
        await session.commit()

    admin = _headers(tenant_id, "admin-1", Role.tenant_admin)
    end_user = _headers(tenant_id, "end-1", Role.end_user)
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        assert (await client.get("/admin/wings", headers=end_user)).status_code == 403

        dept = await client.post("/admin/departments", json={"name": "Front office"}, headers=admin)
        assert dept.status_code == 201

        created = await client.post(
            "/admin/wings",
            json={
                "slug": "receptionist",
                "name": "Receptionist",
                "designation": "Greets and routes customers",
                "department_id": dept.json()["id"],
                "status": "active",
            },
            headers=admin,
        )
        assert created.status_code == 201, created.text
        wing_id = created.json()["id"]
        assert created.json()["department"]["name"] == "Front office"

        dupe = await client.post(
            "/admin/wings", json={"slug": "receptionist", "name": "Again"}, headers=admin
        )
        assert dupe.status_code == 409

        members = await client.put(
            f"/admin/wings/{wing_id}/members",
            json={
                "members": [
                    {"target_type": "team", "config_id": str(team.id)},
                    {"target_type": "team", "config_id": str(draft_team.id)},
                ]
            },
            headers=admin,
        )
        assert members.status_code == 200
        assert [m["slug"] for m in members.json()["members"]] == ["front-desk", "draft-team"]

        users = await client.put(
            f"/admin/wings/{wing_id}/users", json={"user_ids": ["end-1"]}, headers=admin
        )
        assert users.json()["user_ids"] == ["end-1"]

        listed = await client.get("/admin/wings?status=active", headers=admin)
        assert listed.json()["counts"]["active"] == 1
        assert listed.json()["items"][0]["member_count"] == 2

        portal = await client.get("/api/wings/available", headers=end_user)
        assert portal.status_code == 200
        body = portal.json()
        assert [w["slug"] for w in body] == ["receptionist"]
        # Drafts are not runnable, so the portal hides them.
        assert [m["slug"] for m in body[0]["members"]] == ["front-desk"]

        teams = await client.get("/api/teams/available", headers=end_user)
        assert [row["slug"] for row in teams.json()] == ["front-desk"]

        assert (await client.delete(f"/admin/wings/{wing_id}", headers=admin)).status_code == 204
        assert (await client.get("/api/teams/available", headers=end_user)).json() == []


@pytest.mark.asyncio
async def test_people_open_the_chat_page_of_teams_and_flows_they_were_given(http_db, monkeypatch):
    """Regression: the chat page of a team or flow a person was given (not open to
    the public) said "This page does not exist": it only used the public lookup."""
    monkeypatch.setattr("app.api.public.SessionFactory", http_db["factory"])
    tenant_id = http_db["tenant_id"]
    admin_ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        team, agent = await _published_team(session, admin_ctx, "front-desk")
        flow = await _published_workflow(session, admin_ctx, "intake", agent.id)
        teams = TeamRepository(session, admin_ctx)
        draft = await teams.create_config(slug="draft-team", name="Draft")
        other, _ = await _published_team(session, admin_ctx, "back-office")
        await _member(session, admin_ctx, "end-1")
        await _member(session, admin_ctx, "end-2")
        wings = WingRepository(session, admin_ctx)
        wing = await wings.create(slug="desk", name="Desk", status=WingStatus.active)
        await wings.set_members(
            wing.id,
            [
                WingTarget("team", team.id),
                WingTarget("workflow", flow.id),
                WingTarget("team", draft.id),
            ],
        )
        await wings.set_assignments(wing.id, ["end-1"])
        await session.commit()

    given = _headers(tenant_id, "end-1", Role.end_user)
    not_given = _headers(tenant_id, "end-2", Role.end_user)
    builder = _headers(tenant_id, "builder-1", Role.builder)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # Not open to the public: the public page stays closed.
        assert (await client.get("/public/t/acme/teams/front-desk")).status_code == 404
        assert (await client.get("/public/t/acme/workflows/intake")).status_code == 404

        page = await client.get("/api/teams/front-desk/surface", headers=given)
        assert page.status_code == 200, page.text
        assert page.json()["team"]["id"] == str(team.id)
        assert page.json()["tenant"]["slug"] == "acme"
        flow_page = await client.get("/api/workflows/intake/surface", headers=given)
        assert flow_page.status_code == 200, flow_page.text
        assert flow_page.json()["workflow"]["id"] == str(flow.id)

        # Not given, not published, or not there: all the same "not found".
        for path, headers in (
            ("/api/teams/back-office/surface", given),
            ("/api/teams/draft-team/surface", given),
            ("/api/teams/nothing/surface", given),
            ("/api/teams/front-desk/surface", not_given),
            ("/api/workflows/intake/surface", not_given),
        ):
            refused = await client.get(path, headers=headers)
            assert refused.status_code == 404, path
            assert refused.json() == {"detail": refused.json()["detail"]}
        assert (await client.get("/api/teams/front-desk/surface")).status_code == 401

        # Builders open every published team and flow.
        for path, status in (
            ("/api/teams/back-office/surface", 200),
            ("/api/workflows/intake/surface", 200),
            ("/api/teams/draft-team/surface", 404),
        ):
            assert (await client.get(path, headers=builder)).status_code == status, path


@pytest.mark.asyncio
async def test_a_flow_page_offers_only_the_team_steps_the_viewer_may_run(http_db, monkeypatch):
    """Regression: a flow's chat page offered every team step to chat with on its
    own, though running a team a person wasn't given is refused (403)."""
    monkeypatch.setattr("app.api.public.SessionFactory", http_db["factory"])
    tenant_id = http_db["tenant_id"]
    admin_ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        given, _ = await _published_team(session, admin_ctx, "front-desk")
        kept, _ = await _published_team(session, admin_ctx, "back-office")
        flows = WorkflowRepository(session, admin_ctx)
        flow = await flows.create_config(slug="handoff", name="Handoff")
        version = await flows.create_draft(
            config_id=flow.id,
            mode="sequential",
            steps=[
                {"name": "Front", "target_type": "team", "target_config_id": given.id},
                {"name": "Back", "target_type": "team", "target_config_id": kept.id},
            ],
        )
        await flows.publish(version.id)
        await _member(session, admin_ctx, "end-1")
        wings = WingRepository(session, admin_ctx)
        wing = await wings.create(slug="desk", name="Desk", status=WingStatus.active)
        await wings.set_members(
            wing.id, [WingTarget("team", given.id), WingTarget("workflow", flow.id)]
        )
        await wings.set_assignments(wing.id, ["end-1"])
        # Open to the public: the flow and only the back office.
        flow.public_access = True
        kept.public_access = True
        await session.commit()

    def team_steps(response) -> list[str]:
        assert response.status_code == 200, response.text
        return [team["stepName"] for team in response.json()["workflow"]["teams"]]

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        person = _headers(tenant_id, "end-1", Role.end_user)
        builder = _headers(tenant_id, "builder-1", Role.builder)
        page = await client.get("/api/workflows/handoff/surface", headers=person)
        assert team_steps(page) == ["Front"]
        page = await client.get("/api/workflows/handoff/surface", headers=builder)
        assert team_steps(page) == ["Front", "Back"]
        assert team_steps(await client.get("/public/t/acme/workflows/handoff")) == ["Back"]


# ---- custom dashboards and the tool bridge ----------------------------------


async def _calculator_tool(session, tenant, *, slug: str, approval_required: bool = False):
    from app.db.repositories import ToolDefinitionRepository

    return await ToolDefinitionRepository(session, tenant).create(
        {
            "name": slug.title(),
            "slug": slug,
            "kind": "python_toolkit",
            "config": {"toolkit": "calculator", "options": {}, "include_tools": ["add"]},
            "approval_required": approval_required,
        }
    )


@pytest.mark.asyncio
async def test_dashboard_versions_and_restore(session, tenant_a):
    from app.db.wings import WingDashboardRepository

    session.info["tenant_id"] = tenant_a.tenant_id
    wing = await WingRepository(session, tenant_a).create(slug="ops", name="Ops")
    repo = WingDashboardRepository(session, tenant_a)
    board = await repo.create(wing.id, name="Board", html="<h1>v1</h1>")
    assert board.version == 1

    await repo.update(board, html="<h1>v2</h1>")
    await repo.update(board, html="<h1>v2</h1>")  # unchanged: no new version
    assert board.version == 2

    first = (await repo.versions(board.id))[-1]
    await repo.restore(board, first)
    assert board.version == 3
    assert board.html == "<h1>v1</h1>"
    assert [v.version for v in await repo.versions(board.id)] == [3, 2, 1]

    with pytest.raises(ValueError, match="5 MB"):
        await repo.update(board, html="x" * (5 * 1024 * 1024 + 1))


@pytest.mark.asyncio
async def test_dashboard_targets_must_belong_to_the_wing(session, tenant_a):
    from app.db.wings import WingDashboardRepository

    team, agent = await _published_team(session, tenant_a, "outside-team")
    wing = await WingRepository(session, tenant_a).create(slug="tight", name="Tight")
    repo = WingDashboardRepository(session, tenant_a)
    with pytest.raises(ValueError, match="not part of this wing"):
        await repo.create(
            wing.id,
            name="B",
            html="<p>x</p>",
            allowed_targets=[{"type": "team", "id": str(team.id)}],
        )
    board = await repo.create(
        wing.id,
        name="B",
        html="<p>x</p>",
        allowed_targets=[{"type": "agent", "id": str(agent.id)}],
    )
    assert board.allowed_targets == [{"type": "agent", "id": str(agent.id)}]


@pytest.mark.asyncio
async def test_dashboard_bridge_http(http_db):
    tenant_id = http_db["tenant_id"]
    admin_ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        team, _ = await _published_team(session, admin_ctx, "calc-team")
        calc = await _calculator_tool(session, admin_ctx, slug="calc")
        gated = await _calculator_tool(
            session, admin_ctx, slug="gated-calc", approval_required=True
        )
        other = await _calculator_tool(session, admin_ctx, slug="not-allowed")
        await _member(session, admin_ctx, "end-1")
        await _member(session, admin_ctx, "outsider")
        wings = WingRepository(session, admin_ctx)
        wing = await wings.create(slug="calc-wing", name="Calc", status=WingStatus.active)
        await wings.set_members(
            wing.id,
            [
                WingTarget("team", team.id),
                WingTarget("tool", calc.id),
                WingTarget("tool", gated.id),
            ],
        )
        await wings.set_assignments(wing.id, ["end-1"])
        await session.commit()

    admin = _headers(tenant_id, "admin-1", Role.tenant_admin)
    end_user = _headers(tenant_id, "end-1", Role.end_user)
    outsider = _headers(tenant_id, "outsider", Role.end_user)
    base = f"/admin/wings/{wing.id}/dashboards"
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        options = await client.get(f"/admin/wings/{wing.id}/dashboard-targets", headers=admin)
        kinds = {(row["type"], row["slug"]) for row in options.json()}
        assert ("team", "calc-team") in kinds and ("tool", "calc") in kinds
        # Only the wing's own tools may be offered to its dashboards.
        assert ("tool", "not-allowed") not in kinds

        created = await client.post(
            base,
            json={
                "name": "Calculator",
                "icon": "gauge",
                "html": "<script>atlas.callTool('calc','add',{a:1,b:2})</script>",
                "allowed_targets": [
                    {"type": "team", "id": str(team.id)},
                    {"type": "tool", "id": str(calc.id)},
                    {"type": "tool", "id": str(gated.id)},
                ],
            },
            headers=admin,
        )
        assert created.status_code == 201, created.text
        board_id = created.json()["id"]
        assert {t["slug"] for t in created.json()["allowed_targets"]} == {
            "calc-team",
            "calc",
            "gated-calc",
        }
        denied = await client.post(base, json={"name": "x", "html": "<p/>"}, headers=end_user)
        assert denied.status_code == 403

        portal = f"/api/wings/{wing.id}/dashboards"
        listed = await client.get(portal, headers=end_user)
        assert [row["name"] for row in listed.json()] == ["Calculator"]
        opened = await client.get(f"{portal}/{board_id}", headers=end_user)
        assert "atlas.callTool" in opened.json()["html"]
        # A user without the wing cannot even see it exists.
        assert (await client.get(portal, headers=outsider)).status_code == 404

        call = f"{portal}/{board_id}/tools"
        ok = await client.post(
            f"{call}/{calc.id}/call",
            json={"function": "add", "arguments": {"a": 2, "b": 3}},
            headers=end_user,
        )
        assert ok.status_code == 200, ok.text
        assert "5" in str(ok.json()["result"])

        denied = await client.post(
            f"{call}/{other.id}/call", json={"function": "add", "arguments": {}}, headers=end_user
        )
        assert denied.status_code == 403

        needs_approval = await client.post(
            f"{call}/{gated.id}/call",
            json={"function": "add", "arguments": {"a": 1, "b": 1}},
            headers=end_user,
        )
        assert needs_approval.status_code == 403
        assert "approval" in needs_approval.json()["detail"]

        unknown = await client.post(
            f"{call}/{calc.id}/call", json={"function": "rm", "arguments": {}}, headers=end_user
        )
        assert unknown.status_code == 404

        assert (
            await client.post(
                f"{call}/{calc.id}/call",
                json={"function": "add", "arguments": {"a": 1, "b": 1}},
                headers=outsider,
            )
        ).status_code == 404

        versions = await client.get(f"{base}/{board_id}/versions", headers=admin)
        assert [v["version"] for v in versions.json()] == [1]


@pytest.mark.asyncio
async def test_a_tools_own_failure_is_a_clear_error_not_a_500(http_db, monkeypatch):
    tenant_id = http_db["tenant_id"]
    admin_ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        calc = await _calculator_tool(session, admin_ctx, slug="calc")
        await _member(session, admin_ctx, "end-1")
        wings = WingRepository(session, admin_ctx)
        wing = await wings.create(slug="fails", name="Fails", status=WingStatus.active)
        await wings.set_members(wing.id, [WingTarget("tool", calc.id)])
        await wings.set_assignments(wing.id, ["end-1"])
        await session.commit()

    async def failing_tool(*_args, **_kwargs):
        raise RuntimeError("StorageError: No storage named 'x' is available here.")

    monkeypatch.setattr("app.api.wings.call_tool_function", failing_tool)
    end_user = _headers(tenant_id, "end-1", Role.end_user)
    transport = ASGITransport(app=app, raise_app_exceptions=False)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        failed = await client.post(
            "/v1/wings/fails/tools/calc/call",
            json={"function": "add", "arguments": {"a": 1, "b": 1}},
            headers=end_user,
        )
    assert failed.status_code == 502, failed.text
    assert failed.json()["detail"] == (
        "The tool failed: StorageError: No storage named 'x' is available here."
    )


@pytest.mark.asyncio
async def test_dashboard_tools_must_be_wing_members(session, tenant_a):
    from app.db.wings import WingDashboardRepository

    session.info["tenant_id"] = tenant_a.tenant_id
    tool = await _calculator_tool(session, tenant_a, slug="loose-calc")
    wings = WingRepository(session, tenant_a)
    wing = await wings.create(slug="calc-ops", name="Calc ops")
    repo = WingDashboardRepository(session, tenant_a)
    targets = [{"type": "tool", "id": str(tool.id)}]
    with pytest.raises(ValueError, match="not part of this wing"):
        await repo.create(wing.id, name="B", html="<p/>", allowed_targets=targets)
    await wings.set_members(wing.id, [WingTarget("tool", tool.id)])
    board = await repo.create(wing.id, name="B", html="<p/>", allowed_targets=targets)
    assert board.allowed_targets == targets
    [member] = await wings.list_members(wing.id)
    assert (member.target_type, member.slug, member.published) == ("tool", "loose-calc", True)


def test_api_key_policy():
    import uuid as _uuid

    from app.auth.middleware import api_key_refusal

    key = _uuid.uuid4()
    base = dict(tenant_id=_uuid.uuid4(), user_id="sa:robot", role=Role.end_user, auth_org_id="o")
    robot = TenantContext(**base, principal_type="service_account", api_key_id=key)
    reader = TenantContext(**base, principal_type="service_account", api_key_id=key, read_only=True)
    person = TenantContext(**base, principal_type="user")
    assert api_key_refusal(robot, "POST", "/v1/wings/ops/teams/t/runs") is None
    assert api_key_refusal(reader, "GET", "/v1/wings") is None
    assert api_key_refusal(reader, "POST", "/v1/wings/ops/tools/calc/call") == (
        "This API key is read only"
    )
    assert api_key_refusal(robot, "POST", "/admin/api-keys") is not None
    assert api_key_refusal(robot, "PATCH", "/admin/service-accounts/x") is not None
    assert api_key_refusal(robot, "GET", "/api/me/vault") is not None
    # Browser sessions are not keys: none of this applies.
    assert api_key_refusal(person, "POST", "/admin/api-keys") is None


@pytest.mark.asyncio
async def test_service_accounts_reach_assigned_active_wings_only(session, tenant_a):
    from fastapi import HTTPException

    from app.api.wing_api import resolve_wing

    session.info["tenant_id"] = tenant_a.tenant_id
    wings = WingRepository(session, tenant_a)
    live = await wings.create(slug="live", name="Live", status=WingStatus.active)
    other = await wings.create(slug="other", name="Other", status=WingStatus.active)
    drafty = await wings.create(slug="drafty", name="Drafty")
    await wings.set_user_wings("sa:robot", [live.id, drafty.id])
    robot = TenantContext(
        tenant_a.tenant_id,
        "sa:robot",
        Role.end_user,
        tenant_a.auth_org_id,
        principal_type="service_account",
    )
    assert (await resolve_wing(session, robot, "live")).id == live.id
    assert (await resolve_wing(session, robot, str(live.id))).id == live.id
    for ref in ("drafty", "other", str(other.id)):
        with pytest.raises(HTTPException) as missing:
            await resolve_wing(session, robot, ref)
        assert missing.value.status_code == 404
    # Saving the wing's people keeps service accounts' access.
    await wings.set_assignments(live.id, [])
    assert "sa:robot" in await wings.assigned_user_ids(live.id)


@pytest.mark.asyncio
async def test_wing_api_runs_teams_and_calls_tools(http_db, monkeypatch):
    from unittest.mock import MagicMock

    tenant_id = http_db["tenant_id"]
    admin_ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        team, _ = await _published_team(session, admin_ctx, "desk-team")
        outside, _ = await _published_team(session, admin_ctx, "outside-team")
        calc = await _calculator_tool(session, admin_ctx, slug="calc")
        stray = await _calculator_tool(session, admin_ctx, slug="stray")
        await _member(session, admin_ctx, "end-1")
        await _member(session, admin_ctx, "outsider")
        wings = WingRepository(session, admin_ctx)
        wing = await wings.create(slug="front-desk", name="Front desk", status=WingStatus.active)
        await wings.set_members(wing.id, [WingTarget("team", team.id), WingTarget("tool", calc.id)])
        await wings.set_assignments(wing.id, ["end-1"])
        await session.commit()

    built: dict[str, object] = {}
    runtime = MagicMock()
    runtime._saas_metadata = {"team_id": str(team.id)}
    runtime._saas_session_state = None

    class _TeamFactory:
        def __init__(self, *_args, **_kwargs) -> None:
            pass

        async def create(self, request):
            built["version_id"] = request.version_id
            built["session_id"] = request.session_id
            return runtime

    async def fake_sse(_runtime, message, **_kwargs):
        yield b'data: {"event":"RunStarted","run_id":"run-1"}\n\n'
        yield f'data: {{"event":"RunContent","content":"echo: {message}"}}\n\n'.encode()
        yield b'data: {"event":"RunCompleted","run_id":"run-1"}\n\n'

    async def fake_trace(**kwargs):
        built["trace_metadata"] = kwargs["metadata"]
        return uuid.uuid4()

    monkeypatch.setattr("app.api.wing_api.TeamFactoryService", _TeamFactory)
    monkeypatch.setattr("app.agent_runtime.agent_os._sse_from_agent", fake_sse)
    monkeypatch.setattr("app.agent_runtime.agent_os._start_runtime_trace", fake_trace)

    end_user = _headers(tenant_id, "end-1", Role.end_user)
    outsider = _headers(tenant_id, "outsider", Role.end_user)
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        listed = await client.get("/v1/wings", headers=end_user)
        assert listed.status_code == 200, listed.text
        [entry] = listed.json()
        assert entry["slug"] == "front-desk"
        assert [t["slug"] for t in entry["teams"]] == ["desk-team"]
        assert [t["slug"] for t in entry["tools"]] == ["calc"]
        assert (await client.get("/v1/wings", headers=outsider)).json() == []
        assert (await client.get("/v1/wings/front-desk", headers=outsider)).status_code == 404

        run = await client.post(
            "/v1/wings/front-desk/teams/desk-team/runs",
            json={"message": "hello"},
            headers=end_user,
        )
        assert run.status_code == 200, run.text
        body = run.json()
        assert body["status"] == "completed"
        assert body["content"] == "echo: hello"
        assert body["run_id"] == "run-1"
        assert body["session_id"] == built["session_id"]
        assert built["trace_metadata"]["wing_slug"] == "front-desk"

        streamed = await client.post(
            f"/v1/wings/{wing.id}/teams/{team.id}/runs",
            json={"message": "hi", "stream": True},
            headers=end_user,
        )
        assert streamed.status_code == 200
        assert streamed.headers["content-type"].startswith("text/event-stream")
        assert '"event": "Session"' in streamed.text and "echo: hi" in streamed.text

        # The wing decides what is reachable, even for published teams.
        not_member = await client.post(
            f"/v1/wings/front-desk/teams/{outside.id}/runs",
            json={"message": "x"},
            headers=end_user,
        )
        assert not_member.status_code == 404
        blocked = await client.post(
            "/v1/wings/front-desk/teams/desk-team/runs",
            json={"message": "x"},
            headers=outsider,
        )
        assert blocked.status_code == 404

        described = await client.get("/v1/wings/front-desk/tools/calc", headers=end_user)
        assert described.status_code == 200, described.text
        [add] = described.json()["functions"]
        assert add["name"] == "add"
        assert set(add["parameters"]["properties"]) == {"a", "b"}

        called = await client.post(
            "/v1/wings/front-desk/tools/calc/call",
            json={"function": "add", "arguments": {"a": 4, "b": 5}},
            headers=end_user,
        )
        assert called.status_code == 200, called.text
        assert "9" in str(called.json()["result"])
        stray_call = await client.post(
            f"/v1/wings/front-desk/tools/{stray.id}/call",
            json={"function": "add", "arguments": {"a": 1, "b": 1}},
            headers=end_user,
        )
        assert stray_call.status_code == 403
