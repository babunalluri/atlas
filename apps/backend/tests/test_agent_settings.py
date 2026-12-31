"""Command's agent features: category, goal, output schema, limits, learning, test, AI draft."""

from __future__ import annotations

import uuid
from types import SimpleNamespace

import pytest
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError
from test_tool_definitions import tool_values

from app.agent_runtime.factory import AgentFactoryService, RuntimeRequest
from app.agents.assist import GeneratedAgent
from app.agents.settings import AgentSettings, parse_settings, runtime_kwargs
from app.db.models import Base, Role, Tenant
from app.db.repositories import AgentRepository, ToolDefinitionRepository, clean_category
from app.main import app
from app.tenancy.context import TenantContext

SCHEMA = {
    "type": "object",
    "properties": {"verdict": {"type": "string"}},
    "required": ["verdict"],
}

# ---- settings ---------------------------------------------------------------------------


def test_settings_validation():
    assert AgentSettings().tool_call_limit == 25
    for bad in (0, 51):
        with pytest.raises(ValidationError):
            AgentSettings(tool_call_limit=bad)
    with pytest.raises(ValidationError, match="describe an object"):
        AgentSettings(output_schema={"type": "string"})
    with pytest.raises(ValidationError, match="not valid JSON Schema"):
        AgentSettings(output_schema={"type": "object", "properties": {"a": {"type": 5}}})
    with pytest.raises(ValidationError, match="too large"):
        AgentSettings(output_schema={"type": "object", "description": "x" * (33 * 1024)})
    assert AgentSettings(output_schema={}).output_schema is None
    assert parse_settings({"tool_call_limit": 999}) == AgentSettings()


def test_runtime_kwargs():
    values = runtime_kwargs(
        AgentSettings(
            goal="Close tickets",
            expected_output="A short reply",
            tool_call_limit=7,
            output_schema=SCHEMA,
            learning=True,
        )
    )
    model = values.pop("output_schema")
    assert model.model_json_schema()["required"] == SCHEMA.get("required", [])
    assert values == {
        "tool_call_limit": 7,
        "additional_context": "Your goal: Close tickets",
        "expected_output": "A short reply",
        "learning": True,
        "add_learnings_to_context": True,
    }
    assert runtime_kwargs(AgentSettings()) == {"tool_call_limit": 25}


def test_clean_category():
    assert clean_category("  Data   Analyst ") == "Data Analyst"
    assert clean_category("   ") is None
    assert clean_category(None) is None


# ---- repository -------------------------------------------------------------------------


async def _agent(session, ctx, slug, *, category=None, description=None, settings=None):
    session.info["tenant_id"] = ctx.tenant_id
    repo = AgentRepository(session, ctx)
    config = await repo.create_config(
        slug=slug, name=slug.title(), description=description, category=category
    )
    version = await repo.create_draft(
        config_id=config.id,
        instructions=f"Handle {slug} carefully.",
        model_id="openai:gpt-4.1-mini",
        temperature=0.2,
        settings=settings,
    )
    return config, version


@pytest.mark.asyncio
async def test_search_covers_description_category_and_goal(session, tenant_a, tenant_b):
    await _agent(session, tenant_a, "voc", category="Analyst", description="Voice of customer")
    await _agent(session, tenant_a, "guard", category="Security")
    await _agent(session, tenant_a, "helper", settings={"goal": "Reduce churn quickly"})
    await _agent(session, tenant_b, "theirs", category="Analyst")
    session.info["tenant_id"] = tenant_a.tenant_id
    repo = AgentRepository(session, tenant_a)

    async def slugs(**kwargs):
        rows, _total = await repo.search_configs(**kwargs)
        return sorted(row.slug for row in rows)

    assert await slugs(q="customer") == ["voc"]
    assert await slugs(q="secur") == ["guard"]
    assert await slugs(q="churn") == ["helper"]
    assert await slugs(category="analyst") == ["voc"]
    assert await slugs(category="") == ["helper"]
    assert await repo.categories() == ["Analyst", "Security"]


