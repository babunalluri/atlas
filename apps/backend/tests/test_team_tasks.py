"""Command's task features on teams: settings, Lite mode, templates, AI help."""

from __future__ import annotations

import uuid

import pytest
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError

from app.agent_runtime.factory import AgentFactoryService, TeamFactoryService, TeamRuntimeRequest
from app.db.models import Base, Role, Tenant
from app.db.repositories import AgentRepository, MembershipRepository, TeamRepository
from app.main import app
from app.teams.assist import GeneratedTeam, RephrasedText
from app.teams.settings import (
    PLAN_TOOL_NAME,
    TeamSettings,
    parse_settings,
    planning_instructions,
    runtime_kwargs,
)
from app.tenancy.context import TenantContext

# ---- settings ------------------------------------------------------------------------


def test_approval_needs_planning_and_timezone_is_checked():
    assert TeamSettings(requires_approval=True).requires_approval is False
    assert TeamSettings(planning=True, requires_approval=True).requires_approval is True
    with pytest.raises(ValidationError):
        TeamSettings(timezone="Mars/Olympus")
    with pytest.raises(ValidationError):
        TeamSettings(tool_call_limit=0)


def test_bad_stored_settings_fall_back_to_defaults():
    assert parse_settings(None) == TeamSettings()
    assert parse_settings({"timezone": "nowhere"}) == TeamSettings()
    assert parse_settings({"hidden": True}).hidden is True


def test_runtime_kwargs_and_planning_text():
    settings = TeamSettings(
        expected_output="A table",
        success_criteria="Totals add up",
        time_context=True,
        timezone="Asia/Kolkata",
        tool_call_limit=5,
        debug=True,
        planning=True,
        requires_approval=True,
    )
    kwargs = runtime_kwargs(settings)
    assert kwargs["expected_output"] == "A table"
    assert "Totals add up" in kwargs["additional_context"]
    assert kwargs["timezone_identifier"] == "Asia/Kolkata"
    assert kwargs["tool_call_limit"] == 5
    assert kwargs["debug_mode"] is True
    text = planning_instructions("Do the work.", settings)
    assert PLAN_TOOL_NAME in text and "approved" in text
    assert planning_instructions("Do it.", TeamSettings()) == "Do it."
    off = runtime_kwargs(TeamSettings(time_context=False))
    assert off["add_datetime_to_context"] is False and "timezone_identifier" not in off


# ---- runtime -------------------------------------------------------------------------


async def _published_agent(session, tenant, slug):
    session.info["tenant_id"] = tenant.tenant_id
    repo = AgentRepository(session, tenant)
    config = await repo.create_config(slug=slug, name=slug.title(), description=f"{slug} expert")
    version = await repo.create_draft(
        config_id=config.id, instructions="help", model_id="openai:gpt-4.1-mini", temperature=0.1
    )
    await repo.publish(version.id)
    return config


class _Fake:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.id = kwargs.get("id")


@pytest.mark.asyncio
async def test_lite_team_runs_as_one_agent_with_settings(session, tenant_a, monkeypatch):
    member = await _published_agent(session, tenant_a, "analyst")
    teams = TeamRepository(session, tenant_a)
    config = await teams.create_config(slug="quick", name="Quick")
    version = await teams.create_draft(
        config_id=config.id,
        instructions="Answer fast.",
        mode="lite",
        model_id="openai:gpt-4.1-mini",
        temperature=0.2,
        member_config_ids=[member.id],
        settings={
            "planning": True,
            "requires_approval": True,
            "expected_output": "One paragraph",
            "tool_call_limit": 3,
            "include_tool_results": False,
        },
    )
    await teams.publish(version.id)

    class FakeTeam(_Fake):
        pass

    monkeypatch.setattr("app.agent_runtime.factory.Agent", _Fake)
    monkeypatch.setattr("app.agent_runtime.factory.Team", FakeTeam)
    monkeypatch.setattr("app.agent_runtime.factory.OpenAIChat", _Fake)

    factory = TeamFactoryService(AgentFactoryService(session, tenant_a, allowed_hosts=set()))
    built = await factory.create(TeamRuntimeRequest(version_id=version.id, session_id="s-1"))
    assert not isinstance(built, FakeTeam)  # Lite: one agent, no coordination
    assert built.kwargs["id"] == str(config.id)
    assert built.kwargs["expected_output"] == "One paragraph"
    assert built.kwargs["tool_call_limit"] == 3
    assert built.kwargs["max_tool_calls_from_history"] == 0
    assert "## Planning" in built.kwargs["instructions"]
    plan_tools = [
        tool
        for tool in built.kwargs["tools"]
        if getattr(tool, "name", getattr(tool, "__name__", "")) == PLAN_TOOL_NAME
    ]
    assert len(plan_tools) == 1
    assert getattr(plan_tools[0], "requires_confirmation", False) is True


