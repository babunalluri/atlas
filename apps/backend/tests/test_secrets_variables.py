"""Secrets & Variables: write-only secrets, visible variables, the name rule, platform
values and org overrides, who may manage them, and what a Python tool receives."""

from __future__ import annotations

import uuid
from types import SimpleNamespace

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)

from app.db.models import AuditEvent, OrgVariable, PlatformVariable, Role, Tenant
from app.main import app
from app.tenancy.context import TenantContext
from app.tools.providers import ProviderBuildContext, TenantPythonProvider
from app.tools.registry import SafeRestClient
from app.tools.sandbox.orchestrator import SandboxOrchestrator
from app.variables import encrypt, load_tool_values, values_named_in

URL = "/admin/secrets-variables"
SECRET = "sk-live-very-secret-123"  # noqa: S105  (test value)
GLOBEX = uuid.UUID("22222222-2222-2222-2222-222222222222")


def _client():
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


async def _platform(factory, *rows: tuple[str, str, str, str]) -> None:
    """Seed platform values: (name, kind, value, exposure)."""
    async with factory() as session:
        for name, kind, value, exposure in rows:
            row = PlatformVariable(
                name=name,
                kind=kind,
                description=f"{name} for every org",
                exposure=exposure,
                tools=[],
                created_by="platform",
                updated_by="platform",
            )
            if kind == "secret":
                envelope = await encrypt(value)
                row.encrypted_value, row.key_version = envelope.ciphertext, envelope.key_version
            else:
                row.value = value
            session.add(row)
        await session.commit()


@pytest.mark.asyncio
async def test_secrets_are_write_only_and_variables_are_shown(http_db):  # noqa: F811
    tenant_id, factory = http_db["tenant_id"], http_db["factory"]
    builder = _headers(tenant_id, "builder-1", Role.builder)
    async with _client() as http:
        made = await http.post(
            URL, headers=builder, json={"name": "OPENAI_KEY", "kind": "secret", "value": SECRET}
        )
        assert made.status_code == 201, made.text
        assert SECRET not in made.text and made.json()["value"] is None
        secret_id = made.json()["id"]
        assert made.json()["updated_by"] == "builder-1"

        var = await http.post(
            URL,
            headers=builder,
            json={"name": "base-url", "kind": "variable", "value": " https://api.example.com "},
        )
        assert var.status_code == 201, var.text
        assert var.json()["value"] == "https://api.example.com"

        secrets = await http.get(URL, headers=builder, params={"kind": "secret"})
        assert [row["name"] for row in secrets.json()] == ["OPENAI_KEY"]
        assert SECRET not in secrets.text
        variables = await http.get(URL, headers=builder, params={"kind": "variable"})
        assert [(r["name"], r["value"]) for r in variables.json()] == [
            ("base-url", "https://api.example.com")
        ]

        # Names: the rule, reserved names, and no second name that differs only by case.
        for name in ("1abc", "has space", "dot.name", "x" * 65, "storage_access", "a$"):
            bad = await http.post(
                URL, headers=builder, json={"name": name, "kind": "variable", "value": "v"}
            )
            assert bad.status_code in (400, 422), (name, bad.text)
        for name in ("_private", "slack-webhook", "A1_b-2"):
            ok = await http.post(
                URL, headers=builder, json={"name": name, "kind": "variable", "value": "v"}
            )
            assert ok.status_code == 201, (name, ok.text)
        dup = await http.post(
            URL, headers=builder, json={"name": "openai_key", "kind": "variable", "value": "v"}
        )
        assert dup.status_code == 400 and "already exists" in dup.json()["detail"]
        blank = await http.put(f"{URL}/{secret_id}", headers=builder, json={"value": "   "})
        assert blank.status_code == 400

        changed = await http.put(f"{URL}/{secret_id}", headers=builder, json={"value": "sk-new"})
        assert changed.status_code == 200 and changed.json()["value"] is None

        # Members can't read or change them; neither can another org.
        member = _headers(tenant_id, "member-1", Role.end_user)
        assert (await http.get(URL, headers=member)).status_code == 403
        globex = _headers(GLOBEX)
        async with factory() as session:
            session.add(Tenant(id=GLOBEX, auth_org_id="org_globex", slug="globex", name="Globex"))
            await session.commit()
        assert (await http.get(URL, headers=globex)).json() == []
        other = await http.put(f"{URL}/{secret_id}", headers=globex, json={"value": "x"})
        assert other.status_code == 404
        assert (await http.delete(f"{URL}/{secret_id}", headers=globex)).status_code == 404

        assert (await http.delete(f"{URL}/{secret_id}", headers=builder)).status_code == 204
        assert (await http.delete(f"{URL}/{secret_id}", headers=builder)).status_code == 404

    async with factory() as session:
        rows = list(await session.scalars(select(OrgVariable)))
        assert all(row.encrypted_value is None for row in rows if row.kind == "variable")
        events = list(await session.scalars(select(AuditEvent)))
        actions = [event.action for event in events]
        assert {"org_secret.create", "org_secret.update", "org_secret.delete"} <= set(actions)
        assert all(SECRET not in str(event.details) for event in events)
        assert all("sk-new" not in str(event.details) for event in events)


