"""Signing in through an organization: its SAML or OIDC IdP, embedding, self sign-up."""

# ruff: noqa: S106

from __future__ import annotations

import base64
import time
import uuid
import zlib
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlparse

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from lxml import etree
from sqlalchemy import select
from test_auth_session import AUTH, TENANT_ID, _bearer, _client, _login, _make_user
from test_org_saml import CERT, assertion_xml, response_xml, sign

from app.api.organizations import end_embedded_sessions
from app.auth import accounts, sso
from app.core.settings import get_settings
from app.db.models import (
    AuthExternalIdentity,
    AuthSession,
    AuthUser,
    Membership,
    OrgEmbedSettings,
    OrgOidcSettings,
    OrgSamlSettings,
    Role,
    SamlSeenAssertion,
    Tenant,
    UserVaultEntry,
)
from app.db.wings import WingRepository
from app.organizations import embed as embedding
from app.organizations import oidc
from app.tenancy.context import TenantContext

IDP = "https://idp.example.test/entity"
ISSUER = "https://login.acme.test"
DROP = "<drop this claim>"


async def _tenant(factory) -> Tenant:
    async with factory() as db:
        return await db.get(Tenant, TENANT_ID)


async def _outsider(factory, email: str) -> AuthUser:
    """An account in another organization (Globex), not an Acme member."""
    async with factory() as db:
        user = await accounts.create_user(
            db, email=email, display_name="Outsider", password=None, org_id="org_demo_globex"
        )
        await db.commit()
        return user


async def _add(factory, *rows) -> None:
    async with factory() as db:
        db.add_all(rows)
        await db.commit()


def _saml_row(**changes) -> OrgSamlSettings:
    values = {
        "tenant_id": TENANT_ID,
        "enabled": True,
        "idp_entity_id": IDP,
        "idp_sso_url": "https://idp.example.test/sso",
        "idp_cert_pem": CERT,
        "updated_by": "test",
    }
    values.update(changes)
    return OrgSamlSettings(**values)


def _saml_post(name_id: str, request_id: str | None, assertion_id: str) -> str:
    now = datetime.now(UTC)
    assertion = assertion_xml(
        name_id=name_id,
        audience="https://api.example.test/auth/saml/acme/metadata",
        recipient="https://api.example.test/auth/saml/acme/acs",
        in_response_to=request_id,
        issuer=IDP,
        not_after=now + timedelta(minutes=5),
        assertion_id=assertion_id,
    ).replace("2026-12-24T11:59:00Z", (now - timedelta(minutes=1)).strftime("%Y-%m-%dT%H:%M:%SZ"))
    response = (
        response_xml(sign(etree.fromstring(assertion)), in_response_to=request_id)
        .getroottree()
        .getroot()
    )
    response.set("Destination", "https://api.example.test/auth/saml/acme/acs")
    return base64.b64encode(etree.tostring(response)).decode()


async def _saml_start(client, query: str = "") -> tuple[str, str]:
    start = await client.get(f"/auth/saml/acme/login{query}")
    assert start.status_code == 302
    params = parse_qs(urlparse(start.headers["location"]).query)
    request = zlib.decompress(base64.b64decode(params["SAMLRequest"][0]), -15)
    request_id = etree.fromstring(request).get("ID")
    return request_id, params["RelayState"][0]