@pytest.mark.asyncio
async def test_settings_stored_per_version_and_restored(session, tenant_a):
    config, first = await _agent(session, tenant_a, "pinned", settings={"goal": "v1 goal"})
    repo = AgentRepository(session, tenant_a)
    await repo.publish(first.id)
    second = await repo.create_draft(
        config_id=config.id,
        instructions="Newer instructions here.",
        model_id="openai:gpt-4.1-mini",
        temperature=0.2,
        settings={"goal": "v2 goal", "tool_call_limit": 3},
    )
    assert parse_settings(second.settings).tool_call_limit == 3
    restored = await repo.restore_version(config.id, first.id, as_draft=True)
    assert parse_settings(restored.settings).goal == "v1 goal"
    assert parse_settings(restored.settings).tool_call_limit == 25


@pytest.mark.asyncio
async def test_factory_applies_settings(session, tenant_a, monkeypatch):
    _config, version = await _agent(
        session,
        tenant_a,
        "structured",
        settings={"goal": "Judge", "tool_call_limit": 4, "output_schema": SCHEMA},
    )

    class FakeAgent:
        def __init__(self, **kwargs):
            self.kwargs = kwargs
            self.id = kwargs["id"]

    monkeypatch.setattr("app.agent_runtime.factory.Agent", FakeAgent)
    monkeypatch.setattr("app.agent_runtime.factory.OpenAIChat", lambda **kw: SimpleNamespace(**kw))
    agent = await AgentFactoryService(session, tenant_a, allowed_hosts=set()).create(
        RuntimeRequest(version_id=version.id, session_id="s", preview=True, pin_session=False)
    )
    assert agent.kwargs["tool_call_limit"] == 4
    assert agent.kwargs["output_schema"].model_json_schema()["required"] == ["verdict"]
    assert agent.kwargs["additional_context"] == "Your goal: Judge"


@pytest.mark.asyncio
async def test_import_keeps_category_settings_and_guardrails(session, tenant_a, tenant_b):
    from app.platform.tenant_import import collect_import_bundle, materialize_import_bundle

    config, version = await _agent(
        session, tenant_a, "careful", category="Security", settings={"goal": "Stay safe"}
    )
    repo = AgentRepository(session, tenant_a)
    draft = await repo.create_draft(
        config_id=config.id,
        **(await repo.draft_inputs(version)) | {"guardrails": {"pii_detection": True}},
    )
    await repo.publish(draft.id)
    from app.db.repositories import TeamRepository

    teams = TeamRepository(session, tenant_a)
    team = await teams.create_config(slug="desk", name="Desk")
    team_draft = await teams.create_draft(
        config_id=team.id,
        instructions="Coordinate",
        mode="coordinate",
        model_id="openai:gpt-4.1-mini",
        temperature=0.2,
        member_config_ids=[config.id],
        tools=[],
    )
    await teams.publish(team_draft.id)
    bundle = await collect_import_bundle(session, tenant_a, team_ids=[team.id], workflow_ids=[])

    session.info["tenant_id"] = tenant_b.tenant_id
    dest = TenantContext(tenant_b.tenant_id, "owner", Role.platform_admin, "org_x")
    result = await materialize_import_bundle(session, dest, bundle)
    dest_repo = AgentRepository(session, dest)
    copied = await dest_repo.get_config(uuid.UUID(result.agents[str(config.id)]))
    copied_draft = await dest_repo.get_latest_draft(copied.id)
    assert copied.category == "Security"
    assert parse_settings(copied_draft.settings).goal == "Stay safe"
    assert copied_draft.team_config["guardrails"]["pii_detection"] is True


# ---- HTTP -------------------------------------------------------------------------------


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

    async def no_credit_check(*_args, **_kwargs):
        return None

    monkeypatch.setattr("app.billing.enforcement.require_credits_for_run", no_credit_check)
    yield {"factory": factory, "tenant_id": tenant.id}
    await eng.dispose()