@pytest.mark.asyncio
async def test_platform_values_are_listed_masked_and_can_be_overridden(http_db):  # noqa: F811
    tenant_id, factory = http_db["tenant_id"], http_db["factory"]
    await _platform(
        factory,
        ("data_tables", "variable", "calls,agents", "platform_tools"),
        ("test-key", "secret", "platform-secret-value", "all_tools"),
    )
    admin = _headers(tenant_id)
    async with _client() as http:
        listed = await http.get(f"{URL}/platform", headers=admin)
        assert listed.status_code == 200, listed.text
        assert "platform-secret-value" not in listed.text and "calls,agents" not in listed.text
        rows = {row["name"]: row for row in listed.json()}
        assert rows["test-key"]["exposure"] == "all_tools"
        assert rows["data_tables"]["overridden"] is False

        made = await http.post(
            URL, headers=admin, json={"name": "test-key", "kind": "secret", "value": "org-own"}
        )
        assert made.json()["overrides_platform"] is True
        again = await http.get(f"{URL}/platform", headers=admin)
        after = {row["name"]: row for row in again.json()}
        assert after["test-key"]["overridden"] is True
        assert after["test-key"]["override_id"] == made.json()["id"]

    context = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with factory() as session:
        values = await load_tool_values(session, context)
    # Platform-tools-only values never reach the org's own code; the org's value wins.
    assert values == {"test-key": "org-own"}


def test_a_tool_gets_only_the_values_its_code_names():
    values = {
        "API_KEY": "a",
        "API_KEY_2": "b",
        "slack-hook": "c",
        "unused": "d",
        "storage_access": "e",
    }
    source = 'k = ctx.settings["API_KEY"]\nh = ctx.pv.get("slack-hook")\nstorage_access = 1'
    assert values_named_in(source, values) == {"API_KEY": "a", "slack-hook": "c"}
    assert values_named_in("x = API_KEY_2", values) == {"API_KEY_2": "b"}
    assert values_named_in("print(self.pv)", values) == {}
    assert values_named_in("anything", None) == {}


SOURCE = """
async def post_message(ctx, text: str):
    token = ctx.settings.get("SLACK_TOKEN", "")
    return await ctx.http.post(ctx.settings["base_url"] + "/post", json={"text": text, "t": token})
"""


@pytest.mark.asyncio
async def test_python_tools_receive_org_values_under_their_settings_and_the_vault(monkeypatch):
    provider = TenantPythonProvider()
    config = {
        "source_code": SOURCE,
        "dependencies": [],
        "capabilities": [
            {
                "name": "post_message",
                "description": "Post",
                "mutating": False,
                "input_schema": {"type": "object", "properties": {"text": {"type": "string"}}},
            }
        ],
        # A blank placeholder doesn't hide the org's value; a real setting wins over it.
        "settings": {"SLACK_TOKEN": "", "base_url": "https://api.example.com"},
        "version_status": "published",
    }
    client = SafeRestClient({"api.example.com"})
    monkeypatch.setattr(
        "app.core.settings.get_settings",
        lambda: SimpleNamespace(
            sandbox_manager_url="http://sandbox-manager:8090",
            sandbox_callback_base_url="http://backend:7777",
            sandbox_tenant_concurrency=2,
            sandbox_python_image="atlas-sandbox-python:local",
            sandbox_wall_seconds=30,
        ),
    )

    async def fake_validate(_url: str) -> None:
        return None

    monkeypatch.setattr(client, "validate_url", fake_validate)
    seen: list[dict] = []

    async def fake_run(self, request):
        seen.append(dict(request.settings))
        return SimpleNamespace(ok=True, error=None, value={"ok": True})

    monkeypatch.setattr(SandboxOrchestrator, "run", fake_run)
    org_values = {
        "SLACK_TOKEN": "org-token",
        "base_url": "https://org.example.com",
        "OTHER_SECRET": "never-sent",
    }
    for vault in (None, {"SLACK_TOKEN": "my-own-token"}):
        tools = await provider.build_tools(
            config,
            ProviderBuildContext(
                client=client,
                prefix="slack",
                headers={},
                approval_required=False,
                user_vault=vault,
                org_values=org_values,
            ),
        )
        await tools[0](text="hi")
    assert seen == [
        {"SLACK_TOKEN": "org-token", "base_url": "https://api.example.com"},
        {"SLACK_TOKEN": "my-own-token", "base_url": "https://api.example.com"},
    ]
