"""Whether an incoming email really comes from the address in its From line.

The From line is whatever the sender typed, so on its own it proves nothing. A receiving
mail server records its SPF, DKIM and DMARC checks in an ``Authentication-Results`` header
(RFC 8601), named by its own *authserv-id*. A sender can write such a header too, so only
headers named by a server listed in ``EMAIL_TRUSTED_AUTHSERV_IDS`` count: RFC 8601 has that
server remove any copy carrying its name before adding its own. The first such header
decides, and the sender counts as authenticated only when it reports ``dmarc=pass`` for the
sender's own domain. Nothing configured, or no header: not authenticated.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from typing import Any

_HEADER = "authentication-results"
_DMARC = re.compile(r"(?:^|[;\s])dmarc\s*=\s*([a-z]+)", re.IGNORECASE)
_HEADER_FROM = re.compile(r"header\.from\s*=\s*\"?([^\s;\"()]+)", re.IGNORECASE)


def trusted_authserv_ids(raw: str) -> frozenset[str]:
    return frozenset(part.strip().lower() for part in raw.split(",") if part.strip())


def _values(headers: Any) -> list[str]:
    """Every Authentication-Results value, top first, from the shapes providers send:
    a mapping of name to a value or a list, or a list of ``{name, value}`` items."""
    found: list[str] = []
    if isinstance(headers, dict):
        for name, value in headers.items():
            if str(name).strip().lower() != _HEADER:
                continue
            if isinstance(value, (list, tuple)):
                found.extend(str(item) for item in value)
            elif value is not None:
                found.append(str(value))
    elif isinstance(headers, Iterable) and not isinstance(headers, (str, bytes)):
        for item in headers:
            if not isinstance(item, dict):
                continue
            name = item.get("name") or item.get("key") or ""
            if str(name).strip().lower() == _HEADER and item.get("value") is not None:
                found.append(str(item["value"]))
    return found


def _authserv_id(value: str) -> str:
    head = value.split(";", 1)[0].strip()
    return head.split()[0].lower() if head else ""


def sender_authenticated(headers: Any, sender: str, trusted: frozenset[str]) -> bool:
    if not trusted or "@" not in sender:
        return False
    domain = sender.rsplit("@", 1)[1].strip().lower().rstrip(".")
    for value in _values(headers):
        if _authserv_id(value) not in trusted:
            continue
        dmarc = _DMARC.search(value)
        header_from = _HEADER_FROM.search(value)
        return bool(
            dmarc
            and dmarc.group(1).lower() == "pass"
            and header_from
            and header_from.group(1).lower().rstrip(".") == domain
        )
    return False