def _headers(tenant_id, user_id="admin-1", role=Role.tenant_admin):
    return {"x-dev-tenant-id": str(tenant_id), "x-dev-user-id": user_id, "x-dev-role": role.value}


@pytest.mark.asyncio
async def test_agent_fields_over_http(http_db):
    tenant_id = http_db["tenant_id"]
    ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        tool = await ToolDefinitionRepository(session, ctx).create(tool_values())
        await session.commit()
    admin = _headers(tenant_id)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/admin/agents",
            json={
                "slug": "qa-analyst",
                "name": "QA analyst",
                "description": "Reviews calls",
                "category": " Analyst ",
                "instructions": "Review the call and score it.",
                "tools": [{"tool_definition_id": str(tool.id), "config": {}}],
                "settings": {"goal": "Score calls", "tool_call_limit": 10, "output_schema": SCHEMA},
            },
            headers=admin,
        )
        assert created.status_code == 201, created.text
        body = created.json()
        agent_id = body["id"]
        assert body["category"] == "Analyst"
        assert body["draft"]["settings"]["output_schema"] == SCHEMA

        bad = await client.post(
            "/admin/agents",
            json={"slug": "bad", "name": "Bad", "settings": {"tool_call_limit": 99}},
            headers=admin,
        )
        assert bad.status_code == 422
        bad_slug = await client.post(
            "/admin/agents", json={"slug": "Bad Slug!", "name": "X"}, headers=admin
        )
        assert bad_slug.status_code == 400
        taken = await client.post(
            "/admin/agents", json={"slug": "qa-analyst", "name": "Again"}, headers=admin
        )
        assert taken.status_code == 409

        published = await client.post(f"/admin/agents/{agent_id}/publish", headers=admin)
        assert published.status_code == 200, published.text
        # Changing only the model of a published agent keeps everything else.
        patched = await client.patch(
            f"/admin/agents/{agent_id}", json={"model_id": "openai:gpt-4.1"}, headers=admin
        )
        assert patched.status_code == 200, patched.text
        draft = patched.json()["draft"]
        assert draft["instructions"] == "Review the call and score it."
        assert draft["model_id"] == "openai:gpt-4.1"
        assert draft["settings"]["goal"] == "Score calls"
        assert len(patched.json()["tools"]) == 1

        cleared = await client.patch(
            f"/admin/agents/{agent_id}", json={"category": ""}, headers=admin
        )
        assert cleared.json()["category"] is None
        await client.patch(f"/admin/agents/{agent_id}", json={"category": "Analyst"}, headers=admin)

        cloned = await client.post(f"/admin/agents/{agent_id}/clone", headers=admin)
        assert cloned.status_code == 201, cloned.text
        assert cloned.json()["category"] == "Analyst"
        assert cloned.json()["draft"]["settings"]["tool_call_limit"] == 10

        catalog = await client.get("/admin/agents/catalog?category=Analyst", headers=admin)
        items = catalog.json()["items"]
        assert len(items) == 2
        assert items[0]["tool_kinds"] == {"http": 1} and items[0]["tool_count"] == 1
        categories = await client.get("/admin/agents/categories", headers=admin)
        assert categories.json() == ["Analyst"]

        end_user = _headers(tenant_id, "end-1", Role.end_user)
        assert (await client.get("/admin/agents/categories", headers=end_user)).status_code == 403


