"""Browser sign-in endpoints: Keycloak behind the API, refresh in a cookie."""

from __future__ import annotations

import base64
import json
from urllib.parse import parse_qs, urlparse

import pytest
from httpx import ASGITransport, AsyncClient

from app.auth import session_api
from app.core.settings import get_settings
from app.main import app

AUTH = {"x-atlas-auth": "1"}


def _jwt(claims: dict) -> str:
    body = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    return f"h.{body}.s"


@pytest.fixture
def keycloak(monkeypatch):
    monkeypatch.setenv("AUTH_ISSUER", "https://id.example.test/realms/atlas")
    monkeypatch.setenv("KEYCLOAK_ADMIN_URL", "http://keycloak:8080")
    monkeypatch.setenv("KEYCLOAK_CLIENT_SECRET", "s3cret")
    monkeypatch.setenv("API_PUBLIC_URL", "https://api.example.test")
    monkeypatch.setenv("APP_PUBLIC_URL", "https://app.example.test")
    monkeypatch.setenv("AUTH_SOCIAL_PROVIDERS", "google,microsoft")
    get_settings.cache_clear()
    calls: list[tuple[str, dict]] = []
    access = _jwt(
        {
            "sub": "u-1",
            "email": "ops@acme.test",
            "given_name": "Acme",
            "family_name": "Ops",
            "org_id": ["org-acme"],
            "org_role": ["member", "org:admin"],
        }
    )

    async def fake_post(_settings, path, data):
        calls.append((path, data))
        if path == "logout":
            return {}
        if data.get("password") == "wrong" or data.get("refresh_token") == "stale":
            raise session_api.KeycloakError("invalid_grant", invalid_grant=True)
        return {"access_token": access, "expires_in": 300, "refresh_token": "rt-2"}

    monkeypatch.setattr(session_api, "keycloak_post", fake_post)
    yield calls
    get_settings.cache_clear()


@pytest.mark.asyncio
async def test_password_login_refresh_and_logout(keycloak):
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        assert (await client.get("/auth/config")).json()["providers"] == ["google", "microsoft"]

        no_header = await client.post("/auth/login", json={"username": "a", "password": "b"})
        assert no_header.status_code == 403

        bad = await client.post(
            "/auth/login", json={"username": "ops", "password": "wrong"}, headers=AUTH
        )
        assert bad.status_code == 401

        ok = await client.post(
            "/auth/login", json={"username": "ops", "password": "right"}, headers=AUTH
        )
        assert ok.status_code == 200, ok.text
        body = ok.json()
        assert body["user"]["name"] == "Acme Ops"
        assert body["user"]["org_id"] == "org-acme"
        assert body["user"]["org_role"] == "org:admin"
        cookie = ok.headers["set-cookie"]
        assert "atlas_rt=rt-2" in cookie and "HttpOnly" in cookie and "Path=/auth" in cookie
        assert "refresh_token" not in body

        refreshed = await client.post("/auth/refresh", headers=AUTH, cookies={"atlas_rt": "rt-2"})
        assert refreshed.status_code == 200
        assert keycloak[-1] == ("token", {"grant_type": "refresh_token", "refresh_token": "rt-2"})

        expired = await client.post("/auth/refresh", headers=AUTH, cookies={"atlas_rt": "stale"})
        assert expired.status_code == 401
        assert 'atlas_rt=""' in expired.headers["set-cookie"]

        anonymous = AsyncClient(transport=transport, base_url="http://test")
        async with anonymous:
            assert (await anonymous.post("/auth/refresh", headers=AUTH)).status_code == 401

        out = await client.post("/auth/logout", headers=AUTH, cookies={"atlas_rt": "rt-2"})
        assert out.status_code == 204
        assert keycloak[-1] == ("logout", {"refresh_token": "rt-2"})


@pytest.mark.asyncio
async def test_social_sign_in_round_trip(keycloak):
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        assert (await client.get("/auth/oidc/start?provider=github")).status_code == 400

        start = await client.get(
            "/auth/oidc/start", params={"provider": "google", "return_to": "/en/admin"}
        )
        assert start.status_code == 302
        target = urlparse(start.headers["location"])
        assert target.netloc == "id.example.test"
        query = parse_qs(target.query)
        assert query["kc_idp_hint"] == ["google"]
        assert query["code_challenge_method"] == ["S256"]
        assert query["redirect_uri"] == ["https://api.example.test/auth/oidc/callback"]
        state = query["state"][0]
        flow = client.cookies.get("atlas_oidc")
        assert flow

        forged = await client.get("/auth/oidc/callback", params={"code": "c", "state": "other"})
        assert forged.headers["location"].endswith("/?signin=1&error=oauth")

        client.cookies.set("atlas_oidc", flow, path="/auth/oidc")
        done = await client.get("/auth/oidc/callback", params={"code": "c", "state": state})
        assert done.status_code == 302
        assert done.headers["location"] == "https://app.example.test/en/admin"
        assert "atlas_rt=rt-2" in ",".join(done.headers.get_list("set-cookie"))
        path, data = keycloak[-1]
        assert path == "token" and data["grant_type"] == "authorization_code"
        assert data["code_verifier"]


def test_return_paths_stay_inside_the_app():
    assert session_api.safe_return_path("/en/admin?x=1") == "/en/admin?x=1"
    for hostile in ("https://evil.test", "//evil.test", "/\\evil.test", "", None, "en"):
        assert session_api.safe_return_path(hostile) == "/"
