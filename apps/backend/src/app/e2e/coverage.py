"""Record which API routes answered successfully, for the E2E coverage guard.

A route counts as exercised once it answers with a 2xx or 3xx status. Each
newly exercised route is appended to ``E2E_COVERAGE_FILE`` as one JSON line, so
the guard can read it after the server has stopped.
"""

from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any

from starlette.routing import Match, Route
from starlette.types import ASGIApp, Message, Receive, Scope, Send

_lock = threading.Lock()
_hits: dict[tuple[str, str], int] = {}


def hits() -> list[dict[str, Any]]:
    with _lock:
        return [{"method": m, "path": p, "status": s} for (m, p), s in sorted(_hits.items())]


class RouteCoverageMiddleware:
    def __init__(self, app: ASGIApp, *, routes_app: Any, path: str = "") -> None:
        self.app = app
        self.routes_app = routes_app
        self.file = Path(path) if path else None

    def _route_path(self, scope: Scope) -> str | None:
        for route in self.routes_app.router.routes:
            if not isinstance(route, Route):
                continue
            match, _ = route.matches(scope)
            if match == Match.FULL:
                return route.path
        return None

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope.get("method") in {"HEAD", "OPTIONS"}:
            await self.app(scope, receive, send)
            return
        status: list[int] = []

        async def send_wrapper(message: Message) -> None:
            if message["type"] == "http.response.start":
                status.append(int(message["status"]))
            await send(message)

        try:
            await self.app(scope, receive, send_wrapper)
        finally:
            if status and status[0] < 400:
                self._record(scope, status[0])

    def _record(self, scope: Scope, status: int) -> None:
        path = self._route_path(scope)
        if path is None or path.startswith("/e2e/"):
            return
        key = (str(scope["method"]), path)
        with _lock:
            if key in _hits:
                return
            _hits[key] = status
            if self.file is not None:
                line = json.dumps({"method": key[0], "path": key[1], "status": status})
                with self.file.open("a", encoding="utf-8") as handle:
                    handle.write(line + "\n")