@pytest.mark.asyncio
async def test_agent_test_endpoint(http_db, monkeypatch):
    tenant_id = http_db["tenant_id"]
    ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with http_db["factory"]() as session:
        config, version = await _agent(session, ctx, "tester")
        await session.commit()

    seen: dict = {}

    class FakeRunnable:
        async def arun(self, message, **kwargs):
            seen["message"], seen["kwargs"] = message, kwargs
            return SimpleNamespace(
                content={"verdict": "ok"},
                tools=[
                    SimpleNamespace(tool_name="lookup", tool_args={"q": "x"}, tool_call_error=False)
                ],
                metrics=SimpleNamespace(input_tokens=5, output_tokens=7, duration=0.25),
                is_paused=False,
            )

    async def fake_create(self, request):
        seen["request"] = request
        return FakeRunnable()

    monkeypatch.setattr("app.agent_runtime.factory.AgentFactoryService.create", fake_create)
    admin = _headers(tenant_id)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        tested = await client.post(
            f"/admin/agents/{config.id}/test", json={"input": "Is this ok?"}, headers=admin
        )
        assert tested.status_code == 200, tested.text
        body = tested.json()
        assert body["status"] == "completed" and body["version"] == version.version
        assert '"verdict": "ok"' in body["content"]
        assert body["tool_calls"] == [
            {"name": "lookup", "arguments": '{\n  "q": "x"\n}', "error": False}
        ]
        assert body["input_tokens"] == 5 and body["duration_ms"] == 250
        assert seen["message"] == "Is this ok?"
        assert seen["request"].pin_session is False and seen["request"].preview is True

        no_live = await client.post(
            f"/admin/agents/{config.id}/test",
            json={"input": "hi", "version": "published"},
            headers=admin,
        )
        assert no_live.status_code == 400

        end_user = _headers(tenant_id, "end-1", Role.end_user)
        denied = await client.post(
            f"/admin/agents/{config.id}/test", json={"input": "hi"}, headers=end_user
        )
        assert denied.status_code == 403


@pytest.mark.asyncio
async def test_generator_keeps_only_known_tools(http_db, monkeypatch):
    tenant_id = http_db["tenant_id"]
    ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        tool = await ToolDefinitionRepository(session, ctx).create(tool_values())
        await _agent(session, ctx, "existing", category="Support")
        await session.commit()

    prompts: list[str] = []

    async def fake_structured(_session, _context, *, model_id, instructions, prompt, schema):
        prompts.append(prompt)
        if schema is GeneratedAgent:
            return GeneratedAgent(
                name="Invoice Collector",
                description="Chases unpaid invoices",
                category=" Support ",
                instructions="1. Find the invoice. 2. Remind politely.",
                goal="Get invoices paid",
                tool_ids=[str(tool.id), str(uuid.uuid4())],
            )
        return schema(text="Clearer goal")

    monkeypatch.setattr("app.teams.assist.run_structured", fake_structured)
    admin = _headers(tenant_id)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        generated = await client.post(
            "/admin/agent-assist/generate",
            json={"prompt": "An agent that chases unpaid invoices"},
            headers=admin,
        )
        assert generated.status_code == 200, generated.text
        body = generated.json()
        assert body["slug"] == "invoice-collector" and body["category"] == "Support"
        assert body["tool_definition_ids"] == [str(tool.id)]
        assert "Existing categories: Support" in prompts[0]

        rephrased = await client.post(
            "/admin/team-assist/rephrase",
            json={"text": "get paid", "kind": "goal", "subject": "agent"},
            headers=admin,
        )
        assert rephrased.json() == {"text": "Clearer goal"}
        assert "an AI agent's goal" in prompts[1]

        end_user = _headers(tenant_id, "end-1", Role.end_user)
        denied = await client.post(
            "/admin/agent-assist/generate", json={"prompt": "x" * 20}, headers=end_user
        )
        assert denied.status_code == 403


