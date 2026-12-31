"""Command's tool features: category, the Test Tool panel and the Python tool generator."""

from __future__ import annotations

import pytest
from httpx import ASGITransport, AsyncClient
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)
from test_tool_definitions import tool_values

from app.db.models import AuditEvent, Role
from app.main import app
from app.tools.assist import GeneratedPythonTool, check_source
from app.tools.sandbox.orchestrator import SandboxRunResult

LIVE = 'async def greet(ctx, name: str):\n    """Say hello."""\n    return "live " + name\n'
DRAFT = (
    'async def greet(ctx, name: str, shout: bool = False):\n'
    '    """Say hello."""\n'
    '    return "draft " + name\n\n'
    'async def refund(ctx, order_id: str):\n'
    '    """Refund an order."""\n'
    '    return {"refunded": order_id}\n'
)


def _python_tool(source: str, *, capabilities=None, slug="greeter"):
    config = {"source_code": source, "settings": {}, "dependencies": []}
    if capabilities is not None:
        config["capabilities"] = capabilities
    return {"name": "Greeter", "slug": slug, "kind": "tenant_python", "config": config}


@pytest.fixture(autouse=True)
def public_dns(monkeypatch):
    async def fake_resolve(host: str, port: int) -> set[str]:
        return {"93.184.216.34"}

    monkeypatch.setattr("app.tools.registry._resolve", fake_resolve)


@pytest.fixture
def sandbox_calls(monkeypatch):
    calls = []

    async def fake_run(self, request):
        calls.append(request)
        if request.arguments.get("name") == "boom":
            return SandboxRunResult(
                ok=False,
                error="ValueError: upstream said no",
                trace='Traceback (most recent call last):\n  File "tool.py", line 3, in greet',
            )
        return SandboxRunResult(ok=True, value={"source": request.source_code[:40]})

    monkeypatch.setattr("app.tools.sandbox.orchestrator.SandboxOrchestrator.run", fake_run)
    return calls


def test_check_source():
    assert check_source(DRAFT).functions == ["greet", "refund"]
    assert check_source(DRAFT).problem is None
    bad = check_source("import os\nasync def ok(ctx):\n    return 1\n")
    assert bad.functions == [] and bad.problem
    assert check_source("def helper():\n    return 1\n").problem


@pytest.mark.asyncio
async def test_tool_category_over_http(http_db):  # noqa: F811
    admin = _headers(http_db["tenant_id"])
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/admin/tools", json={**tool_values(), "category": "  CRM   data "}, headers=admin
        )
        assert created.status_code == 201, created.text
        tool_id = created.json()["id"]
        assert created.json()["category"] == "CRM data"
        await client.post(
            "/admin/tools",
            json={**tool_values(slug="other-lookup"), "category": "Billing"},
            headers=admin,
        )
        assert (await client.get("/admin/tools/categories", headers=admin)).json() == [
            "Billing",
            "CRM data",
        ]
        cleared = await client.patch(
            f"/admin/tools/{tool_id}", json={"category": ""}, headers=admin
        )
        assert cleared.status_code == 200, cleared.text
        assert cleared.json()["category"] is None
        renamed = await client.patch(
            f"/admin/tools/{tool_id}", json={"category": "CRM"}, headers=admin
        )
        assert renamed.json()["category"] == "CRM"
        # Changing something else keeps the category.
        kept = await client.patch(f"/admin/tools/{tool_id}", json={"name": "Lookup"}, headers=admin)
        assert kept.json()["category"] == "CRM"
        cloned = await client.post(f"/admin/tools/{tool_id}/clone", headers=admin)
        assert cloned.json()["category"] == "CRM"

        end_user = _headers(http_db["tenant_id"], "end-1", Role.end_user)
        assert (await client.get("/admin/tools/categories", headers=end_user)).status_code == 403


