"""Proving a Telegram or WhatsApp webhook call came from Telegram or Meta.

- **Telegram** sends the ``secret_token`` given to ``setWebhook`` in the
  ``X-Telegram-Bot-Api-Secret-Token`` header. Atlas derives that secret from the bot token
  and the binding, and registers the webhook itself ("Connect webhook"), so nobody types or
  sees it. A call without the right header is refused.
- **WhatsApp** (Meta) signs each call with the app secret: ``X-Hub-Signature-256`` is
  ``sha256=`` HMAC-SHA256 of the raw body. The binding's credential holds
  ``access_token|app_secret``. Without an app secret, calls are refused.
"""

from __future__ import annotations

import hashlib
import hmac
import uuid
from typing import Any

import httpx

from app.core.settings import get_settings

TELEGRAM_API = "https://api.telegram.org"
GRAPH_API = "https://graph.facebook.com/v19.0"
# Webhook bodies are small: a message, not a file.
MAX_BODY = 1_000_000

# Tests put an httpx.MockTransport here: nothing in the tests reaches Telegram or Meta.
_transport: httpx.AsyncBaseTransport | None = None


class ChannelSetupError(Exception):
    """Something an admin must fix: shown to them as is (never holds a secret)."""


def client(timeout: float = 15.0) -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=timeout, transport=_transport)


def split_credential(secret: str) -> tuple[str, str]:
    """``first|second`` → both parts, trimmed; no ``|`` → (secret, "")."""
    first, _, second = secret.partition("|")
    return first.strip(), second.strip()


def telegram_secret(bot_token: str, binding_id: uuid.UUID) -> str:
    """The secret Telegram echoes back: 64 hex characters, one per bot and binding."""
    message = f"atlas-telegram-webhook:{binding_id}".encode()
    return hmac.new(bot_token.encode(), message, hashlib.sha256).hexdigest()


def telegram_ok(headers: dict[str, str], bot_token: str, binding_id: uuid.UUID) -> bool:
    given = headers.get("x-telegram-bot-api-secret-token", "")
    if not given or not bot_token:
        return False
    return hmac.compare_digest(given, telegram_secret(bot_token, binding_id))


def whatsapp_ok(headers: dict[str, str], body: bytes, app_secret: str) -> bool:
    given = headers.get("x-hub-signature-256", "")
    if not app_secret or not given.startswith("sha256="):
        return False
    digest = hmac.new(app_secret.encode(), body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(given, f"sha256={digest}")


def webhook_url(provider: str, tenant_slug: str, binding_id: uuid.UUID) -> str:
    base = get_settings().api_public_url.rstrip("/")
    return f"{base}/public/webhooks/{provider}?tenant={tenant_slug}&binding_id={binding_id}"


async def connect_telegram(bot_token: str, url: str, binding_id: uuid.UUID) -> None:
    """Point the bot's webhook at ``url``, with the binding's secret. Raises ChannelSetupError."""
    if not bot_token or ":" not in bot_token:
        raise ChannelSetupError("The credential doesn't look like a Telegram bot token")
    if not url.startswith("https://"):
        raise ChannelSetupError(
            "Telegram only calls https addresses: set API_PUBLIC_URL to the API's public https URL"
        )
    try:
        async with client() as http:
            response = await http.post(
                f"{TELEGRAM_API}/bot{bot_token}/setWebhook",
                json={
                    "url": url,
                    "secret_token": telegram_secret(bot_token, binding_id),
                    "allowed_updates": ["message"],
                },
            )
        data: Any = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise ChannelSetupError("Telegram could not be reached") from exc
    if not isinstance(data, dict) or not data.get("ok"):
        description = str((data or {}).get("description") or "") if isinstance(data, dict) else ""
        # Telegram's own words, without anything that could be the token.
        description = description.replace(bot_token, "…")[:200]
        raise ChannelSetupError(f"Telegram refused: {description or 'unknown error'}")
