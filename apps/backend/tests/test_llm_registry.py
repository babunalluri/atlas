"""Workspace LLMs: defaults, key handling, base URLs, the factory and access.

Complements test_llms.py.
"""

from __future__ import annotations

import uuid
from types import SimpleNamespace

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)

from app.agent_runtime.factory import AgentFactoryService
from app.api.llms import _encrypt
from app.core.settings import get_settings
from app.db.models import AgentVersion, Role, TeamVersion, Tenant, TenantLLM
from app.db.repositories import CredentialRepository
from app.llms.providers import build_model
from app.llms.service import TestOutcome as Outcome
from app.llms.service import assist_model_id, default_model_id, in_use_message
from app.main import app
from app.tenancy.context import TenantContext

OTHER_TENANT = uuid.UUID("22222222-2222-2222-2222-222222222222")


@pytest.fixture(autouse=True)
def public_dns(monkeypatch):
    async def fake_resolve(host: str, port: int) -> set[str]:
        return {"93.184.216.34"}

    monkeypatch.setattr("app.tools.registry._resolve", fake_resolve)


@pytest.fixture
def test_calls(monkeypatch):
    calls = []

    async def fake_test(model, *, secret):
        calls.append({"model": model, "secret": secret})
        return Outcome(True, "OK", None, 12)

    monkeypatch.setattr("app.api.llms.run_test_call", fake_test)
    return calls


def _ctx(tenant_id) -> TenantContext:
    return TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")


def llm_values(**overrides):
    return {
        "nickname": "Fast GPT",
        "provider": "openai",
        "model_name": "gpt-4.1-mini",
        "api_key": "sk-test-secret-123",
        "input_cost_per_million": 0.4,
        "output_cost_per_million": 1.6,
        **overrides,
    }


async def _draft_model(factory, model, config_field, config_id) -> str:
    async with factory() as session:
        row = await session.scalar(
            select(model)
            .where(getattr(model, config_field) == uuid.UUID(config_id))
            .order_by(model.version.desc())
        )
        return row.model_id


def _client():
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


def test_build_model_per_provider():
    model = build_model(
        "openai",
        model_name="gpt-4.1-mini",
        api_key="k",
        base_url=None,
        extra={"max_tokens": 50},
        temperature=0.4,
    )
    assert type(model).__name__ == "OpenAIChat"
    assert (model.id, model.api_key, model.temperature, model.max_tokens) == (
        "gpt-4.1-mini",
        "k",
        0.4,
        50,
    )
    azure = build_model(
        "azure_openai",
        model_name="prod-gpt",
        api_key="k",
        base_url="https://acme.openai.azure.com",
        extra={},
        temperature=None,
    )
    assert azure.azure_endpoint == "https://acme.openai.azure.com"
    assert azure.azure_deployment == "prod-gpt"
    local = build_model(
        "openai_compatible",
        model_name="llama3",
        api_key=None,
        base_url="https://api.example.com/v1",
        extra={},
        temperature=None,
    )
    assert local.base_url == "https://api.example.com/v1"


@pytest.mark.asyncio
async def test_key_is_encrypted_and_blank_keeps_it(http_db):  # noqa: F811
    admin = _headers(http_db["tenant_id"])
    async with _client() as client:
        llm_id = (await client.post("/admin/llms", json=llm_values(), headers=admin)).json()["id"]
        patched = await client.patch(
            f"/admin/llms/{llm_id}",
            json={"api_key": "", "input_cost_per_million": None},
            headers=admin,
        )
        assert patched.json()["has_api_key"] is True
        assert patched.json()["input_cost_per_million"] is None
        assert "sk-test" not in patched.text
    async with http_db["factory"]() as session:
        row = await session.get(TenantLLM, uuid.UUID(llm_id))
        assert row.encrypted_api_key and "sk-test-secret-123" not in row.encrypted_api_key
        assert (
            AgentFactoryService._decrypt(row.encrypted_api_key, row.key_version)
            == "sk-test-secret-123"  # noqa: S105
        )


