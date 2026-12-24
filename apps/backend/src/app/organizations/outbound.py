"""Calls to addresses an organization configured (its IdP, its token verifier).

The same rules as fetching knowledge pages: public addresses only, the connection
pinned to the address that was checked, a size cap and a time limit. On top of that:
https only and no redirects, since these calls carry secrets and tokens.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit, urlunsplit

import httpx

from app.knowledge.web import FetchFailed, Resolver, SafeFetcher, UnsafeUrl, _resolve, check_url

__all__ = ["FetchFailed", "Reply", "SafeClient", "UnsafeUrl", "require_https"]


def require_https(url: str) -> str:
    """The URL, when Atlas may call it with secrets; else UnsafeUrl."""
    scheme, _host, _port = check_url(url)
    if scheme != "https":
        raise UnsafeUrl("Use an https:// address")
    return url.strip()


@dataclass(slots=True)
class Reply:
    status: int
    content_type: str
    body: bytes

    def json(self) -> Any:
        try:
            return json.loads(self.body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as exc:
            raise FetchFailed("The answer was not JSON") from exc


@dataclass(slots=True)
class SafeClient:
    """``transport`` and ``resolver`` are test hooks, as on SafeFetcher."""

    timeout: float = 10.0
    max_bytes: int = 1_000_000
    transport: httpx.AsyncBaseTransport | None = None
    resolver: Resolver = _resolve

    async def request(
        self,
        method: str,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        data: dict[str, str] | None = None,
        json_body: Any = None,
    ) -> Reply:
        require_https(url)
        _scheme, host, port = check_url(url)
        address = (await SafeFetcher(resolver=self.resolver)._addresses(host, port))[0]  # noqa: SLF001
        parts = urlsplit(url.strip())
        pinned_host = f"[{address}]" if ":" in address else address
        pinned = urlunsplit(("https", f"{pinned_host}:{port}", parts.path or "/", parts.query, ""))
        sent = {"Host": host, "User-Agent": "Atlas/1.0", "Accept": "application/json"}
        sent.update(headers or {})
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(self.timeout), follow_redirects=False, transport=self.transport
        ) as client:
            try:
                async with client.stream(
                    method,
                    pinned,
                    headers=sent,
                    data=data,
                    json=json_body,
                    extensions={"sni_hostname": host},
                ) as response:
                    if 300 <= response.status_code < 400:
                        raise FetchFailed("The address redirected; redirects aren't followed")
                    body = bytearray()
                    async for chunk in response.aiter_bytes():
                        body.extend(chunk)
                        if len(body) > self.max_bytes:
                            raise FetchFailed("The answer was too large")
                    content_type = (
                        response.headers.get("content-type", "").split(";")[0].strip().lower()
                    )
                    return Reply(response.status_code, content_type, bytes(body))
            except httpx.TimeoutException as exc:
                raise FetchFailed("The address took too long to answer") from exc
            except httpx.HTTPError as exc:
                raise FetchFailed("The address could not be reached") from exc
