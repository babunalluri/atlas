"""Keep the process off the real network while E2E mode is on.

- httpx calls (Atlas's own clients, the OpenAI SDK under Agno, MCP clients) to
  any host but this machine are answered by ``standins.answer``;
- name lookups resolve only this machine and the stand-in hosts;
- sockets connect only to loopback addresses, so a library that bypasses
  httpx still can't reach anything outside.
"""

from __future__ import annotations

import email.message
import io
import ipaddress
import socket
import urllib.error
import urllib.request
from typing import Any
from urllib.parse import urlsplit

import httpx

from app.e2e import standins

_installed = False
LOOPBACK_NAMES = {"localhost", "localhost.localdomain", "ip6-localhost"}


def _is_loopback(host: str) -> bool:
    host = host.strip("[]").lower()
    if host in LOOPBACK_NAMES or host.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _local_request(request: httpx.Request) -> bool:
    return _is_loopback(request.url.host or "") and _is_loopback(standins.logical_host(request))


def install() -> None:
    global _installed
    if _installed:
        return
    _installed = True

    original_async = httpx.AsyncHTTPTransport.handle_async_request
    original_sync = httpx.HTTPTransport.handle_request

    async def handle_async_request(
        self: httpx.AsyncHTTPTransport, request: httpx.Request
    ) -> httpx.Response:
        if _local_request(request):
            return await original_async(self, request)
        await request.aread()
        return standins.answer(request)

    def handle_request(self: httpx.HTTPTransport, request: httpx.Request) -> httpx.Response:
        if _local_request(request):
            return original_sync(self, request)
        request.read()
        return standins.answer(request)

    httpx.AsyncHTTPTransport.handle_async_request = handle_async_request  # type: ignore[method-assign]
    httpx.HTTPTransport.handle_request = handle_request  # type: ignore[method-assign]

    original_getaddrinfo = socket.getaddrinfo

    def getaddrinfo(host: Any, port: Any, *args: Any, **kwargs: Any) -> Any:
        name = host.decode() if isinstance(host, bytes) else str(host or "")
        if not name or _is_loopback(name):
            return original_getaddrinfo(host, port, *args, **kwargs)
        try:
            ipaddress.ip_address(name.strip("[]"))
            return original_getaddrinfo(host, port, *args, **kwargs)
        except ValueError:
            pass
        if standins.is_standin_host(name):
            return [
                (
                    socket.AF_INET,
                    socket.SOCK_STREAM,
                    socket.IPPROTO_TCP,
                    "",
                    (standins.STANDIN_ADDRESS, int(port or 0)),
                )
            ]
        raise socket.gaierror(socket.EAI_NONAME, f"E2E mode: {name} is not resolved")

    socket.getaddrinfo = getaddrinfo

    original_connect = socket.socket.connect
    original_connect_ex = socket.socket.connect_ex

    def _check(sock: socket.socket, address: Any) -> None:
        if sock.family not in (socket.AF_INET, socket.AF_INET6):
            return
        host = address[0] if isinstance(address, tuple) else str(address)
        if not _is_loopback(str(host)):
            raise ConnectionRefusedError(f"E2E mode: connecting to {host} is not allowed")

    def connect(self: socket.socket, address: Any) -> None:
        _check(self, address)
        original_connect(self, address)

    def connect_ex(self: socket.socket, address: Any) -> int:
        _check(self, address)
        return original_connect_ex(self, address)

    socket.socket.connect = connect  # type: ignore[method-assign,assignment]
    socket.socket.connect_ex = connect_ex  # type: ignore[method-assign,assignment]

    # urllib (PyJWT fetches signing keys with it) goes through the stand-ins too.
    original_urlopen = urllib.request.urlopen

    def urlopen(url: Any, data: Any = None, timeout: Any = None, **kwargs: Any) -> Any:
        target = url.full_url if isinstance(url, urllib.request.Request) else str(url)
        if _is_loopback(urlsplit(target).hostname or ""):
            return original_urlopen(url, data, timeout, **kwargs)
        method = (
            url.get_method()
            if isinstance(url, urllib.request.Request)
            else ("POST" if data else "GET")
        )
        headers = dict(url.header_items()) if isinstance(url, urllib.request.Request) else {}
        body = data if data is not None else getattr(url, "data", None)
        try:
            response = standins.answer(httpx.Request(method, target, headers=headers, content=body))
        except httpx.HTTPError as exc:
            # What urlopen itself raises when it can't connect.
            raise urllib.error.URLError(str(exc)) from exc
        if response.status_code >= 400:
            raise urllib.error.HTTPError(
                target,
                response.status_code,
                "E2E stand-in",
                email.message.Message(),
                io.BytesIO(response.content),
            )
        return _UrlopenResponse(response)

    urllib.request.urlopen = urlopen
    _bridge_requests()
    _switch_embeddings()
    _offline_tokenizer()


def _offline_tokenizer() -> None:
    """tiktoken downloads its encodings from openaipublic.blob.core.windows.net on first
    use (Agno counts tokens with it, for instance when summarizing memories). Offline,
    Agno's own fallback counts about four characters a token."""
    from agno.utils import tokens

    tokens._get_tiktoken_encoding = lambda _model_id: None  # type: ignore[assignment]  # noqa: SLF001


def _bridge_requests() -> None:
    """requests (PyGithub uses it) goes through the stand-ins too."""
    import requests
    from requests.adapters import HTTPAdapter
    from requests.structures import CaseInsensitiveDict

    original_send = HTTPAdapter.send

    def send(self: HTTPAdapter, request: Any, *args: Any, **kwargs: Any) -> Any:
        if _is_loopback(urlsplit(request.url or "").hostname or ""):
            return original_send(self, request, *args, **kwargs)
        body = request.body.encode() if isinstance(request.body, str) else request.body
        try:
            answered = standins.answer(
                httpx.Request(
                    request.method or "GET",
                    request.url,
                    headers=dict(request.headers),
                    content=body,
                )
            )
        except httpx.HTTPError as exc:
            raise requests.exceptions.ConnectionError(str(exc), request=request) from exc
        response = requests.Response()
        response.status_code = answered.status_code
        response.headers = CaseInsensitiveDict(answered.headers)
        response._content = answered.content  # noqa: SLF001
        response.url = request.url or ""
        response.request = request
        response.reason = answered.reason_phrase
        response.encoding = answered.encoding
        return response

    HTTPAdapter.send = send  # type: ignore[method-assign]


def _switch_embeddings() -> None:
    """Workspaces a test marked act as if no OpenAI key were set, for embeddings only,
    so "keywords only" and "Embed now" can be tested while models still answer."""
    from app.core.settings import get_settings
    from app.knowledge import indexing
    from app.knowledge.embeddings import EmbeddingService
    from app.training import service as training

    for module in (indexing, training):
        original = module.embedder_for

        async def embedder_for(
            session: Any, context: Any, _original: Any = original
        ) -> EmbeddingService:
            if standins.embeddings_off(str(context.tenant_id)):
                settings = get_settings()
                return EmbeddingService(
                    api_key=None,
                    model=settings.embedding_model,
                    dimensions=settings.embedding_dimensions,
                )
            return await _original(session, context)

        setattr(module, "embedder_for", embedder_for)  # noqa: B010 - patched for E2E only


class _UrlopenResponse(io.BytesIO):
    """Enough of http.client.HTTPResponse for callers of urlopen."""

    def __init__(self, response: httpx.Response) -> None:
        super().__init__(response.content)
        self.status = response.status_code
        self.headers = response.headers

    def getcode(self) -> int:
        return self.status
