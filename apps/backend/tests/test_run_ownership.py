"""Runs are followed, cancelled and run only by the people they belong to.

Agno's event buffer and cancellation work by run_id alone, across every
organization. Atlas records which conversation started each run and checks
it before a resume or a cancel.
"""

from __future__ import annotations

import json
import uuid

import pytest

from app.agent_runtime import run_control
from app.agent_runtime.run_control import (
    cancel_component_run,
    iter_component_sse,
    iter_resume_sse,
    run_in_session,
)

MINE = "tenant:A:session:mine"
THEIRS = "tenant:B:session:theirs"


class _Component:
    def __init__(self, stored: dict[tuple[str, str], object] | None = None) -> None:
        self.cancelled: list[str] = []
        self.stored = stored or {}

    async def acancel_run(self, run_id: str) -> bool:
        self.cancelled.append(run_id)
        return True

    async def aget_run_output(self, run_id: str, session_id: str):
        return self.stored.get((run_id, session_id))

    def arun(self, message, **kwargs):
        self.kwargs = kwargs

        async def events():
            yield {"event": "RunContent", "content": "hi"}
            yield {"event": "RunCompleted"}

        return events()


@pytest.fixture(autouse=True)
def _fresh_registry():
    run_control._RUN_OWNERS.clear()
    yield
    run_control._RUN_OWNERS.clear()


@pytest.mark.asyncio
async def test_runs_are_recorded_with_their_conversation(monkeypatch):
    monkeypatch.setattr(run_control, "_event_tools", lambda: (lambda e: dict(e), None))
    component = _Component()
    frames = [
        frame
        async for frame in iter_component_sse(
            component, "hello", user_id="tenant:A:user:u", session_id=MINE
        )
    ]
    run_id = component.kwargs["run_id"]
    assert run_id and frames
    assert await run_in_session(component, run_id, MINE)
    assert not await run_in_session(component, run_id, THEIRS)


@pytest.mark.asyncio
async def test_cancel_refuses_another_conversations_run():
    run_control.remember_run("run-b", THEIRS)
    component = _Component()
    assert await cancel_component_run(component, "run-b", session_id=MINE) is False
    assert component.cancelled == []
    assert await cancel_component_run(component, "run-b", session_id=THEIRS) is True
    # Unknown here (another worker, a restart): only a stored run of this conversation.
    stored = _Component(stored={("run-old", MINE): object()})
    assert await cancel_component_run(stored, "run-old", session_id=THEIRS) is False
    assert await cancel_component_run(stored, "run-old", session_id=MINE) is True
    assert await cancel_component_run(stored, "run-unknown", session_id=MINE) is False


@pytest.mark.asyncio
async def test_resume_replays_a_stored_run_of_this_conversation(monkeypatch):
    """Regression: the stored-run lookup passed ``user_id``, which Agno's
    ``aget_run_output`` doesn't take, so every finished run read "Run not found"."""
    from types import SimpleNamespace

    from agno.os.managers import event_buffer

    monkeypatch.setattr(event_buffer, "get_run_status", lambda run_id: None)
    monkeypatch.setattr(run_control, "_event_tools", lambda: (lambda e: dict(e), None))
    stored = SimpleNamespace(
        events=[{"event": "RunContent", "content": "kept"}],
        status=SimpleNamespace(value="completed"),
    )
    frames = [
        _data(frame)
        async for frame in iter_resume_sse(
            _Component(stored={("run-old", MINE): stored}),
            run_id="run-old",
            session_id=MINE,
            user_id="u",
            last_event_index=None,
        )
    ]
    assert frames[0]["event"] == "replay"
    assert frames[1]["content"] == "kept"


@pytest.mark.asyncio
async def test_resume_refuses_another_conversations_live_run(monkeypatch):
    from agno.os.managers import event_buffer
    from agno.run.base import RunStatus

    monkeypatch.setattr(event_buffer, "get_run_status", lambda run_id: RunStatus.completed)
    monkeypatch.setattr(
        event_buffer, "get_events", lambda run_id, last_event_index=None: [(0, {"secret": 1})]
    )
    monkeypatch.setattr(run_control, "_event_tools", lambda: (lambda e: dict(e), None))
    run_control.remember_run("run-b", THEIRS)
    frames = [
        _data(frame)
        async for frame in iter_resume_sse(
            _Component(), run_id="run-b", session_id=MINE, user_id="u", last_event_index=None
        )
    ]
    assert frames == [{"event": "RunError", "error": "Run not found"}]
    frames = [
        _data(frame)
        async for frame in iter_resume_sse(
            _Component(), run_id="run-b", session_id=THEIRS, user_id="u", last_event_index=None
        )
    ]
    assert any(frame.get("secret") == 1 for frame in frames)


def _data(frame: bytes) -> dict:
    line = next(part for part in frame.decode().splitlines() if part.startswith("data: "))
    return json.loads(line[6:])


@pytest.mark.asyncio
async def test_background_runs_are_stopped_at_the_time_limit(monkeypatch):
    component = _Component()
    monkeypatch.setattr(run_control.asyncio, "sleep", _no_wait)
    await run_control._stop_after(component, "run-x", 1)
    assert component.cancelled == ["run-x"]


async def _no_wait(_seconds):
    return None


