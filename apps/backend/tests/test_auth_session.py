"""Browser sign-in: Atlas is its own identity provider."""

# ruff: noqa: S106

from __future__ import annotations

import asyncio
import uuid
from urllib.parse import parse_qs, urlparse

import jwt
import pytest
from httpx import ASGITransport, AsyncClient

from app.auth import accounts, session_api, sso, tokens
from app.core.settings import get_settings
from app.db.models import Membership, Role, Tenant
from app.main import app

AUTH = {"x-atlas-auth": "1"}
TENANT_ID = uuid.UUID("11111111-1111-1111-1111-111111111111")
PASSWORD = "correct-horse-1"  # noqa: S105


async def _make_user(factory, email="ops@acme.test", *, role=Role.tenant_admin, **kwargs):
    async with factory() as db:
        user = await accounts.create_user(
            db,
            email=email,
            display_name="Acme Ops",
            password=kwargs.pop("password", PASSWORD),
            org_id="org_demo_acme",
            **kwargs,
        )
        db.add(
            Membership(
                tenant_id=TENANT_ID,
                user_id=str(user.id),
                display_name="Acme Ops",
                email=user.email,
                role=role,
                is_active=True,
            )
        )
        await db.commit()
        return user


def _client() -> AsyncClient:
    return AsyncClient(transport=ASGITransport(app=app), base_url="https://api.example.test")


async def _login(client: AsyncClient, email="ops@acme.test", password=PASSWORD):
    return await client.post(
        "/auth/login", json={"username": email, "password": password}, headers=AUTH
    )


def _bearer(token: str) -> dict[str, str]:
    return {"authorization": f"Bearer {token}"}


@pytest.mark.asyncio
async def test_password_login_refresh_and_logout(own_auth):
    user = await _make_user(own_auth)
    async with _client() as client:
        no_header = await client.post("/auth/login", json={"username": "x", "password": "y"})
        assert no_header.status_code == 403
        signed_in = await _login(client, "OPS@acme.test")
        assert signed_in.status_code == 200, signed_in.text
        body = signed_in.json()
        assert body["user"] == {
            "id": str(user.id),
            "email": "ops@acme.test",
            "name": "Acme Ops",
            "org_id": "org_demo_acme",
            "org_role": "org:admin",
            "platform_admin": False,
        }
        assert "refresh_token" not in body
        cookie = signed_in.headers["set-cookie"]
        assert "atlas_rt=" in cookie and "HttpOnly" in cookie and "Path=/auth" in cookie
        access = body["access_token"]
        claims = jwt.decode(access, options={"verify_signature": False})
        assert claims["iss"] == "https://api.example.test"
        assert claims["aud"] == "atlas" and claims["sub"] == str(user.id) and claims["sid"]

        workspace = await client.get("/admin/workspace", headers=_bearer(access))
        assert workspace.status_code == 200, workspace.text

        refreshed = await client.post("/auth/refresh", headers=AUTH)
        assert refreshed.status_code == 200
        assert refreshed.json()["access_token"] != access

        out = await client.post("/auth/logout", headers=AUTH)
        assert out.status_code == 204
        # Sign-out ends the session on the server: the old access token stops working.
        after = await client.get("/admin/workspace", headers=_bearer(access))
        assert after.status_code == 401
        assert (await client.post("/auth/refresh", headers=AUTH)).status_code == 401


@pytest.mark.asyncio
async def test_failures_look_the_same_and_lock_the_account(own_auth):
    await _make_user(own_auth)
    async with _client() as client:
        unknown = await _login(client, "nobody@acme.test")
        wrong = await _login(client, password="nope-nope-1")
        assert unknown.status_code == wrong.status_code == 401
        assert unknown.json() == wrong.json() == {"detail": "Invalid username or password"}
        for _ in range(get_settings().auth_max_failed_logins - 1):
            await _login(client, password="nope-nope-1")
        locked = await _login(client)  # right password, but locked out
        assert locked.status_code == 401
        assert locked.json() == wrong.json()


