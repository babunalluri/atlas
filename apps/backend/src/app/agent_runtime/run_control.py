"""Atlas wrappers for Agno background runs, SSE resume, and cancel.

Keeps native AgentOS /agents/.../resume routes blocked; product traffic uses
/v1/... and /public/... paths with tenant-scoped factories.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import uuid
from collections import OrderedDict
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

from app.core.logging import get_logger

EventHandler = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]
logger = get_logger(__name__)
# Keeps background-run watchdogs alive until they finish.
_WATCHDOGS: set[asyncio.Future[None]] = set()


def _event_tools():
    from app.agent_runtime.agent_os import _event_payload, _normalize_event_name

    return _event_payload, _normalize_event_name


def _parse_agno_sse_chunk(chunk: str) -> dict[str, Any] | None:
    """Extract JSON payload from an Agno `event:/data:` SSE frame."""
    _, normalize = _event_tools()
    data_lines: list[str] = []
    for line in chunk.splitlines():
        if line.startswith("data:"):
            data_lines.append(line[5:].lstrip())
    if not data_lines:
        return None
    raw = "\n".join(data_lines).strip()
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return {"event": "RunContent", "content": raw}
    if isinstance(parsed, dict):
        return normalize(parsed)
    return {"event": "RunContent", "content": str(parsed)}


def _format_atlas_sse(payload: dict[str, Any]) -> bytes:
    event_index = payload.get("event_index")
    body = json.dumps(payload, default=str)
    if event_index is not None:
        return f"id: {event_index}\ndata: {body}\n\n".encode()
    return f"data: {body}\n\n".encode()


# Which conversation each run started here belongs to (run_id -> the run's
# tenant-prefixed session id). Agno's event buffer and cancellation work by
# run_id alone, across organizations: resume and cancel check this first.
_RUN_OWNERS: OrderedDict[str, str] = OrderedDict()
MAX_TRACKED_RUNS = 50_000


def remember_run(run_id: str, session_id: str) -> None:
    _RUN_OWNERS[run_id] = session_id
    _RUN_OWNERS.move_to_end(run_id)
    while len(_RUN_OWNERS) > MAX_TRACKED_RUNS:
        _RUN_OWNERS.popitem(last=False)


async def run_in_session(component: Any, run_id: str, session_id: str) -> bool:
    """Whether ``run_id`` is a run of the conversation ``session_id``."""
    owner = _RUN_OWNERS.get(run_id)
    if owner is not None:
        return owner == session_id
    # Started elsewhere (another worker, before a restart): only a run stored
    # in this conversation counts.
    if hasattr(component, "aget_run_output"):
        try:
            found = await component.aget_run_output(run_id=run_id, session_id=session_id)
        except Exception:  # noqa: BLE001
            return False
        return found is not None
    return False


async def _stop_after(component: Any, run_id: str, seconds: int) -> None:
    """Background runs outlive their request; they get the same time limit."""
    await asyncio.sleep(seconds)
    try:
        from agno.os.managers import event_buffer
        from agno.run.base import RunStatus

        status = event_buffer.get_run_status(run_id)
        if status in (RunStatus.completed, RunStatus.error, RunStatus.cancelled):
            return
    except Exception:  # noqa: BLE001
        logger.debug("run.watchdog_status_unknown", run_id=run_id)
    with contextlib.suppress(Exception):
        await _cancel(component, run_id)


async def iter_component_sse(
    component: Any,
    message: str,
    *,
    user_id: str,
    session_id: str,
    background: bool = False,
    run_id: str | None = None,
    event_handler: EventHandler | None = None,
    wall_seconds: int | None = None,
    session_state: dict[str, Any] | None = None,
) -> AsyncIterator[bytes]:
    """Stream a component run as Atlas SSE frames (optional Agno background)."""
    import inspect

    from app.core.settings import get_settings

    event_payload, _ = _event_tools()
    run_id = run_id or new_run_id()
    remember_run(run_id, session_id)
    run_kwargs: dict[str, Any] = {
        "stream": True,
        "stream_events": True,
        "user_id": user_id,
        "session_id": session_id,
        "background": background,
        "run_id": run_id,
    }
    if session_state is not None:
        run_kwargs["session_state"] = session_state

    limit = wall_seconds if wall_seconds is not None else get_settings().agent_run_wall_seconds
    if not hasattr(component, "arun"):
        raise RuntimeError("Runtime component does not expose arun")

    arun = component.arun
    try:
        signature = inspect.signature(arun)
        if not any(p.kind == inspect.Parameter.VAR_KEYWORD for p in signature.parameters.values()):
            run_kwargs = {
                key: value for key, value in run_kwargs.items() if key in signature.parameters
            }
    except (TypeError, ValueError):
        pass

    result = arun(message, **run_kwargs)
    if not hasattr(result, "__aiter__"):
        if hasattr(result, "__await__"):
            output = await result
            payload = event_payload(output)
            if event_handler:
                payload = await event_handler(payload)
            yield _format_atlas_sse(payload)
            return
        raise RuntimeError("arun did not return an async iterator")

    def to_payload(event: Any) -> dict[str, Any] | None:
        if isinstance(event, (bytes, bytearray)):
            event = event.decode()
        if isinstance(event, str):
            return _parse_agno_sse_chunk(event)
        return event_payload(event)

    if background:
        watchdog = asyncio.ensure_future(_stop_after(component, run_id, limit))
        _WATCHDOGS.add(watchdog)
        watchdog.add_done_callback(_WATCHDOGS.discard)
        # A background run goes on when the caller goes away (a closed tab, a
        # dropped connection), so its events are read and recorded here, not by
        # the caller: its usage is charged, and its conversation and trace see
        # its end, whoever is still listening.
        frames: asyncio.Queue[bytes | None] = asyncio.Queue()
        pump = asyncio.ensure_future(
            _record_background_run(result, to_payload, event_handler, frames)
        )
        _PUMPS.add(pump)
        pump.add_done_callback(_PUMPS.discard)
        while (frame := await frames.get()) is not None:
            yield frame
        return

    terminal = False
    try:
        async with asyncio.timeout(limit):
            async for event in result:
                payload = to_payload(event)
                if payload is None:
                    continue
                terminal = terminal or payload.get("event") in _TERMINAL_EVENTS
                if event_handler:
                    payload = await event_handler(payload)
                yield _format_atlas_sse(payload)
    except TimeoutError:
        payload = {
            "event": "RunError",
            "error": f"Agent run exceeded {limit}s wall clock",
        }
        if event_handler:
            payload = await event_handler(payload)
        yield _format_atlas_sse(payload)
        return

    if not terminal:
        payload = {"event": "RunCompleted"}
        if event_handler:
            payload = await event_handler(payload)
        yield _format_atlas_sse(payload)


_TERMINAL_EVENTS = {"RunCompleted", "RunError", "RunCancelled", "RunPaused"}
_PUMPS: set[asyncio.Future[None]] = set()


async def _record_background_run(
    result: Any,
    to_payload: Callable[[Any], dict[str, Any] | None],
    event_handler: EventHandler | None,
    frames: asyncio.Queue[bytes | None],
) -> None:
    """Read a background run to its end, recording each event and handing its
    frame to the caller's queue (which nobody may be reading any more)."""
    terminal = False
    try:
        async for event in result:
            payload = to_payload(event)
            if payload is None:
                continue
            terminal = terminal or payload.get("event") in _TERMINAL_EVENTS
            if event_handler:
                payload = await event_handler(payload)
            frames.put_nowait(_format_atlas_sse(payload))
        if not terminal:
            payload = {"event": "RunCompleted"}
            if event_handler:
                payload = await event_handler(payload)
            frames.put_nowait(_format_atlas_sse(payload))
    except Exception:  # noqa: BLE001
        logger.exception("run.background_record_failed")
        frames.put_nowait(
            _format_atlas_sse({"event": "RunError", "error": "The run failed"})
        )
    finally:
        frames.put_nowait(None)


