"""Low-credit alerts: thresholds, firing once per top-up cycle, emails and the admin API."""

from __future__ import annotations

import uuid

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)

from app.alerts import service as alerts
from app.alerts.service import AlertError, AlertSettingsRepository, clean_thresholds
from app.billing.service import BillingService
from app.core.after_commit import drain
from app.core.settings import get_settings
from app.db.models import CreditAlertEvent, Membership, Role, UserNotification
from app.main import app

# Platform plan: 8 credits per 1k input tokens, 24 per 1k output, so this run costs 1,600.
RUN = {"metrics": {"input_tokens": 50_000, "output_tokens": 50_000}}


def _member(tenant_id, user_id, role=Role.tenant_admin, email=None, active=True):
    return Membership(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        user_id=user_id,
        display_name=user_id.title(),
        email=email if email is not None else f"{user_id}@acme.test",
        role=role,
        is_active=active,
    )


@pytest.fixture
def mails(monkeypatch):
    sent: list[tuple[list[str], str, str]] = []

    async def capture(emails, subject, body):
        sent.append((list(emails), subject, body))
        return len(emails)

    monkeypatch.setattr(alerts, "send_alert_emails", capture)
    return sent


def test_thresholds_are_validated_and_sorted():
    keep = str(uuid.uuid4())
    rows = clean_thresholds(
        [
            {"severity": "high", "threshold": 0, "label": ""},
            {"id": keep, "severity": "low", "threshold": 900, "label": " Heads up "},
            {"id": "not-a-uuid", "severity": "warning", "threshold": "200"},
        ]
    )
    assert [row["threshold"] for row in rows] == [900, 200, 0]
    assert rows[0]["id"] == keep and rows[0]["label"] == "Heads up"
    assert rows[2]["label"] == "Credits exhausted"  # empty label gets the severity's
    uuid.UUID(rows[1]["id"])  # a bad id is replaced
    for bad, message in (
        ([{"severity": "panic", "threshold": 1}], "Severity"),
        ([{"severity": "low", "threshold": -1}], "between"),
        ([{"severity": "low", "threshold": 5}, {"severity": "high", "threshold": 5}], "Two"),
        ([{"severity": "low", "threshold": i} for i in range(11)], "At most"),
    ):
        with pytest.raises(AlertError, match=message):
            clean_thresholds(bad)


@pytest.mark.asyncio
async def test_alerts_fire_once_per_cycle_and_rearm_on_top_up(session, tenant_a, mails):
    session.info["tenant_id"] = tenant_a.tenant_id
    tid = tenant_a.tenant_id
    session.add_all(
        [
            _member(tid, "boss"),
            _member(tid, "no-mail", email=""),
            _member(tid, "gone", active=False),
            _member(tid, "worker", role=Role.end_user),
        ]
    )
    billing = BillingService(session, tenant_a)
    wallet = await billing.provision_tenant_wallets(tid)
    wallet.allowance_remaining = 6_000
    wallet.balance_credits = 0
    await session.flush()

    async def run():
        await billing.record_run_usage(
            tenant_id=tid, user_id="worker", run_id=None, payload=RUN, scheduler=True
        )

    await run()  # 4,400 left: at or below the 5,000 heads-up
    events = (await session.scalars(select(CreditAlertEvent))).all()
    # One address: the inactive admin and the end user don't count, and "no-mail" has none.
    assert [(e.severity, e.available, e.recipients) for e in events] == [("low", 4_400, 1)]
    assert alerts.available_credits(wallet) == 4_400
    notes = (await session.scalars(select(UserNotification))).all()
    # Admins are notified in the bell too, including one without an email address.
    assert sorted(n.user_id for n in notes) == ["boss", "no-mail"]
    assert notes[0].type == "alert" and notes[0].link == "/admin/alerts"
    assert notes[0].title == "Early heads-up: 4,400 credits left in Acme Corp"

    await run()  # 2,800: nothing new this cycle
    await run()  # 1,200
    assert len((await session.scalars(select(CreditAlertEvent))).all()) == 1
    await run()  # clamps to 0: warning and exhaustion fire together, one message
    fired = (
        await session.scalars(select(CreditAlertEvent).order_by(CreditAlertEvent.threshold))
    ).all()
    assert [(e.severity, e.threshold) for e in fired] == [
        ("high", 0),
        ("warning", 1_000),
        ("low", 5_000),
    ]
    titles = [n.title for n in (await session.scalars(select(UserNotification))).all()]
    assert titles.count("Acme Corp is out of credits") == 2

    # A top-up starts a new cycle: the heads-up can fire again.
    await billing.grant_credits(
        tenant_id=tid, owner_type="tenant", owner_id=str(tid), credits=6_000,
        created_by="ops", description="Top-up",
    )
    await run()  # 4,400 again
    low = (
        await session.scalars(select(CreditAlertEvent).where(CreditAlertEvent.severity == "low"))
    ).all()
    assert len(low) == 2 and len({e.cycle_key for e in low}) == 2

    # Alerts are only checked on the workspace wallet, never a person's own.
    user_wallet = await billing.provision_user_wallet(tid, "worker")
    assert await alerts.check_wallet(session, user_wallet) == []