@pytest.mark.asyncio
async def test_disabled_account_cannot_sign_in(own_auth):
    user = await _make_user(own_auth)
    async with _client() as client:
        access = (await _login(client)).json()["access_token"]
        async with own_auth() as db:
            row = await accounts.get_user(db, user.id)
            row.is_active = False
            await db.commit()
        assert (await client.get("/admin/workspace", headers=_bearer(access))).status_code == 401
        assert (await _login(client)).status_code == 401


@pytest.mark.asyncio
async def test_nobody_signs_in_to_an_inactive_organization(own_auth):
    await _make_user(own_auth)
    async with _client() as client:
        access = (await _login(client)).json()["access_token"]

        async def set_active(value: bool) -> None:
            async with own_auth() as db:
                tenant = await db.get(Tenant, TENANT_ID)
                tenant.is_active = value
                await db.commit()

        await set_active(False)
        try:
            # Refused like a wrong password, so it reveals nothing about the account.
            refused = await _login(client)
            assert refused.status_code == 401
            assert refused.json() == {"detail": "Invalid username or password"}
            # A session already open says why it no longer works.
            open_session = await client.get("/admin/workspace", headers=_bearer(access))
            assert open_session.status_code == 403
            assert open_session.json() == {"detail": "This organization is inactive"}
        finally:
            await set_active(True)
        assert (await _login(client)).status_code == 200


@pytest.mark.asyncio
async def test_reused_refresh_token_ends_the_session(own_auth, monkeypatch):
    await _make_user(own_auth)
    monkeypatch.setattr(accounts, "REFRESH_REUSE_GRACE_SECONDS", 0)
    async with _client() as client:
        first = await _login(client)
        stolen = first.cookies["atlas_rt"]
        assert (await client.post("/auth/refresh", headers=AUTH)).status_code == 200
        current = client.cookies["atlas_rt"]
        assert current != stolen
        await asyncio.sleep(0.01)
        client.cookies.set("atlas_rt", stolen, domain="api.example.test", path="/auth")
        replay = await client.post("/auth/refresh", headers=AUTH)
        assert replay.status_code == 401
        # The whole session is gone, including the legitimate holder's newer token.
        client.cookies.set("atlas_rt", current, domain="api.example.test", path="/auth")
        assert (await client.post("/auth/refresh", headers=AUTH)).status_code == 401
        access = first.json()["access_token"]
        assert (await client.get("/admin/workspace", headers=_bearer(access))).status_code == 401


@pytest.mark.asyncio
async def test_refresh_reuse_inside_grace_window_is_allowed(own_auth):
    """Two tabs refreshing at once must not sign the user out."""
    await _make_user(own_auth)
    async with _client() as client:
        token = (await _login(client)).cookies["atlas_rt"]
        assert (await client.post("/auth/refresh", headers=AUTH)).status_code == 200
        client.cookies.set("atlas_rt", token, domain="api.example.test", path="/auth")
        assert (await client.post("/auth/refresh", headers=AUTH)).status_code == 200


