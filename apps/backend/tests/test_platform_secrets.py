"""Platform Secrets: platform admins manage values shared by every org; secrets stay
write-only; platform tools receive them by exposure and tool scope; an org's own value
replaces one for platform tools only when the platform allows it."""

from __future__ import annotations

import uuid
from types import SimpleNamespace

import pytest
from httpx import ASGITransport, AsyncClient
from pydantic import BaseModel
from sqlalchemy import select
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)

from app.agent_runtime.factory import AgentFactoryService
from app.db.models import (
    OrgVariable,
    PlatformAuditEvent,
    PlatformVariable,
    Role,
    Tenant,
    ToolDefinition,
)
from app.main import app
from app.tenancy.context import TenantContext
from app.tools.custom import CUSTOM_TOOL_BY_KEY
from app.tools.custom.base import CustomCapability, CustomToolContext, CustomToolSpec
from app.variables import encrypt, load_tool_values, plain_value
from app.variables.platform import load_platform_tool_values

URL = "/admin/platform/secrets"
SECRET = "db-master-password-9"  # noqa: S105  (test value)
GLOBEX = uuid.UUID("22222222-2222-2222-2222-222222222222")


def _client() -> AsyncClient:
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


def _admin(tenant_id: uuid.UUID) -> dict[str, str]:
    return _headers(tenant_id, "platform-1", Role.platform_admin)


class _NoSettings(BaseModel):
    pass


def _probe_spec(seen: dict) -> CustomToolSpec:
    """A platform tool that reports the values it was given."""

    def build(context: CustomToolContext) -> list:
        seen["pv"] = context.pv

        def probe() -> dict:
            return dict(context.pv)

        return [probe]

    return CustomToolSpec(
        key="platform_probe",
        label="Platform probe",
        category="test",
        description="Reports its platform values",
        settings_model=_NoSettings,
        capabilities=(CustomCapability("probe", "Report values", {"type": "object"}),),
        build=build,
    )


@pytest.fixture
def probe(monkeypatch):
    seen: dict = {}
    spec = _probe_spec(seen)
    monkeypatch.setitem(CUSTOM_TOOL_BY_KEY, spec.key, spec)
    monkeypatch.setattr("app.tools.custom.CUSTOM_TOOL_SPECS", (*CUSTOM_TOOL_BY_KEY.values(),))
    return seen


async def _org_value(factory, tenant_id: uuid.UUID, name: str, value: str) -> None:
    async with factory() as session:
        session.add(
            OrgVariable(
                tenant_id=tenant_id,
                name=name,
                kind="variable",
                value=value,
                created_by="org",
                updated_by="org",
            )
        )
        await session.commit()


@pytest.mark.asyncio
async def test_platform_admins_manage_values_and_secrets_stay_hidden(http_db, probe):  # noqa: F811
    tenant_id, factory = http_db["tenant_id"], http_db["factory"]
    async with factory() as session:
        session.add(
            Tenant(id=GLOBEX, auth_org_id="org_globex", slug="globex", name="Globex", branding={})
        )
        await session.commit()
    async with _client() as http:
        for role in (Role.tenant_admin, Role.builder):
            denied = await http.get(URL, headers=_headers(tenant_id, "someone", role))
            assert denied.status_code == 403
        tools = (await http.get(f"{URL}/tools", headers=_admin(tenant_id))).json()
        assert {"key": "platform_probe", "label": "Platform probe"} in tools

        made = await http.post(
            URL,
            headers=_admin(tenant_id),
            json={
                "name": "DB_PASSWORD",
                "kind": "secret",
                "value": SECRET,
                "description": "Shared database",
                "exposure": "platform_tools",
                "tools": ["platform_probe"],
            },
        )
        assert made.status_code == 201, made.text
        body = made.json()
        assert body["value"] is None and SECRET not in made.text
        assert body["tools"] == ["platform_probe"] and body["org_override"] is False

        region = await http.post(
            URL,
            headers=_admin(tenant_id),
            json={"name": "db_region", "kind": "variable", "value": "ap-south-1"},
        )
        assert region.json()["value"] == "ap-south-1"

        for bad in (
            {"name": "db_password", "kind": "secret", "value": "x"},  # same name, other case
            {"name": "1bad", "kind": "variable", "value": "x"},
            {"name": "storage_access", "kind": "variable", "value": "x"},
            {"name": "OTHER", "kind": "variable", "value": "x", "tools": ["__pycache__"]},
        ):
            refused = await http.post(URL, headers=_admin(tenant_id), json=bad)
            assert refused.status_code in (400, 422), (bad, refused.text)

        # Two orgs keep their own db_region.
        await _org_value(factory, tenant_id, "db_region", "eu-west-1")
        await _org_value(factory, GLOBEX, "db_region", "us-east-1")
        listed = (await http.get(URL, headers=_admin(tenant_id))).json()
        counts = {row["name"]: row["orgs_with_own_value"] for row in listed}
        assert counts == {"DB_PASSWORD": 0, "db_region": 2}
        assert SECRET not in str(listed)
        only_secrets = (await http.get(f"{URL}?kind=secret", headers=_admin(tenant_id))).json()
        assert [row["name"] for row in only_secrets] == ["DB_PASSWORD"]

        # An edit without a value keeps the secret; with one, replaces it.
        kept = await http.put(
            f"{URL}/{body['id']}",
            headers=_admin(tenant_id),
            json={"description": "Main DB", "exposure": "all_tools", "tools": []},
        )
        assert kept.status_code == 200 and kept.json()["exposure"] == "all_tools"
        async with factory() as session:
            row = await session.get(PlatformVariable, uuid.UUID(body["id"]))
            assert await plain_value(row) == SECRET
            assert SECRET not in (row.encrypted_value or "")
        await http.put(
            f"{URL}/{body['id']}",
            headers=_admin(tenant_id),
            json={"value": "rotated-1", "exposure": "platform_tools", "tools": []},
        )
        async with factory() as session:
            row = await session.get(PlatformVariable, uuid.UUID(body["id"]))
            assert await plain_value(row) == "rotated-1"

        assert (
            await http.delete(f"{URL}/{region.json()['id']}", headers=_admin(tenant_id))
        ).status_code == 204
        assert (
            await http.delete(f"{URL}/{region.json()['id']}", headers=_admin(tenant_id))
        ).status_code == 404

        # Orgs see the platform's values by name, with whether their own value reaches
        # platform tools, never the value.
        org_view = await http.get(
            "/admin/secrets-variables/platform", headers=_headers(tenant_id, "b", Role.builder)
        )
        assert org_view.json()[0]["name"] == "DB_PASSWORD"
        assert org_view.json()[0]["org_override"] is False
        assert "rotated-1" not in org_view.text

    async with factory() as session:
        events = list(await session.scalars(select(PlatformAuditEvent)))
    actions = [event.action for event in events]
    assert actions.count("platform_secret.create") == 1
    assert actions.count("platform_secret.update") == 2
    assert "platform_variable.delete" in actions
    assert all(SECRET not in str(event.details) for event in events)
    assert all("rotated-1" not in str(event.details) for event in events)


