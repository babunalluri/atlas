"""Public runs: one address or one channel can't take all of an org's slots, and an email
turned away for being busy is answered when the provider retries it."""

from __future__ import annotations

import uuid

import pytest
from fastapi import HTTPException

from app.api.public_chat import _rate_limit_public_chat
from app.core.rate_limit import limiter
from app.core.settings import get_settings

ORG = uuid.UUID("11111111-1111-1111-1111-111111111111")
OTHER_ORG = uuid.UUID("22222222-2222-2222-2222-222222222222")


@pytest.fixture(autouse=True)
def _limits(monkeypatch):
    monkeypatch.setenv("TENANT_CONCURRENCY_LIMIT", "6")
    monkeypatch.setenv("PUBLIC_CHAT_IP_CONCURRENCY", "2")
    monkeypatch.setenv("PUBLIC_CHAT_RATE_LIMIT_PER_MINUTE", "1000")
    get_settings.cache_clear()
    limiter.clear()
    yield
    limiter.clear()
    get_settings.cache_clear()


async def _browser(host: str, guest: str = "g", org: uuid.UUID = ORG):
    return await _rate_limit_public_chat(tenant_id=org, guest_user_id=guest, client_host=host)


async def _channel(channel: str, guest: str, org: uuid.UUID = ORG):
    return await _rate_limit_public_chat(tenant_id=org, guest_user_id=guest, channel=channel)


@pytest.mark.asyncio
async def test_one_address_holds_only_its_share():
    held = [await _browser("6.6.6.6", guest=f"g{i}") for i in range(2)]
    with pytest.raises(HTTPException) as caught:
        await _browser("6.6.6.6", guest="g3")
    assert caught.value.status_code == 429
    # Other visitors still get in, and a finished run frees its slot.
    other = await _browser("1.2.3.4")
    await held[0].release()
    again = await _browser("6.6.6.6", guest="g4")
    for slots in (held[1], other, again):
        await slots.release()


@pytest.mark.asyncio
async def test_one_channel_holds_at_most_half_of_the_org():
    held = [await _channel("email", f"guest:mail_{i}") for i in range(3)]
    with pytest.raises(HTTPException):
        await _channel("email", "guest:mail_x")
    # The org's web visitors and other channels keep the rest.
    web = await _browser("1.2.3.4")
    slack = await _channel("slack", "guest:slack_1")
    # Another org's email has its own bucket.
    elsewhere = await _channel("email", "guest:mail_1", org=OTHER_ORG)
    for slots in (*held, web, slack, elsewhere):
        await slots.release()


@pytest.mark.asyncio
async def test_a_refused_run_holds_no_slot():
    held = [await _browser(f"10.0.0.{i}") for i in range(6)]
    with pytest.raises(HTTPException):
        await _browser("10.0.0.99")
    for slots in held:
        await slots.release()
    # Had the refused run kept its address slot, this address would have one left.
    both = [await _browser("10.0.0.99", guest=f"g{i}") for i in range(2)]
    for slots in both:
        await slots.release()


@pytest.mark.asyncio
async def test_source_must_be_named_once():
    with pytest.raises(ValueError):
        await _rate_limit_public_chat(tenant_id=ORG, guest_user_id="g")
    with pytest.raises(ValueError):
        await _rate_limit_public_chat(
            tenant_id=ORG, guest_user_id="g", client_host="1.2.3.4", channel="email"
        )