@pytest.mark.asyncio
async def test_coordinated_team_gets_settings_too(session, tenant_a, monkeypatch):
    member = await _published_agent(session, tenant_a, "writer")
    teams = TeamRepository(session, tenant_a)
    config = await teams.create_config(slug="desk", name="Desk")
    version = await teams.create_draft(
        config_id=config.id,
        instructions="Coordinate.",
        mode="coordinate",
        model_id="openai:gpt-4.1-mini",
        temperature=0.2,
        member_config_ids=[member.id],
        settings={"success_criteria": "Cites sources", "debug": True},
    )
    monkeypatch.setattr("app.agent_runtime.factory.Agent", _Fake)
    monkeypatch.setattr("app.agent_runtime.factory.Team", _Fake)
    monkeypatch.setattr("app.agent_runtime.factory.OpenAIChat", _Fake)
    factory = TeamFactoryService(AgentFactoryService(session, tenant_a, allowed_hosts=set()))
    team = await factory.create(
        TeamRuntimeRequest(version_id=version.id, session_id="s-2", preview=True)
    )
    assert len(team.kwargs["members"]) == 1
    assert "Cites sources" in team.kwargs["additional_context"]
    assert team.kwargs["debug_mode"] is True
    assert "## Planning" not in team.kwargs["instructions"]


@pytest.mark.asyncio
async def test_restore_as_draft_keeps_settings(session, tenant_a):
    teams = TeamRepository(session, tenant_a)
    session.info["tenant_id"] = tenant_a.tenant_id
    config = await teams.create_config(slug="keep", name="Keep")
    v1 = await teams.create_draft(
        config_id=config.id,
        instructions="One",
        mode="coordinate",
        model_id="openai:gpt-4.1-mini",
        temperature=0.2,
        member_config_ids=[],
        settings={"hidden": True, "expected_output": "Short"},
    )
    await teams.publish(v1.id)
    restored = await teams.restore_version(config.id, v1.id, as_draft=True)
    assert parse_settings(restored.settings).hidden is True
    assert parse_settings(restored.settings).expected_output == "Short"


# ---- HTTP ------------------------------------------------------------------------------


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
    monkeypatch.setattr("app.api.public.SessionFactory", factory, raising=False)
    yield {"factory": factory, "tenant_id": tenant.id}
    await eng.dispose()


def _headers(tenant_id, user_id: str, role: Role) -> dict[str, str]:
    return {
        "x-dev-tenant-id": str(tenant_id),
        "x-dev-user-id": user_id,
        "x-dev-role": role.value,
    }


@pytest.mark.asyncio
async def test_task_settings_templates_and_convert_over_http(http_db):
    tenant_id = http_db["tenant_id"]
    ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        member = await _published_agent(session, ctx, "researcher")
        await MembershipRepository(session, ctx).create(
            user_id="end-1", display_name="End", email="end@example.test", role=Role.end_user
        )
        await session.commit()

    admin = _headers(tenant_id, "admin-1", Role.tenant_admin)
    end_user = _headers(tenant_id, "end-1", Role.end_user)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/admin/teams",
            json={
                "slug": "research",
                "name": "Research",
                "instructions": "Research the topic.",
                "mode": "coordinate",
                "member_config_ids": [str(member.id)],
                "settings": {
                    "expected_output": "A summary",
                    "planning": True,
                    "requires_approval": True,
                    "suggestive_actions": [
                        {"label": "Summarise", "prompt": "Summarise this week's news"},
                        {"label": "Old", "prompt": "x", "active": False},
                    ],
                },
            },
            headers=admin,
        )
        assert created.status_code == 201, created.text
        team = created.json()
        team_id = team["id"]
        assert team["draft"]["settings"]["expected_output"] == "A summary"
        assert team["draft"]["settings"]["requires_approval"] is True

        bad = await client.patch(
            f"/admin/teams/{team_id}", json={"settings": {"timezone": "Nowhere"}}, headers=admin
        )
        assert bad.status_code == 422

        # Changing only settings makes a new draft and keeps members.
        patched = await client.patch(
            f"/admin/teams/{team_id}",
            json={"settings": {**team["draft"]["settings"], "tool_call_limit": 7}},
            headers=admin,
        )
        assert patched.status_code == 200, patched.text
        assert patched.json()["draft"]["settings"]["tool_call_limit"] == 7
        assert len(patched.json()["draft"]["members"]) == 1
        assert patched.json()["draft"]["version"] == 2

        published = await client.post(f"/admin/teams/{team_id}/publish", headers=admin)
        assert published.status_code == 200, published.text

        available = (await client.get("/api/teams/available", headers=end_user)).json()
        # end-1 has no assignment, so nothing yet; admins see all published.
        assert available == []
        admin_view = (await client.get("/api/teams/available", headers=admin)).json()
        assert [row["slug"] for row in admin_view] == ["research"]
        assert [a["label"] for a in admin_view[0]["suggestive_actions"]] == ["Summarise"]

        opened = await client.patch(
            f"/admin/teams/{team_id}", headers=admin, json={"public_access": True}
        )
        assert opened.status_code == 200 and opened.json()["public_access"] is True
        surface = await client.get("/public/t/acme/teams/research")
        assert surface.status_code == 200, surface.text
        assert [a["label"] for a in surface.json()["team"]["suggestedActions"]] == ["Summarise"]

        # Save as template, then start a new team from it.
        template = await client.post(
            f"/admin/teams/{team_id}/template", json={"category": "Research"}, headers=admin
        )
        assert template.status_code == 201, template.text
        template_id = template.json()["id"]
        assert template.json()["member_count"] == 1
        assert template.json()["mode"] == "coordinate"
        listed = (await client.get("/admin/team-templates", headers=admin)).json()
        assert [row["id"] for row in listed] == [template_id]
        assert (await client.get("/admin/team-templates", headers=end_user)).status_code == 403

        used = await client.post(
            f"/admin/team-templates/{template_id}/use",
            json={"slug": "research-2", "name": "Research 2"},
            headers=admin,
        )
        assert used.status_code == 201, used.text
        assert used.json()["draft"]["instructions"] == "Research the topic."
        assert used.json()["draft"]["settings"]["tool_call_limit"] == 7
        assert used.json()["published"] is None
        taken = await client.post(
            f"/admin/team-templates/{template_id}/use",
            json={"slug": "research-2", "name": "Again"},
            headers=admin,
        )
        assert taken.status_code == 409

        # Hidden teams stay runnable but drop out of people's lists.
        hidden = await client.patch(
            f"/admin/teams/{team_id}",
            json={"settings": {"hidden": True}},
            headers=admin,
        )
        assert hidden.status_code == 200
        await client.post(f"/admin/teams/{team_id}/publish", headers=admin)
        assert (await client.get("/api/teams/available", headers=admin)).json() == []
        catalog = (await client.get("/admin/teams/catalog", headers=admin)).json()
        research = next(item for item in catalog["items"] if item["slug"] == "research")
        assert research["hidden"] is True

        # Convert to agent: a new draft agent, team untouched.
        converted = await client.post(
            f"/admin/teams/{team_id}/convert-to-agent", json={}, headers=admin
        )
        assert converted.status_code == 201, converted.text
        agent_id = converted.json()["agent_id"]
        assert converted.json()["slug"] == "research"
        agent = (await client.get(f"/admin/agents/{agent_id}", headers=admin)).json()
        assert agent["draft"]["instructions"].startswith("Research the topic.")
        again = await client.post(
            f"/admin/teams/{team_id}/convert-to-agent", json={}, headers=admin
        )
        assert again.json()["slug"] == "research-copy"

        assert (
            await client.delete(f"/admin/team-templates/{template_id}", headers=admin)
        ).status_code == 204
        assert (await client.get("/admin/team-templates", headers=admin)).json() == []


