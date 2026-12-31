"""Non-admins may run an agent only from a wing dashboard that allows it."""

from __future__ import annotations

import uuid

import pytest
from httpx import ASGITransport, AsyncClient

from app.agent_runtime.run_access import require_run_access
from app.db.models import Base, Role, Tenant, WingStatus
from app.db.repositories import AgentRepository, MembershipRepository, WorkflowRepository
from app.db.wings import WingDashboardRepository, WingRepository
from app.main import app
from app.tenancy.context import TenantContext


async def _agent(session, ctx, slug):
    session.info["tenant_id"] = ctx.tenant_id
    repo = AgentRepository(session, ctx)
    config = await repo.create_config(slug=slug, name=slug.title())
    version = await repo.create_draft(
        config_id=config.id, instructions="hi", model_id="openai:gpt-4.1-mini", temperature=0.2
    )
    await repo.publish(version.id)
    return config


async def _dashboard_world(session, admin):
    """An active wing, assigned to end-1, whose dashboard allows one agent."""
    allowed = await _agent(session, admin, "allowed")
    other = await _agent(session, admin, "other")
    await MembershipRepository(session, admin).create(
        user_id="end-1", display_name="End", email="end@example.test", role=Role.end_user
    )
    wings = WingRepository(session, admin)
    wing = await wings.create(slug="ops", name="Ops", status=WingStatus.active)
    await wings.set_assignments(wing.id, ["end-1"])
    board = await WingDashboardRepository(session, admin).create(
        wing.id,
        name="Board",
        html="<p>hi</p>",
        allowed_targets=[{"type": "agent", "id": str(allowed.id)}],
    )
    return allowed, other, wing, board


@pytest.mark.asyncio
async def test_agent_access_rules(session, tenant_a):
    allowed, other, wing, board = await _dashboard_world(session, tenant_a)
    end = TenantContext(tenant_a.tenant_id, "end-1", Role.end_user, tenant_a.auth_org_id)
    stranger = TenantContext(tenant_a.tenant_id, "end-2", Role.end_user, tenant_a.auth_org_id)
    ids = {"wing_id": str(wing.id), "dashboard_id": str(board.id)}

    await require_run_access(session, tenant_a, "agent", other.id)  # admins run anything
    await require_run_access(session, end, "agent", allowed.id, **ids)

    with pytest.raises(PermissionError, match="wing dashboard"):
        await require_run_access(session, end, "agent", allowed.id)
    with pytest.raises(PermissionError, match="wing dashboard"):
        await require_run_access(session, end, "agent", other.id, **ids)
    with pytest.raises(PermissionError, match="wing dashboard"):
        await require_run_access(session, stranger, "agent", allowed.id, **ids)
    with pytest.raises(PermissionError, match="wing dashboard"):
        await require_run_access(
            session, end, "agent", allowed.id, wing_id="not-a-uuid", dashboard_id=str(board.id)
        )

    wing.status = WingStatus.inactive
    await session.flush()
    with pytest.raises(PermissionError, match="wing dashboard"):
        await require_run_access(session, end, "agent", allowed.id, **ids)


