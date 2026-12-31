"""LLMs page: the workspace model registry that agents and teams pick from."""

from __future__ import annotations

import uuid

import pytest
from httpx import ASGITransport, AsyncClient
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)

from app.db.models import Role, Tenant
from app.llms import service
from app.llms.providers import build_model, parse_extra_config
from app.llms.service import TestOutcome as Outcome
from app.llms.service import _clean_error, estimate_cost
from app.main import app
from app.platform.tenant_import import _imported_model
from app.tenancy.context import TenantContext

OTHER_TENANT = uuid.UUID("22222222-2222-2222-2222-222222222222")


@pytest.fixture(autouse=True)
def public_dns(monkeypatch):
    async def fake_resolve(host: str, port: int) -> set[str]:
        return {"93.184.216.34"}

    monkeypatch.setattr("app.tools.registry._resolve", fake_resolve)


@pytest.fixture
def test_calls(monkeypatch):
    """Record test calls instead of calling a provider."""
    calls = []

    async def fake_run(model, *, secret):
        calls.append({"model": model, "secret": secret})
        if getattr(model, "id", "") == "broken-model":
            return Outcome(False, "", "model not found", 12)
        return Outcome(True, "OK", None, 34)

    monkeypatch.setattr("app.api.llms.run_test_call", fake_run)
    return calls


def _llm(**overrides):
    return {
        "nickname": "GPT mini",
        "provider": "openai",
        "model_name": "gpt-4.1-mini",
        "api_key": "sk-test-secret-123",
        "input_cost_per_million": 0.4,
        "output_cost_per_million": 1.6,
        **overrides,
    }


async def _add_other_tenant(http_db):  # noqa: F811
    async with http_db["factory"]() as session:
        session.add(Tenant(id=OTHER_TENANT, auth_org_id="org_globex", slug="globex", name="Globex"))
        await session.commit()


def _client():
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


@pytest.mark.asyncio
async def test_llm_crud_defaults_and_key_never_returned(http_db):  # noqa: F811
    admin = _headers(http_db["tenant_id"])
    async with _client() as client:
        providers = await client.get("/admin/llms/providers", headers=admin)
        assert providers.status_code == 200
        assert {"openai", "anthropic", "azure_openai", "openai_compatible"} <= {
            item["key"] for item in providers.json()
        }

        created = await client.post(
            "/admin/llms", json=_llm(nickname="  GPT   mini ", is_default=True), headers=admin
        )
        assert created.status_code == 201, created.text
        first = created.json()
        assert first["nickname"] == "GPT mini"
        assert first["model_id"] == f"llm:{first['id']}"
        assert first["has_api_key"] is True
        assert first["is_default"] is True
        assert "sk-test-secret-123" not in created.text
        assert "api_key" not in first and "encrypted_api_key" not in first

        duplicate_name = await client.post("/admin/llms", json=_llm(), headers=admin)
        assert duplicate_name.status_code == 409

        second = (
            await client.post(
                "/admin/llms",
                json=_llm(
                    nickname="Claude",
                    provider="anthropic",
                    model_name="claude-sonnet-4",
                    is_default=True,
                    is_lite_default=True,
                ),
                headers=admin,
            )
        ).json()
        listed = {
            row["nickname"]: row for row in (await client.get("/admin/llms", headers=admin)).json()
        }
        # Only one default per workspace: the newer one took it.
        assert listed["Claude"]["is_default"] and listed["Claude"]["is_lite_default"]
        assert not listed["GPT mini"]["is_default"]

        # Turning a model off clears its default flags.
        off = await client.patch(
            f"/admin/llms/{second['id']}", json={"active": False}, headers=admin
        )
        assert off.status_code == 200, off.text
        assert off.json()["is_default"] is False and off.json()["is_lite_default"] is False
        refused = await client.patch(
            f"/admin/llms/{second['id']}", json={"is_default": True}, headers=admin
        )
        assert refused.status_code == 400

        # Edit keeps the key when none is typed; clear removes it.
        kept = await client.patch(
            f"/admin/llms/{first['id']}", json={"nickname": "GPT 4.1 mini"}, headers=admin
        )
        assert kept.json()["has_api_key"] is True
        cleared = await client.patch(
            f"/admin/llms/{first['id']}", json={"clear_api_key": True}, headers=admin
        )
        assert cleared.json()["has_api_key"] is False

        copy = await client.post(f"/admin/llms/{second['id']}/duplicate", headers=admin)
        assert copy.status_code == 201
        assert copy.json()["nickname"] == "Claude (copy)"
        assert copy.json()["has_api_key"] is True
        assert copy.json()["is_default"] is False

        assert (
            await client.delete(f"/admin/llms/{copy.json()['id']}", headers=admin)
        ).status_code == 204

        end_user = _headers(http_db["tenant_id"], "end-1", Role.end_user)
        assert (await client.get("/admin/llms", headers=end_user)).status_code == 403