@pytest.mark.asyncio
async def test_forgot_and_reset_password(own_auth, monkeypatch):
    await _make_user(own_auth)
    sent: list[tuple[str, str, str]] = []

    async def fake_send(_settings, to, url, kind):
        sent.append((to, url, kind))
        return True

    monkeypatch.setattr("app.auth.mail.send_link_email", fake_send)
    async with _client() as client:
        old_access = (await _login(client)).json()["access_token"]
        missing = await client.post(
            "/auth/password/forgot", json={"email": "nobody@acme.test"}, headers=AUTH
        )
        found = await client.post(
            "/auth/password/forgot", json={"email": "ops@acme.test"}, headers=AUTH
        )
        assert missing.status_code == found.status_code == 202
        assert missing.json() == found.json()
        assert len(sent) == 1
        to, url, kind = sent[0]
        assert to == "ops@acme.test" and kind == "reset"
        assert url.startswith("https://app.example.test/reset-password?reset=1#token=")
        token = url.split("#token=", 1)[1]

        check = await client.post("/auth/password/check", json={"token": token}, headers=AUTH)
        assert check.json() == {
            "valid": True, "purpose": "reset_password", "email": "ops@acme.test"
        }
        bad = await client.post("/auth/password/check", json={"token": "x" * 43}, headers=AUTH)
        assert bad.json() == {"valid": False}

        mismatch = await client.post(
            "/auth/password/reset",
            json={"token": token, "password": "brand-new-pass", "password_confirm": "other-pass-1"},
            headers=AUTH,
        )
        assert mismatch.status_code == 400
        done = await client.post(
            "/auth/password/reset",
            json={
                "token": token, "password": "brand-new-pass", "password_confirm": "brand-new-pass"
            },
            headers=AUTH,
        )
        assert done.status_code == 200, done.text
        again = await client.post(
            "/auth/password/reset",
            json={"token": token, "password": "another-pass-1"},
            headers=AUTH,
        )
        assert again.status_code == 410
        # Every earlier session ends with the password change.
        stale = await client.get("/admin/workspace", headers=_bearer(old_access))
        assert stale.status_code == 401
        assert (await _login(client)).status_code == 401
        assert (await _login(client, password="brand-new-pass")).status_code == 200


@pytest.mark.asyncio
async def test_sessions_list_and_sign_out_elsewhere(own_auth):
    await _make_user(own_auth)
    async with _client() as laptop, _client() as phone:
        mine = (await _login(laptop)).json()["access_token"]
        theirs = (await _login(phone)).json()["access_token"]
        listed = await laptop.get("/auth/sessions", headers=_bearer(mine))
        assert listed.status_code == 200
        rows = listed.json()
        assert len(rows) == 2 and sum(row["current"] for row in rows) == 1

        other = await _make_user(own_auth, "other@acme.test", role=Role.end_user)
        async with _client() as stranger:
            stranger_token = (await _login(stranger, other.email)).json()["access_token"]
            foreign = next(row["id"] for row in rows if row["current"])
            denied = await stranger.delete(
                f"/auth/sessions/{foreign}", headers={**AUTH, **_bearer(stranger_token)}
            )
            assert denied.status_code == 404

        revoked = await laptop.post(
            "/auth/sessions/revoke-others", headers={**AUTH, **_bearer(mine)}
        )
        assert revoked.status_code == 204
        assert (await phone.get("/admin/workspace", headers=_bearer(theirs))).status_code == 401
        assert (await laptop.get("/admin/workspace", headers=_bearer(mine))).status_code == 200


@pytest.mark.asyncio
async def test_tokens_from_elsewhere_are_refused(own_auth):
    user = await _make_user(own_auth)
    async with _client() as client:
        access = (await _login(client)).json()["access_token"]
        header = jwt.get_unverified_header(access)
        claims = jwt.decode(access, options={"verify_signature": False})
        forged = jwt.encode({**claims, "platform_admin": True}, "secret", algorithm="HS256",
                            headers={"kid": header["kid"]})
        assert (await client.get("/admin/workspace", headers=_bearer(forged))).status_code == 401
        other_aud, _ = await tokens.mint_access_token(
            user_id=str(user.id), session_id=claims["sid"], email=user.email, name="",
            org_id="org_demo_acme", org_role="org:admin", platform_admin=False,
        )
        assert (await client.get("/admin/workspace", headers=_bearer(other_aud))).status_code == 200
        unknown_session, _ = await tokens.mint_access_token(
            user_id=str(user.id), session_id=str(uuid.uuid4()), email=user.email, name="",
            org_id="org_demo_acme", org_role="org:admin", platform_admin=False,
        )
        orphan = await client.get("/admin/workspace", headers=_bearer(unknown_session))
        assert orphan.status_code == 401


