"""Runtime pieces for flow steps that are not a single agent or team.

A tool step calls one function of a tenant tool with stored arguments. String
arguments may use two placeholders, filled when the step runs:

- ``{{input}}``: the flow's input message.
- ``{{previous}}``: the previous step's output.

Substitution is one pass, so text that arrives through a placeholder is never
read for placeholders again.
"""

from __future__ import annotations

import json
import re
from collections.abc import Awaitable, Callable
from typing import Any

from app.tools.direct_call import CallableFunction, DirectCallError, invoke_tool_function

PLACEHOLDER_RE = re.compile(r"\{\{\s*(input|previous)\s*\}\}")


def as_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if hasattr(value, "model_dump"):
        value = value.model_dump()
    try:
        return json.dumps(value, ensure_ascii=False, default=str)
    except (TypeError, ValueError):
        return str(value)


def fill_arguments(arguments: Any, *, flow_input: str, previous: str) -> Any:
    def substitute(match: re.Match[str]) -> str:
        return flow_input if match.group(1) == "input" else previous

    if isinstance(arguments, str):
        return PLACEHOLDER_RE.sub(substitute, arguments)
    if isinstance(arguments, list):
        return [
            fill_arguments(item, flow_input=flow_input, previous=previous) for item in arguments
        ]
    if isinstance(arguments, dict):
        return {
            key: fill_arguments(item, flow_input=flow_input, previous=previous)
            for key, item in arguments.items()
        }
    return arguments


def tool_step_executor(
    target: CallableFunction, arguments: dict[str, Any], *, step_name: str
) -> Callable[[Any], Awaitable[Any]]:
    """An Agno step executor that calls ``target`` once.

    A failed call stops the flow with a readable message rather than raising,
    so Agno does not retry a call that may already have had side effects.
    """
    from agno.workflow.types import StepOutput

    async def run(step_input: Any) -> Any:
        previous = step_input.get_last_step_content() or step_input.previous_step_content
        filled = fill_arguments(
            arguments, flow_input=as_text(step_input.input), previous=as_text(previous)
        )
        try:
            result = await invoke_tool_function(target, filled)
        except DirectCallError as exc:
            message = f"Tool step {step_name!r} failed: {exc}"
            return StepOutput(content=message, success=False, error=str(exc), stop=True)
        return StepOutput(content=result if isinstance(result, str) else as_text(result))

    return run
