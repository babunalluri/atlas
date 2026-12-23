"""Flow step types beyond one agent or team: parallel agents and direct tool calls."""

from __future__ import annotations

import uuid

import pytest
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError
from test_tool_definitions import tool_values

from app.agent_runtime.factory import (
    AgentFactoryService,
    WorkflowFactoryService,
    WorkflowRuntimeRequest,
)
from app.agent_runtime.flow_steps import fill_arguments, tool_step_executor
from app.api.schemas import WorkflowStepIn
from app.db.models import Base, Role, Tenant
from app.db.repositories import AgentRepository, ToolDefinitionRepository, WorkflowRepository
from app.main import app
from app.tenancy.context import TenantContext
from app.tools.direct_call import CallableFunction


async def _published_agent(session, tenant, slug):
    session.info["tenant_id"] = tenant.tenant_id
    repo = AgentRepository(session, tenant)
    config = await repo.create_config(slug=slug, name=slug.title())
    version = await repo.create_draft(
        config_id=config.id,
        instructions=f"Handle {slug}",
        model_id="openai:gpt-4.1-mini",
        temperature=0.2,
    )
    await repo.publish(version.id)
    return config, version


async def _tool(session, tenant, **overrides):
    session.info["tenant_id"] = tenant.tenant_id
    return await ToolDefinitionRepository(session, tenant).create(tool_values(**overrides))


# ---- arguments --------------------------------------------------------------------------


def test_placeholders_fill_once_and_nested():
    filled = fill_arguments(
        {"q": "Find {{ input }}", "list": ["{{previous}}", 3], "deep": {"x": "{{input}}"}},
        flow_input="cats {{previous}}",
        previous="dogs",
    )
    # Text that arrived through a placeholder is not read for placeholders again.
    assert filled == {
        "q": "Find cats {{previous}}",
        "list": ["dogs", 3],
        "deep": {"x": "cats {{previous}}"},
    }


def test_step_input_validation():
    with pytest.raises(ValidationError, match="at least 2 agents"):
        WorkflowStepIn(name="Fan out", target_type="agents", agent_config_ids=[uuid.uuid4()])
    with pytest.raises(ValidationError, match="needs tool_function"):
        WorkflowStepIn(name="Call", target_type="tool", target_config_id=uuid.uuid4())
    with pytest.raises(ValidationError, match="needs target_config_id"):
        WorkflowStepIn(name="Agent", target_type="agent")
    step = WorkflowStepIn(
        name="Call", target_type="tool", target_config_id=uuid.uuid4(), tool_function=" get "
    )
    assert step.tool_function == "get"


# ---- repository -------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_parallel_agents_step_pins_versions_and_round_trips(session, tenant_a):
    first, first_published = await _published_agent(session, tenant_a, "pros")
    second, second_published = await _published_agent(session, tenant_a, "cons")
    agents = AgentRepository(session, tenant_a)
    first_draft = await agents.create_draft(
        config_id=first.id, instructions="newer", model_id="openai:gpt-4.1-mini", temperature=0.2
    )
    repo = WorkflowRepository(session, tenant_a)
    config = await repo.create_config(slug="debate", name="Debate")
    steps = [
        {
            "name": "Both sides",
            "target_type": "agents",
            "agent_config_ids": [first.id, second.id],
        }
    ]
    version = await repo.create_draft(config_id=config.id, mode="sequential", steps=steps)
    row = (await repo.steps(version.id))[0]
    members = (await repo.step_agents([row.id]))[row.id]
    assert [m.agent_version_id for m in members] == [first_draft.id, second_published.id]

    await repo.publish(version.id)
    members = (await repo.step_agents([row.id]))[row.id]
    assert [m.agent_version_id for m in members] == [first_published.id, second_published.id]

    inputs = await repo.step_inputs(version.id)
    assert inputs[0]["agent_config_ids"] == [first.id, second.id]
    with pytest.raises(ValueError, match="used by a flow"):
        await agents.delete_config(second.id)