@pytest.mark.asyncio
async def test_team_and_flow_need_assignment(session, tenant_a):
    end = TenantContext(tenant_a.tenant_id, "end-1", Role.end_user, tenant_a.auth_org_id)
    with pytest.raises(PermissionError, match="Team is not assigned"):
        await require_run_access(session, end, "team", uuid.uuid4())
    with pytest.raises(PermissionError, match="Flow is not assigned"):
        await require_run_access(session, end, "workflow", uuid.uuid4())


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
async def test_agent_run_endpoint_refuses_end_users_without_dashboard(http_db, monkeypatch):
    tenant_id = http_db["tenant_id"]
    admin = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with http_db["factory"]() as session:
        allowed, other, wing, board = await _dashboard_world(session, admin)
        flows = WorkflowRepository(session, admin)
        flow = await flows.create_config(slug="relay", name="Relay")
        flow_draft = await flows.create_draft(
            config_id=flow.id,
            mode="sequential",
            steps=[{"name": "One", "target_type": "agent", "target_config_id": allowed.id}],
        )
        await flows.publish(flow_draft.id)
        await session.commit()

    async def built(*_args, **_kwargs):
        # Reaching the factory means the access check passed; stop before any model call.
        raise ValueError("access granted")

    monkeypatch.setattr("app.agent_runtime.agent_os.AgentFactoryService.create", built)
    monkeypatch.setattr("app.agent_runtime.agent_os.WorkflowFactoryService.create", built)
    monkeypatch.setattr("app.billing.enforcement.require_credits_for_run", lambda *a, **k: _noop())
    headers = {
        "x-dev-tenant-id": str(tenant_id),
        "x-dev-user-id": "end-1",
        "x-dev-role": Role.end_user.value,
    }

    def form(agent_id, **extra):
        return {
            "message": "hi",
            "agent_config_id": str(agent_id),
            "session_id": str(uuid.uuid4()),
            "stream": "false",
            **extra,
        }

    ids = {"wing_id": str(wing.id), "dashboard_id": str(board.id)}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        bare = await client.post(
            "/v1/agents/tenant-agent/runs", data=form(allowed.id), headers=headers
        )
        assert bare.status_code == 403, bare.text
        wrong = await client.post(
            "/v1/agents/tenant-agent/runs", data=form(other.id, **ids), headers=headers
        )
        assert wrong.status_code == 403, wrong.text
        ok = await client.post(
            "/v1/agents/tenant-agent/runs", data=form(allowed.id, **ids), headers=headers
        )
        assert ok.status_code == 400 and "access granted" in ok.text, ok.text

        resume = await client.post(
            "/v1/agents/tenant-agent/runs/run-1/resume",
            data={"session_id": "s", "agent_config_id": str(other.id)},
            headers=headers,
        )
        assert resume.status_code == 403, resume.text
        flow_resume = await client.post(
            "/v1/workflows/tenant-workflow/runs/run-1/resume",
            data={"session_id": "s", "workflow_config_id": str(uuid.uuid4())},
            headers=headers,
        )
        assert flow_resume.status_code == 404, flow_resume.text

        # Admin resume of a real flow reaches the factory (it used to crash building it).
        admin_headers = headers | {
            "x-dev-user-id": "admin-1",
            "x-dev-role": Role.tenant_admin.value,
        }
        admin_resume = await client.post(
            "/v1/workflows/tenant-workflow/runs/run-1/resume",
            data={"session_id": "s", "workflow_config_id": str(flow.id)},
            headers=admin_headers,
        )
        assert admin_resume.status_code == 400 and "access granted" in admin_resume.text
        end_resume = await client.post(
            "/v1/workflows/tenant-workflow/runs/run-1/resume",
            data={"session_id": "s", "workflow_config_id": str(flow.id)},
            headers=headers,
        )
        assert end_resume.status_code == 403, end_resume.text


async def _noop():
    return None


@pytest.mark.asyncio
async def test_the_a2a_and_agui_interfaces_follow_the_same_rules(session, tenant_a):
    """A member can't reach through A2A or AG-UI what Atlas's own run routes refuse."""
    from fastapi import HTTPException

    from app.api.interfaces import _published_config

    allowed, _other, _wing, _board = await _dashboard_world(session, tenant_a)
    end = TenantContext(tenant_a.tenant_id, "end-1", Role.end_user, tenant_a.auth_org_id)

    made = await _published_config(kind="agent", slug="allowed", session=session, context=tenant_a)
    assert made.id == allowed.id
    with pytest.raises(HTTPException) as refused:
        await _published_config(kind="agent", slug="allowed", session=session, context=end)
    assert refused.value.status_code == 403
    with pytest.raises(HTTPException) as missing:
        await _published_config(kind="team", slug="no-such-team", session=session, context=end)
    assert missing.value.status_code == 404