@pytest.mark.asyncio
async def test_agents_use_workspace_default_and_refuse_bad_models(http_db):  # noqa: F811
    admin = _headers(http_db["tenant_id"])
    async with _client() as client:
        # No workspace default yet: the platform fallback.
        plain = await client.post(
            "/admin/agents", json={"slug": "plain", "name": "Plain"}, headers=admin
        )
        assert plain.status_code == 201, plain.text
        assert plain.json()["draft"]["model_id"] == service.FALLBACK_MODEL_ID

        llm = (await client.post("/admin/llms", json=_llm(is_default=True), headers=admin)).json()
        agent = await client.post(
            "/admin/agents", json={"slug": "helper", "name": "Helper"}, headers=admin
        )
        assert agent.status_code == 201, agent.text
        assert agent.json()["draft"]["model_id"] == llm["model_id"]

        team = await client.post(
            "/admin/teams", json={"slug": "desk", "name": "Desk"}, headers=admin
        )
        assert team.status_code == 201, team.text
        assert team.json()["draft"]["model_id"] == llm["model_id"]

        unknown = await client.post(
            "/admin/agents",
            json={"slug": "ghost", "name": "Ghost", "model_id": f"llm:{uuid.uuid4()}"},
            headers=admin,
        )
        assert unknown.status_code == 400

        # A model in use cannot be deleted, and cannot be chosen once off.
        in_use = await client.delete(f"/admin/llms/{llm['id']}", headers=admin)
        assert in_use.status_code == 409
        assert (await client.get(f"/admin/llms/{llm['id']}", headers=admin)).json()[
            "usage_count"
        ] == 2
        await client.patch(f"/admin/llms/{llm['id']}", json={"active": False}, headers=admin)
        off = await client.post(
            "/admin/agents",
            json={"slug": "late", "name": "Late", "model_id": llm["model_id"]},
            headers=admin,
        )
        assert off.status_code == 400
        assert "turned off" in off.json()["detail"]


@pytest.mark.asyncio
async def test_workspace_models_stay_in_their_workspace(http_db):  # noqa: F811
    await _add_other_tenant(http_db)
    admin = _headers(http_db["tenant_id"])
    other = _headers(OTHER_TENANT, "admin-2")
    async with _client() as client:
        llm = (await client.post("/admin/llms", json=_llm(), headers=admin)).json()
        assert (await client.get("/admin/llms", headers=other)).json() == []
        assert (await client.get(f"/admin/llms/{llm['id']}", headers=other)).status_code == 404
        for method, path in (
            ("patch", f"/admin/llms/{llm['id']}"),
            ("post", f"/admin/llms/{llm['id']}/duplicate"),
            ("delete", f"/admin/llms/{llm['id']}"),
        ):
            kwargs = {"json": {"nickname": "Taken"}} if method == "patch" else {}
            response = await getattr(client, method)(path, headers=other, **kwargs)
            assert response.status_code == 404, (method, path)
        # Nor can another workspace point an agent at it, or test it.
        borrowed = await client.post(
            "/admin/agents",
            json={"slug": "borrow", "name": "Borrow", "model_id": llm["model_id"]},
            headers=other,
        )
        assert borrowed.status_code == 400
        tested = await client.post("/admin/llms/test", json={"llm_id": llm["id"]}, headers=other)
        assert tested.status_code == 404


