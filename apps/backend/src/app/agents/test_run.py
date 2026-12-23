"""Run an agent once for the editor's Test dialog.

The run uses the admin's own runtime user and a throwaway session, is not
pinned to any conversation, and is bounded by a timeout. A run that stops for
human approval is reported as paused rather than left hanging.
"""

from __future__ import annotations

import asyncio
import json
import uuid
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.tenancy.context import TenantContext

TEST_TIMEOUT_SECONDS = 120
MAX_ARGUMENT_PREVIEW = 500


@dataclass
class ToolCallSummary:
    name: str
    arguments: str
    error: bool = False


@dataclass
class TestResult:
    status: str  # completed | paused
    content: str
    tool_calls: list[ToolCallSummary] = field(default_factory=list)
    input_tokens: int | None = None
    output_tokens: int | None = None
    duration_ms: int | None = None


def _text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if hasattr(value, "model_dump"):
        value = value.model_dump()
    try:
        return json.dumps(value, ensure_ascii=False, indent=2, default=str)
    except (TypeError, ValueError):
        return str(value)


def summarize(result: Any) -> TestResult:
    tool_calls = [
        ToolCallSummary(
            name=str(getattr(tool, "tool_name", "") or "tool"),
            arguments=_text(getattr(tool, "tool_args", None))[:MAX_ARGUMENT_PREVIEW],
            error=bool(getattr(tool, "tool_call_error", False)),
        )
        for tool in getattr(result, "tools", None) or []
    ]
    metrics = getattr(result, "metrics", None)
    duration = getattr(metrics, "duration", None) if metrics else None
    paused = bool(getattr(result, "is_paused", False))
    return TestResult(
        status="paused" if paused else "completed",
        content=(
            "The run stopped to wait for a human approval. Test approvals from the chat preview."
            if paused
            else _text(getattr(result, "content", None))
        ),
        tool_calls=tool_calls,
        input_tokens=getattr(metrics, "input_tokens", None) if metrics else None,
        output_tokens=getattr(metrics, "output_tokens", None) if metrics else None,
        duration_ms=int(duration * 1000) if isinstance(duration, int | float) else None,
    )


async def run_agent_test(
    session: AsyncSession, context: TenantContext, version_id: uuid.UUID, message: str
) -> TestResult:
    from app.agent_runtime.factory import AgentFactoryService, RuntimeRequest
    from app.agent_runtime.persistence import runtime_session_id, runtime_user_id

    session_id = f"agent-test-{uuid.uuid4()}"
    agent = await AgentFactoryService(session, context).create(
        RuntimeRequest(
            version_id=version_id, session_id=session_id, preview=True, pin_session=False
        )
    )
    result = await asyncio.wait_for(
        agent.arun(
            message,
            stream=False,
            user_id=runtime_user_id(context),
            session_id=runtime_session_id(context, session_id),
        ),
        timeout=TEST_TIMEOUT_SECONDS,
    )
    return summarize(result)
