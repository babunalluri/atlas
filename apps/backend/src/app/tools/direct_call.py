"""Call one function of a tenant tool directly, outside an agent run.

Used by the wing dashboard bridge and the wing API. The tool is built through the same factory
path as agent runs (credentials, outbound allowlist, sandbox), so a direct call
can do nothing an agent holding the tool could not. Functions that need human
approval are refused: those must run through a team or agent so the approval
flow applies.
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
from collections.abc import Callable
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import ToolDefinition
from app.tenancy.context import TenantContext
from app.tools.registry import marked_for_approval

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
    # JSON-schema parameters, when the entrypoint's signature doesn't say (MCP tools).
    parameters: dict[str, Any] | None = None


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
            # Plain functions carry Agno's approval marker instead of the flag.
            requires_approval=approval_required or marked_for_approval(item),
            description=str(getattr(item, "description", "") or ""),
        )
    return found


def _is_mcp_toolkit(item: Any) -> bool:
    # The toolkit was built by app.tools.providers, which bridged mcp's renamed names.
    try:
        from agno.tools.mcp import MCPTools, MultiMCPTools
    except ImportError:
        return False
    return isinstance(item, MCPTools | MultiMCPTools)


def _signature_from_schema(parameters: dict[str, Any]) -> inspect.Signature | None:
    """Keyword-only parameters for a JSON schema, so unknown or missing ones are refused."""
    properties = parameters.get("properties") or {}
    required = set(parameters.get("required") or [])
    if not isinstance(properties, dict) or not all(
        isinstance(name, str) and name.isidentifier() for name in properties
    ):
        return None
    return inspect.Signature(
        [
            inspect.Parameter(
                name,
                inspect.Parameter.KEYWORD_ONLY,
                default=inspect.Parameter.empty if name in required else None,
            )
            for name in properties
        ]
    )


async def _let_go(toolkit: Any) -> None:
    """Exit a half-open MCP connection in this task.

    Agno leaves a failed connection half open, and its close() skips a toolkit that
    never initialized. Left behind, the MCP client's task group cancels the request
    that tried. Leaving the session re-raises the cancellation the failed transport
    started; leaving the transport's own scope takes it back.
    """
    for name in ("_session_context", "_context"):
        entered = getattr(toolkit, name, None)
        setattr(toolkit, name, None)
        if entered is None:
            continue
        with contextlib.suppress(Exception, asyncio.CancelledError):
            await entered.__aexit__(None, None, None)
    toolkit.session = None
    task = asyncio.current_task()
    if task is not None and task.cancelling():
        # Someone else cancelled this task meanwhile: that one stands.
        raise asyncio.CancelledError


async def _connected(toolkit: Any) -> None:
    await toolkit.connect()
    if not getattr(toolkit, "_initialized", False):
        await _let_go(toolkit)
        raise DirectCallError("Could not connect to the MCP server", status_code=502)


async def _mcp_functions(toolkit: Any, *, approval_required: bool) -> dict[str, CallableFunction]:
    """An MCP toolkit has functions only while it is connected.

    Connect once to read them, then connect again for each call, inside the task that
    makes the call: the MCP client can't be closed from another task, and a flow
    prepares its tool steps long before it runs them.
    """
    await _connected(toolkit)
    try:
        listed = dict(toolkit.functions)
    finally:
        await toolkit.close()
    confirm = set(getattr(toolkit, "requires_confirmation_tools", None) or [])
    one_at_a_time = asyncio.Lock()

    def entrypoint_for(name: str, parameters: dict[str, Any]) -> Callable[..., Any]:
        async def call(**arguments: Any) -> Any:
            async with one_at_a_time:
                await _connected(toolkit)
                try:
                    function = toolkit.functions.get(name)
                    if function is None:
                        raise DirectCallError(
                            f"The MCP server no longer offers {name}", status_code=502
                        )
                    result = await function.entrypoint(**arguments)
                finally:
                    await toolkit.close()
            return getattr(result, "content", result)

        signature = _signature_from_schema(parameters)
        if signature is not None:
            call.__signature__ = signature  # type: ignore[attr-defined]
        return call

    found: dict[str, CallableFunction] = {}
    for name, function in listed.items():
        parameters = dict(function.parameters or {"type": "object", "properties": {}})
        found[name] = CallableFunction(
            name=name,
            entrypoint=entrypoint_for(name, parameters),
            requires_approval=approval_required
            or bool(getattr(function, "requires_confirmation", False))
            or name in confirm,
            description=str(function.description or ""),
            parameters=parameters,
        )
    return found


async def _build_functions(
    session: AsyncSession,
    context: TenantContext,
    tool: ToolDefinition,
    *,
    prefer_draft: bool = False,
) -> dict[str, CallableFunction]:
    from app.agent_runtime.factory import AgentFactoryService

    if not tool.active:
        raise DirectCallError("Tool is inactive", status_code=409)
    binding = SimpleNamespace(
        tool_definition_id=tool.id, tool_key=None, config={}, credential_id=None
    )
    try:
        built = await AgentFactoryService(session, context)._build_tool(
            binding, prefer_draft=prefer_draft
        )
    except Exception as exc:  # provider/config problems surface as one message
        raise DirectCallError(f"Tool could not be prepared: {exc}", status_code=422) from exc
    items = list(built) if isinstance(built, list | tuple) else [built]
    found = collect_functions(
        [item for item in items if not _is_mcp_toolkit(item)],
        approval_required=tool.approval_required,
    )
    for item in items:
        if _is_mcp_toolkit(item):
            found.update(
                await _mcp_functions(item, approval_required=tool.approval_required)
            )
    return found


async def describe_tool_functions(
    session: AsyncSession,
    context: TenantContext,
    tool: ToolDefinition,
    *,
    prefer_draft: bool = False,
) -> list[dict[str, Any]]:
    """Name, description, JSON-schema parameters and approval flag per function."""
    from agno.tools.function import Function

    built = await _build_functions(session, context, tool, prefer_draft=prefer_draft)
    described: list[dict[str, Any]] = []
    for name, fn in sorted(built.items()):
        if fn.parameters is not None:
            parameters, description = fn.parameters, fn.description
        else:
            try:
                parsed = Function.from_callable(fn.entrypoint)
                parameters = parsed.parameters
                description = fn.description or str(parsed.description or "")
            except Exception:  # odd signatures still get listed, just without a schema
                parameters, description = {"type": "object", "properties": {}}, fn.description
        described.append(
            {
                "name": name,
                "description": description.strip(),
                "parameters": parameters,
                "requires_approval": fn.requires_approval,
            }
        )
    return described


async def prepare_tool_function(
    session: AsyncSession,
    context: TenantContext,
    tool: ToolDefinition,
    function: str,
    *,
    prefer_draft: bool = False,
    approved: bool = False,
) -> CallableFunction:
    """Build the tool now and return one function, ready to invoke later.

    Flow steps call this while the flow is built (the DB session is open) and
    invoke the function when the step runs. ``approved`` is only for an admin
    who confirmed, in the tool test panel, a function that needs approval:
    that confirmation is the human approval.
    """
    functions = await _build_functions(session, context, tool, prefer_draft=prefer_draft)
    target = functions.get(function)
    if target is None:
        names = ", ".join(sorted(functions)) or "none"
        raise DirectCallError(f"Unknown function {function!r}. Available: {names}", status_code=404)
    if target.requires_approval and not approved:
        raise DirectCallError(
            "This function needs human approval. Run it through a team or agent instead.",
            status_code=403,
        )
    return target


def check_arguments(target: CallableFunction, arguments: dict[str, Any]) -> None:
    """Refuse unknown or missing arguments before anything runs.

    Sandboxed functions take ``**kwargs`` behind a declared signature, so a
    plain call would pass anything through; the declared signature is the
    contract, as it is when a model calls the tool.
    """
    try:
        signature = inspect.signature(target.entrypoint)
    except (TypeError, ValueError):
        return
    try:
        signature.bind(**arguments)
    except TypeError as exc:
        raise DirectCallError(f"Bad arguments for {target.name}: {exc}") from exc


async def invoke_tool_function(target: CallableFunction, arguments: dict[str, Any]) -> Any:
    if len(json.dumps(arguments, default=str).encode("utf-8")) > MAX_ARGUMENT_BYTES:
        raise DirectCallError("Tool arguments are too large")
    check_arguments(target, arguments)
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
        raise DirectCallError(f"Bad arguments for {target.name}: {exc}") from exc
    except TimeoutError as exc:
        raise DirectCallError("Tool call timed out", status_code=504) from exc
    return _jsonable(result)


async def call_tool_function(
    session: AsyncSession,
    context: TenantContext,
    tool: ToolDefinition,
    function: str,
    arguments: dict[str, Any],
) -> Any:
    if len(json.dumps(arguments, default=str).encode("utf-8")) > MAX_ARGUMENT_BYTES:
        raise DirectCallError("Tool arguments are too large")
    target = await prepare_tool_function(session, context, tool, function)
    return await invoke_tool_function(target, arguments)


def _jsonable(value: Any) -> Any:
    try:
        text = json.dumps(value, default=str)
    except (TypeError, ValueError):
        text = json.dumps(str(value))
    if len(text) > MAX_RESULT_CHARS:
        raise DirectCallError("Tool result is too large to return", status_code=502)
    return json.loads(text)