@pytest.mark.asyncio
async def test_run_tool_draft_and_live(http_db, sandbox_calls):  # noqa: F811
    admin = _headers(http_db["tenant_id"])
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post("/admin/tools", json=_python_tool(LIVE), headers=admin)
        assert created.status_code == 201, created.text
        tool_id = created.json()["id"]

        # Nothing published yet: only the draft can be tested.
        not_live = await client.post(
            f"/admin/tools/{tool_id}/run",
            json={"function": "greet", "arguments": {"name": "Ann"}},
            headers=admin,
        )
        assert not_live.status_code == 422
        draft_run = await client.post(
            f"/admin/tools/{tool_id}/run",
            json={"function": "greet", "arguments": {"name": "Ann"}, "version": "draft"},
            headers=admin,
        )
        assert draft_run.status_code == 200, draft_run.text
        assert draft_run.json()["ok"] is True

        publish = await client.post(f"/admin/tools/{tool_id}/publish", headers=admin)
        assert publish.status_code == 200, publish.text
        edited = await client.patch(
            f"/admin/tools/{tool_id}", json={"config": _python_tool(DRAFT)["config"]}, headers=admin
        )
        assert edited.status_code == 200, edited.text

        functions = await client.get(
            f"/admin/tools/{tool_id}/functions?version=draft", headers=admin
        )
        assert [f["name"] for f in functions.json()["functions"]] == ["greet", "refund"]
        live_functions = await client.get(f"/admin/tools/{tool_id}/functions", headers=admin)
        assert [f["name"] for f in live_functions.json()["functions"]] == ["greet"]

        sandbox_calls.clear()
        live = await client.post(
            f"/admin/tools/{tool_id}/run",
            json={"function": "greet", "arguments": {"name": "Ann"}},
            headers=admin,
        )
        draft = await client.post(
            f"/admin/tools/{tool_id}/run",
            json={"function": "greet", "arguments": {"name": "Bo"}, "version": "draft"},
            headers=admin,
        )
        assert live.json()["ok"] and draft.json()["ok"]
        assert [c.source_code for c in sandbox_calls] == [LIVE, DRAFT]
        assert [c.arguments for c in sandbox_calls] == [{"name": "Ann"}, {"name": "Bo"}]

        # The tool's own failure is a result, not an HTTP error.
        failed = await client.post(
            f"/admin/tools/{tool_id}/run",
            json={"function": "greet", "arguments": {"name": "boom"}},
            headers=admin,
        )
        assert failed.status_code == 200
        assert failed.json()["ok"] is False
        # Its builders see where it broke; callers (agents, wings) get the message alone.
        assert failed.json()["error"] == (
            "ValueError: upstream said no\n"
            'Traceback (most recent call last):\n  File "tool.py", line 3, in greet'
        )

        unknown = await client.post(
            f"/admin/tools/{tool_id}/run", json={"function": "nope"}, headers=admin
        )
        assert unknown.status_code == 404
        bad_args = await client.post(
            f"/admin/tools/{tool_id}/run",
            json={"function": "greet", "arguments": {"surprise": 1}},
            headers=admin,
        )
        assert bad_args.status_code == 400

        end_user = _headers(http_db["tenant_id"], "end-1", Role.end_user)
        denied = await client.post(
            f"/admin/tools/{tool_id}/run", json={"function": "greet"}, headers=end_user
        )
        assert denied.status_code == 403

    async with http_db["factory"]() as session:
        session.info["tenant_id"] = http_db["tenant_id"]
        from sqlalchemy import select

        runs = (
            await session.scalars(select(AuditEvent).where(AuditEvent.action == "tool.run"))
        ).all()
        assert len(runs) == 4
        assert {r.details["ok"] for r in runs} == {True, False}