@pytest.mark.asyncio
async def test_parallel_step_rules(session, tenant_a, tenant_b):
    own, _ = await _published_agent(session, tenant_a, "own")
    other, _ = await _published_agent(session, tenant_b, "other")
    session.info["tenant_id"] = tenant_a.tenant_id
    repo = WorkflowRepository(session, tenant_a)
    config = await repo.create_config(slug="rules", name="Rules")

    async def draft(agent_ids):
        return await repo.create_draft(
            config_id=config.id,
            mode="sequential",
            steps=[{"name": "P", "target_type": "agents", "agent_config_ids": agent_ids}],
        )

    with pytest.raises(ValueError, match="2 to 8"):
        await draft([own.id])
    with pytest.raises(ValueError, match="same agent twice"):
        await draft([own.id, own.id])
    with pytest.raises(LookupError, match="not found for tenant"):
        await draft([own.id, other.id])


@pytest.mark.asyncio
async def test_tool_step_rules_and_delete_guard(session, tenant_a):
    agent, _ = await _published_agent(session, tenant_a, "writer")
    tool = await _tool(session, tenant_a)
    gated = await _tool(session, tenant_a, slug="refunds", name="Refunds", approval_required=True)
    repo = WorkflowRepository(session, tenant_a)
    config = await repo.create_config(slug="lookup", name="Lookup")

    def tool_step(tool_id, function="customer_lookup", arguments=None):
        return {
            "name": "Look up",
            "target_type": "tool",
            "target_config_id": tool_id,
            "tool_function": function,
            "tool_arguments": arguments if arguments is not None else {"customer_id": "{{input}}"},
        }

    with pytest.raises(ValueError, match="needs human approval"):
        await repo.create_draft(config_id=config.id, mode="sequential", steps=[tool_step(gated.id)])
    with pytest.raises(ValueError, match="function name"):
        await repo.create_draft(
            config_id=config.id, mode="sequential", steps=[tool_step(tool.id, "drop table")]
        )
    with pytest.raises(ValueError, match="too large"):
        await repo.create_draft(
            config_id=config.id,
            mode="sequential",
            steps=[tool_step(tool.id, arguments={"x": "a" * 20_000})],
        )

    version = await repo.create_draft(
        config_id=config.id,
        mode="sequential",
        steps=[
            tool_step(tool.id),
            {"name": "Write", "target_type": "agent", "target_config_id": agent.id},
        ],
    )
    stored = (await repo.step_inputs(version.id))[0]
    assert stored["tool_function"] == "customer_lookup"
    assert stored["tool_arguments"] == {"customer_id": "{{input}}"}

    tools = ToolDefinitionRepository(session, tenant_a)
    with pytest.raises(ValueError, match="used by a flow"):
        await tools.delete(tool.id)

    tool.active = False
    await session.flush()
    with pytest.raises(ValueError, match="inactive"):
        await repo.publish(version.id)


# ---- runtime ----------------------------------------------------------------------------


class _FakeAgent:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.id = kwargs["id"]
        self.name = kwargs.get("name")

    def initialize_agent(self):
        return None


class _FakeModel:
    def __init__(self, **kwargs):
        self.kwargs = kwargs


class _FakeWorkflow:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.id = kwargs["id"]

    def initialize_workflow(self):
        return None