@pytest.mark.asyncio
async def test_jwks_and_key_rotation(own_auth):
    await _make_user(own_auth)
    async with _client() as client:
        before = (await _login(client)).json()["access_token"]
        old_kid = jwt.get_unverified_header(before)["kid"]
        new_kid = await tokens.rotate_signing_key()
        assert new_kid != old_kid
        keys = (await client.get("/auth/jwks.json")).json()["keys"]
        assert {key["kid"] for key in keys} == {old_kid, new_kid}
        assert all("d" not in key for key in keys)  # public halves only
        # Tokens signed with the retired key keep working until they expire.
        assert (await client.get("/admin/workspace", headers=_bearer(before))).status_code == 200
        after = (await client.post("/auth/refresh", headers=AUTH)).json()["access_token"]
        assert jwt.get_unverified_header(after)["kid"] == new_kid


@pytest.mark.asyncio
async def test_config_lists_only_configured_providers(own_auth, monkeypatch):
    async with _client() as client:
        assert (await client.get("/auth/config")).json()["providers"] == []
        monkeypatch.setenv("AUTH_GOOGLE_CLIENT_ID", "gid")
        monkeypatch.setenv("AUTH_GOOGLE_CLIENT_SECRET", "gsecret")
        get_settings.cache_clear()
        assert (await client.get("/auth/config")).json()["providers"] == ["google"]


@pytest.mark.asyncio
async def test_google_sign_in_links_by_verified_email(own_auth, monkeypatch):
    user = await _make_user(own_auth)
    monkeypatch.setenv("AUTH_GOOGLE_CLIENT_ID", "gid")
    monkeypatch.setenv("AUTH_GOOGLE_CLIENT_SECRET", "gsecret")
    get_settings.cache_clear()
    seen: dict[str, str] = {}

    async def fake_exchange(_config, *, code, redirect_uri, verifier):
        seen.update(code=code, redirect_uri=redirect_uri, verifier=verifier)
        return "id-token"

    claims = {"sub": "google-123", "email": "ops@acme.test", "email_verified": True}

    async def fake_verify(_config, _id_token, nonce):
        seen["nonce"] = nonce
        return sso.account_from_claims("google", claims)

    monkeypatch.setattr(sso, "exchange_code", fake_exchange)
    monkeypatch.setattr(sso, "verify_id_token", fake_verify)

    async def round_trip(client: AsyncClient):
        start = await client.get("/auth/oidc/start?provider=google&return_to=/en/admin")
        assert start.status_code == 302
        target = urlparse(start.headers["location"])
        query = parse_qs(target.query)
        assert target.netloc == "accounts.google.com"
        assert query["code_challenge_method"] == ["S256"] and query["nonce"]
        return await client.get(
            f"/auth/oidc/callback?code=abc&state={query['state'][0]}"
        )

    async with _client() as client:
        bad_state = await client.get("/auth/oidc/callback?code=abc&state=forged")
        assert bad_state.headers["location"].endswith("error=oauth")
        done = await round_trip(client)
        assert done.status_code == 302
        assert done.headers["location"] == "https://app.example.test/en/admin"
        assert "atlas_rt=" in done.headers["set-cookie"]
        assert seen["redirect_uri"] == "https://api.example.test/auth/oidc/callback"
        me = (await client.post("/auth/refresh", headers=AUTH)).json()["user"]
        assert me["id"] == str(user.id)

    # Once linked, the Google account signs in even if its email changes.
    claims.update(email="renamed@gmail.com", email_verified=False)
    async with _client() as client:
        assert (await round_trip(client)).headers["location"] == "https://app.example.test/en/admin"

    # An unverified email never matches an Atlas account.
    claims.update(sub="google-999", email="ops@acme.test", email_verified=False)
    async with _client() as client:
        assert (await round_trip(client)).headers["location"].endswith("error=no_account")


