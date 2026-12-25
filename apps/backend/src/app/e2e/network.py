"""Keep the process off the real network while E2E mode is on.

- httpx calls (Atlas's own clients, the OpenAI SDK under Agno, MCP clients) to
  any host but this machine are answered by ``standins.answer``;
- name lookups resolve only this machine and the stand-in hosts;
- sockets connect only to loopback addresses, so a library that bypasses
  httpx still can't reach anything outside.
"""

from __future__ import annotations

import ipaddress
import socket
from typing import Any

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
