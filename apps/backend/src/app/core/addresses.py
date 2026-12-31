"""Whether an address is on the public internet, including IPv4 hidden inside IPv6.

``ipaddress`` calls some IPv6 forms global even when they carry a private IPv4 address:
NAT64 (``64:ff9b::/96``) and the old IPv4-compatible form (``::a.b.c.d``) both reach the
IPv4 address inside on networks that translate them. So the IPv4 address inside every
such form (also IPv4-mapped, 6to4 and Teredo) must be public too.
"""

from __future__ import annotations

import ipaddress

_NAT64 = (
    ipaddress.IPv6Network("64:ff9b::/96"),
    ipaddress.IPv6Network("64:ff9b:1::/48"),
)
_IPV4_COMPATIBLE = ipaddress.IPv6Network("::/96")


def _embedded_ipv4(ip: ipaddress.IPv6Address) -> list[ipaddress.IPv4Address]:
    found: list[ipaddress.IPv4Address] = []
    if ip.ipv4_mapped is not None:
        found.append(ip.ipv4_mapped)
    if ip.sixtofour is not None:
        found.append(ip.sixtofour)
    if ip.teredo is not None:
        found.extend(ip.teredo)
    if any(ip in net for net in _NAT64) or ip in _IPV4_COMPATIBLE:
        found.append(ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF))
    return found


def is_public_address(address: str | ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    ip = ipaddress.ip_address(address) if isinstance(address, str) else address
    if not ip.is_global:
        return False
    if isinstance(ip, ipaddress.IPv6Address):
        return all(inner.is_global for inner in _embedded_ipv4(ip))
    return True