def test_an_output_schema_reaches_the_model_as_a_json_schema_request():
    """Regression: the saved JSON Schema went to Agno as a dict, which Agno passes
    to the provider as-is as its response format ({"type": "object", ...}): not a
    format OpenAI (or any provider) takes, so structured output never happened."""
    from agno.agent import Agent
    from agno.agent._response import get_response_format
    from agno.models.openai import OpenAIChat
    from agno.run import RunContext

    schema = {
        "type": "object",
        "title": "Ticket reply",
        "properties": {
            "answer": {"type": "string", "description": "What to tell them"},
            "score": {"type": "integer"},
            "tags": {"type": "array", "items": {"type": "string"}},
            "status": {"enum": ["open", "closed"]},
            "owner": {"type": ["string", "null"]},
            "meta": {"type": "object", "properties": {"source": {"type": "string"}}},
        },
        "required": ["answer", "score"],
    }
    kwargs = runtime_kwargs(AgentSettings(output_schema=schema))
    model = OpenAIChat(id="gpt-4.1", api_key="sk-test")
    agent = Agent(model=model, **kwargs)
    context = RunContext(run_id="r", session_id="s", output_schema=kwargs["output_schema"])
    requested = model.get_request_params(
        response_format=get_response_format(agent, model, context)
    )["response_format"]
    assert requested["type"] == "json_schema"
    sent = requested["json_schema"]["schema"]
    assert set(sent["properties"]) == {"answer", "score", "tags", "status", "owner", "meta"}
    assert sent["properties"]["score"]["type"] == "integer"

    parsed = kwargs["output_schema"].model_validate(
        {"answer": "hi", "score": 2, "tags": ["a"], "status": "open", "owner": None,
         "meta": {"source": "web"}}
    )
    assert parsed.model_dump()["meta"] == {"source": "web"}


@pytest.mark.asyncio
async def test_binding_another_orgs_tool_is_refused_not_a_crash(http_db):
    tenant_id = http_db["tenant_id"]
    other = Tenant(
        id=uuid.UUID("22222222-2222-2222-2222-222222222222"),
        auth_org_id="org_demo_globex",
        slug="globex",
        name="Globex",
        branding={},
    )
    other_ctx = TenantContext(other.id, "admin-2", Role.tenant_admin, "org_demo_globex")
    async with http_db["factory"]() as session:
        session.add(other)
        await session.commit()
        session.info["tenant_id"] = other.id
        foreign = await ToolDefinitionRepository(session, other_ctx).create(tool_values())
        await session.commit()
    admin = _headers(tenant_id)
    binding = [{"tool_definition_id": str(foreign.id), "config": {}}]
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/admin/agents",
            json={"slug": "borrower", "name": "Borrower", "tools": binding},
            headers=admin,
        )
        assert created.status_code == 400, created.text
        assert str(foreign.id) not in created.text
        listed = await client.get("/admin/agents", headers=admin)
        assert all(item["slug"] != "borrower" for item in listed.json())

        mine = await client.post(
            "/admin/agents", json={"slug": "mine", "name": "Mine"}, headers=admin
        )
        assert mine.status_code == 201, mine.text
        patched = await client.patch(
            f"/admin/agents/{mine.json()['id']}", json={"tools": binding}, headers=admin
        )
        assert patched.status_code == 400, patched.text


@pytest.mark.asyncio
async def test_an_agents_slug_can_be_changed(http_db):
    admin = _headers(http_db["tenant_id"])
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        first = await client.post(
            "/admin/agents", json={"slug": "first", "name": "A"}, headers=admin
        )
        second = await client.post(
            "/admin/agents", json={"slug": "second", "name": "B"}, headers=admin
        )
        agent_id = first.json()["id"]
        renamed = await client.patch(
            f"/admin/agents/{agent_id}", json={"slug": "renamed"}, headers=admin
        )
        assert renamed.status_code == 200, renamed.text
        assert renamed.json()["slug"] == "renamed"
        fetched = await client.get(f"/admin/agents/{agent_id}", headers=admin)
        assert fetched.json()["slug"] == "renamed"

        taken = await client.patch(
            f"/admin/agents/{agent_id}", json={"slug": second.json()["slug"]}, headers=admin
        )
        assert taken.status_code == 400
        assert "already in use" in taken.json()["detail"]
        bad = await client.patch(
            f"/admin/agents/{agent_id}", json={"slug": "Not A Slug!"}, headers=admin
        )
        assert bad.status_code == 400
        same = await client.patch(
            f"/admin/agents/{agent_id}", json={"slug": "renamed", "name": "A2"}, headers=admin
        )
        assert same.status_code == 200 and same.json()["name"] == "A2"
