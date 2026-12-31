"""Integrations: the OAuth connect flow, encrypted connections, refresh, revocation and tools.

Every provider call goes to an httpx.MockTransport: nothing here reaches Google,
Microsoft or LinkedIn.
"""

from __future__ import annotations

import base64
import json
import uuid
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)

from app.core.after_commit import drain
from app.core.settings import get_settings
from app.db.models import (
    IntegrationConnection,
    IntegrationOAuthFlow,
    Membership,
    Role,
    ToolDefinition,
)
from app.integrations import service
from app.integrations import tools as integration_tools
from app.integrations.catalog import get_spec
from app.integrations.service import (
    IntegrationError,
    NotConnected,
    PersonAccess,
    clean_origins,
    clean_scopes,
    safe_return_to,
)
from app.main import app


@pytest.fixture
def provider(monkeypatch):
    """A fake Google/Microsoft/LinkedIn; records every request it gets."""
    monkeypatch.setenv("AUTH_GOOGLE_CLIENT_ID", "google-client")
    monkeypatch.setenv("AUTH_GOOGLE_CLIENT_SECRET", "google-secret")
    get_settings.cache_clear()
    calls: list[httpx.Request] = []
    state = {"refresh": "ok", "issued": 0, "gmail": 200}

    def handle(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        url = str(request.url)
        if url == "https://oauth2.googleapis.com/token":
            form = parse_qs(request.content.decode())
            if form["grant_type"] == ["refresh_token"] and state["refresh"] == "refuse":
                return httpx.Response(400, json={"error": "invalid_grant"})
            state["issued"] += 1
            body = {
                "access_token": f"access-{state['issued']}",
                "expires_in": 3600,
                "scope": "openid https://www.googleapis.com/auth/userinfo.email "
                "https://www.googleapis.com/auth/gmail.readonly "
                "https://www.googleapis.com/auth/gmail.send",
            }
            if form["grant_type"] == ["authorization_code"]:
                body["refresh_token"] = "refresh-1"  # noqa: S105
            return httpx.Response(200, json=body)
        if url == "https://openidconnect.googleapis.com/v1/userinfo":
            return httpx.Response(200, json={"sub": "g-123", "email": "mira@gmail.test"})
        if url == "https://oauth2.googleapis.com/revoke":
            return httpx.Response(200)
        if url.startswith("https://gmail.googleapis.com/"):
            if state["gmail"] != 200:
                return httpx.Response(state["gmail"], json={})
            if url.endswith("/messages/send"):
                return httpx.Response(200, json={"id": "sent-1", "threadId": "t-1"})
            return httpx.Response(200, json={"messages": []})
        return httpx.Response(404)

    monkeypatch.setattr(service, "_transport", httpx.MockTransport(handle))
    yield {"calls": calls, "state": state}
    get_settings.cache_clear()


async def _people(factory, tenant_id):
    async with factory() as session:
        session.info["tenant_id"] = tenant_id
        session.add_all(
            [
                Membership(
                    id=uuid.uuid4(),
                    tenant_id=tenant_id,
                    user_id=user_id,
                    display_name=name,
                    email=f"{user_id}@acme.test",
                    role=role,
                    is_active=True,
                )
                for user_id, name, role in (
                    ("admin-1", "Ada Admin", Role.tenant_admin),
                    ("mira", "Mira Member", Role.end_user),
                    ("otto", "Otto Other", Role.end_user),
                )
            ]
        )
        await session.commit()


def test_origins_scopes_and_return_targets_are_checked():
    assert clean_origins(["https://App.Example.com/", "http://localhost:5173", ""]) == [
        "https://app.example.com",
        "http://localhost:5173",
    ]
    for bad in ("http://evil.test", "https://a.test/path", "javascript:alert(1)", "https://u@a.test"):
        with pytest.raises(IntegrationError):
            clean_origins([bad])
    gmail = get_spec("gmail")
    assert gmail is not None
    assert clean_scopes(gmail, None)[:2] == ["openid", "email"]
    with pytest.raises(IntegrationError, match="doesn't offer"):
        clean_scopes(gmail, ["https://mail.google.com/"])
    settings = get_settings()
    allowed = ["https://portal.acme.test"]
    path = "/t/acme/settings?tab=apps"
    assert safe_return_to(path, allowed, settings) == path
    assert safe_return_to("https://portal.acme.test/done#x", allowed, settings) == (
        "https://portal.acme.test/done"
    )
    for ignored in ("https://evil.test/", "//evil.test/", "/\\evil", "javascript:alert(1)"):
        assert safe_return_to(ignored, allowed, settings) == ""


@pytest.mark.asyncio
async def test_connect_flow_end_to_end(http_db, provider):  # noqa: F811
    tid, factory = http_db["tenant_id"], http_db["factory"]
    await _people(factory, tid)
    admin = _headers(tid)
    mira = _headers(tid, "mira", Role.end_user)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # Off by default: people can't start a flow.
        assert (await client.get("/api/me/integrations", headers=mira)).json()["items"] == []
        refused = await client.post("/api/me/integrations/gmail/connect", json={}, headers=mira)
        assert refused.status_code == 409
        # Only admins manage the catalogue.
        as_member = await client.put(
            "/admin/integrations/gmail", json={"enabled": True}, headers=mira
        )
        assert as_member.status_code == 403
        on = await client.put("/admin/integrations/gmail", json={"enabled": True}, headers=admin)
        assert on.status_code == 200, on.text
        gmail = next(item for item in on.json()["items"] if item["key"] == "gmail")
        assert gmail["enabled"] and gmail["shared_app"]
        assert on.json()["callback_url"].endswith("/api/integrations/callback")

        started = await client.post(
            "/api/me/integrations/gmail/connect",
            json={"return_to": "https://evil.test/steal"},
            headers=mira,
        )
        assert started.status_code == 200, started.text
        cookie = started.headers["set-cookie"]
        assert "atlas_int" in cookie and "HttpOnly" in cookie and "Path=/api/integrations" in cookie
        start_url = urlsplit(started.json()["url"])
        assert start_url.path == "/api/integrations/start"
        # Sent to someone else, the start link does nothing: it opens only in
        # the browser that asked for it, so nobody can get another person to
        # link their mailbox to the sender's account.
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as victim:
            forwarded = await victim.get(f"{start_url.path}?{start_url.query}")
            assert forwarded.status_code == 302
            assert "integration_error=browser" in forwarded.headers["location"]
            assert "accounts.google.com" not in forwarded.headers["location"]
        go = await client.get(f"{start_url.path}?{start_url.query}")
        assert go.status_code == 302
        authorize = urlsplit(go.headers["location"])
        assert authorize.netloc == "accounts.google.com"
        query = parse_qs(authorize.query)
        assert query["client_id"] == ["google-client"]
        assert query["code_challenge_method"] == ["S256"]
        assert "openid" in query["scope"][0] and "gmail.send" in query["scope"][0]
        # The start link works once.
        again = await client.get(f"{start_url.path}?{start_url.query}")
        assert "integration_error=expired" in again.headers["location"]

        # Another browser (no cookie) can't finish this flow, and that uses it up.
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as other:
            stolen = await other.get(
                "/api/integrations/callback", params={"state": query["state"][0], "code": "c"}
            )
            assert "integration_error=browser" in stolen.headers["location"]

        # A fresh flow, finished in the right browser.
        started = await client.post("/api/me/integrations/gmail/connect", json={}, headers=mira)
        start_url = urlsplit(started.json()["url"])
        go = await client.get(f"{start_url.path}?{start_url.query}")
        state = parse_qs(urlsplit(go.headers["location"]).query)["state"][0]
        finish = {"state": state, "code": "abc"}
        done = await client.get("/api/integrations/callback", params=finish)
        assert done.status_code == 302
        landing = urlsplit(done.headers["location"])
        # The evil return target was ignored; the default is the workspace settings page.
        assert landing.netloc == urlsplit(get_settings().app_public_url).netloc
        assert landing.path == "/t/acme/settings"
        assert parse_qs(landing.query) == {
            "integration": ["gmail"],
            "integration_status": ["connected"],
        }
        exchange = next(c for c in provider["calls"] if c.url.path == "/token")
        form = parse_qs(exchange.content.decode())
        assert form["code"] == ["abc"] and form["code_verifier"][0]
        replay = await client.get("/api/integrations/callback", params=finish)
        assert "integration_error=expired" in replay.headers["location"]

        mine = (await client.get("/api/me/integrations", headers=mira)).json()["items"]
        assert [item["key"] for item in mine] == ["gmail"]
        connection = mine[0]["connections"][0]
        assert connection["account_label"] == "mira@gmail.test"
        assert connection["status"] == "active"
        assert "access_token" not in json.dumps(mine)

        listed = (await client.get("/admin/integrations/connections", headers=admin)).json()
        assert listed["total"] == 1
        row = listed["items"][0]
        assert row["user_name"] == "Mira Member" and row["account_label"] == "mira@gmail.test"
        assert "access-1" not in json.dumps(listed) and "refresh-1" not in json.dumps(listed)

        # Someone else's connection is "not found"; its owner can disconnect it.
        otto = _headers(tid, "otto", Role.end_user)
        path = f"/api/me/integrations/connections/{connection['id']}"
        assert (await client.delete(path, headers=otto)).status_code == 404
        assert (await client.delete(path, headers=mira)).status_code == 204
        await drain()
    revoked = [c for c in provider["calls"] if c.url.path == "/revoke"]
    assert len(revoked) == 1 and parse_qs(revoked[0].content.decode())["token"] == ["refresh-1"]

    async with factory() as session:
        session.info["tenant_id"] = tid
        assert (await session.scalars(select(IntegrationConnection))).all() == []
        assert (await session.scalars(select(IntegrationOAuthFlow))).all() == []
        tool = await session.scalar(
            select(ToolDefinition).where(ToolDefinition.slug == "integration-gmail")
        )
        assert tool is not None and tool.kind == "integration" and tool.active


async def _connect(factory, tid, user_id="mira", *, expires_in=3600, refresh="refresh-1"):
    async with factory() as session:
        session.info["tenant_id"] = tid
        repo = service.IntegrationRepository(session, tid)
        spec = get_spec("gmail")
        assert spec is not None
        await repo.set_enabled(spec, True, "admin-1")
        row = IntegrationConnection(
            id=uuid.uuid4(),
            tenant_id=tid,
            user_id=user_id,
            integration_key="gmail",
            instance_id="",
            account_id="g-123",
            account_label="mira@gmail.test",
            scopes=["openid", "email"],
        )
        service._store_tokens(
            row,
            service.TokenSet("old-access", refresh, expires_in, ["openid"]),
            get_settings(),
            keep_refresh=False,
        )
        session.add(row)
        await session.commit()
        return row.id


@pytest.mark.asyncio
async def test_tokens_refresh_and_a_refused_refresh_asks_to_reconnect(http_db, provider):  # noqa: F811
    tid, factory = http_db["tenant_id"], http_db["factory"]
    connection_id = await _connect(factory, tid, expires_in=10)  # inside the refresh margin
    async with factory() as session:
        stored = await session.get(IntegrationConnection, connection_id)
        assert stored is not None
        assert "old-access" not in stored.access_token_encrypted  # encrypted at rest

    access = await service.access_for(tid, "mira", "gmail")
    assert access.token == "access-1"  # noqa: S105
    assert access.account_label == "mira@gmail.test"
    refreshed = next(c for c in provider["calls"] if c.url.path == "/token")
    assert parse_qs(refreshed.content.decode())["refresh_token"] == ["refresh-1"]
    # Fresh now: no second refresh, and the refresh token was kept.
    assert (await service.access_for(tid, "mira", "gmail")).token == "access-1"  # noqa: S105
    assert len([c for c in provider["calls"] if c.url.path == "/token"]) == 1

    provider["state"]["refresh"] = "refuse"
    with pytest.raises(NotConnected, match="expired"):
        await service.access_for(tid, "mira", "gmail", force_refresh=True)
    async with factory() as session:
        stored = await session.get(IntegrationConnection, connection_id)
        assert stored is not None and stored.status == "needs_reconnect"
    with pytest.raises(NotConnected, match="Reconnect"):
        await service.access_for(tid, "mira", "gmail")
    with pytest.raises(NotConnected, match="haven't connected"):
        await service.access_for(tid, "otto", "gmail")


@pytest.mark.asyncio
async def test_tools_use_the_running_persons_connection(http_db, provider):  # noqa: F811
    from app.tools.registry import marked_for_approval

    tid, factory = http_db["tenant_id"], http_db["factory"]
    await _connect(factory, tid)
    spec = get_spec("gmail")
    assert spec is not None
    built = integration_tools.build(spec, PersonAccess(tid, "mira", "gmail"))
    tools = {fn.__name__: fn for fn in built}
    assert marked_for_approval(tools["gmail_send"])
    assert not marked_for_approval(tools["gmail_search"])

    sent = json.loads(await tools["gmail_send"](to="ops@acme.test", subject="Hi", body="Hello"))
    assert sent == {"sent": True, "id": "sent-1", "thread_id": "t-1"}
    call = provider["calls"][-1]
    assert call.headers["authorization"] == "Bearer old-access"
    raw = json.loads(call.content)["raw"]
    mime = base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)).decode()
    assert "To: ops@acme.test" in mime and "Subject: Hi" in mime and "Hello" in mime
    # Bad input and missing connections come back as words, not crashes.
    assert "single line" in await tools["gmail_send"](to="a@b.test", subject="x\nBcc: z", body="")
    assert "aren't email" in await tools["gmail_send"](to="nobody", subject="x", body="")
    others = {
        fn.__name__: fn for fn in integration_tools.build(spec, PersonAccess(tid, "otto", "gmail"))
    }
    assert "haven't connected Gmail" in await others["gmail_search"](query="x")

    # A token the provider no longer accepts: one refresh, then "reconnect".
    provider["state"]["gmail"] = 401
    answer = await tools["gmail_search"](query="x")
    assert "no longer accepts" in answer
    async with factory() as session:
        row = await session.scalar(
            select(IntegrationConnection).where(IntegrationConnection.user_id == "mira")
        )
        assert row is not None and row.status == "needs_reconnect"