@pytest.mark.asyncio
async def test_paused_or_disabled_thresholds_stay_quiet(session, tenant_a, mails):
    session.info["tenant_id"] = tenant_a.tenant_id
    tid = tenant_a.tenant_id
    session.add(_member(tid, "boss"))
    billing = BillingService(session, tenant_a)
    wallet = await billing.provision_tenant_wallets(tid)
    wallet.allowance_remaining = 500
    await session.flush()
    repo = AlertSettingsRepository(session, tid)
    defaults = alerts.default_thresholds()
    await repo.save(enabled=False, thresholds=defaults, actor="boss")
    assert await alerts.check_wallet(session, wallet) == []
    for row in defaults:
        row["enabled"] = row["severity"] == "high"
    await repo.save(enabled=True, thresholds=defaults, actor="boss")
    assert await alerts.check_wallet(session, wallet) == []  # 500 is above the only enabled one
    wallet.allowance_remaining = 0
    fired = await alerts.check_wallet(session, wallet)
    assert [e.severity for e in fired] == ["high"]
    # Checking again (a second run finishing at the same time) doesn't repeat it.
    assert await alerts.check_wallet(session, wallet) == []


@pytest.mark.asyncio
async def test_emails_go_out_after_commit_one_per_person(http_db, monkeypatch):  # noqa: F811
    tid = http_db["tenant_id"]
    factory = http_db["factory"]
    sent: list[dict] = []

    async def fake_resend(api_key, *, from_address, to_address, subject, text, **_):
        sent.append({"to": to_address, "subject": subject, "text": text, "from": from_address})
        return {}

    monkeypatch.setattr("app.email.resend.send_resend_email", fake_resend)
    monkeypatch.setenv("RESEND_API_KEY", "re_test")
    monkeypatch.setenv("ALERT_EMAILS", "Ops@Platform.test, not-an-email")
    get_settings.cache_clear()
    try:
        ctx = alerts.TenantContext(tid, "atlas", Role.tenant_admin, "org_demo_acme")
        async with factory() as session:
            session.info["tenant_id"] = tid
            session.add(_member(tid, "boss"))
            billing = BillingService(session, ctx)
            wallet = await billing.provision_tenant_wallets(tid)
            wallet.allowance_remaining = 0
            await session.flush()
            await alerts.check_wallet(session, wallet)
            assert sent == []  # nothing before the commit
            await session.rollback()
        await drain()
        assert sent == []  # rolled back: no email

        async with factory() as session:
            session.info["tenant_id"] = tid
            session.add(_member(tid, "boss"))
            billing = BillingService(session, ctx)
            wallet = await billing.provision_tenant_wallets(tid)
            wallet.allowance_remaining = 0
            await session.flush()
            await alerts.check_wallet(session, wallet)
            await session.commit()
        await drain()
    finally:
        get_settings.cache_clear()
    assert sorted(mail["to"] for mail in sent) == ["boss@acme.test", "ops@platform.test"]
    assert {mail["subject"] for mail in sent} == {"Acme Corp is out of credits"}
    assert "can't run until credits are added" in sent[0]["text"]
    assert "/admin/billing" in sent[0]["text"]


@pytest.mark.asyncio
async def test_alerts_api(http_db, mails):  # noqa: F811
    tid = http_db["tenant_id"]
    factory = http_db["factory"]
    async with factory() as session:
        session.info["tenant_id"] = tid
        session.add_all([_member(tid, "admin-1"), _member(tid, "user-1", role=Role.end_user)])
        wallet = await BillingService(session).provision_tenant_wallets(tid)
        wallet.allowance_remaining = 3_000
        await session.commit()
    admin = _headers(tid)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        member = _headers(tid, "user-1", Role.end_user)
        assert (await client.get("/admin/alerts", headers=member)).status_code == 403
        state = (await client.get("/admin/alerts", headers=admin)).json()
        assert state["enabled"] is True
        assert [t["threshold"] for t in state["thresholds"]] == [5_000, 1_000, 0]
        assert state["status"] == {
            "available": 3_000,
            "fired_threshold_ids": [],
            "fired_this_cycle": 0,
            "cycle_started_at": state["status"]["cycle_started_at"],
            "re_arm_mode": "Every top-up",
            "active_thresholds": 3,
        }
        assert state["recipients"]["admins"] == 1 and state["recent"] == []

        bad = await client.put(
            "/admin/alerts", headers=admin,
            json={"enabled": True, "thresholds": [{"severity": "low", "threshold": 1}] * 2},
        )
        assert bad.status_code == 422 and "Two thresholds" in bad.json()["detail"]

        # Saving with the workspace already below a threshold fires it right away.
        thresholds = state["thresholds"] + [
            {"severity": "warning", "threshold": 4_000, "label": "Custom", "enabled": True}
        ]
        saved = await client.put(
            "/admin/alerts", headers=admin, json={"enabled": True, "thresholds": thresholds}
        )
        assert saved.status_code == 200, saved.text
        body = saved.json()
        assert [t["threshold"] for t in body["thresholds"]] == [5_000, 4_000, 1_000, 0]
        assert body["thresholds"][0]["id"] == state["thresholds"][0]["id"]
        assert body["status"]["fired_this_cycle"] == 2
        assert [e["threshold"] for e in body["recent"]] in ([5_000, 4_000], [4_000, 5_000])
    await drain()
    assert len(mails) == 1 and mails[0][1].startswith("Custom: 3,000 credits left")

    # Another workspace sees only its own (defaults, nothing fired).
    other = uuid.UUID("22222222-2222-2222-2222-222222222222")
    async with factory() as session:
        from app.db.models import Tenant

        session.add(
            Tenant(id=other, auth_org_id="org_other", slug="other", name="Other", branding={})
        )
        await session.commit()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        theirs = (await client.get("/admin/alerts", headers=_headers(other))).json()
        assert theirs["recent"] == [] and theirs["status"]["available"] is None