@pytest.mark.asyncio
async def test_saml_sign_in_end_to_end(own_auth):
    user = await _make_user(own_auth, "ada@acme.test")
    await _outsider(own_auth, "stranger@globex.test")
    await _add(own_auth, _saml_row())
    async with _client() as client:
        options = await client.get("/auth/sso/options?org=acme")
        assert options.json() == {"oidc": False, "saml": True}
        assert (await client.get("/auth/sso/options?org=nobody")).json() == {
            "oidc": False,
            "saml": False,
        }
        metadata = await client.get("/auth/saml/acme/metadata")
        assert b"/auth/saml/acme/acs" in metadata.content

        request_id, relay = await _saml_start(client, "?return_to=/en/admin")
        posted = _saml_post("ada@acme.test", request_id, "_once")
        done = await client.post(
            "/auth/saml/acme/acs", data={"SAMLResponse": posted, "RelayState": relay}
        )
        assert done.status_code == 302, done.text
        assert done.headers["location"] == "https://app.example.test/en/admin"
        assert "atlas_rt=" in done.headers["set-cookie"]
        me = (await client.post("/auth/refresh", headers=AUTH)).json()["user"]
        assert me["id"] == str(user.id)

    async with _client() as client:
        # The same assertion again is a replay.
        replay = await client.post(
            "/auth/saml/acme/acs", data={"SAMLResponse": posted, "RelayState": relay}
        )
        assert replay.headers["location"].endswith("error=sso")
        assert "atlas_rt=" not in replay.headers.get("set-cookie", "")

        # Someone else's org: the IdP vouching for their email changes nothing.
        request_id, relay = await _saml_start(client)
        stranger = await client.post(
            "/auth/saml/acme/acs",
            data={
                "SAMLResponse": _saml_post("stranger@globex.test", request_id, "_s1"),
                "RelayState": relay,
            },
        )
        assert stranger.headers["location"].endswith("error=sso")

        # A response for a request made in another browser (relay state swapped out).
        request_id, _relay = await _saml_start(client)
        unsolicited = await client.post(
            "/auth/saml/acme/acs",
            data={"SAMLResponse": _saml_post("ada@acme.test", request_id, "_u1")},
        )
        assert unsolicited.headers["location"].endswith("error=sso")


@pytest.mark.asyncio
async def test_saml_test_login_signs_nobody_in(own_auth):
    await _make_user(own_auth, "ada@acme.test")
    await _add(own_auth, _saml_row(enabled=False))
    async with _client() as client:
        assert (await client.get("/auth/saml/acme/login")).status_code == 404
        request_id, relay = await _saml_start(client, "?test=true")
        page = await client.post(
            "/auth/saml/acme/acs",
            data={
                "SAMLResponse": _saml_post("ada@acme.test", request_id, "_t1"),
                "RelayState": relay,
            },
        )
        assert page.status_code == 200 and "test passed" in page.text
        assert "set-cookie" not in page.headers
        bad = await client.post(
            "/auth/saml/acme/acs",
            data={"SAMLResponse": base64.b64encode(b"<x/>").decode(), "RelayState": relay},
        )
        assert bad.status_code == 400 and "Nobody was signed in" in bad.text
        # Without the test flow, a switched-off SAML refuses.
        request_id, _ = await _saml_start(client, "?test=true")
        off = await client.post(
            "/auth/saml/acme/acs",
            data={"SAMLResponse": _saml_post("ada@acme.test", request_id, "_t2")},
        )
        assert off.headers["location"].endswith("error=sso")


@pytest.mark.asyncio
async def test_saml_is_tied_to_the_browser_and_idp_initiated_is_opt_in(own_auth):
    await _make_user(own_auth, "ada@acme.test")
    await _add(own_auth, _saml_row())
    # Login CSRF: a flow started in one browser, finished in another (no request cookie).
    async with _client() as attacker:
        request_id, relay = await _saml_start(attacker)
    async with _client() as victim:
        crossed = await victim.post(
            "/auth/saml/acme/acs",
            data={
                "SAMLResponse": _saml_post("ada@acme.test", request_id, "_x1"),
                "RelayState": relay,
            },
        )
        assert crossed.headers["location"].endswith("error=sso")
        assert "atlas_rt=" not in crossed.headers.get("set-cookie", "")
        # IdP-initiated responses are refused until the org turns them on.
        unasked = _saml_post("ada@acme.test", None, "_idp1")
        refused = await victim.post("/auth/saml/acme/acs", data={"SAMLResponse": unasked})
        assert refused.headers["location"].endswith("error=sso")

    async with own_auth() as db:
        row = await db.scalar(select(OrgSamlSettings))
        row.allow_idp_initiated = True
        await db.commit()
    async with _client() as client:
        done = await client.post("/auth/saml/acme/acs", data={"SAMLResponse": unasked})
        assert done.headers["location"] == "https://app.example.test/"
        assert "atlas_rt=" in done.headers["set-cookie"]
    async with own_auth() as db:
        seen = await db.scalar(select(SamlSeenAssertion))
        # Remembered past the assertion's own expiry, for the clock-skew allowance too.
        expires = seen.expires_at.replace(tzinfo=None)
        assert expires > datetime.now(UTC).replace(tzinfo=None) + timedelta(minutes=6)
    async with _client() as client:
        again = await client.post("/auth/saml/acme/acs", data={"SAMLResponse": unasked})
        assert again.headers["location"].endswith("error=sso")