@pytest.mark.asyncio
async def test_mcp_runs_check_access(session, tenant_a):
    """An MCP key of a member can't run an agent members may not run."""
    from app.api.mcp import _call_tool
    from app.db.models import Role
    from app.db.repositories import AgentRepository
    from app.tenancy.context import TenantContext

    session.info["tenant_id"] = tenant_a.tenant_id
    repo = AgentRepository(session, tenant_a)
    config = await repo.create_config(slug="payroll", name="Payroll")
    version = await repo.create_draft(
        config_id=config.id, instructions="hi", model_id="openai:gpt-4.1-mini", temperature=0.2
    )
    await repo.publish(version.id)
    member = TenantContext(
        tenant_id=tenant_a.tenant_id,
        user_id="member-1",
        role=Role.end_user,
        auth_org_id=tenant_a.auth_org_id,
        scopes=("mcp:run",),
        principal_type="service_account",
        api_key_id=uuid.uuid4(),
    )
    with pytest.raises(PermissionError):
        await _call_tool(
            "atlas_run_agent", {"config_id": str(config.id), "message": "hi"}, session, member
        )


@pytest.mark.asyncio
async def test_following_a_live_run_relays_its_events_to_its_own_end(monkeypatch):
    """Regression: Agno publishes live events as (index, SSE text); the relay sent
    that text on as the content of a RunContent event, and it stopped at the first
    RunCompleted even when that was a flow step's, not the flow's."""
    import asyncio

    from agno.os.managers import event_buffer, sse_subscriber_manager
    from agno.run.base import RunStatus

    def sse(payload: dict) -> str:
        return f"event: {payload['event']}\ndata: {json.dumps(payload)}\n\n"

    live: asyncio.Queue = asyncio.Queue()
    for index, payload in enumerate(
        [
            {"event": "StepStarted", "run_id": "flow-run", "step_name": "One"},
            {"event": "RunContent", "run_id": "step-run", "content": "hello"},
            {"event": "RunCompleted", "run_id": "step-run", "content": "hello"},
            {"event": "StepStarted", "run_id": "flow-run", "step_name": "Two"},
            {"event": "WorkflowCompleted", "run_id": "flow-run", "content": "done"},
            {"event": "RunContent", "run_id": "flow-run", "content": "never sent"},
        ],
        start=3,
    ):
        live.put_nowait((index, sse(payload)))
    live.put_nowait(None)

    monkeypatch.setattr(event_buffer, "get_run_status", lambda run_id: RunStatus.running)
    monkeypatch.setattr(event_buffer, "get_events", lambda run_id, last_event_index=None: [])
    monkeypatch.setattr(sse_subscriber_manager, "subscribe", lambda run_id: live)
    monkeypatch.setattr(sse_subscriber_manager, "unsubscribe", lambda run_id, queue: None)
    run_control.remember_run("flow-run", MINE)

    frames = [
        _data(frame)
        async for frame in iter_resume_sse(
            _Component(), run_id="flow-run", session_id=MINE, user_id="u", last_event_index=2
        )
    ]
    assert frames[0] == {"event": "subscribed", "run_id": "flow-run"}
    assert [(f["event"], f["run_id"], f.get("content")) for f in frames[1:]] == [
        ("StepStarted", "flow-run", None),
        ("RunContent", "step-run", "hello"),
        ("RunCompleted", "step-run", "hello"),
        ("StepStarted", "flow-run", None),
        ("RunCompleted", "flow-run", "done"),
    ]
    assert [f["event_index"] for f in frames[1:]] == [3, 4, 5, 6, 7]


@pytest.mark.asyncio
async def test_a_background_run_is_recorded_to_its_end_after_the_caller_leaves(monkeypatch):
    """Regression: a background run's events were recorded (usage charged, the
    conversation marked done) only while its caller read them; a run whose tab
    was closed went on but was never charged, and its conversation said
    "running" for good."""
    import asyncio

    monkeypatch.setattr(run_control, "_event_tools", lambda: (lambda e: dict(e), None))
    go_on = asyncio.Event()

    class _Slow(_Component):
        def arun(self, message, **kwargs):
            async def events():
                yield {"event": "RunStarted"}
                await go_on.wait()
                yield {"event": "RunContent", "content": "later"}
                yield {"event": "RunCompleted", "metrics": {"input_tokens": 9}}

            return events()

    recorded: list[str] = []

    async def record(payload):
        recorded.append(payload["event"])
        return payload

    stream = iter_component_sse(
        _Slow(), "hello", user_id="u", session_id=MINE, background=True, event_handler=record
    )
    first = await anext(stream)
    assert _data(first)["event"] == "RunStarted"
    await stream.aclose()  # the caller leaves
    go_on.set()
    for _ in range(50):
        if "RunCompleted" in recorded:
            break
        await asyncio.sleep(0.01)
    assert recorded == ["RunStarted", "RunContent", "RunCompleted"]


@pytest.mark.asyncio
async def test_a_background_run_still_streams_to_a_caller_who_stays(monkeypatch):
    monkeypatch.setattr(run_control, "_event_tools", lambda: (lambda e: dict(e), None))
    frames = [
        _data(frame)
        async for frame in iter_component_sse(
            _Component(), "hello", user_id="u", session_id=MINE, background=True
        )
    ]
    assert [frame["event"] for frame in frames] == ["RunContent", "RunCompleted"]
