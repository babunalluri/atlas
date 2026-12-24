"""Organizations (platform admins): the list, sign-up, features, SSO, embed, model import."""

from __future__ import annotations

import uuid

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)
from test_org_saml import CERT

from app.db.models import (
    OrgEmbedSettings,
    OrgOidcSettings,
    PlatformAuditEvent,
    Role,
    Tenant,
    TenantLLM,
)
from app.main import app
from app.organizations import features
from app.variables import encrypt

ACME = uuid.UUID("11111111-1111-1111-1111-111111111111")
GLOBEX = uuid.UUID("22222222-2222-2222-2222-222222222222")
BASE = "/admin/platform/organizations"


def _platform() -> dict[str, str]:
    return _headers(ACME, "platform-1", Role.platform_admin)


async def _add_globex(factory) -> None:
    async with factory() as session:
        session.add(
            Tenant(
                id=GLOBEX, auth_org_id="org_demo_globex", slug="globex", name="Globex", branding={}
            )
        )
        await session.commit()


def _client() -> AsyncClient:
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


@pytest.mark.asyncio
async def test_list_create_rename_and_deactivate(http_db):  # noqa: F811
    await _add_globex(http_db["factory"])
    async with _client() as client:
        denied = await client.get(BASE, headers=_headers(ACME))
        assert denied.status_code == 403

        created = await client.post(BASE, json={"name": "Initech Labs!"}, headers=_platform())
        assert created.status_code == 201, created.text
        body = created.json()
        assert body["slug"] == "initech-labs" and body["members"] == 0 and body["is_active"]
        again = await client.post(BASE, json={"name": "Initech Labs"}, headers=_platform())
        assert again.status_code == 409

        listed = (await client.get(BASE, headers=_platform())).json()
        assert {row["slug"] for row in listed} == {"acme", "globex", "initech-labs"}
        summary = (await client.get(f"{BASE}/summary", headers=_platform())).json()
        assert summary == {"total": 3, "active": 3, "inactive": 0, "members": 0}

        renamed = await client.patch(
            f"{BASE}/{body['id']}", json={"name": "Initech"}, headers=_platform()
        )
        assert renamed.json()["name"] == "Initech"
        own = await client.patch(f"{BASE}/{ACME}", json={"is_active": False}, headers=_platform())
        assert own.status_code == 409
        off = await client.patch(f"{BASE}/{GLOBEX}", json={"is_active": False}, headers=_platform())
        assert off.json()["is_active"] is False
        summary = (await client.get(f"{BASE}/summary", headers=_platform())).json()
        assert summary["inactive"] == 1
        missing = await client.get(f"{BASE}/{uuid.uuid4()}", headers=_platform())
        assert missing.status_code == 404

    async with http_db["factory"]() as session:
        actions = set(await session.scalars(select(PlatformAuditEvent.action)))
    assert {"organization.create", "organization.update"} <= actions


@pytest.mark.asyncio
async def test_signup_domains_are_owned_by_one_org(http_db):  # noqa: F811
    await _add_globex(http_db["factory"])
    async with _client() as client:
        public = await client.put(
            f"{BASE}/{ACME}/signup",
            json={"enabled": True, "domains": ["gmail.com"]},
            headers=_platform(),
        )
        assert public.status_code == 400
        empty = await client.put(
            f"{BASE}/{ACME}/signup", json={"enabled": True, "domains": []}, headers=_platform()
        )
        assert empty.status_code == 400
        ok = await client.put(
            f"{BASE}/{ACME}/signup",
            json={"enabled": True, "domains": ["@Acme.TEST", "acme.test"], "role": "builder"},
            headers=_platform(),
        )
        assert ok.json() == {"enabled": True, "domains": ["acme.test"], "role": "builder"}
        taken = await client.put(
            f"{BASE}/{GLOBEX}/signup",
            json={"enabled": True, "domains": ["acme.test"]},
            headers=_platform(),
        )
        assert taken.status_code == 409
        admin_role = await client.put(
            f"{BASE}/{GLOBEX}/signup",
            json={"enabled": True, "domains": ["globex.test"], "role": "tenant_admin"},
            headers=_platform(),
        )
        assert admin_role.status_code == 422


