"""Tidying a person's memories is a model call like any run: the workspace's own models,
its own key first, and only while it has credits; never a model the caller names freely."""

from __future__ import annotations

from typing import Any

import pytest
from httpx import ASGITransport, AsyncClient
from test_agent_settings import _headers, http_db  # noqa: F401

from app.billing.service import BillingError
from app.db.models import Role
from app.main import app


class _FakeDb:
    def get_user_memories(self, **_kwargs: Any) -> list[dict[str, Any]]:
        return [{"memory_id": "m1", "memory": "Likes tea", "topics": []}]


@pytest.fixture
def made(monkeypatch):
    """The model built and the MemoryManager made, recorded instead of called."""
    seen: dict[str, Any] = {"built": [], "managers": []}

    async def fake_build(self, version):
        seen["built"].append(version.model_id)
        if version.model_id not in {"openai:gpt-4.1-mini"}:
            raise ValueError(f"Model is not allowlisted: {version.model_id}")
        return f"model<{version.model_id}>"

    class _Manager:
        def __init__(self, **kwargs: Any) -> None:
            seen["managers"].append(kwargs)

        def optimize_memories(self, **_kwargs: Any) -> list[dict[str, Any]]:
            return [{"memory_id": "m2", "memory": "Likes tea", "topics": []}]

    monkeypatch.setattr("app.api.sessions.get_agno_db", lambda: _FakeDb())
    monkeypatch.setattr(
        "app.agent_runtime.factory.AgentFactoryService._build_model", fake_build
    )
    monkeypatch.setattr("agno.memory.MemoryManager", _Manager)
    return seen


async def _optimize(http_db, body: dict[str, Any]):  # noqa: F811
    headers = _headers(http_db["tenant_id"], user_id="member-1", role=Role.end_user)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as http:
        return await http.post("/api/memories/optimize", json=body, headers=headers)


@pytest.mark.asyncio
async def test_optimize_uses_the_workspace_model(http_db, made):  # noqa: F811
    response = await _optimize(http_db, {"apply": False})
    assert response.status_code == 200, response.text
    assert made["built"] == ["openai:gpt-4.1-mini"]
    assert made["managers"][0]["model"] == "model<openai:gpt-4.1-mini>"


@pytest.mark.asyncio
async def test_optimize_refuses_a_model_off_the_list(http_db, made):  # noqa: F811
    response = await _optimize(http_db, {"apply": False, "model": "openai:o1-pro"})
    assert response.status_code == 400
    assert response.json()["detail"] == "Model is not available"
    assert made["managers"] == []


@pytest.mark.asyncio
async def test_optimize_needs_credits(http_db, made, monkeypatch):  # noqa: F811
    async def broke(*_args: Any, **_kwargs: Any) -> None:
        raise BillingError("Out of credits")

    monkeypatch.setattr("app.billing.service.BillingService.assert_can_run", broke)
    response = await _optimize(http_db, {"apply": False})
    assert response.status_code == 402
    assert made["built"] == [] and made["managers"] == []


@pytest.mark.asyncio
async def test_a_model_that_fails_is_a_clear_error(http_db, made, monkeypatch):  # noqa: F811
    def failing(self: Any, **_kwargs: Any) -> list[dict[str, Any]]:
        raise RuntimeError("provider exploded at https://internal.example/v1")

    monkeypatch.setattr("agno.memory.MemoryManager.optimize_memories", failing)
    transport = ASGITransport(app=app, raise_app_exceptions=False)
    headers = _headers(http_db["tenant_id"], user_id="member-1", role=Role.end_user)
    async with AsyncClient(transport=transport, base_url="http://test") as http:
        response = await http.post("/api/memories/optimize", json={}, headers=headers)
    assert response.status_code == 502
    assert response.json()["detail"] == "The model could not summarize these memories"