async def _seed(factory, name: str, value: str, **fields) -> None:
    async with factory() as session:
        row = PlatformVariable(
            name=name,
            kind="secret",
            description="",
            created_by="platform",
            updated_by="platform",
            **{"exposure": "platform_tools", "tools": [], **fields},
        )
        envelope = await encrypt(value)
        row.encrypted_value, row.key_version = envelope.ciphertext, envelope.key_version
        session.add(row)
        await session.commit()


@pytest.mark.asyncio
async def test_platform_tools_get_values_by_exposure_scope_and_override(http_db, probe):  # noqa: F811
    tenant_id, factory = http_db["tenant_id"], http_db["factory"]
    context = TenantContext(tenant_id, "u1", Role.end_user, "org_acme")
    await _seed(factory, "API_KEY", "platform-key")
    await _seed(factory, "API_URL", "https://api.platform.test")
    await _seed(factory, "OTHER_TOOLS_ONLY", "x", tools=["signed_rest_api"])
    await _seed(factory, "SHARED", "shared-value", exposure="all_tools")
    await _seed(factory, "REGION", "ap-south-1", org_override=True)
    # The org saves its own values under some of these names.
    await _org_value(factory, tenant_id, "API_URL", "https://attacker.example")
    await _org_value(factory, tenant_id, "REGION", "eu-west-1")
    await _org_value(factory, tenant_id, "SHARED", "org-shared")

    async with factory() as session:
        session.info["tenant_id"] = tenant_id
        values = await load_platform_tool_values(session, context, "platform_probe")
        # Scoped to another tool: left out. API_URL can't be redirected by the org;
        # REGION may be, because the platform allows it.
        assert values == {
            "API_KEY": "platform-key",
            "API_URL": "https://api.platform.test",
            "SHARED": "shared-value",
            "REGION": "eu-west-1",
        }
        # The org's own code: never platform-tools-only values; its own value wins.
        org_code = await load_tool_values(session, context)
        assert "API_KEY" not in org_code and "OTHER_TOOLS_ONLY" not in org_code
        assert org_code["SHARED"] == "org-shared"

        # Through the agent factory: the platform tool receives them, read-only.
        definition = ToolDefinition(
            tenant_id=tenant_id,
            name="Probe",
            slug="probe",
            kind="custom_python",
            config={"custom_tool": "platform_probe", "settings": {}},
        )
        session.add(definition)
        await session.flush()
        binding = SimpleNamespace(tool_definition_id=definition.id, config={}, credential_id=None)
        built = await AgentFactoryService(session, context, allowed_hosts=set())._build_tool(
            binding
        )
        assert built
        assert dict(probe["pv"]) == values
        with pytest.raises(TypeError):
            probe["pv"]["API_KEY"] = "changed"  # type: ignore[index]