@pytest.mark.asyncio
async def test_admin_controls_tools_and_scoped_connections(http_db, provider, monkeypatch):  # noqa: F811
    from app.agent_runtime.factory import AgentFactoryService
    from app.tenancy.context import TenantContext

    tid, factory = http_db["tenant_id"], http_db["factory"]
    await _people(factory, tid)
    admin = _headers(tid)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        turned_on = await client.put(
            "/admin/integrations/gmail", json={"enabled": True}, headers=admin
        )
        state = turned_on.json()
        bad = await client.put(
            "/admin/integrations/settings/redirect-origins",
            json={"origins": ["http://portal.acme.test"]},
            headers=admin,
        )
        assert bad.status_code == 422 and "https" in bad.json()["detail"]
        saved = await client.put(
            "/admin/integrations/settings/redirect-origins",
            json={"origins": ["https://portal.acme.test/"]},
            headers=admin,
        )
        assert saved.json()["redirect_origins"] == ["https://portal.acme.test"]

        created = await client.post(
            "/admin/integrations/gmail/instances",
            json={
                "name": "Support inbox",
                "scopes": ["https://www.googleapis.com/auth/gmail.readonly"],
                "client_id": "own-client",
                "client_secret": "own-secret",
            },
            headers=admin,
        )
        assert created.status_code == 201, created.text
        instance = next(i for i in created.json()["items"] if i["key"] == "gmail")["instances"][0]
        assert instance["has_secret"] and "own-secret" not in created.text
        no_secret = await client.patch(
            f"/admin/integrations/instances/{instance['id']}",
            json={"name": "Support inbox", "scopes": [], "client_id": "another-client"},
            headers=admin,
        )
        assert no_secret.status_code == 422 and "secret" in no_secret.json()["detail"]

        # A scoped connection uses its own app and scopes, and may return to an allowed origin.
        mira = _headers(tid, "mira", Role.end_user)
        started = await client.post(
            "/api/me/integrations/gmail/connect",
            json={"instance_id": instance["id"], "return_to": "https://portal.acme.test/done"},
            headers=mira,
        )
        start_url = urlsplit(started.json()["url"])
        go = await client.get(f"{start_url.path}?{start_url.query}")
        query = parse_qs(urlsplit(go.headers["location"]).query)
        assert query["client_id"] == ["own-client"]
        assert "gmail.send" not in query["scope"][0]
        done = await client.get(
            "/api/integrations/callback", params={"state": query["state"][0], "code": "c"}
        )
        assert done.headers["location"].startswith("https://portal.acme.test/done?integration=gmail")
        exchange = [c for c in provider["calls"] if c.url.path == "/token"][-1]
        assert parse_qs(exchange.content.decode())["client_secret"] == ["own-secret"]

        tool = await client.get("/admin/tools", headers=admin)
        managed = next(t for t in tool.json() if t["slug"] == "integration-gmail")
        blocked = await client.patch(
            f"/admin/tools/{managed['id']}", json={"name": "Mine now"}, headers=admin
        )
        assert blocked.status_code == 409
        deleted = await client.delete(f"/admin/tools/{managed['id']}", headers=admin)
        assert deleted.status_code == 409
        forged = await client.post(
            "/admin/tools",
            json={
                "name": "Fake",
                "slug": "fake-gmail",
                "kind": "integration",
                "config": {"integration": "gmail"},
            },
            headers=admin,
        )
        assert forged.status_code == 422

        # Turning the app off takes its tools away from agents without breaking them.
        await client.put("/admin/integrations/gmail", json={"enabled": False}, headers=admin)
        removed = await client.delete(
            f"/admin/integrations/instances/{instance['id']}", headers=admin
        )
        assert removed.json()["disconnected"] == 1
        await drain()
    assert state["items"][0]["key"] == "gmail"
    async with factory() as session:
        session.info["tenant_id"] = tid
        context = TenantContext(tid, "mira", Role.end_user, "org_demo_acme")
        definition = await session.scalar(
            select(ToolDefinition).where(ToolDefinition.slug == "integration-gmail")
        )
        assert definition is not None and not definition.active
        binding = SimpleNamespace(
            tool_definition_id=definition.id, config={}, credential_id=None
        )
        assert await AgentFactoryService(session, context)._build_tool(binding) == []
