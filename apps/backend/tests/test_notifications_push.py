"""Notifications: types and activity links, admin console, devices and Web Push, system notices."""

from __future__ import annotations

import base64
import json
import os
import uuid

import http_ece
import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from test_activities import _seed as seed_activities
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)
from test_schedules import Recorder, _people, _team, _values

from app.core.settings import get_settings
from app.db.models import (
    ConversationSession,
    Membership,
    PushSubscription,
    Role,
    UserNotification,
)
from app.db.repositories import ApprovalRepository
from app.main import app
from app.notifications import push
from app.scheduler.service import ScheduleRepository, SchedulerService
from app.tenancy.context import TenantContext

ADMIN = "/admin/notifications"
ME = "/api/me/notifications"
FCM = "https://fcm.googleapis.com/fcm/send/"


def _client():
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


class Browser:
    """A fake browser: its own P-256 key and auth secret, like a real PushSubscription."""

    def __init__(self, endpoint: str = FCM + "abc123"):
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.auth = os.urandom(16)
        self.endpoint = endpoint

    @property
    def p256dh(self) -> str:
        return _b64(
            self.key.public_key().public_bytes(
                serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
            )
        )

    def subscription(self, label="Chrome on Mac"):
        return {
            "endpoint": self.endpoint,
            "keys": {"p256dh": self.p256dh, "auth": _b64(self.auth)},
            "label": label,
        }

    def decrypt(self, body: bytes) -> dict:
        plain = http_ece.decrypt(
            body, private_key=self.key, auth_secret=self.auth, version="aes128gcm"
        )
        return json.loads(plain)


def _member(tenant_id, user_id, role=Role.end_user, active=True):
    return Membership(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        user_id=user_id,
        display_name=user_id.title(),
        email=f"{user_id}@acme.test",
        role=role,
        is_active=active,
    )


async def _members(factory, tenant_id, *people):
    async with factory() as session:
        session.info["tenant_id"] = tenant_id
        session.add_all([_member(tenant_id, uid, role) for uid, role in people])
        await session.commit()


@pytest.fixture
def pushes(monkeypatch):
    """Capture pushes instead of calling push services; answer with ``status``."""
    sent: list[tuple[str, dict]] = []
    state = {"status": 201}

    async def fake_send(client, subscription, payload, key, settings):
        sent.append((subscription.endpoint, payload))
        return state["status"]

    monkeypatch.setattr(push, "send_one", fake_send)
    push.reset_vapid_cache()
    yield sent, state
    push.reset_vapid_cache()


# ------------------------------------------------------------------ web push primitives


def test_only_known_push_services_are_accepted():
    for good in (
        "https://fcm.googleapis.com/fcm/send/x",
        "https://updates.push.services.mozilla.com/wpush/v2/x",
        "https://web.push.apple.com/QGx",
        "https://wns2-par02p.notify.windows.com/w/?token=x",
    ):
        assert push.push_endpoint_allowed(good), good
    for bad in (
        "http://fcm.googleapis.com/fcm/send/x",  # not https
        "https://169.254.169.254/latest/meta-data",
        "https://localhost/x",
        "https://fcm.googleapis.com.evil.test/x",
        "https://evil.test/?fcm.googleapis.com",
        "https://user:pw@fcm.googleapis.com/x",
        "https://fcm.googleapis.com:8443/x",
        "not a url",
    ):
        assert not push.push_endpoint_allowed(bad), bad


def test_payload_is_encrypted_for_the_browser_and_vapid_signed():
    browser = Browser()
    body = push.encrypt_payload(b'{"title":"Hi"}', p256dh=browser.p256dh, auth=_b64(browser.auth))
    assert b"Hi" not in body
    assert browser.decrypt(body) == {"title": "Hi"}

    private = ec.generate_private_key(ec.SECP256R1())
    key = push.VapidKey(private, push._public_b64(private))
    settings = get_settings().model_copy(update={"app_public_url": "https://atlas.example.test"})
    header = push.vapid_authorization(FCM + "abc", key, settings)
    token = header.split("t=")[1].split(",")[0]
    assert header.endswith(f"k={key.public_key}")
    claims = jwt.decode(
        token, private.public_key(), algorithms=["ES256"], audience="https://fcm.googleapis.com"
    )
    assert claims["sub"] == "https://atlas.example.test"


# ------------------------------------------------------------------ HTTP