@pytest.mark.asyncio
async def test_saml_logout_ends_only_this_orgs_saml_sessions(own_auth):
    await _make_user(own_auth, "ada@acme.test")
    await _add(own_auth, _saml_row())
    async with _client() as client:
        assert (await _login(client, "ada@acme.test")).status_code == 200
        assert (await client.get("/auth/saml/nobody/sls")).status_code == 404
        # A password session isn't SAML's to end.
        await client.get("/auth/saml/acme/sls")
    async with own_auth() as db:
        assert (await db.scalar(select(AuthSession))).revoked_at is None
    async with _client() as client:
        request_id, relay = await _saml_start(client)
        done = await client.post(
            "/auth/saml/acme/acs",
            data={
                "SAMLResponse": _saml_post("ada@acme.test", request_id, "_l1"),
                "RelayState": relay,
            },
        )
        assert "atlas_rt=" in done.headers["set-cookie"]
        await client.get("/auth/saml/acme/sls")
    async with own_auth() as db:
        sessions = {row.method: row.revoked_at for row in await db.scalars(select(AuthSession))}
        assert sessions["saml"] is not None and sessions["password"] is None


# ---- OIDC ------------------------------------------------------------------------------------

SIGNING_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
JWK = {**jwt.algorithms.RSAAlgorithm.to_jwk(SIGNING_KEY.public_key(), as_dict=True), "kid": "k1"}


def _id_token(sent_nonce: str, **claims) -> str:
    now = int(time.time())
    body = {
        "iss": ISSUER,
        "aud": "atlas",
        "sub": "idp-ada",
        "email": "ada@acme.test",
        "email_verified": True,
        "name": "Ada",
        "iat": now,
        "exp": now + 300,
        "nonce": sent_nonce,
    }
    body.update(claims)
    body = {key: value for key, value in body.items() if value is not DROP}
    return jwt.encode(body, SIGNING_KEY, algorithm="RS256", headers={"kid": "k1"})


def _oidc_row(**changes) -> OrgOidcSettings:
    values = {
        "tenant_id": TENANT_ID,
        "enabled": True,
        "issuer": ISSUER,
        "client_id": "atlas",
        "endpoints": {
            "authorization_endpoint": f"{ISSUER}/authorize",
            "token_endpoint": f"{ISSUER}/token",
            "jwks_uri": f"{ISSUER}/jwks",
        },
        "updated_by": "test",
    }
    values.update(changes)
    return OrgOidcSettings(**values)


@pytest.fixture
def fake_idp(monkeypatch):
    issued: dict[str, object] = {"claims": {}}

    async def keys(_uri, _client, *, fresh):
        del fresh
        return {"keys": [JWK]}

    async def exchange(_row, _ends, *, code, redirect_uri, verifier, client_secret, **_kw):
        issued.update(code=code, redirect_uri=redirect_uri, verifier=verifier)
        nonce = str(issued["nonce"])
        token = _id_token(nonce, **issued["claims"])  # type: ignore[arg-type]
        return oidc.Tokens(token, "idp-access", "idp-refresh")

    monkeypatch.setattr(oidc, "_keys", keys)
    monkeypatch.setattr(oidc, "exchange_code", exchange)
    return issued