def test_sso_email_trust_rules():
    google = sso.account_from_claims(
        "google", {"sub": "1", "email": "A@x.test", "email_verified": True}
    )
    assert google.email == "a@x.test" and google.email_trusted
    assert not sso.account_from_claims("google", {"sub": "1", "email": "a@x.test"}).email_trusted

    tid = "aaaaaaaa-0000-0000-0000-000000000001"
    work = sso.account_from_claims(
        "microsoft",
        {"tid": tid, "oid": "o1", "email": "a@corp.test", "preferred_username": "a@corp.test"},
    )
    assert work.subject == f"{tid}:o1" and work.email_trusted
    edited = sso.account_from_claims(
        "microsoft",
        {"tid": tid, "oid": "o1", "email": "ceo@corp.test", "preferred_username": "a@corp.test"},
    )
    assert not edited.email_trusted  # an admin-editable mail attribute is not proof
    assert sso.account_from_claims(
        "microsoft", {"tid": tid, "oid": "o1", "email": "ceo@corp.test", "xms_edov": True}
    ).email_trusted
    upn_only = sso.account_from_claims(
        "microsoft", {"tid": tid, "oid": "o1", "preferred_username": "b@corp.test"}
    )
    assert upn_only.email == "b@corp.test" and upn_only.email_trusted
    guest = sso.account_from_claims(
        "microsoft", {"tid": tid, "oid": "o1", "preferred_username": "b_x.test#EXT#@corp.test"}
    )
    assert guest.email is None and not guest.email_trusted
    personal = sso.account_from_claims(
        "microsoft",
        {"tid": sso.MSA_CONSUMER_TENANT, "oid": "o2", "email": "me@outlook.test",
         "preferred_username": "me@outlook.test"},
    )
    assert not personal.email_trusted


def test_return_paths_stay_inside_the_app():
    assert session_api.safe_return_path("/en/admin?x=1") == "/en/admin?x=1"
    for hostile in ("https://evil.test", "//evil.test", "/\\evil.test", "", None, "en"):
        assert session_api.safe_return_path(hostile) == "/"


@pytest.mark.asyncio
async def test_unreadable_membership_stops_the_request(own_auth, monkeypatch):
    """A demoted or turned-off member must not get the token's role back when the
    membership can't be read: the request stops instead."""
    await _make_user(own_auth)
    async with _client() as client:
        access = (await _login(client)).json()["access_token"]
        assert (await client.get("/admin/workspace", headers=_bearer(access))).status_code == 200

        async def broken(*_args, **_kwargs):
            raise RuntimeError("database went away")

        monkeypatch.setattr(
            "app.db.repositories.MembershipRepository.get_by_user_id", broken
        )
        response = await client.get("/admin/workspace", headers=_bearer(access))
    assert response.status_code == 503


@pytest.mark.asyncio
async def test_grace_window_reuse_does_not_leave_a_second_chain(own_auth, monkeypatch):
    """A copy of a refresh token replayed while the owner refreshed gets a sibling token;
    the owner's next refresh uses it up, and its later use ends the session."""
    await _make_user(own_auth)
    async with _client() as client:
        first = await _login(client)
        token = first.cookies["atlas_rt"]
        assert (await client.post("/auth/refresh", headers=AUTH)).status_code == 200
        owners = client.cookies["atlas_rt"]
        client.cookies.set("atlas_rt", token, domain="api.example.test", path="/auth")
        assert (await client.post("/auth/refresh", headers=AUTH)).status_code == 200
        copy = client.cookies["atlas_rt"]
        assert copy != owners
        # The owner refreshes on.
        client.cookies.set("atlas_rt", owners, domain="api.example.test", path="/auth")
        assert (await client.post("/auth/refresh", headers=AUTH)).status_code == 200
        latest = client.cookies["atlas_rt"]
        # Later, the copy's chain is tried: it was used up, so this is reuse.
        monkeypatch.setattr(accounts, "REFRESH_REUSE_GRACE_SECONDS", 0)
        await asyncio.sleep(0.01)
        client.cookies.set("atlas_rt", copy, domain="api.example.test", path="/auth")
        assert (await client.post("/auth/refresh", headers=AUTH)).status_code == 401
        client.cookies.set("atlas_rt", latest, domain="api.example.test", path="/auth")
        assert (await client.post("/auth/refresh", headers=AUTH)).status_code == 401