@pytest.mark.asyncio
async def test_admin_send_with_activity_devices_and_inbox(http_db, pushes):  # noqa: F811
    sent, state = pushes
    tenant_id = http_db["tenant_id"]
    factory = http_db["factory"]
    ids = await seed_activities(factory, tenant_id)  # user-1 owns ids["chat"]
    await _members(
        factory,
        tenant_id,
        ("admin-1", Role.tenant_admin),
        ("user-1", Role.end_user),
        ("user-2", Role.end_user),
    )
    admin = _headers(tenant_id)
    u1 = _headers(tenant_id, "user-1", Role.end_user)
    u2 = _headers(tenant_id, "user-2", Role.end_user)
    browser = Browser()

    async with _client() as client:
        config = (await client.get(f"{ME}/push", headers=u1)).json()
        assert config["enabled"] is True and len(config["public_key"]) > 80

        # Only real push services, so a subscription can't aim Atlas at an internal URL.
        evil = browser.subscription() | {"endpoint": "https://169.254.169.254/x"}
        bad = await client.post(f"{ME}/push/subscription", json=evil, headers=u1)
        assert bad.status_code == 400
        sub = browser.subscription()
        device = await client.post(f"{ME}/push/subscription", json=sub, headers=u1)
        assert device.status_code == 200, device.text
        assert device.json()["push_service"] == "Chrome / Edge (Google)"

        estimate = await client.get(
            f"{ADMIN}/estimate", params={"user_id": "user-1"}, headers=admin
        )
        assert estimate.json() == {"recipients": 1, "devices": 1}

        message = {"title": "Your refund", "body": "We looked into it.", "type": "persona_message"}
        # The activity has to be the recipient's own, and a broadcast can't carry one.
        wrong = message | {"user_id": "user-2", "activity_id": str(ids["chat"])}
        assert (await client.post(ADMIN, json=wrong, headers=admin)).status_code == 404
        broadcast = message | {"activity_id": str(ids["chat"])}
        assert (await client.post(ADMIN, json=broadcast, headers=admin)).status_code == 400
        too_long = message | {"user_id": "user-1", "title": "x" * 81}
        assert (await client.post(ADMIN, json=too_long, headers=admin)).status_code == 422
        bad_type = message | {"user_id": "user-1", "type": "approval_request"}
        assert (await client.post(ADMIN, json=bad_type, headers=admin)).status_code == 422
        # Members can't send.
        assert (await client.post(ADMIN, json=message, headers=u1)).status_code == 403

        ok = await client.post(
            ADMIN, json=message | {"user_id": "user-1", "activity_id": str(ids["chat"])},
            headers=admin,
        )
        assert ok.status_code == 200, ok.text
        assert ok.json()["recipient_count"] == 1 and ok.json()["devices"] == 1
        await push.drain_pending()
        assert len(sent) == 1
        endpoint, payload = sent[0]
        assert endpoint == browser.endpoint
        assert payload["title"] == "Your refund"
        assert payload["url"] == f"/t/acme/chat?activity={ids['chat']}"

        inbox = (await client.get(ME, headers=u1)).json()
        assert inbox[0]["type"] == "persona_message"
        assert inbox[0]["activity_id"] == str(ids["chat"]) and inbox[0]["source"] == "admin"
        nid = inbox[0]["id"]
        # Someone else's notification doesn't exist for them.
        assert (await client.post(f"{ME}/{nid}/read", headers=u2)).status_code == 404
        assert (await client.delete(f"{ME}/{nid}", headers=u2)).status_code == 404

        everyone = await client.post(
            ADMIN, json={"title": "Office closed", "body": "Friday.", "type": "announcement"},
            headers=admin,
        )
        assert everyone.json()["recipient_count"] == 3

        page = (await client.get(ADMIN, params={"state": "unread"}, headers=admin)).json()
        assert page["total"] == 4 and page["counts"] == {"total": 4, "unread": 4, "devices": 1}
        assert (await client.post(f"{ME}/{nid}/read", headers=u1)).status_code == 200
        read = (await client.get(ADMIN, params={"state": "read"}, headers=admin)).json()
        assert [item["id"] for item in read["items"]] == [nid]
        assert read["items"][0]["user_name"] == "User-1"
        typed = (await client.get(ADMIN, params={"type": "announcement"}, headers=admin)).json()
        assert typed["total"] == 3
        searched = (await client.get(ADMIN, params={"q": "REFUND"}, headers=admin)).json()
        assert searched["total"] == 1
        types = (await client.get(f"{ADMIN}/types", headers=admin)).json()
        approval = {"value": "approval_request", "label": "Approval request", "can_send": False}
        assert approval in types

        assert (await client.delete(f"{ADMIN}/{nid}", headers=admin)).status_code == 204
        assert (await client.delete(f"{ADMIN}/{nid}", headers=admin)).status_code == 404
        mine = (await client.get(ME, headers=u2)).json()
        assert (await client.delete(f"{ME}/{mine[0]['id']}", headers=u2)).status_code == 204

        # A browser belongs to whoever signed in on it last.
        moved = await client.post(f"{ME}/push/subscription", json=sub, headers=u2)
        assert moved.json()["id"] == device.json()["id"]
        assert (await client.get(f"{ME}/push/devices", headers=u1)).json() == []
        assert (
            await client.delete(f"{ME}/push/devices/{device.json()['id']}", headers=u1)
        ).status_code == 404

        # A push service saying the subscription is gone removes it.
        state["status"] = 410
        await client.post(
            ADMIN, json={"title": "Ping", "body": "Test", "user_id": "user-2"}, headers=admin
        )
        await push.drain_pending()
        devices = (await client.get(f"{ADMIN}/devices", headers=admin)).json()
        assert devices == []

        # Admin can remove a device; members can unsubscribe their own.
        again = await client.post(f"{ME}/push/subscription", json=sub, headers=u1)
        admin_view = (await client.get(f"{ADMIN}/devices", headers=admin)).json()
        assert [d["user_name"] for d in admin_view] == ["User-1"]
        assert (
            await client.delete(f"{ADMIN}/devices/{again.json()['id']}", headers=admin)
        ).status_code == 204
        await client.post(f"{ME}/push/subscription", json=browser.subscription(), headers=u1)
        gone = await client.post(
            f"{ME}/push/unsubscribe", json={"endpoint": browser.endpoint}, headers=u1
        )
        assert gone.status_code == 204
        assert (await client.get(f"{ME}/push/devices", headers=u1)).json() == []