async def _oidc_round_trip(client, issued) -> httpx.Response:
    start = await client.get("/auth/org/acme/oidc/start?return_to=/en/chat")
    assert start.status_code == 302
    query = parse_qs(urlparse(start.headers["location"]).query)
    assert query["code_challenge_method"] == ["S256"] and query["client_id"] == ["atlas"]
    issued["nonce"] = query["nonce"][0]
    return await client.get(f"/auth/org/acme/oidc/callback?code=c1&state={query['state'][0]}")


@pytest.mark.asyncio
async def test_org_oidc_sign_in_links_and_keeps_tokens(own_auth, fake_idp):
    user = await _make_user(own_auth, "ada@acme.test")
    await _add(own_auth, _oidc_row(keep_tokens=True, subject_claim="sub"))
    async with _client() as client:
        forged = await client.get("/auth/org/acme/oidc/callback?code=c1&state=forged")
        assert forged.headers["location"].endswith("error=sso")
        done = await _oidc_round_trip(client, fake_idp)
        assert done.status_code == 302
        assert done.headers["location"] == "https://app.example.test/en/chat"
        assert fake_idp["redirect_uri"] == "https://api.example.test/auth/org/acme/oidc/callback"
        me = (await client.post("/auth/refresh", headers=AUTH)).json()["user"]
        assert me["id"] == str(user.id)
    async with own_auth() as db:
        names = set(
            await db.scalars(
                select(UserVaultEntry.name).where(UserVaultEntry.user_id == str(user.id))
            )
        )
        assert names == {"idp_access_token", "idp_refresh_token"}
        stored = await db.scalar(
            select(UserVaultEntry).where(UserVaultEntry.name == "idp_access_token")
        )
        assert "idp-access" not in (stored.encrypted_value or "")

    # Linked now: a changed (even unverified) email still signs the same person in.
    fake_idp["claims"] = {"email": "renamed@elsewhere.test", "email_verified": False}
    async with _client() as client:
        assert (await _oidc_round_trip(client, fake_idp)).headers["location"].endswith("/en/chat")

    # A token for another audience, or a wrong nonce, is refused.
    fake_idp["claims"] = {"aud": "someone-else"}
    async with _client() as client:
        assert (await _oidc_round_trip(client, fake_idp)).headers["location"].endswith("error=sso")
    fake_idp["claims"] = {"nonce": "replayed"}
    async with _client() as client:
        assert (await _oidc_round_trip(client, fake_idp)).headers["location"].endswith("error=sso")


@pytest.mark.asyncio
async def test_org_oidc_signup_and_unverified_email(own_auth, fake_idp):
    await _add(
        own_auth,
        _oidc_row(allow_signup=True, signup_domains=["acme.test"], signup_role=Role.builder),
    )
    fake_idp["claims"] = {"sub": "idp-new", "email": "newbie@acme.test"}
    async with _client() as client:
        assert (await _oidc_round_trip(client, fake_idp)).headers["location"].endswith("/en/chat")
    async with own_auth() as db:
        member = await db.scalar(select(Membership).where(Membership.email == "newbie@acme.test"))
        assert member is not None and member.role == Role.builder

    fake_idp["claims"] = {"sub": "idp-other", "email": "other@elsewhere.test"}
    async with _client() as client:
        assert (await _oidc_round_trip(client, fake_idp)).headers["location"].endswith("error=sso")
    fake_idp["claims"] = {"sub": "idp-x", "email": "x@acme.test", "email_verified": False}
    async with _client() as client:
        assert (await _oidc_round_trip(client, fake_idp)).headers["location"].endswith("error=sso")


@pytest.mark.asyncio
async def test_org_oidc_never_signs_in_a_platform_admin(own_auth, fake_idp):
    await _make_user(own_auth, "root@acme.test", platform_admin=True)
    await _add(own_auth, _oidc_row())
    fake_idp["claims"] = {"sub": "idp-root", "email": "root@acme.test"}
    async with _client() as client:
        assert (await _oidc_round_trip(client, fake_idp)).headers["location"].endswith("error=sso")


