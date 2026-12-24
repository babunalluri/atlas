"""Changes are saved before the response goes out.

FastAPI closes a ``yield`` dependency after the response is sent unless it is declared
with ``scope="function"``. For a database session that means the commit runs after the
client already got its 200 or 201: a failed commit would look like success. So every
request session closes, and commits, when the endpoint returns, except where the
response streams and still needs the session.
"""

from __future__ import annotations

import inspect

import pytest
from fastapi.routing import APIRoute
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event, select
from sqlalchemy.orm import Session, SessionTransaction
from starlette.responses import Response
from test_agent_settings import _headers, http_db  # noqa: F401

from app.db.models import TenantCredential
from app.main import app

# Streaming runs: the agent built from the session may use it while the response streams.
STREAMING = {
    ("POST", "/interfaces/agui/{kind}/{slug}"),
}


def _dependencies(dependant):  # type: ignore[no-untyped-def]
    for sub in dependant.dependencies:
        yield sub
        yield from _dependencies(sub)


def _yields(call) -> bool:  # type: ignore[no-untyped-def]
    return inspect.isasyncgenfunction(call) or inspect.isgeneratorfunction(call)


def test_every_request_session_commits_before_the_response():
    late = []
    streaming_seen = set()
    for route in app.routes:
        if not isinstance(route, APIRoute):
            continue
        for method in route.methods or ():
            for sub in _dependencies(route.dependant):
                module = getattr(sub.call, "__module__", "") or ""
                if not module.startswith("app.") or not _yields(sub.call):
                    continue
                if (method, route.path) in STREAMING:
                    streaming_seen.add((method, route.path))
                    continue
                if sub.scope != "function":
                    late.append(f"{method} {route.path} ({sub.call.__name__})")
    assert late == [], "sessions that commit after the response:\n" + "\n".join(late)
    # The allow-list names real routes (a renamed route must not silently leave it).
    assert streaming_seen == STREAMING


@pytest.mark.asyncio
async def test_the_commit_happens_before_the_response_is_sent(http_db, monkeypatch):  # noqa: F811
    """Ordering, not timing: Atlas's middleware can hide a late commit's error by luck."""
    events: list[str] = []
    send = Response.__call__

    # Only the commit of the session that saves the credential counts.
    def flushed(session, _context):  # type: ignore[no-untyped-def]
        if any(isinstance(row, TenantCredential) for row in session.new):
            session.info["saves_credential"] = True

    def committed(session):  # type: ignore[no-untyped-def]
        if session.info.pop("saves_credential", False):
            events.append("commit")

    async def recording_send(self, scope, receive, send_):  # type: ignore[no-untyped-def]
        events.append("response")
        await send(self, scope, receive, send_)

    event.listen(Session, "after_flush", flushed)
    event.listen(Session, "after_commit", committed)
    monkeypatch.setattr(Response, "__call__", recording_send)
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            made = await client.post(
                "/admin/credentials",
                json={"name": "Saved first", "provider": "openai", "value": "sk-test-0123456789"},
                headers=_headers(http_db["tenant_id"]),
            )
    finally:
        event.remove(Session, "after_flush", flushed)
        event.remove(Session, "after_commit", committed)
    assert made.status_code == 201
    assert events == ["commit", "response"], events


@pytest.mark.asyncio
async def test_a_failed_commit_is_an_error_not_a_success(http_db, monkeypatch):  # noqa: F811
    def refuse(self, *args, **kwargs):  # type: ignore[no-untyped-def]
        raise RuntimeError("commit refused")

    # `async with session.begin()` commits through the sync transaction.
    monkeypatch.setattr(SessionTransaction, "commit", refuse)
    admin = _headers(http_db["tenant_id"])
    transport = ASGITransport(app=app, raise_app_exceptions=False)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post(
            "/admin/credentials",
            json={"name": "Never saved", "provider": "openai", "value": "sk-test-0123456789"},
            headers=admin,
        )
    assert response.status_code == 500
    monkeypatch.undo()
    async with http_db["factory"]() as session:
        assert (await session.scalars(select(TenantCredential))).all() == []


@pytest.mark.asyncio
async def test_updates_return_the_new_updated_at(http_db):  # noqa: F811
    """updated_at is set by the database: an update must return it, not fail reading it."""
    admin = _headers(http_db["tenant_id"])
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        made = await client.post(
            "/admin/wings", json={"name": "Front desk", "slug": "front-desk"}, headers=admin
        )
        assert made.status_code == 201, made.text
        changed = await client.patch(
            f"/admin/wings/{made.json()['id']}", json={"intro": "Hello"}, headers=admin
        )
    assert changed.status_code == 200, changed.text
    assert changed.json()["intro"] == "Hello" and changed.json()["updated_at"]
