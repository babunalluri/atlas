"""Outbound checks see the IPv4 address hidden inside IPv6 forms."""

from __future__ import annotations

import pytest

from app.core.addresses import is_public_address
from app.knowledge.web import SafeFetcher, UnsafeUrl


@pytest.mark.parametrize(
    "address",
    [
        "127.0.0.1",
        "169.254.169.254",
        "10.0.0.5",
        "::1",
        "::ffff:127.0.0.1",  # IPv4-mapped
        "64:ff9b::7f00:1",  # NAT64 of 127.0.0.1 (Python calls this global)
        "64:ff9b::a9fe:a9fe",  # NAT64 of the cloud metadata address
        "::a9fe:a9fe",  # IPv4-compatible form of 169.254.169.254
        "::7f00:1",
        "2002:7f00:1::1",  # 6to4 around 127.0.0.1
        "2001:0:4136:e378:8000:63bf:f5ff:fffe",  # Teredo around 10.0.0.1
        "fd00::1",
    ],
)
def test_private_addresses_in_any_form_are_refused(address):
    assert is_public_address(address) is False


@pytest.mark.parametrize(
    "address", ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946", "64:ff9b::5db8:d822"]
)
def test_public_addresses_pass(address):
    assert is_public_address(address) is True


@pytest.mark.asyncio
async def test_fetcher_refuses_a_nat64_literal():
    with pytest.raises(UnsafeUrl):
        await SafeFetcher().get("http://[64:ff9b::a9fe:a9fe]/latest/meta-data/")