@pytest.mark.asyncio
async def test_org_oidc_trusts_only_verified_emails_as_identity(own_auth, fake_idp):
    await _make_user(own_auth, "ceo@acme.test")
    # Default subject claim is the email: an unverified one must not name the CEO.
    await _add(own_auth, _oidc_row())
    fake_idp["claims"] = {"sub": "mallory", "email": "ceo@acme.test", "email_verified": False}
    async with _client() as client:
        assert (await _oidc_round_trip(client, fake_idp)).headers["location"].endswith("error=sso")
    fake_idp["claims"] = {"sub": "mallory", "email_verified": "false", "email": "ceo@acme.test"}
    async with _client() as client:
        assert (await _oidc_round_trip(client, fake_idp)).headers["location"].endswith("error=sso")
    # A username that looks like an email isn't trusted unless the IdP says it is verified.
    fake_idp["claims"] = {
        "sub": "mallory",
        "email": None,
        "email_verified": None,
        "preferred_username": "ceo@acme.test",
    }
    async with _client() as client:
        assert (await _oidc_round_trip(client, fake_idp)).headers["location"].endswith("error=sso")
    # No email_verified at all (Entra ID) on the email claim is still fine.
    fake_idp["claims"] = {"sub": "ceo", "email": "ceo@acme.test", "email_verified": DROP}
    async with _client() as client:
        assert (await _oidc_round_trip(client, fake_idp)).headers["location"].endswith("/en/chat")


@pytest.mark.asyncio
async def test_org_oidc_link_is_rechecked_and_issuer_slash_is_tolerated(own_auth, fake_idp):
    user = await _make_user(own_auth, "ada@acme.test")
    await _add(own_auth, _oidc_row(subject_claim="sub"))
    # Auth0 puts a trailing slash in iss.
    fake_idp["claims"] = {"iss": f"{ISSUER}/"}
    async with _client() as client:
        assert (await _oidc_round_trip(client, fake_idp)).headers["location"].endswith("/en/chat")
    fake_idp["claims"] = {"iss": "https://evil.test"}
    async with _client() as client:
        assert (await _oidc_round_trip(client, fake_idp)).headers["location"].endswith("error=sso")
    # Linked now; then promoted to platform admin: the org's IdP may no longer sign them in.
    async with own_auth() as db:
        (await db.get(AuthUser, user.id)).platform_admin = True
        await db.commit()
    fake_idp["claims"] = {}
    async with _client() as client:
        assert (await _oidc_round_trip(client, fake_idp)).headers["location"].endswith("error=sso")


# ---- embedding -------------------------------------------------------------------------------


def _embed_row(**changes) -> OrgEmbedSettings:
    values = {
        "tenant_id": TENANT_ID,
        "allowed_origins": ["https://crm.acme.test"],
        "token_signin": True,
        "verify_url": "https://crm.acme.test/api/me",
        "updated_by": "test",
    }
    values.update(changes)
    return OrgEmbedSettings(**values)


@pytest.mark.asyncio
async def test_embed_sign_in_and_revocation(own_auth, monkeypatch):
    user = await _make_user(own_auth, "ada@acme.test")
    await _make_user(own_auth, "root@acme.test", platform_admin=True)
    await _add(own_auth, _embed_row())
    seen: list[str] = []

    async def vouch(_row, token, _headers, client=None):
        seen.append(token)
        return {"good": "ada@acme.test", "root": "root@acme.test"}.get(token)

    monkeypatch.setattr(embedding, "verify_host_token", vouch)
    async with _client() as client:
        no_csrf = await client.post("/auth/embed/acme/sign-in", json={"token": "good"})
        assert no_csrf.status_code in (400, 403)
        refused = await client.post("/auth/embed/acme/sign-in", json={"token": "bad"}, headers=AUTH)
        assert refused.status_code == 403
        admin = await client.post("/auth/embed/acme/sign-in", json={"token": "root"}, headers=AUTH)
        assert admin.status_code == 403
        no_id_tokens = await client.post(
            "/auth/embed/acme/sign-in", json={"token": "x", "kind": "id_token"}, headers=AUTH
        )
        assert no_id_tokens.status_code == 404
        signed = await client.post("/auth/embed/acme/sign-in", json={"token": "good"}, headers=AUTH)
        assert signed.status_code == 200, signed.text
        assert "set-cookie" not in signed.headers
        body = signed.json()
        assert body["user"]["id"] == str(user.id) and body["org"] == "acme"
        token = body["access_token"]
        assert (await client.get("/admin/workspace", headers=_bearer(token))).status_code == 200

    async with own_auth() as db:
        tenant = await db.get(Tenant, TENANT_ID)
        await end_embedded_sessions(db, tenant)
        await db.commit()
    async with _client() as client:
        assert (await client.get("/admin/workspace", headers=_bearer(token))).status_code == 401
        assert (await client.get("/auth/embed/nobody/config")).status_code == 404