@pytest.mark.asyncio
async def test_factory_builds_parallel_and_tool_steps(session, tenant_a, monkeypatch):
    from agno.workflow.parallel import Parallel
    from agno.workflow.types import StepInput

    first, _ = await _published_agent(session, tenant_a, "north")
    second, _ = await _published_agent(session, tenant_a, "south")
    tool = await _tool(session, tenant_a)
    repo = WorkflowRepository(session, tenant_a)
    config = await repo.create_config(slug="regional", name="Regional")
    version = await repo.create_draft(
        config_id=config.id,
        mode="sequential",
        steps=[
            {"name": "Regions", "target_type": "agents", "agent_config_ids": [first.id, second.id]},
            {
                "name": "Look up",
                "target_type": "tool",
                "target_config_id": tool.id,
                "tool_function": "customer_lookup",
                "tool_arguments": {"customer_id": "{{input}}", "note": "{{previous}}"},
            },
        ],
    )
    await repo.publish(version.id)

    calls: list[dict] = []

    async def lookup(**kwargs):
        calls.append(kwargs)
        return {"found": kwargs["customer_id"]}

    async def fake_build(_session, _context, built_tool, **_kwargs):
        assert built_tool.id == tool.id
        return {
            "customer_lookup": CallableFunction(
                name="customer_lookup", entrypoint=lookup, requires_approval=False, description=""
            )
        }

    monkeypatch.setattr("app.agent_runtime.factory.Agent", _FakeAgent)
    monkeypatch.setattr("app.agent_runtime.factory.OpenAIChat", _FakeModel)
    monkeypatch.setattr("agno.workflow.Workflow", _FakeWorkflow)
    monkeypatch.setattr("app.tools.direct_call._build_functions", fake_build)

    factory = WorkflowFactoryService(AgentFactoryService(session, tenant_a, allowed_hosts=set()))
    workflow = await factory.create(
        WorkflowRuntimeRequest(version_id=version.id, session_id="flow-session")
    )
    parallel, tool_step = workflow.kwargs["steps"]
    assert isinstance(parallel, Parallel)
    assert parallel.name == "Regions" and len(parallel.steps) == 2
    assert tool_step.name == "Look up" and tool_step.max_retries == 0

    output = await tool_step.active_executor(
        StepInput(input="C-42", previous_step_content="regional summary")
    )
    assert output.success is not False
    assert calls == [{"customer_id": "C-42", "note": "regional summary"}]
    assert '"found": "C-42"' in output.content


@pytest.mark.asyncio
async def test_failed_tool_call_stops_the_flow():
    from agno.workflow.types import StepInput

    async def broken(**_kwargs):
        raise TimeoutError

    target = CallableFunction(
        name="slow", entrypoint=broken, requires_approval=False, description=""
    )
    run = tool_step_executor(target, {}, step_name="Slow call")
    output = await run(StepInput(input="hi"))
    assert output.success is False and output.stop is True
    assert "Slow call" in output.content and "timed out" in output.content


@pytest.mark.asyncio
async def test_factory_refuses_approval_gated_function(session, tenant_a, monkeypatch):
    tool = await _tool(session, tenant_a)
    repo = WorkflowRepository(session, tenant_a)
    config = await repo.create_config(slug="gated", name="Gated")
    version = await repo.create_draft(
        config_id=config.id,
        mode="sequential",
        steps=[
            {
                "name": "Refund",
                "target_type": "tool",
                "target_config_id": tool.id,
                "tool_function": "refund",
            }
        ],
    )
    await repo.publish(version.id)

    async def gated_build(_session, _context, _tool, **_kwargs):
        return {
            "refund": CallableFunction(
                name="refund", entrypoint=lambda: None, requires_approval=True, description=""
            )
        }

    monkeypatch.setattr("app.tools.direct_call._build_functions", gated_build)
    monkeypatch.setattr("agno.workflow.Workflow", _FakeWorkflow)
    factory = WorkflowFactoryService(AgentFactoryService(session, tenant_a, allowed_hosts=set()))
    with pytest.raises(ValueError, match="needs human approval"):
        await factory.create(WorkflowRuntimeRequest(version_id=version.id, session_id="s"))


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
    yield {"factory": factory, "tenant_id": tenant.id}
    await eng.dispose()