async def iter_resume_sse(
    component: Any,
    *,
    run_id: str,
    session_id: str,
    user_id: str,
    last_event_index: int | None,
    event_handler: EventHandler | None = None,
) -> AsyncIterator[bytes]:
    """Replay/catch-up a background run using Agno's in-process event buffer."""
    from agno.os.managers import event_buffer, sse_subscriber_manager
    from agno.run.base import RunStatus

    event_payload, _ = _event_tools()
    buffer_status = event_buffer.get_run_status(run_id)

    async def _emit(payload: dict[str, Any]) -> AsyncIterator[bytes]:
        if event_handler:
            payload = await event_handler(payload)
        yield _format_atlas_sse(payload)

    # The buffer is shared by every organization's runs: only this
    # conversation's own run may be followed.
    if buffer_status is not None and _RUN_OWNERS.get(run_id) != session_id:
        async for frame in _emit({"event": "RunError", "error": "Run not found"}):
            yield frame
        return

    if buffer_status is None:
        run_output = None
        if hasattr(component, "aget_run_output"):
            try:
                run_output = await component.aget_run_output(
                    run_id=run_id, session_id=session_id
                )
            except Exception:  # noqa: BLE001
                logger.exception("run.resume_fetch_failed")
                async for frame in _emit({"event": "RunError", "error": "Run not found"}):
                    yield frame
                return
        if run_output and getattr(run_output, "events", None):
            async for frame in _emit(
                {
                    "event": "replay",
                    "run_id": run_id,
                    "status": getattr(
                        getattr(run_output, "status", None), "value", "unknown"
                    ),
                    "total_events": len(run_output.events),
                }
            ):
                yield frame
            for idx, event in enumerate(run_output.events):
                payload = event_payload(event)
                payload["event_index"] = idx
                payload.setdefault("run_id", run_id)
                async for frame in _emit(payload):
                    yield frame
            return
        async for frame in _emit({"event": "RunError", "error": "Run not found"}):
            yield frame
        return

    finished = buffer_status in (
        RunStatus.completed,
        RunStatus.error,
        RunStatus.cancelled,
        RunStatus.paused,
    )
    if finished:
        missed = event_buffer.get_events(run_id, last_event_index=last_event_index)
        async for frame in _emit(
            {
                "event": "replay",
                "run_id": run_id,
                "status": buffer_status.value,
                "total_events": len(missed),
            }
        ):
            yield frame
        for ev_index, buffered in missed:
            payload = event_payload(buffered)
            payload["event_index"] = ev_index
            payload.setdefault("run_id", run_id)
            async for frame in _emit(payload):
                yield frame
        return

    queue = sse_subscriber_manager.subscribe(run_id)
    try:
        missed = event_buffer.get_events(run_id, last_event_index)
        last_replayed = last_event_index if last_event_index is not None else -1
        if missed:
            async for frame in _emit(
                {
                    "event": "catch_up",
                    "run_id": run_id,
                    "total_events": len(missed),
                }
            ):
                yield frame
            for ev_index, buffered in missed:
                payload = event_payload(buffered)
                payload["event_index"] = ev_index
                payload.setdefault("run_id", run_id)
                last_replayed = max(last_replayed, ev_index)
                async for frame in _emit(payload):
                    yield frame
        else:
            async for frame in _emit({"event": "subscribed", "run_id": run_id}):
                yield frame

        while True:
            item = await queue.get()
            if item is None:
                break
            ev_index: int | None = None
            if isinstance(item, tuple) and len(item) == 2:
                # Agno publishes each live event as (index, its SSE text).
                ev_index, item = item
                if ev_index is not None and ev_index <= last_replayed:
                    continue
            if isinstance(item, str):
                parsed = _parse_agno_sse_chunk(item)
                if parsed is None:
                    continue
                payload = parsed
            else:
                payload = event_payload(item)
            if ev_index is not None:
                payload["event_index"] = ev_index
                last_replayed = max(last_replayed, ev_index)
            payload.setdefault("run_id", run_id)
            async for frame in _emit(payload):
                yield frame
            # A flow's steps and a team's members end their own runs on the way:
            # only the followed run's end is the end.
            if payload.get("run_id") == run_id and payload.get("event") in {
                "RunCompleted",
                "RunError",
                "RunCancelled",
                "RunPaused",
            }:
                break
    finally:
        sse_subscriber_manager.unsubscribe(run_id, queue)


async def cancel_component_run(component: Any, run_id: str, *, session_id: str) -> bool:
    """Cancel a run of the conversation ``session_id`` (never another one's)."""
    if not await run_in_session(component, run_id, session_id):
        return False
    return await _cancel(component, run_id)


async def _cancel(component: Any, run_id: str) -> bool:
    if hasattr(component, "acancel_run"):
        return bool(await component.acancel_run(run_id=run_id))
    try:
        from agno.run.cancel import acancel_run

        await acancel_run(run_id)
        return True
    except Exception:  # noqa: BLE001
        return False


def new_run_id() -> str:
    return str(uuid.uuid4())
