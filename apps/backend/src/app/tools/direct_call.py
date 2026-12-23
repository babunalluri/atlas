"""Call one function of a tenant tool directly, outside an agent run.

Used by the wing dashboard bridge. The tool is built through the same factory
path as agent runs (credentials, outbound allowlist, sandbox), so a direct call
can do nothing an agent holding the tool could not. Functions that need human
approval are refused: those must run through a team or agent so the approval
flow applies.
"""

from __future__ import annotations

import asyncio
import inspect
import json
from collections.abc import Callable
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import ToolDefinition
from app.tenancy.context import TenantContext

MAX_ARGUMENT_BYTES = 64 * 1024
MAX_RESULT_CHARS = 200_000
CALL_TIMEOUT_SECONDS = 60


class DirectCallError(Exception):
    def __init__(self, message: str, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.status_code = status_code


@dataclass(frozen=True)
class CallableFunction:
    name: str
    entrypoint: Callable[..., Any]
    requires_approval: bool
    description: str


def collect_functions(built: Any, *, approval_required: bool) -> dict[str, CallableFunction]:
    """Flatten what a provider built (toolkit, Function, callable, or a list)."""
    items = built if isinstance(built, list | tuple) else [built]
    found: dict[str, CallableFunction] = {}
    for item in items:
        functions = getattr(item, "functions", None)
        if isinstance(functions, dict):
            if not functions and hasattr(item, "get_functions"):
                functions = item.get_functions() or {}
            confirm = set(getattr(item, "requires_confirmation_tools", None) or [])
            for name, function in functions.items():
                found[name] = CallableFunction(
                    name=name,
                    entrypoint=function.entrypoint,
                    requires_approval=approval_required
                    or bool(getattr(function, "requires_confirmation", False))
                    or name in confirm,
                    description=str(getattr(function, "description", "") or ""),
                )
            continue
        entrypoint = getattr(item, "entrypoint", None)
        name = getattr(item, "name", None) or getattr(item, "__name__", None)
        if entrypoint is None and callable(item):
            entrypoint = item
        if entrypoint is None or not name:
            continue
        found[str(name)] = CallableFunction(
            name=str(name),
            entrypoint=entrypoint,
            requires_approval=approval_required
            or bool(getattr(item, "requires_confirmation", False)),
            description=str(getattr(item, "description", "") or ""),
        )
    return found


async def call_tool_function(
    session: AsyncSession,
    context: TenantContext,
    tool: ToolDefinition,
    function: str,
    arguments: dict[str, Any],
) -> Any:
    from app.agent_runtime.factory import AgentFactoryService

    if not tool.active:
        raise DirectCallError("Tool is inactive", status_code=409)
    if len(json.dumps(arguments, default=str).encode("utf-8")) > MAX_ARGUMENT_BYTES:
        raise DirectCallError("Tool arguments are too large")
    binding = SimpleNamespace(
        tool_definition_id=tool.id, tool_key=None, config={}, credential_id=None
    )
    try:
        built = await AgentFactoryService(session, context)._build_tool(binding)
    except Exception as exc:  # provider/config problems surface as one message
        raise DirectCallError(f"Tool could not be prepared: {exc}", status_code=422) from exc
    functions = collect_functions(built, approval_required=tool.approval_required)
    target = functions.get(function)
    if target is None:
        names = ", ".join(sorted(functions)) or "none"
        raise DirectCallError(f"Unknown function {function!r}. Available: {names}", status_code=404)
    if target.requires_approval:
        raise DirectCallError(
            "This function needs human approval. Run it through a team or agent instead.",
            status_code=403,
        )
    try:
        if inspect.iscoroutinefunction(target.entrypoint):
            result = await asyncio.wait_for(
                target.entrypoint(**arguments), timeout=CALL_TIMEOUT_SECONDS
            )
        else:
            # Sync tools often do blocking HTTP; keep them off the event loop.
            result = await asyncio.wait_for(
                asyncio.to_thread(target.entrypoint, **arguments),
                timeout=CALL_TIMEOUT_SECONDS,
            )
        if inspect.isawaitable(result):
            result = await asyncio.wait_for(result, timeout=CALL_TIMEOUT_SECONDS)
    except TypeError as exc:
        raise DirectCallError(f"Bad arguments for {function}: {exc}") from exc
    except TimeoutError as exc:
        raise DirectCallError("Tool call timed out", status_code=504) from exc
    return _jsonable(result)


def _jsonable(value: Any) -> Any:
    try:
        text = json.dumps(value, default=str)
    except (TypeError, ValueError):
        text = json.dumps(str(value))
    if len(text) > MAX_RESULT_CHARS:
        raise DirectCallError("Tool result is too large to return", status_code=502)
    return json.loads(text)