@pytest.mark.asyncio
async def test_features_switch_off_pages_for_the_org(http_db):  # noqa: F811
    async with _client() as client:
        listed = (await client.get(f"{BASE}/{ACME}/features", headers=_platform())).json()
        assert {item["key"] for item in listed} >= {"memory", "storages", "integrations"}
        assert all(item["on"] for item in listed)

        before = await client.get("/admin/storages", headers=_headers(ACME))
        assert before.status_code != 403
        bad = await client.put(
            f"{BASE}/{ACME}/features", json={"features": {"nope": False}}, headers=_platform()
        )
        assert bad.status_code == 400
        off = await client.put(
            f"{BASE}/{ACME}/features", json={"features": {"storages": False}}, headers=_platform()
        )
        assert next(item for item in off.json() if item["key"] == "storages")["on"] is False
        blocked = await client.get("/admin/storages", headers=_headers(ACME))
        assert blocked.status_code == 403
        assert "turned off" in blocked.json()["detail"]
        assert await features.tenant_feature_on(ACME, "storages") is False
        assert await features.tenant_feature_on(ACME, "memory") is True

        await client.put(
            f"{BASE}/{ACME}/features", json={"features": {"storages": True}}, headers=_platform()
        )
        assert (await client.get("/admin/storages", headers=_headers(ACME))).status_code != 403


@pytest.mark.asyncio
async def test_oidc_settings_keep_the_secret_write_only(http_db):  # noqa: F811
    payload = {
        "enabled": True,
        "issuer": "https://login.acme.test/",
        "client_id": "atlas",
        "client_secret": "s3cret-value",
        "scopes": "openid email",
        "extra_params": {"prompt": "login"},
    }
    async with _client() as client:
        empty = (await client.get(f"{BASE}/{ACME}/oidc", headers=_platform())).json()
        assert empty["configured"] is False
        assert empty["callback_url"].endswith("/auth/org/acme/oidc/callback")

        plain_http = await client.put(
            f"{BASE}/{ACME}/oidc", json={**payload, "issuer": "http://x.test"}, headers=_platform()
        )
        assert plain_http.status_code == 400
        no_openid = await client.put(
            f"{BASE}/{ACME}/oidc", json={**payload, "scopes": "email"}, headers=_platform()
        )
        assert no_openid.status_code == 400
        protocol = await client.put(
            f"{BASE}/{ACME}/oidc",
            json={**payload, "extra_params": {"redirect_uri": "https://evil.test"}},
            headers=_platform(),
        )
        assert protocol.status_code == 400

        saved = await client.put(f"{BASE}/{ACME}/oidc", json=payload, headers=_platform())
        assert saved.status_code == 200, saved.text
        assert saved.json()["has_client_secret"] is True
        assert "s3cret-value" not in saved.text
        assert saved.json()["issuer"] == "https://login.acme.test"
        kept = await client.put(
            f"{BASE}/{ACME}/oidc", json={**payload, "client_secret": None}, headers=_platform()
        )
        assert kept.json()["has_client_secret"] is True
        async with http_db["factory"]() as session:
            row = await session.scalar(select(OrgOidcSettings))
            assert row.encrypted_client_secret and "s3cret-value" not in row.encrypted_client_secret
        cleared = await client.put(
            f"{BASE}/{ACME}/oidc",
            json={**payload, "client_secret": None, "clear_client_secret": True},
            headers=_platform(),
        )
        assert cleared.json()["has_client_secret"] is False
        gone = await client.delete(f"{BASE}/{ACME}/oidc", headers=_platform())
        assert gone.status_code == 204
        assert (await client.get(f"{BASE}/{ACME}/oidc", headers=_platform())).json()[
            "configured"
        ] is False


@pytest.mark.asyncio
async def test_saml_settings_need_a_signature_and_a_certificate(http_db):  # noqa: F811
    payload = {
        "enabled": True,
        "idp_entity_id": "https://idp.acme.test",
        "idp_sso_url": "https://idp.acme.test/sso",
        "idp_cert_pem": CERT,
    }
    async with _client() as client:
        unsigned = await client.put(
            f"{BASE}/{ACME}/saml",
            json={**payload, "want_assertions_signed": False, "want_response_signed": False},
            headers=_platform(),
        )
        assert unsigned.status_code == 400
        bad_cert = await client.put(
            f"{BASE}/{ACME}/saml",
            json={**payload, "idp_cert_pem": "x" * 40},
            headers=_platform(),
        )
        assert bad_cert.status_code == 400
        saved = await client.put(f"{BASE}/{ACME}/saml", json=payload, headers=_platform())
        assert saved.status_code == 200, saved.text
        sp = saved.json()["service_provider"]
        assert sp["acs_url"].endswith("/auth/saml/acme/acs")
        assert sp["test_login_url"].endswith("/auth/saml/acme/login?test=true")