@pytest.mark.asyncio
async def test_verify_host_token_reads_the_answer():
    calls: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if request.headers["authorization"] == "Bearer expired":
            return httpx.Response(401)
        if request.headers["authorization"] == "Bearer broken":
            return httpx.Response(500)
        return httpx.Response(200, json={"user": {"email": "Ada@Acme.test", "id": 7}})

    async def public(_host, _port):
        return ["93.184.216.34"]

    client = embedding.SafeClient(transport=httpx.MockTransport(answer), resolver=public)
    row = _embed_row(user_id_field="user.email", lowercase_user_id=True, verify_method="POST")
    found = await embedding.verify_host_token(row, "good", {"X-Api-Key": "k"}, client)
    assert found == "ada@acme.test"
    assert calls[0].headers["x-api-key"] == "k" and calls[0].headers["host"] == "crm.acme.test"
    assert b'"token"' in calls[0].content
    assert await embedding.verify_host_token(row, "expired", {}, client) is None
    with pytest.raises(embedding.EmbedError):
        await embedding.verify_host_token(row, "broken", {}, client)
    templated = _embed_row(user_id_template="{id}@acme.test", verify_method="GET")
    assert embedding.user_id_from_answer(templated, {"id": 7}) == "7@acme.test"
    assert embedding.user_id_from_answer(templated, {"id": True}) is None

    async def private(_host, _port):
        return ["10.0.0.5"]

    inside = embedding.SafeClient(transport=httpx.MockTransport(answer), resolver=private)
    with pytest.raises(embedding.EmbedError):
        await embedding.verify_host_token(row, "good", {}, inside)


# ---- sign-up with Google / Microsoft ---------------------------------------------------------


@pytest.mark.asyncio
async def test_google_sign_up_for_an_allowed_domain(own_auth, monkeypatch):
    async with own_auth() as db:
        tenant = await db.get(Tenant, TENANT_ID)
        tenant.signup_enabled = True
        tenant.signup_domains = ["acme.test"]
        tenant.signup_role = Role.builder
        await db.commit()
    monkeypatch.setenv("AUTH_GOOGLE_CLIENT_ID", "gid")
    monkeypatch.setenv("AUTH_GOOGLE_CLIENT_SECRET", "gsecret")
    get_settings.cache_clear()
    claims = {"sub": "g-1", "email": "newbie@acme.test", "email_verified": True}

    async def fake_exchange(_config, *, code, redirect_uri, verifier):
        return "id-token"

    async def fake_verify(_config, _id_token, nonce):
        return sso.account_from_claims("google", claims)

    monkeypatch.setattr(sso, "exchange_code", fake_exchange)
    monkeypatch.setattr(sso, "verify_id_token", fake_verify)

    async def round_trip() -> str:
        async with _client() as client:
            start = await client.get("/auth/oidc/start?provider=google&return_to=/en/chat")
            state = parse_qs(urlparse(start.headers["location"]).query)["state"][0]
            done = await client.get(f"/auth/oidc/callback?code=abc&state={state}")
            return done.headers["location"]

    assert await round_trip() == "https://app.example.test/en/chat"
    async with own_auth() as db:
        member = await db.scalar(select(Membership).where(Membership.email == "newbie@acme.test"))
        assert member is not None and member.role == Role.builder
        account = await accounts.find_by_email(db, "newbie@acme.test")
        assert account is not None and account.org_id == "org_demo_acme"

    claims.update(sub="g-2", email="someone@gmail.com")
    assert (await round_trip()).endswith("error=no_account")