@pytest.mark.asyncio
async def test_extra_config_and_base_url_rules(http_db, monkeypatch):  # noqa: F811
    # A second allowed host for a gateway to move to.
    monkeypatch.setenv("REST_TOOL_ALLOWED_HOSTS", "api.example.com,llm.example.net")
    from app.core.settings import get_settings

    get_settings.cache_clear()
    admin = _headers(http_db["tenant_id"])
    async with _client() as client:
        for extra in ({"temperature": 0.5}, {"api_key": "x"}, {"top_p": 3}, {"base_url": "x"}):
            response = await client.post(
                "/admin/llms", json=_llm(nickname=str(extra), extra_config=extra), headers=admin
            )
            assert response.status_code == 422, extra

        # Self-hosted servers need an allowlisted HTTPS base URL.
        no_url = await client.post(
            "/admin/llms",
            json=_llm(
                nickname="vLLM", provider="openai_compatible", model_name="qwen", api_key=None
            ),
            headers=admin,
        )
        assert no_url.status_code == 422
        for url in ("http://api.example.com/v1", "https://internal.corp/v1"):
            bad = await client.post(
                "/admin/llms",
                json=_llm(
                    nickname="vLLM", provider="openai_compatible", model_name="qwen", base_url=url
                ),
                headers=admin,
            )
            assert bad.status_code == 422, url

        async def private_dns(host: str, port: int) -> set[str]:
            return {"10.0.0.5"}

        monkeypatch.setattr("app.tools.registry._resolve", private_dns)
        private = await client.post(
            "/admin/llms",
            json=_llm(
                nickname="vLLM",
                provider="openai_compatible",
                model_name="qwen",
                base_url="https://api.example.com/v1",
            ),
            headers=admin,
        )
        assert private.status_code == 422

        async def public(host: str, port: int) -> set[str]:
            return {"93.184.216.34"}

        monkeypatch.setattr("app.tools.registry._resolve", public)
        good = await client.post(
            "/admin/llms",
            json=_llm(
                nickname="vLLM",
                provider="openai_compatible",
                model_name="qwen/qwen3-8b",
                base_url="https://api.example.com/v1",
                extra_config={"top_p": 0.9},
            ),
            headers=admin,
        )
        assert good.status_code == 201, good.text
        assert good.json()["extra_config"] == {"top_p": 0.9}

        # A saved key is not sent to a new host unless typed again.
        moved = await client.patch(
            f"/admin/llms/{good.json()['id']}",
            json={"base_url": "https://llm.example.net/v1"},
            headers=admin,
        )
        assert moved.status_code == 422
        retyped = await client.patch(
            f"/admin/llms/{good.json()['id']}",
            json={"base_url": "https://llm.example.net/v1", "api_key": "new-key"},
            headers=admin,
        )
        assert retyped.status_code == 200, retyped.text

        # Fixed-endpoint providers ignore a base URL.
        openai = await client.post(
            "/admin/llms", json=_llm(base_url="https://llm.example.net/v1"), headers=admin
        )
        assert openai.json()["base_url"] is None


@pytest.mark.asyncio
async def test_test_connection(http_db, test_calls):  # noqa: F811
    admin = _headers(http_db["tenant_id"])
    async with _client() as client:
        # An unsaved form with its own key.
        unsaved = await client.post(
            "/admin/llms/test",
            json={"provider": "openai", "model_name": "gpt-4.1-mini", "api_key": "sk-typed"},
            headers=admin,
        )
        assert unsaved.status_code == 200, unsaved.text
        assert unsaved.json()["ok"] is True
        assert test_calls[-1]["secret"] == "sk-typed"  # noqa: S105

        # No key anywhere: a readable failure, no call made.
        calls_before = len(test_calls)
        keyless = await client.post(
            "/admin/llms/test",
            json={"provider": "anthropic", "model_name": "claude-sonnet-4"},
            headers=admin,
        )
        assert keyless.json()["ok"] is False
        assert "No API key" in keyless.json()["error"]
        assert len(test_calls) == calls_before

        # A saved model uses its stored key, and the result is recorded.
        llm = (
            await client.post("/admin/llms", json=_llm(model_name="broken-model"), headers=admin)
        ).json()
        saved = await client.post("/admin/llms/test", json={"llm_id": llm["id"]}, headers=admin)
        assert saved.json() == {
            "ok": False,
            "reply": "",
            "error": "model not found",
            "latency_ms": 12,
        }
        assert test_calls[-1]["secret"] == "sk-test-secret-123"  # noqa: S105
        row = (await client.get(f"/admin/llms/{llm['id']}", headers=admin)).json()
        assert row["last_test_ok"] is False and row["last_test_error"] == "model not found"