@pytest.mark.asyncio
async def test_flow_steps_over_http(http_db, monkeypatch):
    tenant_id = http_db["tenant_id"]
    ctx = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with http_db["factory"]() as session:
        first, _ = await _published_agent(session, ctx, "alpha")
        second, _ = await _published_agent(session, ctx, "beta")
        tool = await _tool(session, ctx)
        await session.commit()

    async def fake_build(_session, _context, _tool, **_kwargs):
        return {
            "customer_lookup": CallableFunction(
                name="customer_lookup",
                entrypoint=lambda customer_id: customer_id,
                requires_approval=False,
                description="Find a customer",
            )
        }

    monkeypatch.setattr("app.tools.direct_call._build_functions", fake_build)
    admin = {
        "x-dev-tenant-id": str(tenant_id),
        "x-dev-user-id": "admin-1",
        "x-dev-role": Role.tenant_admin.value,
    }
    end_user = admin | {"x-dev-user-id": "end-1", "x-dev-role": Role.end_user.value}
    steps = [
        {
            "name": "Both",
            "target_type": "agents",
            "agent_config_ids": [str(first.id), str(second.id)],
        },
        {
            "name": "Look up",
            "target_type": "tool",
            "target_config_id": str(tool.id),
            "tool_function": "customer_lookup",
            "tool_arguments": {"customer_id": "{{input}}"},
        },
    ]
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/admin/workflows",
            json={"slug": "mixed", "name": "Mixed", "steps": steps},
            headers=admin,
        )
        assert created.status_code == 201, created.text
        draft = created.json()["draft"]
        both, lookup = draft["steps"]
        assert [agent["slug"] for agent in both["agents"]] == ["alpha", "beta"]
        assert both["target_config_id"] is None
        assert lookup["target_name"] == "Customer lookup"
        assert lookup["tool_arguments"] == {"customer_id": "{{input}}"}

        workflow_id = created.json()["id"]
        cloned = await client.post(f"/admin/workflows/{workflow_id}/clone", headers=admin)
        assert cloned.status_code == 201, cloned.text
        assert [s["target_type"] for s in cloned.json()["draft"]["steps"]] == ["agents", "tool"]

        renamed = await client.patch(
            f"/admin/workflows/{workflow_id}", json={"mode": "parallel"}, headers=admin
        )
        assert renamed.status_code == 200, renamed.text
        assert len(renamed.json()["draft"]["steps"][0]["agents"]) == 2

        published = await client.post(f"/admin/workflows/{workflow_id}/publish", headers=admin)
        assert published.status_code == 200, published.text

        functions = await client.get(f"/admin/tools/{tool.id}/functions", headers=admin)
        assert functions.status_code == 200, functions.text
        assert [f["name"] for f in functions.json()["functions"]] == ["customer_lookup"]
        denied = await client.get(f"/admin/tools/{tool.id}/functions", headers=end_user)
        assert denied.status_code == 403

        blocked = await client.delete(f"/admin/tools/{tool.id}", headers=admin)
        assert blocked.status_code == 409
        assert "flow" in blocked.json()["detail"]

        bad = await client.patch(
            f"/admin/workflows/{workflow_id}",
            json={
                "steps": [
                    {"name": "One", "target_type": "agents", "agent_config_ids": [str(first.id)]}
                ]
            },
            headers=admin,
        )
        assert bad.status_code == 422


# ---- cross-tenant import ----------------------------------------------------------------


@pytest.mark.asyncio
async def test_import_remaps_parallel_agents_and_tool_steps(session, tenant_a, tenant_b):
    from app.platform.tenant_import import collect_import_bundle, materialize_import_bundle

    first, _ = await _published_agent(session, tenant_a, "east")
    second, _ = await _published_agent(session, tenant_a, "west")
    tool = await _tool(session, tenant_a)
    repo = WorkflowRepository(session, tenant_a)
    config = await repo.create_config(slug="spread", name="Spread")
    await repo.create_draft(
        config_id=config.id,
        mode="sequential",
        steps=[
            {"name": "Both", "target_type": "agents", "agent_config_ids": [first.id, second.id]},
            {
                "name": "Look up",
                "target_type": "tool",
                "target_config_id": tool.id,
                "tool_function": "customer_lookup",
                "tool_arguments": {"customer_id": "{{input}}"},
            },
        ],
    )
    bundle = await collect_import_bundle(session, tenant_a, team_ids=[], workflow_ids=[config.id])
    assert {first.id, second.id} <= set(bundle.agents) and tool.id in bundle.tools

    session.info["tenant_id"] = tenant_b.tenant_id
    dest = TenantContext(tenant_b.tenant_id, "platform-owner", Role.platform_admin, "org_x")
    result = await materialize_import_bundle(session, dest, bundle)
    dest_repo = WorkflowRepository(session, dest)
    draft = await dest_repo.get_latest_draft(uuid.UUID(result.workflows[str(config.id)]))
    both, lookup = await dest_repo.step_inputs(draft.id)
    assert both["agent_config_ids"] == [
        uuid.UUID(result.agents[str(first.id)]),
        uuid.UUID(result.agents[str(second.id)]),
    ]
    assert lookup["target_config_id"] == uuid.UUID(result.tools[str(tool.id)])
    assert lookup["tool_arguments"] == {"customer_id": "{{input}}"}
