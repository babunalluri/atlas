"""Setup guide: how far a workspace is through setting up, by role."""

from __future__ import annotations

import uuid

import pytest
from httpx import ASGITransport, AsyncClient
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)

from app.db.models import (
    AgentConfig,
    ChannelBinding,
    IntegrationSettings,
    Membership,
    Role,
    TeamConfig,
    Tenant,
    TenantCredential,
    TenantLLM,
    ToolDefinition,
    Wing,
    WingMember,
    WingStatus,
    WorkflowConfig,
)
from app.main import app

ACME = uuid.UUID("11111111-1111-1111-1111-111111111111")
GLOBEX = uuid.UUID("22222222-2222-2222-2222-222222222222")


def _client() -> AsyncClient:
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


async def _progress(client, role=Role.tenant_admin, tenant=ACME):
    return await client.get("/admin/setup", headers=_headers(tenant, "admin-1", role))


def _steps(body):
    return {step["key"]: step for step in body["steps"]}


@pytest.mark.asyncio
async def test_progress_follows_what_the_workspace_has(http_db):  # noqa: F811
    factory = http_db["factory"]
    async with _client() as client:
        assert (await _progress(client, Role.end_user)).status_code == 403
        empty = (await _progress(client)).json()
        assert empty["done"] == 0 and empty["total"] == 7
        assert [step["key"] for step in empty["steps"]] == [
            "wings",
            "flows",
            "agents",
            "tools",
            "llms",
            "people",
            "integrations",
        ]

        async with factory() as session:
            session.info["tenant_id"] = ACME
            session.add(
                Tenant(id=GLOBEX, auth_org_id="org_globex", slug="globex", name="G", branding={})
            )
            wing = Wing(
                id=uuid.uuid4(),
                tenant_id=ACME,
                slug="sales",
                name="Sales",
                category="Revenue",
                status=WingStatus.active,
                created_by="admin",
            )
            team = TeamConfig(tenant_id=ACME, slug="desk", name="Desk")
            flow = WorkflowConfig(tenant_id=ACME, slug="intake", name="Intake")
            session.add_all([wing, team, flow])
            await session.flush()
            session.add_all(
                [
                    WingMember(
                        tenant_id=ACME, wing_id=wing.id, target_type="team", team_config_id=team.id
                    ),
                    AgentConfig(tenant_id=ACME, slug="helper", name="Helper", category="Support"),
                    ToolDefinition(
                        tenant_id=ACME, name="Lookup", slug="lookup", kind="http", active=False
                    ),
                    TenantLLM(
                        tenant_id=ACME,
                        nickname="Fast",
                        provider="openai",
                        model_name="gpt-4.1-mini",
                        is_default=True,
                        created_by="admin",
                    ),
                    Membership(
                        tenant_id=ACME, user_id="admin-1", display_name="A", role=Role.tenant_admin
                    ),
                    # Another org's things never count here.
                    Wing(
                        id=uuid.uuid4(),
                        tenant_id=GLOBEX,
                        slug="g",
                        name="G",
                        status=WingStatus.draft,
                        created_by="x",
                    ),
                ]
            )
            await session.commit()

        steps = _steps((await _progress(client)).json())
        assert steps["wings"]["count"] == 1 and steps["wings"]["done"]
        assert steps["wings"]["items"][0] == {
            "id": str(wing.id),
            "name": "Sales",
            "detail": "Revenue · 1 item",
            "status": "active",
        }
        # Nothing published yet, and the only tool is off.
        assert steps["flows"]["count"] == 2 and not steps["flows"]["done"]
        assert steps["flows"]["stats"] == {"teams": 1, "flows": 1, "published": 0}
        assert {item["detail"] for item in steps["flows"]["items"]} == {"Team", "Flow"}
        assert steps["agents"]["done"] and steps["agents"]["items"][0]["status"] == "not_published"
        assert steps["tools"]["count"] == 1 and not steps["tools"]["done"]
        assert steps["llms"]["done"] and steps["llms"]["items"][0]["status"] == "default"
        assert not steps["people"]["done"] and steps["people"]["stats"]["admins"] == 1
        assert not steps["integrations"]["done"]

        async with factory() as session:
            session.info["tenant_id"] = ACME
            team_row = await session.get(TeamConfig, team.id)
            team_row.published_version_id = uuid.uuid4()
            tool_row = await session.get(
                ToolDefinition, uuid.UUID(steps["tools"]["items"][0]["id"])
            )
            tool_row.active = True
            credential = TenantCredential(
                tenant_id=ACME, name="Slack", provider="slack", encrypted_value="x"
            )
            session.add_all(
                [
                    Membership(
                        tenant_id=ACME,
                        user_id="pending:new@acme.test",
                        display_name="New",
                        role=Role.end_user,
                    ),
                    IntegrationSettings(
                        tenant_id=ACME, enabled_keys=["gmail"], redirect_origins=[]
                    ),
                    credential,
                ]
            )
            await session.flush()
            session.add(
                ChannelBinding(
                    tenant_id=ACME,
                    provider="slack",
                    credential_id=credential.id,
                    target_type="team",
                    target_config_id=team.id,
                )
            )
            await session.commit()

        body = (await _progress(client)).json()
        steps = _steps(body)
        assert body["done"] == 7, body
        assert steps["people"]["stats"] == {"admins": 1, "pending": 1, "others": 1}
        assert steps["integrations"]["stats"] == {"apps": 1, "channels": 1}

        # Builders see the build steps; people and integrations stay with admins.
        builder = _steps((await _progress(client, Role.builder)).json())
        assert builder["people"] == {
            "key": "people",
            "done": False,
            "count": 0,
            "locked": True,
            "items": [],
            "stats": {},
        }
        assert builder["integrations"]["locked"] and builder["wings"]["count"] == 1

        other = _steps((await _progress(client, tenant=GLOBEX)).json())
        assert other["wings"]["items"][0]["name"] == "G" and other["wings"]["count"] == 1
