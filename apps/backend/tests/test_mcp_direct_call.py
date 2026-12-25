"""MCP tools outside an agent run: the test panel, flow tool steps and the wing API.

An MCP toolkit has functions only while connected. A direct call used to see none, so
an MCP tool could never be tested or called directly. Each call now connects, calls
and closes inside its own task. Names stay as the server publishes them.
"""

from __future__ import annotations

import uuid
from types import SimpleNamespace

import pytest
from mcp.types import TextContent

from app.tools.direct_call import (
    DirectCallError,
    describe_tool_functions,
    invoke_tool_function,
    prepare_tool_function,
)
from app.tools.providers import MCPConfig, MCPProvider

ORDER_SCHEMA = {
    "type": "object",
    "properties": {"order": {"type": "string"}},
    "required": ["order"],
}


class _Session:
    def __init__(self, log: list[str]) -> None:
        self.log = log

    async def initialize(self) -> None:
        self.log.append("connect")

    async def list_tools(self) -> SimpleNamespace:
        return SimpleNamespace(
            tools=[
                SimpleNamespace(name=name, description=f"{name} it", inputSchema=ORDER_SCHEMA)
                for name in ("lookup_order", "cancel_order", "not_selected")
            ]
        )

    async def send_ping(self) -> None:
        return None

    async def call_tool(self, name: str, arguments: dict) -> SimpleNamespace:
        self.log.append(f"call {name}")
        # The shape Agno reads, whichever mcp release is installed.
        return SimpleNamespace(
            content=[TextContent(type="text", text=f"{name}: {arguments['order']} shipped")],
            isError=False,
        )


def _toolkit(log: list[str]):
    config = MCPConfig.model_validate(
        {
            "url": "https://mcp.example.com/mcp",
            "include_tools": ["lookup_order", "cancel_order"],
        }
    )
    toolkit = MCPProvider()._toolkit(config, {}, "")
    real_close = toolkit.close

    async def connect() -> None:
        toolkit.session = _Session(log)
        await toolkit.initialize()

    async def close() -> None:
        if toolkit._initialized:
            log.append("close")
        await real_close()

    toolkit._connect = connect
    toolkit.close = close
    return toolkit


@pytest.fixture
def mcp_tool(monkeypatch):
    log: list[str] = []
    toolkit = _toolkit(log)

    async def build_tool(self, binding, *, prefer_draft=False):
        return [toolkit]

    monkeypatch.setattr(
        "app.agent_runtime.factory.AgentFactoryService._build_tool", build_tool
    )
    tool = SimpleNamespace(id=uuid.uuid4(), active=True, approval_required=False)
    return tool, log


@pytest.mark.asyncio
async def test_an_mcp_tools_names_are_the_servers_own():
    log: list[str] = []
    toolkit = _toolkit(log)
    await toolkit.connect()
    try:
        assert sorted(toolkit.functions) == ["cancel_order", "lookup_order"]
    finally:
        await toolkit.close()


@pytest.mark.asyncio
async def test_an_mcp_tool_can_be_described_and_called_directly(mcp_tool, session, tenant_a):
    tool, log = mcp_tool
    described = await describe_tool_functions(session, tenant_a, tool)
    assert [item["name"] for item in described] == ["cancel_order", "lookup_order"]
    lookup = next(item for item in described if item["name"] == "lookup_order")
    assert lookup["parameters"] == ORDER_SCHEMA
    assert lookup["requires_approval"] is False
    # Cancelling doesn't read as a lookup: it waits for a person.
    assert next(i for i in described if i["name"] == "cancel_order")["requires_approval"]
    # Reading the functions connected once and let go.
    assert log == ["connect", "close"]

    log.clear()
    target = await prepare_tool_function(session, tenant_a, tool, "lookup_order")
    assert log == ["connect", "close"]
    log.clear()
    result = await invoke_tool_function(target, {"order": "42"})
    assert result == "lookup_order: 42 shipped"
    # The call made its own connection and closed it.
    assert log == ["connect", "call lookup_order", "close"]

    with pytest.raises(DirectCallError, match="Bad arguments"):
        await invoke_tool_function(target, {"order": "42", "extra": 1})
    with pytest.raises(DirectCallError, match="Bad arguments"):
        await invoke_tool_function(target, {})
    with pytest.raises(DirectCallError) as refused:
        await prepare_tool_function(session, tenant_a, tool, "cancel_order")
    assert refused.value.status_code == 403
    confirmed = await prepare_tool_function(session, tenant_a, tool, "cancel_order", approved=True)
    assert await invoke_tool_function(confirmed, {"order": "7"}) == "cancel_order: 7 shipped"


@pytest.mark.asyncio
async def test_an_unreachable_mcp_server_is_a_clear_error(mcp_tool, monkeypatch, session, tenant_a):
    tool, _log = mcp_tool

    async def unreachable(self, force: bool = False) -> None:
        return None  # Agno logs the failure and returns without a session

    monkeypatch.setattr("agno.tools.mcp.MCPTools.connect", unreachable)
    with pytest.raises(DirectCallError, match="Could not connect to the MCP server") as failed:
        await describe_tool_functions(session, tenant_a, tool)
    assert failed.value.status_code == 502


@pytest.mark.asyncio
async def test_a_failed_mcp_connection_is_let_go_cleanly(monkeypatch, session, tenant_a):
    """Agno leaves a half-open MCP client behind when connecting fails; its task group
    then cancelled the request that tried, turning a clear error into a 500."""
    import asyncio

    import httpx

    from app.tools import providers

    def redirecting_client(headers=None, timeout=None, auth=None):
        def answer(request: httpx.Request) -> httpx.Response:
            return httpx.Response(307, headers={"location": "https://elsewhere.example.org/mcp"})

        return httpx.AsyncClient(
            headers=headers, transport=httpx.MockTransport(answer), follow_redirects=False
        )

    monkeypatch.setattr(providers, "no_redirect_mcp_client", redirecting_client)
    config = MCPConfig.model_validate(
        {"url": "https://mcp.example.com/mcp", "include_tools": ["lookup_order"]}
    )
    toolkit = MCPProvider()._toolkit(config, {}, "")

    async def build_tool(self, binding, *, prefer_draft=False):
        return [toolkit]

    monkeypatch.setattr(
        "app.agent_runtime.factory.AgentFactoryService._build_tool", build_tool
    )
    tool = SimpleNamespace(id=uuid.uuid4(), active=True, approval_required=False)

    async def request() -> str:
        try:
            await describe_tool_functions(session, tenant_a, tool)
        except DirectCallError as exc:
            # The request goes on to answer: nothing left behind cancels it.
            await asyncio.sleep(0.05)
            return f"{exc.status_code} {exc}"
        return "connected"

    assert await asyncio.wait_for(asyncio.create_task(request()), 10) == (
        "502 Could not connect to the MCP server"
    )