@pytest.mark.asyncio
async def test_run_needs_confirm_for_approval_functions(http_db, sandbox_calls):  # noqa: F811
    admin = _headers(http_db["tenant_id"])
    caps = [
        {"name": "greet", "description": "Say hello", "mutating": False},
        {"name": "refund", "description": "Refund an order", "mutating": True},
    ]
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/admin/tools", json=_python_tool(DRAFT, capabilities=caps), headers=admin
        )
        assert created.status_code == 201, created.text
        tool_id = created.json()["id"]
        functions = await client.get(
            f"/admin/tools/{tool_id}/functions?version=draft", headers=admin
        )
        flags = {f["name"]: f["requires_approval"] for f in functions.json()["functions"]}
        assert flags["refund"] is True

        refused = await client.post(
            f"/admin/tools/{tool_id}/run",
            json={"function": "refund", "arguments": {"order_id": "42"}, "version": "draft"},
            headers=admin,
        )
        assert refused.status_code == 403
        assert "Confirm" in refused.json()["detail"]
        assert sandbox_calls == []
        confirmed = await client.post(
            f"/admin/tools/{tool_id}/run",
            json={
                "function": "refund",
                "arguments": {"order_id": "42"},
                "version": "draft",
                "confirm": True,
            },
            headers=admin,
        )
        assert confirmed.status_code == 200, confirmed.text
        assert confirmed.json()["ok"] is True
        assert sandbox_calls[0].mutating is True

        # Approval is per function: the tool itself is not gated, so greet
        # runs without confirming, and read-only (no write calls).
        assert created.json()["approval_required"] is False
        greeted = await client.post(
            f"/admin/tools/{tool_id}/run",
            json={"function": "greet", "arguments": {"name": "Ann"}, "version": "draft"},
            headers=admin,
        )
        assert greeted.status_code == 200, greeted.text
        assert sandbox_calls[-1].mutating is False


@pytest.mark.asyncio
async def test_approval_flags_survive_saves(http_db, sandbox_calls):  # noqa: F811
    """The editor sends no capability list; approval_functions carries the flags."""
    admin = _headers(http_db["tenant_id"])
    config = {**_python_tool(DRAFT)["config"], "approval_functions": ["refund", "gone"]}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/admin/tools", json={**_python_tool(DRAFT), "config": config}, headers=admin
        )
        assert created.status_code == 201, created.text
        tool_id = created.json()["id"]
        saved = created.json()["config"]
        assert saved["approval_functions"] == ["refund"]
        assert {c["name"]: c["mutating"] for c in saved["capabilities"]} == {
            "greet": False,
            "refund": True,
        }

        # Re-save with an empty capability list, as the editor does.
        resaved = await client.patch(
            f"/admin/tools/{tool_id}",
            json={"config": {**config, "capabilities": [], "approval_functions": ["refund"]}},
            headers=admin,
        )
        caps = {c["name"]: c["mutating"] for c in resaved.json()["config"]["capabilities"]}
        assert caps == {"greet": False, "refund": True}

        published = await client.post(f"/admin/tools/{tool_id}/publish", headers=admin)
        assert published.status_code == 200, published.text
        live = await client.get(f"/admin/tools/{tool_id}/functions", headers=admin)
        flags = {f["name"]: f["requires_approval"] for f in live.json()["functions"]}
        assert flags == {"greet": False, "refund": True}

        # Unflag it: the next save clears the approval.
        cleared = await client.patch(
            f"/admin/tools/{tool_id}",
            json={"config": {**config, "capabilities": [], "approval_functions": []}},
            headers=admin,
        )
        assert cleared.json()["config"]["approval_functions"] == []

        # The admin's whole-tool switch still gates every function.
        gated = await client.patch(
            f"/admin/tools/{tool_id}", json={"approval_required": True}, headers=admin
        )
        assert gated.json()["approval_required"] is True
        refused = await client.post(
            f"/admin/tools/{tool_id}/run",
            json={"function": "greet", "arguments": {"name": "A"}, "version": "draft"},
            headers=admin,
        )
        assert refused.status_code == 403