# ---- bulk upload -----------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_bulk_upload_reports_each_row(own_auth, monkeypatch):
    await _make_user(own_auth, "ops@acme.test")
    await _outsider(own_auth, "taken@globex.test")
    async with own_auth() as db:
        db.info["tenant_id"] = TENANT_ID
        context = TenantContext(TENANT_ID, "admin", Role.tenant_admin, "org_demo_acme")
        wing = await WingRepository(db, context).create(slug="sales-desk", name="Sales Desk")
        await db.commit()
    mailed: list[str] = []

    async def fake_mail(_settings, email, _url, _kind):
        mailed.append(email)
        return True

    monkeypatch.setattr("app.auth.mail.send_link_email", fake_mail)
    rows = [
        {
            "email": "Ann@Acme.test",
            "display_name": "Ann",
            "department": "Sales",
            "designation": "Lead",
            "role": "admin",
            "wings": ["Sales Desk"],
        },
        {"email": "bob@acme.test", "role": "builder", "send_email": False},
        {"email": "ann@acme.test"},
        {"email": "not-an-email"},
        {"email": "cat@acme.test", "wings": ["No Such Wing"]},
        {"email": "dan@acme.test", "role": "owner"},
        {"email": "taken@globex.test"},
    ]
    async with _client() as client:
        token = (await _login(client)).json()["access_token"]
        result = await client.post("/admin/users/bulk", json={"rows": rows}, headers=_bearer(token))
        assert result.status_code == 200, result.text
        body = result.json()
    assert body["created"] == 2 and body["failed"] == 5
    outcome = {item["row"]: item for item in body["results"]}
    assert outcome[1]["ok"] and outcome[1]["detail"] == "Invitation emailed"
    assert outcome[2]["ok"] and outcome[2]["sign_in_url"] is None
    assert outcome[3]["detail"] == "Repeated"
    assert not outcome[4]["ok"] and not outcome[5]["ok"] and not outcome[6]["ok"]
    assert not outcome[7]["ok"]
    assert mailed == ["ann@acme.test"]
    async with own_auth() as db:
        db.info["tenant_id"] = TENANT_ID
        ann = await db.scalar(select(Membership).where(Membership.email == "ann@acme.test"))
        assert ann.role == Role.tenant_admin and ann.designation == "Lead"
        assert ann.department_id is not None
        context = TenantContext(TENANT_ID, "admin", Role.tenant_admin, "org_demo_acme")
        assert await WingRepository(db, context).assigned_wing_ids(ann.user_id) == [wing.id]
        orphan = await db.scalar(select(AuthUser).where(AuthUser.email == "cat@acme.test"))
        assert orphan is None


@pytest.mark.asyncio
async def test_disabled_account_and_inactive_org(own_auth, fake_idp):
    user = await _make_user(own_auth, "ada@acme.test")
    await _add(own_auth, _oidc_row())
    async with own_auth() as db:
        account = await db.get(AuthUser, user.id)
        account.is_active = False
        await db.commit()
    async with _client() as client:
        assert (await _oidc_round_trip(client, fake_idp)).headers["location"].endswith("error=sso")
    async with own_auth() as db:
        (await db.get(Tenant, TENANT_ID)).is_active = False
        await db.commit()
    async with _client() as client:
        assert (await client.get("/auth/org/acme/oidc/start")).status_code == 404
        assert (await client.get("/auth/sso/options?org=acme")).json()["oidc"] is False


