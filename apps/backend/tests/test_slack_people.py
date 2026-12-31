"""Slack people: matching Slack users to members, events taken once, answers in the background.

A stand-in Slack answers ``users.info`` and ``chat.postMessage``: nothing here reaches Slack.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import time
import uuid
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock

import httpx
import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from test_agent_settings import _headers
from test_public_email import _published_team, email_db  # noqa: F401

from app import slack_people
from app.agent_runtime.factory import AgentFactoryService
from app.core.rate_limit import limiter
from app.db.models import (
    AuthUser,
    ChannelBinding,
    ChannelIdentity,
    Membership,
    Role,
    TeamAssignment,
    TenantCredential,
)
from app.main import app
from app.variables import encrypt

ACME = uuid.UUID("11111111-1111-1111-1111-111111111111")
GLOBEX = uuid.UUID("22222222-2222-2222-2222-222222222222")
SIGNING = "slack-signing-secret"
BOT = "xoxb-test-token"
WORKSPACE = "T0ACME"
MAYA = "maya@acme.test"


@pytest.fixture(autouse=True)
def _clear_rate_limiter():
    limiter.clear()
    yield
    limiter.clear()


@pytest.fixture
def slack(monkeypatch, email_db):  # noqa: F811
    """A stand-in Slack plus a stand-in team run that records who it ran as."""
    calls: list[httpx.Request] = []
    users: dict[str, dict[str, Any]] = {}
    runs: list[Any] = []

    def handle(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if request.headers.get("authorization") != f"Bearer {BOT}":
            return httpx.Response(200, json={"ok": False, "error": "invalid_auth"})
        if request.url.path == "/api/users.info":
            answer = users.get(request.url.params.get("user", ""))
            return httpx.Response(200, json=answer or {"ok": False, "error": "user_not_found"})
        if request.url.path == "/api/chat.postMessage":
            return httpx.Response(200, json={"ok": True})
        return httpx.Response(404)

    monkeypatch.setattr(slack_people, "_transport", httpx.MockTransport(handle))
    monkeypatch.setattr("app.api.public_channels.SessionFactory", email_db["factory"])

    runtime = MagicMock()
    runtime._saas_metadata = {"team_id": str(uuid.uuid4())}

    class _TeamFactory:
        def __init__(self, *_args: Any, **_kwargs: Any) -> None:
            pass

        async def create(self, *_args: Any, **_kwargs: Any) -> Any:
            return runtime

    async def fake_collect(_runtime: Any, message: str, **kwargs: Any) -> tuple[str, bool]:
        runs.append(SimpleNamespace(message=message, **kwargs))
        return f"answer to {message}", False

    async def fake_trace(**_kwargs: Any) -> uuid.UUID:
        return uuid.uuid4()

    monkeypatch.setattr("app.api.public_channels.TeamFactoryService", _TeamFactory)
    class _Agents:
        _decrypt = staticmethod(AgentFactoryService._decrypt)  # noqa: SLF001

        def __init__(self, *_args: Any, **_kwargs: Any) -> None:
            pass

    monkeypatch.setattr("app.api.public_channels.AgentFactoryService", _Agents)
    monkeypatch.setattr("app.api.public_channels._collect_run_text", fake_collect)
    monkeypatch.setattr("app.agent_runtime.agent_os._start_runtime_trace", fake_trace)
    return SimpleNamespace(calls=calls, users=users, runs=runs, db=email_db)


def _slack_user(uid: str, email: str, *, team: str = WORKSPACE, **extra: Any) -> dict[str, Any]:
    user = {
        "id": uid,
        "team_id": team,
        "name": uid.lower(),
        "is_email_confirmed": True,
        "profile": {"email": email, "real_name": f"Person {uid}"},
        **extra,
    }
    return {"ok": True, "user": user}


async def _setup(db: dict[str, Any], people: str, *, assigned: bool = True) -> SimpleNamespace:
    factory, ctx = db["factory"], db["tenant_a"]
    team = await _published_team(factory, ctx, f"help{uuid.uuid4().hex[:6]}")
    envelope = await encrypt(f"{SIGNING}|{BOT}")
    maya = uuid.uuid4()
    async with factory() as session:
        session.info["tenant_id"] = ACME
        credential = TenantCredential(
            tenant_id=ACME,
            name="Slack",
            provider="slack",
            encrypted_value=envelope.ciphertext,
            key_version=envelope.key_version,
        )
        session.add(credential)
        await session.flush()
        binding = ChannelBinding(
            tenant_id=ACME,
            provider="slack",
            credential_id=credential.id,
            target_type="team",
            target_config_id=team.id,
            external_config={"people": people, "team_id": WORKSPACE},
        )
        session.add(binding)
        session.add(
            AuthUser(id=maya, email=MAYA, display_name="Maya", org_id="org_demo_acme")
        )
        session.add(
            Membership(
                tenant_id=ACME, user_id=str(maya), display_name="Maya R", email=MAYA,
                role=Role.tenant_admin,
            )
        )
        if assigned:
            session.add(
                TeamAssignment(
                    tenant_id=ACME, team_config_id=team.id, user_id=str(maya), assigned_by="t"
                )
            )
        await session.commit()
    return SimpleNamespace(binding=binding, team=team, maya=str(maya))


def _signed(payload: dict[str, Any]) -> tuple[bytes, dict[str, str]]:
    body = json.dumps(payload).encode()
    ts = str(int(time.time()))
    digest = hmac.new(SIGNING.encode(), f"v0:{ts}:{body.decode()}".encode(), hashlib.sha256)
    return body, {
        "content-type": "application/json",
        "x-slack-request-timestamp": ts,
        "x-slack-signature": f"v0={digest.hexdigest()}",
    }


def _event(user: str, text: str, *, channel_type: str = "im", event_id: str | None = None,
           **extra: Any) -> dict[str, Any]:
    return {
        "type": "event_callback",
        "team_id": WORKSPACE,
        "api_app_id": "A1",
        "event_id": event_id or f"Ev{uuid.uuid4().hex[:10]}",
        "event": {
            "type": "message",
            "user": user,
            "text": text,
            "channel": "D1" if channel_type == "im" else "C1",
            "channel_type": channel_type,
            **extra,
        },
    }


async def _post(payload: dict[str, Any], *, binding: Any = None) -> httpx.Response:
    body, headers = _signed(payload)
    url = "/public/webhooks/slack?tenant=acme"
    if binding is not None:
        url += f"&binding_id={binding.id}"
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
        return await http.post(url, content=body, headers=headers)


def _lookups(slack: Any) -> int:
    return sum(1 for call in slack.calls if call.url.path == "/api/users.info")


def _posts(slack: Any) -> list[dict[str, Any]]:
    return [
        json.loads(call.content) for call in slack.calls if call.url.path == "/api/chat.postMessage"
    ]


@pytest.mark.asyncio
async def test_match_mode_runs_members_as_themselves_only_in_direct_messages(slack):
    setup = await _setup(slack.db, "match")
    slack.users["U1"] = _slack_user("U1", MAYA.upper())  # Slack's case doesn't matter
    slack.users["U2"] = _slack_user("U2", "stranger@else.test")
    slack.users["U3"] = _slack_user("U3", MAYA, team="T0OTHER")  # Slack Connect outsider
    slack.users["U4"] = _slack_user("U4", MAYA, is_email_confirmed=False)

    first = await _post(_event("U1", "hello", event_id="Ev1"))
    assert first.status_code == 200 and first.json()["queued"] is True
    run = slack.runs[-1]
    context = run.context
    # Maya runs as herself, with member rights only (her admin role doesn't come via Slack).
    assert context.user_id == setup.maya and context.principal_type == "user"
    assert context.role == Role.end_user and context.verified_email == MAYA
    assert run.user_id == f"tenant:{ACME}:user:{setup.maya}"
    assert _posts(slack)[-1] == {"channel": "D1", "text": "answer to hello"}
    assert _lookups(slack) == 1

    # Slack sends the same event again: taken once.
    again = await _post(_event("U1", "hello", event_id="Ev1"))
    assert again.json() == {"ok": True, "duplicate": True}
    assert len(slack.runs) == 1

    # Slack's answer is kept: a second message doesn't ask Slack again.
    await _post(_event("U1", "more"))
    assert slack.runs[-1].context.user_id == setup.maya and _lookups(slack) == 1
    member_session = slack.runs[-1].external_session_id

    # In a shared channel Maya is a guest (others read the reply), and Slack isn't asked.
    await _post(_event("U1", "in channel", channel_type="channel"))
    guest = slack.runs[-1].context
    assert guest.principal_type == "guest" and guest.user_id.startswith("guest:slack_")
    assert slack.runs[-1].external_session_id != member_session
    assert _lookups(slack) == 1

    # Not a member, from another company, unconfirmed email: guests.
    for user in ("U2", "U3", "U4"):
        await _post(_event(user, "hi"))
        assert slack.runs[-1].context.principal_type == "guest", user
    async with slack.db["factory"]() as session:
        rows = {
            row.external_user: row
            for row in (await session.scalars(select(ChannelIdentity))).all()
        }
    assert rows["U1"].email == MAYA and rows["U1"].problem is None
    assert rows["U3"].email is None and rows["U3"].problem == "other_workspace"
    assert rows["U4"].problem == "unconfirmed_email"

    # Turning Maya off works at once, though Slack's answer is still kept.
    async with slack.db["factory"]() as session:
        session.info["tenant_id"] = ACME
        member = await session.scalar(select(Membership).where(Membership.email == MAYA))
        member.is_active = False
        await session.commit()
    lookups = _lookups(slack)
    await _post(_event("U1", "after"))
    assert slack.runs[-1].context.principal_type == "guest"
    assert _lookups(slack) == lookups


@pytest.mark.asyncio
async def test_members_mode_answers_only_members_with_access(slack):
    setup = await _setup(slack.db, "members", assigned=False)
    slack.users["U1"] = _slack_user("U1", MAYA)
    slack.users["U2"] = _slack_user("U2", "stranger@else.test")

    # Maya is a member, but the team isn't assigned to her: no answer, even as an admin.
    await _post(_event("U1", "hello"))
    assert slack.runs == []
    assert _posts(slack)[-1]["text"] == slack_people.MEMBERS_ONLY
    await _post(_event("U2", "hello", channel_type="channel"))
    assert slack.runs == [] and _posts(slack)[-1]["text"] == slack_people.MEMBERS_ONLY

    async with slack.db["factory"]() as session:
        session.info["tenant_id"] = ACME
        session.add(
            TeamAssignment(
                tenant_id=ACME, team_config_id=setup.team.id, user_id=setup.maya, assigned_by="t"
            )
        )
        await session.commit()
    await _post(_event("U1", "now"))
    assert slack.runs[-1].context.user_id == setup.maya
    # In a channel she is answered, as a guest.
    await _post(_event("U1", "channel", channel_type="channel"))
    assert slack.runs[-1].context.principal_type == "guest"

    # A bot token without the email scope: nobody matches, and the admin sees why.
    slack.users["U5"] = {"ok": False, "error": "missing_scope"}
    await _post(_event("U5", "hi"))
    assert _posts(slack)[-1]["text"] == slack_people.MEMBERS_ONLY

    admin = _headers(ACME, "admin-1", Role.tenant_admin)
    url = f"/admin/channels/{setup.binding.id}/people"
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
        people = (await http.get(url, headers=admin)).json()
        status = {item["slack_user"]: item["status"] for item in people}
        assert status == {"U1": "member", "U2": "not_a_member", "U5": "missing_scope"}
        maya = next(item for item in people if item["slack_user"] == "U1")
        assert maya["member_name"] == "Maya R" and maya["email"] == MAYA
        # Another org's admin, and a member, can't see them.
        other = _headers(GLOBEX, "admin-2", Role.tenant_admin)
        assert (await http.get(url, headers=other)).status_code == 404
        member = _headers(ACME, "m-1", Role.end_user)
        assert (await http.get(url, headers=member)).status_code == 403


@pytest.mark.asyncio
async def test_guests_by_default_and_events_that_are_not_messages_are_ignored(slack):
    await _setup(slack.db, "guests")
    slack.users["U1"] = _slack_user("U1", MAYA)
    await _post(_event("U1", "hello"))
    assert slack.runs[-1].context.principal_type == "guest"
    assert _lookups(slack) == 0  # guests: Slack is never asked who people are

    edited = await _post(_event("U1", "edited", subtype="message_changed"))
    assert edited.json()["ignored"] == "bot"
    from_bot = await _post(_event("U1", "beep", bot_id="B1"))
    assert from_bot.json()["ignored"] == "bot"
    body, headers = _signed(_event("U1", "forged"))
    headers["x-slack-signature"] = "v0=" + "0" * 64
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
        forged = await http.post(
            "/public/webhooks/slack?tenant=acme", content=body, headers=headers
        )
    assert forged.status_code == 401
    assert len(slack.runs) == 1


@pytest.mark.asyncio
async def test_admins_choose_who_slack_people_are(slack):
    setup = await _setup(slack.db, "guests")
    admin = _headers(ACME, "admin-1", Role.tenant_admin)
    base = {
        "provider": "slack",
        "credential_id": str(setup.binding.credential_id),
        "target_type": "team",
        "target_config_id": str(setup.team.id),
    }
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
        bad = await http.post(
            "/admin/channels", json={**base, "external_config": {"people": "everyone"}},
            headers=admin,
        )
        assert bad.status_code == 400
        telegram = await http.post(
            "/admin/channels",
            json={**base, "provider": "telegram", "external_config": {"people": "match"}},
            headers=admin,
        )
        assert telegram.status_code == 400
        made = await http.post(
            "/admin/channels", json={**base, "external_config": {"people": "match"}},
            headers=admin,
        )
        assert made.status_code == 201 and made.json()["external_config"]["people"] == "match"
        changed = await http.patch(
            f"/admin/channels/{made.json()['id']}",
            json={"external_config": {"people": "members"}},
            headers=admin,
        )
        assert changed.status_code == 200
        assert changed.json()["external_config"] == {"people": "members"}
        wrong = await http.patch(
            f"/admin/channels/{made.json()['id']}",
            json={"external_config": {"people": "all"}},
            headers=admin,
        )
        assert wrong.status_code == 400