@pytest.mark.asyncio
async def test_rolled_back_work_pushes_nothing(http_db, pushes):  # noqa: F811
    sent, _ = pushes
    tenant_id = http_db["tenant_id"]
    factory = http_db["factory"]
    await _members(factory, tenant_id, ("user-1", Role.end_user))
    from app.notifications.service import notify

    ctx = TenantContext(tenant_id, "atlas", Role.tenant_admin, "org_demo_acme")
    async with factory() as session:
        session.info["tenant_id"] = tenant_id
        session.add(
            PushSubscription(
                id=uuid.uuid4(), tenant_id=tenant_id, user_id="user-1", endpoint=FCM + "z",
                p256dh="x" * 87, auth="y" * 22,
            )
        )
        await session.commit()
    async with factory() as session:
        session.info["tenant_id"] = tenant_id
        rows = await notify(session, ctx, ["user-1", "nobody"], type="alert", title="A", body="B")
        assert [row.user_id for row in rows] == ["user-1"]  # non-members get nothing
        await session.rollback()
    await push.drain_pending()
    assert sent == []
    async with factory() as session:
        session.info["tenant_id"] = tenant_id
        await notify(session, ctx, ["user-1"], type="alert", title="Lost", body="B")
        await session.rollback()
        # The same session keeps working after a rollback.
        await notify(session, ctx, ["user-1"], type="alert", title="A", body="B")
        await session.commit()
    await push.drain_pending()
    assert [payload["title"] for _, payload in sent] == ["A"]


# ------------------------------------------------------------------ system notifications