@pytest.mark.asyncio
async def test_defaults_need_an_active_model(http_db):  # noqa: F811
    admin = _headers(http_db["tenant_id"])
    async with _client() as client:
        llm = (
            await client.post(
                "/admin/llms",
                json=llm_values(is_default=True, is_lite_default=True),
                headers=admin,
            )
        ).json()
        # Turning a model off drops its defaults.
        off = await client.patch(f"/admin/llms/{llm['id']}", json={"active": False}, headers=admin)
        assert off.json()["is_default"] is False and off.json()["is_lite_default"] is False
        refused = await client.patch(
            f"/admin/llms/{llm['id']}", json={"is_default": True}, headers=admin
        )
        assert refused.status_code == 400
        inactive = await client.post(
            "/admin/llms",
            json=llm_values(nickname="Off", active=False, is_default=True),
            headers=admin,
        )
        assert inactive.status_code == 400


@pytest.mark.asyncio
async def test_new_teams_use_the_default_and_usage_blocks_delete(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    admin = _headers(tenant_id)
    async with _client() as client:
        llm = (
            await client.post("/admin/llms", json=llm_values(is_default=True), headers=admin)
        ).json()
        lite = (
            await client.post(
                "/admin/llms",
                json=llm_values(nickname="Mini", is_lite_default=True),
                headers=admin,
            )
        ).json()
        agent = await client.post(
            "/admin/agents", json={"slug": "after", "name": "After"}, headers=admin
        )
        team = await client.post(
            "/admin/teams",
            json={"slug": "crew", "name": "Crew", "member_config_ids": [agent.json()["id"]]},
            headers=admin,
        )
        assert team.status_code == 201, team.text
        assert (
            await _draft_model(http_db["factory"], TeamVersion, "team_config_id", team.json()["id"])
            == llm["model_id"]
        )
        assert (
            await _draft_model(
                http_db["factory"], AgentVersion, "agent_config_id", agent.json()["id"]
            )
            == llm["model_id"]
        )

        listed = {row["id"]: row for row in (await client.get("/admin/llms", headers=admin)).json()}
        assert listed[llm["id"]]["usage_count"] == 2
        blocked = await client.delete(f"/admin/llms/{llm['id']}", headers=admin)
        assert blocked.status_code == 409
        assert blocked.json()["detail"].startswith("2 agent or team versions use this model.")

        # A model that is off cannot be chosen.
        await client.patch(f"/admin/llms/{lite['id']}", json={"active": False}, headers=admin)
        refused = await client.patch(
            f"/admin/teams/{team.json()['id']}", json={"model_id": lite["model_id"]}, headers=admin
        )
        assert refused.status_code == 400
        assert "turned off" in refused.json()["detail"]

    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        ctx = _ctx(tenant_id)
        assert await default_model_id(session, ctx) == llm["model_id"]
        # The lite default is off, so helpers fall back to the default.
        assert await assist_model_id(session, ctx, None) == llm["model_id"]


@pytest.mark.asyncio
async def test_factory_never_falls_back_to_platform_keys(http_db, monkeypatch):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    admin = _headers(tenant_id)
    async with _client() as client:
        keyed = (await client.post("/admin/llms", json=llm_values(), headers=admin)).json()
        keyless = (
            await client.post(
                "/admin/llms",
                json=llm_values(nickname="No key", api_key=None, model_name="gpt-4.1"),
                headers=admin,
            )
        ).json()
        switched_off = (
            await client.post(
                "/admin/llms", json=llm_values(nickname="Off", active=False), headers=admin
            )
        ).json()

    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        factory = AgentFactoryService(session, _ctx(tenant_id))
        model = await factory._build_model(
            SimpleNamespace(model_id=keyed["model_id"], temperature=0.7)  # type: ignore[arg-type]
        )
        assert (model.id, model.api_key, model.temperature) == (
            "gpt-4.1-mini",
            "sk-test-secret-123",
            0.7,
        )
        monkeypatch.setenv("OPENAI_API_KEY", "sk-platform")
        with pytest.raises(ValueError, match="No API key"):
            await factory._build_model(
                SimpleNamespace(model_id=keyless["model_id"], temperature=0.2)  # type: ignore[arg-type]
            )
        with pytest.raises(ValueError, match="turned off"):
            await factory._build_model(
                SimpleNamespace(model_id=switched_off["model_id"], temperature=0.2)  # type: ignore[arg-type]
            )
        ciphertext, version = await _encrypt(get_settings(), "sk-workspace")
        await CredentialRepository(session, _ctx(tenant_id)).create(
            name="OpenAI", provider="openai", encrypted_value=ciphertext, key_version=version
        )
        model = await factory._build_model(
            SimpleNamespace(model_id=keyless["model_id"], temperature=0.2)  # type: ignore[arg-type]
        )
        assert model.api_key == "sk-workspace"  # noqa: S105

    async with http_db["factory"]() as session:
        session.add(
            Tenant(
                id=OTHER_TENANT, auth_org_id="org_other", slug="other", name="Other", branding={}
            )
        )
        await session.commit()
    async with http_db["factory"]() as session:
        session.info["tenant_id"] = OTHER_TENANT
        other = AgentFactoryService(session, _ctx(OTHER_TENANT))
        with pytest.raises(ValueError, match="Unknown workspace model"):
            await other._build_model(
                SimpleNamespace(model_id=keyed["model_id"], temperature=0.2)  # type: ignore[arg-type]
            )


@pytest.mark.asyncio
async def test_base_url_must_be_allowlisted(http_db):  # noqa: F811
    admin = _headers(http_db["tenant_id"])
    compatible = llm_values(
        nickname="Local", provider="openai_compatible", model_name="llama3", api_key=None
    )
    async with _client() as client:
        assert (await client.post("/admin/llms", json=compatible, headers=admin)).status_code == 422
        for url in ("https://evil.test/v1", "http://api.example.com/v1"):
            refused = await client.post(
                "/admin/llms", json=compatible | {"base_url": url}, headers=admin
            )
            assert refused.status_code == 422, url
        ok = await client.post(
            "/admin/llms",
            json=compatible | {"base_url": "https://api.example.com/v1"},
            headers=admin,
        )
        assert ok.status_code == 201, ok.text
        plain = await client.post(
            "/admin/llms",
            json=llm_values(nickname="Plain", base_url="https://evil.test"),
            headers=admin,
        )
        assert plain.json()["base_url"] is None


@pytest.mark.asyncio
async def test_saved_key_never_follows_a_new_base_url(
    http_db, test_calls, monkeypatch  # noqa: F811
):
    # A second allowed host for a gateway to move to.
    monkeypatch.setenv("REST_TOOL_ALLOWED_HOSTS", "api.example.com,llm.example.net")
    from app.core.settings import get_settings

    get_settings.cache_clear()
    admin = _headers(http_db["tenant_id"])
    values = llm_values(
        nickname="Gateway",
        provider="openai_compatible",
        model_name="llama3",
        base_url="https://api.example.com/v1",
    )
    async with _client() as client:
        llm_id = (await client.post("/admin/llms", json=values, headers=admin)).json()["id"]
        moved = await client.patch(
            f"/admin/llms/{llm_id}", json={"base_url": "https://llm.example.net/v1"}, headers=admin
        )
        assert moved.status_code == 422
        tested = await client.post(
            "/admin/llms/test",
            json={"llm_id": llm_id, "base_url": "https://llm.example.net/v1"},
            headers=admin,
        )
        assert tested.status_code == 422
        assert test_calls == []
        rekeyed = await client.patch(
            f"/admin/llms/{llm_id}",
            json={"base_url": "https://llm.example.net/v1", "api_key": "sk-new"},
            headers=admin,
        )
        assert rekeyed.status_code == 200, rekeyed.text


@pytest.mark.asyncio
async def test_saved_key_is_not_sent_to_another_provider(http_db, test_calls):  # noqa: F811
    admin = _headers(http_db["tenant_id"])
    async with _client() as client:
        llm_id = (await client.post("/admin/llms", json=llm_values(), headers=admin)).json()["id"]
        other = await client.post(
            "/admin/llms/test",
            json={"llm_id": llm_id, "provider": "groq", "model_name": "llama-3.3-70b"},
            headers=admin,
        )
        assert other.json()["ok"] is False
        assert "No API key" in other.json()["error"]
        assert test_calls == []


@pytest.mark.asyncio
async def test_end_users_cannot_manage_models(http_db):  # noqa: F811
    user = _headers(http_db["tenant_id"], user_id="user-1", role=Role.end_user)
    async with _client() as client:
        assert (await client.get("/admin/llms", headers=user)).status_code == 403
        created = await client.post("/admin/llms", json=llm_values(), headers=user)
        assert created.status_code == 403
        assert (await client.post("/admin/llms/test", json={}, headers=user)).status_code == 403


def test_a_model_used_once_says_so_in_good_english():
    assert in_use_message(1) == (
        "1 agent or team version uses this model. "
        "Switch them to another model first, or turn this one off."
    )
    assert in_use_message(3).startswith("3 agent or team versions use this model.")