@pytest.mark.asyncio
async def test_a_stranger_cannot_lock_someone_out(own_auth, monkeypatch):
    """Wrong passwords lock the account for the address they came from, not for its owner;
    many addresses together still lock it for everyone."""
    from app.core.rate_limit import limiter

    async def unlimited(*_args, **_kwargs):
        return None

    # Per-request limits are a separate guard; this is about the lockout alone.
    monkeypatch.setattr(limiter, "async_hit", unlimited)
    await _make_user(own_auth)
    tries = get_settings().auth_max_failed_logins

    def at(ip: str) -> AsyncClient:
        return AsyncClient(
            transport=ASGITransport(app=app, client=(ip, 1234)),
            base_url="https://api.example.test",
        )

    async with at("6.6.6.6") as stranger:
        for _ in range(tries):
            assert (await _login(stranger, password="nope-nope-1")).status_code == 401
        assert (await _login(stranger)).status_code == 401  # locked for this address
    async with at("10.0.0.1") as owner:
        assert (await _login(owner)).status_code == 200
    # Guessing spread over many addresses still locks the account for everyone.
    for n in range(tries * accounts.ACCOUNT_LOCK_FACTOR):
        async with at(f"7.7.{n // 200}.{n % 200}") as guesser:
            await _login(guesser, password="nope-nope-1")
    async with at("10.0.0.2") as owner:
        assert (await _login(owner)).status_code == 401


@pytest.mark.asyncio
async def test_forgot_password_does_the_same_work_for_any_email(own_auth, monkeypatch):
    """Whether the account exists is decided only after the response, so the
    response can't differ in timing between a real and a made-up address."""
    await _make_user(own_auth)
    looked_up: list[str] = []
    real_find = accounts.find_by_email

    async def find(db, email):
        looked_up.append(email)
        return await real_find(db, email)

    monkeypatch.setattr(accounts, "find_by_email", find)
    scheduled: list[str] = []
    real_send = session_api._send_reset

    async def send(settings, email):
        scheduled.append(email)
        assert looked_up == [], "the account was looked up before the response"
        await real_send(settings, email)

    monkeypatch.setattr(session_api, "_send_reset", send)
    sent: list[str] = []

    async def fake_mail(_settings, to, _url, _kind):
        sent.append(to)
        return True

    monkeypatch.setattr("app.auth.mail.send_link_email", fake_mail)
    async with _client() as client:
        for email in ("ops@acme.test", "nobody@acme.test"):
            looked_up.clear()
            response = await client.post(
                "/auth/password/forgot", json={"email": email}, headers=AUTH
            )
            assert response.status_code == 202
    assert scheduled == ["ops@acme.test", "nobody@acme.test"]
    assert sent == ["ops@acme.test"]


@pytest.mark.asyncio
async def test_two_refreshes_at_once_both_keep_the_session(own_auth):
    """Two requests trading in the same refresh token at the same moment (two tabs, or a
    page that moved on mid-refresh): the one that loses the race is a reuse inside the
    grace window and gets a sibling token, not a sign-out."""
    from sqlalchemy import update as sql_update

    from app.db.models import AuthRefreshToken

    user = await _make_user(own_auth)
    async with own_auth() as db:
        issued = await accounts.start_session(
            db, user, method="password", user_agent=None, ip=None, settings=get_settings()
        )
        await db.commit()
    token = issued.refresh_token

    async with own_auth() as db:
        real_execute = db.execute
        raced = False

        async def execute(statement, *args, **kwargs):
            nonlocal raced
            if not raced and getattr(statement, "is_update", False):
                raced = True
                # The other request claims the token between our read and our claim.
                await real_execute(
                    sql_update(AuthRefreshToken)
                    .where(AuthRefreshToken.token_hash == accounts.token_hash(token))
                    .values(used_at=accounts.now())
                    .execution_options(synchronize_session=False)
                )
            return await real_execute(statement, *args, **kwargs)

        db.execute = execute  # type: ignore[method-assign]
        rotated = await accounts.rotate_refresh(db, token, get_settings())
        await db.commit()
    assert raced
    assert rotated.refresh_token != token
    async with own_auth() as db:
        session = await accounts.session_for_refresh(db, rotated.refresh_token)
        assert session is not None and session.revoked_at is None