@pytest.mark.asyncio
async def test_ai_generator_keeps_only_known_ids(http_db, monkeypatch):
    tenant_id = http_db["tenant_id"]
    ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        member = await _published_agent(session, ctx, "collector")
        await session.commit()

    seen: dict[str, str] = {}

    async def fake_run(session, context, *, model_id, instructions, prompt, schema):
        seen["prompt"] = prompt
        if schema is RephrasedText:
            return RephrasedText(text="  1. Greet.\n2. Help.  ")
        return GeneratedTeam(
            name="Payment Reminders",
            description="Chases overdue invoices",
            mode="coordinate",
            instructions="Remind politely.",
            expected_output="A message",
            member_agent_ids=[str(member.id), str(uuid.uuid4()), "not-an-id"],
            tool_ids=["made-up"],
            suggestive_actions=[{"label": "Overdue", "prompt": "List overdue invoices"}],
        )

    monkeypatch.setattr("app.teams.assist.run_structured", fake_run)
    admin = _headers(tenant_id, "admin-1", Role.tenant_admin)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        generated = await client.post(
            "/admin/team-assist/generate",
            json={"prompt": "A team that reminds customers about unpaid invoices"},
            headers=admin,
        )
        assert generated.status_code == 200, generated.text
        body = generated.json()
        assert body["slug"] == "payment-reminders"
        assert body["member_config_ids"] == [str(member.id)]
        assert body["tool_definition_ids"] == []
        assert str(member.id) in seen["prompt"]  # the catalog was offered

        rephrased = await client.post(
            "/admin/team-assist/rephrase", json={"text": "greet then help"}, headers=admin
        )
        assert rephrased.status_code == 200, rephrased.text
        assert rephrased.json()["text"] == "1. Greet.\n2. Help."

        short = await client.post(
            "/admin/team-assist/generate", json={"prompt": "hi"}, headers=admin
        )
        assert short.status_code == 422
        end_user = _headers(tenant_id, "end-1", Role.end_user)
        denied = await client.post(
            "/admin/team-assist/rephrase", json={"text": "x"}, headers=end_user
        )
        assert denied.status_code == 403


@pytest.mark.asyncio
async def test_ai_generator_hides_provider_errors(http_db, monkeypatch):
    async def boom(*_args, **_kwargs):
        raise RuntimeError("upstream said: key sk-secret is invalid")

    monkeypatch.setattr("app.teams.assist.run_structured", boom)
    admin = _headers(http_db["tenant_id"], "admin-1", Role.tenant_admin)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        failed = await client.post(
            "/admin/team-assist/rephrase", json={"text": "some text"}, headers=admin
        )
    assert failed.status_code == 502
    assert "sk-secret" not in failed.text
