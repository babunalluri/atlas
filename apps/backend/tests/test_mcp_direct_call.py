"""MCP tools keep the names their server publishes."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from mcp.types import TextContent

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


@pytest.mark.asyncio
async def test_an_mcp_tools_names_are_the_servers_own():
    log: list[str] = []
    toolkit = _toolkit(log)
    await toolkit.connect()
    try:
        assert sorted(toolkit.functions) == ["cancel_order", "lookup_order"]
    finally:
        await toolkit.close()
