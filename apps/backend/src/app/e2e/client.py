"""Test-only: the client address a request comes from, named by the test.

Every E2E request reaches the API from 127.0.0.1, so the per-address limits of public
chat would be one bucket for the whole suite. With stand-ins on (development only), a
test names its own address in ``x-e2e-client-ip`` and gets buckets of its own, and a
flood test can't take the rest of the suite's runs.
"""

from __future__ import annotations

import ipaddress

from starlette.types import ASGIApp, Receive, Scope, Send

HEADER = b"x-e2e-client-ip"


class E2EClientAddressMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            for name, value in scope.get("headers", []):
                if name == HEADER:
                    try:
                        address = str(ipaddress.ip_address(value.decode("latin-1").strip()))
                    except ValueError:
                        break
                    scope = {**scope, "client": (address, 0)}
                    break
        await self.app(scope, receive, send)