@pytest.mark.asyncio
async def test_build_model_uses_workspace_credential(session, tenant_a):
    from app.agent_runtime.factory import AgentFactoryService
    from app.db.repositories import CredentialRepository

    session.info["tenant_id"] = tenant_a.tenant_id
    repo = service.LLMRepository(session, tenant_a)
    row = await repo.create(
        {
            "nickname": "Kimi",
            "provider": "moonshot",
            "model_name": "kimi-k2",
            "extra_config": {"max_tokens": 512},
        }
    )
    with pytest.raises(ValueError, match="No API key"):
        await service.build_llm_model(
            session,
            tenant_a,
            f"llm:{row.id}",
            temperature=0.3,
            decrypt=AgentFactoryService._decrypt,
            allowed_hosts=set(),
        )
    from app.api.credentials import _cipher
    from app.core.settings import get_settings

    cipher = AgentFactoryService
    envelope = _cipher(get_settings()).encrypt("moon-key")
    await CredentialRepository(session, tenant_a).create(
        name="Moonshot",
        provider="moonshot",
        encrypted_value=envelope.ciphertext,
        key_version=envelope.key_version,
    )
    model = await service.build_llm_model(
        session,
        tenant_a,
        f"llm:{row.id}",
        temperature=0.3,
        decrypt=cipher._decrypt,
        allowed_hosts=set(),
    )
    assert type(model).__name__ == "MoonShot"
    assert model.id == "kimi-k2" and model.api_key == "moon-key"
    assert model.temperature == 0.3 and model.max_tokens == 512

    # Another workspace cannot build it.
    other = TenantContext(OTHER_TENANT, "user-b", Role.tenant_admin, "org_demo_globex")
    session.info["tenant_id"] = OTHER_TENANT
    with pytest.raises(ValueError, match="Unknown workspace model"):
        await service.build_llm_model(
            session,
            other,
            f"llm:{row.id}",
            temperature=None,
            decrypt=cipher._decrypt,
            allowed_hosts=set(),
        )


@pytest.mark.asyncio
async def test_assist_model_prefers_lite_default(session, tenant_a):
    session.info["tenant_id"] = tenant_a.tenant_id
    repo = service.LLMRepository(session, tenant_a)
    assert await service.assist_model_id(session, tenant_a, None) == service.FALLBACK_MODEL_ID
    main = await repo.create(
        {"nickname": "Main", "provider": "openai", "model_name": "gpt-4.1", "is_default": True}
    )
    assert await service.assist_model_id(session, tenant_a, None) == f"llm:{main.id}"
    lite = await repo.create(
        {
            "nickname": "Lite",
            "provider": "openai",
            "model_name": "gpt-4.1-mini",
            "is_lite_default": True,
        }
    )
    assert await service.assist_model_id(session, tenant_a, None) == f"llm:{lite.id}"
    assert await service.assist_model_id(session, tenant_a, "groq:x") == "groq:x"


def test_helpers():
    assert parse_extra_config({"top_p": 0.5, "seed": None}) == {"top_p": 0.5}
    with pytest.raises(ValueError):
        parse_extra_config({"api_version": "latest"})
    assert _clean_error(Exception("bad key sk-abc"), "sk-abc") == "bad key ***"
    assert estimate_cost(None, 10, 10) is None
    azure = build_model(
        "azure_openai",
        model_name="prod-gpt",
        api_key="k",
        base_url="https://acme.openai.azure.com",
        extra={},
        temperature=None,
    )
    assert azure.azure_deployment == "prod-gpt" and azure.api_version
    warnings: list[str] = []
    assert _imported_model("openai:gpt-4.1", warnings) == "openai:gpt-4.1" and not warnings
    assert _imported_model(f"llm:{uuid.uuid4()}", warnings) is None and warnings


def test_workspace_model_servers_are_not_followed_through_redirects():
    from app.llms.providers import build_model

    gateway = build_model(
        "openai_compatible",
        model_name="qwen",
        api_key="k",
        base_url="https://llm.example.net/v1",
        extra={},
        temperature=None,
    )
    assert gateway.http_client.follow_redirects is False
    hosted = build_model(
        "groq", model_name="llama", api_key="k", base_url=None, extra={}, temperature=None
    )
    assert getattr(hosted, "http_client", None) is None