@pytest.mark.asyncio
async def test_support_desk_hears_about_tickets(http_db, pushes):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    factory = http_db["factory"]
    ids = await seed_activities(factory, tenant_id)
    await _members(
        factory,
        tenant_id,
        ("admin-1", Role.tenant_admin),
        ("user-1", Role.end_user),
        ("l1-a", Role.support_l1),
        ("l1-b", Role.support_l1),
        ("l2-a", Role.support_l2),
    )
    base = "/admin/support-tickets"
    async with _client() as client:
        ticket = await client.post(
            base, json={"activity_id": str(ids["chat"]), "message": "Refund failed"},
            headers=_headers(tenant_id),
        )
        tid = ticket.json()["id"]
        for person in ("l1-a", "l1-b"):
            inbox = (
                await client.get(ME, headers=_headers(tenant_id, person, Role.support_l1))
            ).json()
            assert inbox[0]["title"] == "New ticket #1"
            assert inbox[0]["link"] == f"/admin/support-tickets/{tid}"
            assert inbox[0]["type"] == "support" and inbox[0]["source"] == "system"
        l2 = _headers(tenant_id, "l2-a", Role.support_l2)
        assert (await client.get(ME, headers=l2)).json() == []

        l1 = _headers(tenant_id, "l1-a", Role.support_l1)
        await client.post(f"{base}/{tid}/work", headers=l1)
        await client.post(f"{base}/{tid}/escalate", json={"note": "Override"}, headers=l1)
        assert (await client.get(ME, headers=l2)).json()[0]["title"] == "Ticket #1 escalated"
        await client.post(f"{base}/{tid}/work", headers=l2)
        await client.post(f"{base}/{tid}/resolve", json={"note": "Refunded"}, headers=l2)

        requester = (
            await client.get(ME, headers=_headers(tenant_id, "user-1", Role.end_user))
        ).json()
        assert requester[0]["title"] == "Ticket #1 resolved"
        assert requester[0]["body"] == "Refunded"
        assert requester[0]["activity_id"] == str(ids["chat"]) and requester[0]["link"] is None
        raiser = (await client.get(ME, headers=_headers(tenant_id))).json()
        assert raiser[0]["link"] == f"/admin/support-tickets/{tid}"


@pytest.mark.asyncio
async def test_approvals_notify_workspace_admins(http_db, pushes):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    factory = http_db["factory"]
    ids = await seed_activities(factory, tenant_id)
    await _members(
        factory, tenant_id, ("admin-1", Role.tenant_admin), ("user-1", Role.end_user)
    )
    user = TenantContext(tenant_id, "user-1", Role.end_user, "org_demo_acme")
    async with factory() as session:
        session.info["tenant_id"] = tenant_id
        conversation = await session.get(ConversationSession, ids["chat"])
        approval = await ApprovalRepository(session, user).create_from_requirement(
            conversation=conversation,
            run_id="run-9",
            requirement={"id": "req-1", "tool_execution": {"tool_name": "refund", "tool_args": {}}},
        )
        await session.commit()
        rows = (await session.scalars(select(UserNotification))).all()
    assert [(row.user_id, row.type) for row in rows] == [("admin-1", "approval_request")]
    assert rows[0].link == f"/admin/approvals?approval={approval.id}"
    assert rows[0].title == "Approval needed: refund"


@pytest.mark.asyncio
async def test_scheduled_runs_tell_their_person(session, tenant_a):
    session.info["tenant_id"] = tenant_a.tenant_id
    team = await _team(session, tenant_a, "notify")
    await _people(session, tenant_a, team)
    u1 = TenantContext(tenant_a.tenant_id, "u1", Role.end_user, tenant_a.auth_org_id)
    mine = await ScheduleRepository(session, u1).create(
        _values(team, name="Morning brief"), scope="user", owner="u1"
    )
    await SchedulerService(session, u1, runner=Recorder()).run(mine.id)

    async def broken(schedule, run, principal, version_id):
        raise RuntimeError("boom")

    await SchedulerService(session, u1, runner=broken).run(mine.id)
    rows = (
        await session.scalars(
            select(UserNotification)
            .where(UserNotification.user_id == "u1")
            .order_by(UserNotification.created_at)
        )
    ).all()
    assert [(row.title, row.type) for row in rows] == [
        ("Morning brief finished", "schedule"),
        ("Morning brief failed", "alert"),
    ]
    assert rows[1].body == "The run failed. Open its activity for details."

    # An org schedule that runs as nobody tells its creator only when it fails.
    session.add(_member(tenant_a.tenant_id, tenant_a.user_id, Role.tenant_admin))
    await session.flush()
    org = await ScheduleRepository(session, tenant_a).create(_values(team, name="Org digest"))
    await SchedulerService(session, tenant_a, runner=Recorder()).run(org.id)
    await SchedulerService(session, tenant_a, runner=broken).run(org.id)
    creator = (
        await session.scalars(
            select(UserNotification).where(UserNotification.user_id == tenant_a.user_id)
        )
    ).all()
    assert [(row.title, row.link) for row in creator] == [
        ("Org digest failed", f"/admin/schedules?schedule={org.id}")
    ]
