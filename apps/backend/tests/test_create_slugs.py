"""Regression: creating a team, flow or tool with a taken slug (or a team with a
malformed one) crashed with a server error instead of saying what was wrong."""

from __future__ import annotations

import pytest
from httpx import ASGITransport, AsyncClient
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)
from test_tool_definitions import tool_values

from app.main import app


@pytest.fixture(autouse=True)
def public_dns(monkeypatch):
    async def fake_resolve(host: str, port: int) -> set[str]:
        return {"93.184.216.34"}

    monkeypatch.setattr("app.tools.registry._resolve", fake_resolve)


@pytest.mark.asyncio
async def test_taken_and_malformed_slugs_are_refused_not_crashes(http_db):  # noqa: F811
    admin = _headers(http_db["tenant_id"])
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        bad = await client.post(
            "/admin/teams", json={"slug": "Bad Slug", "name": "x"}, headers=admin
        )
        assert bad.status_code == 400
        assert "Slug must be" in bad.json()["detail"]

        for path, body, noun in (
            ("/admin/teams", {"slug": "front-desk", "name": "Front desk"}, "team"),
            ("/admin/workflows", {"slug": "intake", "name": "Intake"}, "flow"),
            ("/admin/tools", tool_values(slug="lookup"), "tool"),
        ):
            first = await client.post(path, json=body, headers=admin)
            assert first.status_code == 201, first.text
            again = await client.post(path, json=body, headers=admin)
            assert again.status_code == 409, (path, again.text)
            assert again.json() == {"detail": f"A {noun} with that slug already exists"}
