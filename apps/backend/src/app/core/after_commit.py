"""Work that may only happen once a transaction has really committed.

Pushes and emails describe saved changes, so they wait for the commit: if the
transaction rolls back, they never start. Each job runs as its own task, and
a failing job is logged, never raised into the request that caused it.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any

from sqlalchemy import event as sa_event
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logging import get_logger

logger = get_logger(__name__)

Job = Callable[[], Awaitable[Any]]
_KEY = "after_commit_jobs"
_BATCHES = "after_commit_batches"
_tasks: set[asyncio.Task[Any]] = set()


def run_after_commit(session: AsyncSession, job: Job, *, name: str = "job") -> None:
    """Start ``job()`` after this session's transaction commits; drop it on rollback."""
    jobs: list[tuple[str, Job]] = session.info.setdefault(_KEY, [])
    jobs.append((name, job))
    if len(jobs) > 1:
        return  # listeners are already waiting for this transaction

    def _after_commit(_sync_session: Any) -> None:
        pending = session.info.pop(_KEY, [])
        session.info.pop(_BATCHES, None)
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        for job_name, pending_job in pending:
            task = loop.create_task(_run(job_name, pending_job))
            _tasks.add(task)
            task.add_done_callback(_tasks.discard)

    def _after_rollback(_sync_session: Any) -> None:
        session.info.pop(_KEY, None)
        session.info.pop(_BATCHES, None)

    sa_event.listen(session.sync_session, "after_commit", _after_commit, once=True)
    sa_event.listen(session.sync_session, "after_rollback", _after_rollback, once=True)


def batch_after_commit(
    session: AsyncSession, name: str, flush: Callable[[list[Any]], Awaitable[Any]]
) -> list[Any]:
    """A list for this transaction; after commit, ``flush`` gets everything added to it."""
    batches: dict[str, list[Any]] = session.info.setdefault(_BATCHES, {})
    if name not in batches:
        items: list[Any] = []
        batches[name] = items
        run_after_commit(session, lambda: flush(items), name=name)
    return batches[name]


async def _run(name: str, job: Job) -> None:
    try:
        await job()
    except Exception as exc:
        logger.warning("after_commit_failed", job=name, error=str(exc)[:300])


async def drain() -> None:
    """Wait for jobs started by recent commits (tests and shutdown)."""
    while _tasks:
        await asyncio.gather(*list(_tasks), return_exceptions=True)