@pytest.mark.asyncio
async def test_embed_settings(http_db):  # noqa: F811
    good = {
        "allowed_origins": ["https://crm.acme.test/", "http://localhost:5173"],
        "token_signin": True,
        "verify_url": "https://crm.acme.test/api/me",
        "headers": {"X-Api-Key": "host-key-123"},
    }
    async with _client() as client:
        for bad in (
            {**good, "allowed_origins": ["https://*.acme.test"]},
            {**good, "allowed_origins": ["http://crm.acme.test"]},
            {**good, "verify_url": ""},
            {**good, "headers": {"Authorization": "x"}},
            {**good, "id_token_signin": True},  # no OIDC set up yet
        ):
            refused = await client.put(f"{BASE}/{ACME}/embed", json=bad, headers=_platform())
            assert refused.status_code == 400, bad
        saved = await client.put(f"{BASE}/{ACME}/embed", json=good, headers=_platform())
        assert saved.status_code == 200, saved.text
        body = saved.json()
        assert body["allowed_origins"] == ["https://crm.acme.test", "http://localhost:5173"]
        assert body["header_names"] == ["X-Api-Key"] and "host-key-123" not in saved.text
        assert body["embed_url"].endswith("/embed/workspace/acme")
        kept = await client.put(
            f"{BASE}/{ACME}/embed", json={**good, "headers": None}, headers=_platform()
        )
        assert kept.json()["header_names"] == ["X-Api-Key"]
        config = await client.get("/auth/embed/acme/config")
        assert config.json()["allowed_origins"] == body["allowed_origins"]
        assert "verify_url" not in config.text
    async with http_db["factory"]() as session:
        row = await session.scalar(select(OrgEmbedSettings))
        assert row.encrypted_headers and "host-key-123" not in row.encrypted_headers


@pytest.mark.asyncio
async def test_import_llms_without_keys(http_db):  # noqa: F811
    await _add_globex(http_db["factory"])
    envelope = await encrypt("sk-acme-secret")
    async with http_db["factory"]() as session:
        source = TenantLLM(
            tenant_id=ACME,
            nickname="Fast",
            provider="openai",
            model_name="gpt-4.1-mini",
            encrypted_api_key=envelope.ciphertext,
            key_version=envelope.key_version,
            is_default=True,
            created_by="admin",
        )
        session.add_all(
            [
                source,
                TenantLLM(
                    tenant_id=GLOBEX,
                    nickname="Fast",
                    provider="openai",
                    model_name="gpt-4.1",
                    created_by="admin",
                ),
            ]
        )
        await session.commit()
    async with _client() as client:
        listed = (await client.get(f"{BASE}/{ACME}/llms", headers=_platform())).json()
        assert [row["nickname"] for row in listed] == ["Fast"] and listed[0]["has_key"]
        same = await client.post(
            f"{BASE}/{ACME}/import-llms",
            json={"source_id": str(ACME), "llm_ids": [str(source.id)]},
            headers=_platform(),
        )
        assert same.status_code == 400
        foreign = await client.post(
            f"{BASE}/{ACME}/import-llms",
            json={"source_id": str(GLOBEX), "llm_ids": [str(source.id)]},
            headers=_platform(),
        )
        assert foreign.status_code == 404  # that model is not Globex's
        done = await client.post(
            f"{BASE}/{GLOBEX}/import-llms",
            json={"source_id": str(ACME), "llm_ids": [str(source.id)]},
            headers=_platform(),
        )
        assert done.status_code == 200, done.text
        imported = done.json()["imported"][0]
        assert imported["nickname"] == "Fast (2)"
        assert imported["has_key"] is False and imported["is_default"] is False
        assert "API key" in done.json()["warnings"][0]
        assert "sk-acme" not in done.text