@pytest.mark.asyncio
async def test_generate_python_tool(http_db, monkeypatch):  # noqa: F811
    admin = _headers(http_db["tenant_id"])
    prompts = []
    answers = iter(
        [
            GeneratedPythonTool(
                name="Order Lookup",
                description="Finds an order by id",
                category=" Orders ",
                source_code=DRAFT,
                settings={"base_url": "https://api.example.com"},
            ),
            GeneratedPythonTool(
                name="Bad", source_code="import subprocess\nasync def go(ctx):\n    return 1\n"
            ),
        ]
    )

    async def fake_structured(_session, _context, *, model_id, instructions, prompt, schema):
        prompts.append((instructions, prompt))
        assert schema is GeneratedPythonTool
        return next(answers)

    monkeypatch.setattr("app.teams.assist.run_structured", fake_structured)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        await client.post(
            "/admin/tools", json={**tool_values(), "category": "Orders"}, headers=admin
        )
        generated = await client.post(
            "/admin/tool-assist/generate-python",
            json={"prompt": "Look up an order by its id"},
            headers=admin,
        )
        assert generated.status_code == 200, generated.text
        body = generated.json()
        assert body["slug"] == "order-lookup" and body["category"] == "Orders"
        assert body["functions"] == ["greet", "refund"] and body["problem"] is None
        assert body["settings"] == {"base_url": "https://api.example.com"}
        assert "Existing categories: Orders" in prompts[0][1]
        assert "ctx.http" in prompts[0][0]

        rejected = await client.post(
            "/admin/tool-assist/generate-python",
            json={"prompt": "Run a shell command"},
            headers=admin,
        )
        assert rejected.status_code == 200
        assert rejected.json()["functions"] == [] and "subprocess" in rejected.json()["problem"]

        short = await client.post(
            "/admin/tool-assist/generate-python", json={"prompt": "hi"}, headers=admin
        )
        assert short.status_code == 422
        end_user = _headers(http_db["tenant_id"], "end-1", Role.end_user)
        denied = await client.post(
            "/admin/tool-assist/generate-python",
            json={"prompt": "Look up an order by its id"},
            headers=end_user,
        )
        assert denied.status_code == 403


def test_team_tools_keep_approval():
    """Agno teams ignore the approval marker on plain functions; we convert them."""
    from agno.tools.function import Function

    from app.tools.direct_call import collect_functions
    from app.tools.registry import approval, confirmable_tools

    async def refund(order_id: str) -> str:
        """Refund an order."""
        return order_id

    async def lookup(order_id: str) -> str:
        """Look up an order."""
        return order_id

    marked = approval(refund)
    # What an Agno 2.7 team does with a plain function: the marker is lost.
    assert not Function.from_callable(marked).requires_confirmation

    converted = confirmable_tools([marked, lookup])
    assert isinstance(converted[0], Function) and converted[0].requires_confirmation
    assert converted[0].name == "refund"
    assert converted[1] is lookup
    # Direct calls see the marker whether or not the tool was converted.
    for tools in ([marked, lookup], converted):
        found = collect_functions(tools, approval_required=False)
        assert found["refund"].requires_approval is True
        assert found["lookup"].requires_approval is False



@pytest.mark.asyncio
async def test_an_http_tools_config_can_be_changed_on_its_own(http_db):  # noqa: F811
    """A PATCH with only ``config`` used to be answered 200 and change nothing: the
    stored top-level fields were merged back in and won over the new config."""
    admin = _headers(http_db["tenant_id"])
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post("/admin/tools", json=tool_values(), headers=admin)
        assert created.status_code == 201, created.text
        tool_id = created.json()["id"]
        config = {
            "base_url": "https://api.example.com/v2",
            "method": "POST",
            "path": "/orders/{order_id}",
            "request_schema": {
                "type": "object",
                "properties": {"order_id": {"type": "string"}},
                "required": ["order_id"],
            },
        }
        changed = await client.patch(
            f"/admin/tools/{tool_id}", json={"config": config}, headers=admin
        )
        assert changed.status_code == 200, changed.text
        body = changed.json()
        assert body["base_url"] == "https://api.example.com/v2"
        assert body["http_method"] == "POST"
        assert body["path"] == "/orders/{order_id}"
        assert body["config"]["path"] == "/orders/{order_id}"
        assert body["request_schema"]["required"] == ["order_id"]
        # A write method always waits for approval.
        assert body["approval_required"] is True

        # The new config is what gets checked: a host outside the allowlist is refused.
        refused = await client.patch(
            f"/admin/tools/{tool_id}",
            json={"config": {**config, "base_url": "https://evil.example.org"}},
            headers=admin,
        )
        assert refused.status_code == 422, refused.text
        kept = await client.get(f"/admin/tools/{tool_id}", headers=admin)
        assert kept.json()["base_url"] == "https://api.example.com/v2"
        # Changing the top-level fields still works, as the editor sends them.
        legacy = await client.patch(
            f"/admin/tools/{tool_id}", json={"path": "/orders/{order_id}/status"}, headers=admin
        )
        assert legacy.json()["config"]["path"] == "/orders/{order_id}/status"