@pytest.mark.asyncio
async def test_changing_the_idp_forgets_old_links_and_home_org_stays_on(own_auth):
    admin = await _make_user(own_auth, "root@acme.test", platform_admin=True)
    member = await _make_user(own_auth, "ada@acme.test")
    globex = uuid.UUID("22222222-2222-2222-2222-222222222222")
    await _add(
        own_auth,
        Tenant(id=globex, auth_org_id="org_demo_globex", slug="globex", name="Globex", branding={}),
    )
    async with own_auth() as db:
        await accounts.link_identity(db, member, f"oidc:{TENANT_ID}", "idp-ada", None)
        await accounts.link_identity(db, member, f"saml:{TENANT_ID}", "ada@acme.test", None)
        await db.commit()
    oidc_body = {"issuer": "https://login.acme.test", "client_id": "atlas", "scopes": "openid"}
    saml_body = {
        "idp_entity_id": IDP,
        "idp_sso_url": "https://idp.example.test/sso",
        "idp_cert_pem": CERT,
    }
    base = f"/admin/platform/organizations/{TENANT_ID}"
    async with _client() as client:
        token = (await _login(client, "root@acme.test")).json()["access_token"]
        headers = _bearer(token)
        assert (
            await client.put(f"{base}/oidc", json=oidc_body, headers=headers)
        ).status_code == 200
        assert (
            await client.put(f"{base}/saml", json=saml_body, headers=headers)
        ).status_code == 200

        async def links() -> set[str]:
            async with own_auth() as db:
                rows = await db.scalars(
                    select(AuthExternalIdentity.provider).where(
                        AuthExternalIdentity.user_id == member.id
                    )
                )
                return set(rows)

        # Saving the IdP for the first time starts with no links (a removed IdP's are gone).
        assert await links() == set()
        async with own_auth() as db:
            await accounts.link_identity(db, member, f"oidc:{TENANT_ID}", "idp-ada", None)
            await accounts.link_identity(db, member, f"saml:{TENANT_ID}", "ada@acme.test", None)
            await db.commit()
        # Same IdP again: kept. Another IdP: its old subjects mean nothing.
        await client.put(f"{base}/oidc", json=oidc_body, headers=headers)
        assert await links() == {f"oidc:{TENANT_ID}", f"saml:{TENANT_ID}"}
        moved = {**oidc_body, "issuer": "https://login.other.test"}
        assert (await client.put(f"{base}/oidc", json=moved, headers=headers)).status_code == 200
        assert await links() == {f"saml:{TENANT_ID}"}
        assert (await client.delete(f"{base}/saml", headers=headers)).status_code == 204
        assert await links() == set()

        # With another org selected, the admin still can't switch off their own.
        selected = {**headers, "X-Platform-Tenant-ID": str(globex)}
        off = await client.patch(base, json={"is_active": False}, headers=selected)
        assert off.status_code == 409, off.text
    assert admin.org_id == "org_demo_acme"


@pytest.mark.asyncio
async def test_embed_id_token_needs_oidc_on_and_a_fresh_token(own_auth, fake_idp):
    del fake_idp  # serves the signing keys
    user = await _make_user(own_auth, "ada@acme.test")
    await _add(own_auth, _embed_row(token_signin=False, id_token_signin=True))
    await _add(own_auth, _oidc_row(enabled=False))

    async def sign_in(token: str):
        async with _client() as client:
            return await client.post(
                "/auth/embed/acme/sign-in", json={"token": token, "kind": "id_token"}, headers=AUTH
            )

    fresh = _id_token("", nonce=DROP)
    # OIDC turned off for the organization: ID tokens no longer sign anyone in.
    assert (await sign_in(fresh)).status_code == 404
    async with own_auth() as db:
        row = await db.scalar(select(OrgOidcSettings))
        row.enabled = True
        await db.commit()
    signed = await sign_in(fresh)
    assert signed.status_code == 200, signed.text
    assert signed.json()["user"]["id"] == str(user.id)
    # Still valid, but issued long ago (say, copied from the host's logs): refused.
    old = _id_token("", nonce=DROP, iat=int(time.time()) - 3600, exp=int(time.time()) + 600)
    assert (await sign_in(old)).status_code == 403
