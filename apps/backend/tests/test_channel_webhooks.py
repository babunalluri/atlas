"""Telegram and WhatsApp webhooks: only calls proven to come from Telegram or Meta are answered.

Stand-ins answer Telegram (setWebhook, sendMessage) and Meta (messages): nothing here
reaches them, and the team run is replaced by one that records what it was asked.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import uuid
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from httpx import ASGITransport, AsyncClient
from test_agent_settings import _headers
from test_public_email import _published_team, email_db  # noqa: F401

from app import channel_security
from app.agent_runtime.factory import AgentFactoryService
from app.core.rate_limit import limiter
from app.core.settings import get_settings
from app.db.models import ChannelBinding, Role, TenantCredential
from app.main import app
from app.variables import encrypt

ACME = uuid.UUID("11111111-1111-1111-1111-111111111111")
GLOBEX = uuid.UUID("22222222-2222-2222-2222-222222222222")
BOT = "123456:telegram-test-token"
ACCESS = "EAAG-whatsapp-access"
APP_SECRET = "meta-app-secret-0123"  # noqa: S105 - a test value
PHONE = "1098765"
VERIFY = "verify-token-0123456789"


@pytest.fixture(autouse=True)
def _clear_rate_limiter():
    limiter.clear()
    yield
    limiter.clear()


@pytest.fixture
def providers(monkeypatch, email_db):  # noqa: F811
    calls: list[httpx.Request] = []
    answers: dict[str, Any] = {}
    runs: list[Any] = []

    def handle(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if request.url.path.endswith("/setWebhook"):
            return httpx.Response(200, json=answers.get("setWebhook", {"ok": True}))
        return httpx.Response(200, json={"ok": True})

    monkeypatch.setattr(channel_security, "_transport", httpx.MockTransport(handle))
    monkeypatch.setattr("app.api.public_channels.SessionFactory", email_db["factory"])

    class _TeamFactory:
        def __init__(self, *_args: Any, **_kwargs: Any) -> None:
            pass

        async def create(self, *_args: Any, **_kwargs: Any) -> Any:
            runtime = SimpleNamespace(_saas_metadata={"team_id": str(uuid.uuid4())})
            return runtime

    class _Agents:
        _decrypt = staticmethod(AgentFactoryService._decrypt)  # noqa: SLF001

        def __init__(self, *_args: Any, **_kwargs: Any) -> None:
            pass

    async def fake_collect(_runtime: Any, message: str, **kwargs: Any) -> tuple[str, bool]:
        runs.append(SimpleNamespace(message=message, **kwargs))
        return f"answer to {message}", False

    async def fake_trace(**_kwargs: Any) -> uuid.UUID:
        return uuid.uuid4()

    monkeypatch.setattr("app.api.public_channels.TeamFactoryService", _TeamFactory)
    monkeypatch.setattr("app.api.public_channels.AgentFactoryService", _Agents)
    monkeypatch.setattr("app.api.public_channels._collect_run_text", fake_collect)
    monkeypatch.setattr("app.agent_runtime.agent_os._start_runtime_trace", fake_trace)
    monkeypatch.setenv("API_PUBLIC_URL", "https://api.example.test")
    get_settings.cache_clear()
    yield SimpleNamespace(calls=calls, answers=answers, runs=runs, db=email_db)
    get_settings.cache_clear()


async def _binding(db: dict[str, Any], provider: str, secret: str, **config: Any) -> Any:
    factory, ctx = db["factory"], db["tenant_a"]
    team = await _published_team(factory, ctx, f"help{uuid.uuid4().hex[:6]}")
    envelope = await encrypt(secret)
    async with factory() as session:
        session.info["tenant_id"] = ACME
        credential = TenantCredential(
            tenant_id=ACME,
            name=provider,
            provider=provider,
            encrypted_value=envelope.ciphertext,
            key_version=envelope.key_version,
        )
        session.add(credential)
        await session.flush()
        binding = ChannelBinding(
            tenant_id=ACME,
            provider=provider,
            credential_id=credential.id,
            target_type="team",
            target_config_id=team.id,
            external_config=config,
        )
        session.add(binding)
        await session.commit()
    return binding


def _client() -> AsyncClient:
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


def _paths(providers: Any) -> list[str]:
    return [call.url.path for call in providers.calls]


def _update(update_id: int, text: str, chat: int = 42, **sender: Any) -> dict[str, Any]:
    return {
        "update_id": update_id,
        "message": {
            "message_id": update_id,
            "from": {"id": 7, "is_bot": False, **sender},
            "chat": {"id": chat, "type": "private"},
            "text": text,
        },
    }


@pytest.mark.asyncio
async def test_telegram_needs_the_secret_atlas_registered(providers):
    binding = await _binding(providers.db, "telegram", BOT)
    url = f"/public/webhooks/telegram?tenant=acme&binding_id={binding.id}"
    secret = channel_security.telegram_secret(BOT, binding.id)
    async with _client() as http:
        body = json.dumps(_update(1, "hello")).encode()
        plain = {"content-type": "application/json"}
        assert (await http.post(url, content=body, headers=plain)).status_code == 401
        wrong = {**plain, "x-telegram-bot-api-secret-token": "guess"}
        assert (await http.post(url, content=body, headers=wrong)).status_code == 401
        # The bot token itself is not the secret.
        token = {**plain, "x-telegram-bot-api-secret-token": BOT}
        assert (await http.post(url, content=body, headers=token)).status_code == 401
        assert providers.runs == [] and providers.calls == []

        good = {**plain, "x-telegram-bot-api-secret-token": secret}
        first = await http.post(url, content=body, headers=good)
        assert first.json() == {"ok": True, "queued": True}
        assert providers.runs[-1].message == "hello"
        sent = providers.calls[-1]
        assert sent.url.path == f"/bot{BOT}/sendMessage"
        assert json.loads(sent.content) == {"chat_id": "42", "text": "answer to hello"}

        # Telegram sends the update again when the answer is slow: answered once.
        again = await http.post(url, content=body, headers=good)
        assert again.json() == {"ok": True, "duplicate": True}
        assert len(providers.runs) == 1

        from_bot = json.dumps(_update(2, "beep", is_bot=True)).encode()
        assert (await http.post(url, content=from_bot, headers=good)).json()["ignored"] == "bot"
        big = b"{" + b" " * (channel_security.MAX_BODY + 1) + b"}"
        assert (await http.post(url, content=big, headers=good)).status_code == 413

        # Another binding's secret doesn't open this one.
        other = await _binding(providers.db, "telegram", BOT)
        crossed = {**plain, "x-telegram-bot-api-secret-token": channel_security.telegram_secret(
            BOT, other.id
        )}
        body3 = json.dumps(_update(3, "x")).encode()
        assert (await http.post(url, content=body3, headers=crossed)).status_code == 401
    assert len(providers.runs) == 1


@pytest.mark.asyncio
async def test_admins_connect_the_telegram_webhook(providers, monkeypatch):
    binding = await _binding(providers.db, "telegram", BOT)
    url = f"/admin/channels/{binding.id}/telegram-webhook"
    admin = _headers(ACME, "admin-1", Role.tenant_admin)
    async with _client() as http:
        listed = (await http.get("/admin/channels", headers=admin)).json()
        expected = (
            f"https://api.example.test/public/webhooks/telegram?tenant=acme&binding_id={binding.id}"
        )
        assert listed[0]["webhook_url"] == expected
        made = await http.post(url, headers=admin)
        assert made.status_code == 200, made.text
        assert made.json() == {"ok": True, "webhook_url": expected}
        call = providers.calls[-1]
        assert call.url.path == f"/bot{BOT}/setWebhook"
        sent = json.loads(call.content)
        assert sent["url"] == expected and sent["allowed_updates"] == ["message"]
        assert sent["secret_token"] == channel_security.telegram_secret(BOT, binding.id)
        assert BOT not in made.text and sent["secret_token"] not in made.text

        providers.answers["setWebhook"] = {
            "ok": False, "description": f"Unauthorized for {BOT}",
        }
        refused = await http.post(url, headers=admin)
        assert refused.status_code == 400
        assert "Telegram refused" in refused.text and BOT not in refused.text

        member = _headers(ACME, "m-1", Role.end_user)
        assert (await http.post(url, headers=member)).status_code == 403
        other = _headers(GLOBEX, "admin-2", Role.tenant_admin)
        assert (await http.post(url, headers=other)).status_code == 404

    monkeypatch.setenv("API_PUBLIC_URL", "http://localhost:7798")
    get_settings.cache_clear()
    calls = len(providers.calls)
    async with _client() as http:
        local = await http.post(url, headers=admin)
    assert local.status_code == 400 and "https" in local.json()["detail"]
    assert len(providers.calls) == calls


def _wa(message_id: str, text: str, *, phone: str = PHONE, sender: str = "15550001") -> bytes:
    return json.dumps(
        {
            "object": "whatsapp_business_account",
            "entry": [
                {
                    "changes": [
                        {
                            "value": {
                                "metadata": {"phone_number_id": phone},
                                "messages": [
                                    {
                                        "id": message_id,
                                        "from": sender,
                                        "type": "text",
                                        "text": {"body": text},
                                    }
                                ],
                            }
                        }
                    ]
                }
            ],
        }
    ).encode()


def _signed(body: bytes, secret: str = APP_SECRET) -> dict[str, str]:
    digest = hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
    return {"content-type": "application/json", "x-hub-signature-256": f"sha256={digest}"}


@pytest.mark.asyncio
async def test_whatsapp_needs_metas_signature(providers):
    binding = await _binding(
        providers.db, "whatsapp", f"{ACCESS}|{APP_SECRET}", phone_number_id=PHONE,
        verify_token=VERIFY,
    )
    url = f"/public/webhooks/whatsapp?tenant=acme&binding_id={binding.id}"
    async with _client() as http:
        body = _wa("wamid.1", "hello")
        unsigned = {"content-type": "application/json"}
        assert (await http.post(url, content=body, headers=unsigned)).status_code == 401
        forged = _signed(body, "not-the-secret")
        assert (await http.post(url, content=body, headers=forged)).status_code == 401
        # A signature over another body doesn't carry over.
        other = _signed(_wa("wamid.1", "something else"))
        assert (await http.post(url, content=body, headers=other)).status_code == 401
        assert providers.runs == [] and providers.calls == []

        first = await http.post(url, content=body, headers=_signed(body))
        assert first.json() == {"ok": True, "queued": 1}
        sent = providers.calls[-1]
        assert sent.url.path == f"/v19.0/{PHONE}/messages"
        assert sent.headers["authorization"] == f"Bearer {ACCESS}"
        assert json.loads(sent.content)["to"] == "15550001"
        assert json.loads(sent.content)["text"] == {"body": "answer to hello"}

        again = await http.post(url, content=body, headers=_signed(body))
        assert again.json()["ignored"] == "no_message" and len(providers.runs) == 1

        # Another number, or only a delivery receipt: nothing to answer.
        elsewhere = _wa("wamid.2", "hi", phone="999")
        assert (await http.post(url, content=elsewhere, headers=_signed(elsewhere))).json()[
            "ignored"
        ] == "no_message"
        receipt = json.dumps({"entry": [{"changes": [{"value": {
            "metadata": {"phone_number_id": PHONE}, "statuses": [{"id": "wamid.1"}]
        }}]}]}).encode()
        assert (await http.post(url, content=receipt, headers=_signed(receipt))).json()[
            "ignored"
        ] == "no_message"
        assert len(providers.runs) == 1

        # Meta's verification call: only the binding's own verify token.
        base = f"/public/webhooks/whatsapp?tenant=acme&binding_id={binding.id}&hub.mode=subscribe"
        ok = await http.get(f"{base}&hub.verify_token={VERIFY}&hub.challenge=abc")
        assert ok.status_code == 200 and ok.text == "abc"
        for guess in (ACCESS, APP_SECRET, "nope"):
            bad = await http.get(f"{base}&hub.verify_token={guess}&hub.challenge=abc")
            assert bad.status_code == 403


@pytest.mark.asyncio
async def test_whatsapp_without_an_app_secret_is_refused(providers):
    binding = await _binding(providers.db, "whatsapp", ACCESS, phone_number_id=PHONE)
    url = f"/public/webhooks/whatsapp?tenant=acme&binding_id={binding.id}"
    body = _wa("wamid.9", "hello")
    async with _client() as http:
        # Signed with the access token (the only secret there is): still refused.
        response = await http.post(url, content=body, headers=_signed(body, ACCESS))
        assert response.status_code == 401
        # And with no verify token set, verification is refused too (no fallback to the token).
        check = await http.get(
            f"/public/webhooks/whatsapp?tenant=acme&binding_id={binding.id}&hub.mode=subscribe"
            f"&hub.verify_token={ACCESS}&hub.challenge=abc"
        )
        assert check.status_code == 403
    assert providers.runs == [] and providers.calls == []

    admin = _headers(ACME, "admin-1", Role.tenant_admin)
    async with _client() as http:
        short = await http.patch(
            f"/admin/channels/{binding.id}",
            json={"external_config": {"verify_token": "short"}},
            headers=admin,
        )
        assert short.status_code == 400
        fine = await http.patch(
            f"/admin/channels/{binding.id}",
            json={"external_config": {"verify_token": VERIFY, "phone_number_id": PHONE}},
            headers=admin,
        )
        assert fine.status_code == 200
        assert (
            await http.post(f"/admin/channels/{binding.id}/telegram-webhook", headers=admin)
        ).status_code == 404


def test_request_urls_are_not_logged():
    """Telegram puts the bot token in the URL path: httpx must not log request URLs."""
    import logging

    from app.core.logging import configure_logging

    configure_logging()
    assert not logging.getLogger("httpx").isEnabledFor(logging.INFO)
    assert not logging.getLogger("httpcore").isEnabledFor(logging.INFO)
