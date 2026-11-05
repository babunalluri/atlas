"""NIFTY 50 entry sheet — SSE only (no REST snapshot for the UI)."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import require_roles
from app.db.models import Role
from app.db.session import SessionFactory, apply_tenant_guc, tenant_session
from app.domains.nifty_entry_sheet import (
    NIFTY_SYMBOL,
    NiftyEntrySheetService,
    SHEET_STREAM_INTERVAL_MS,
    build_sheet_stream_frame,
    sheet_stream_revision,
)
from app.domains.signal_engine_worker import refresh_tenant_snapshot
from app.domains.sse_frames import SSE_KEEPALIVE
from app.tenancy.context import TenantContext

router = APIRouter(prefix="/admin/nifty-sheet", tags=["admin-nifty-sheet"])

AdminContext = Annotated[
    TenantContext,
    Depends(require_roles(Role.platform_admin, Role.tenant_admin)),
]
TenantSession = Annotated[AsyncSession, Depends(tenant_session)]

_BG_TASKS: set[asyncio.Task[Any]] = set()


def _track(task: asyncio.Task[Any]) -> None:
    _BG_TASKS.add(task)
    task.add_done_callback(_BG_TASKS.discard)


@router.get("/stream")
async def stream_nifty_sheet(
    request: Request,
    context: AdminContext,
) -> StreamingResponse:
    """Server-sent events: raw feed + row specs; client evaluates and paints."""

    async def event_stream() -> AsyncIterator[bytes]:
        tenant_key = str(context.tenant_id)
        last_rev: tuple[Any, ...] | None = None
        ce_symbol = pe_symbol = fut_symbol = ""
        try:
            while True:
                if await request.is_disconnected():
                    break

                payload = await build_sheet_stream_frame(
                    tenant_key,
                    ce_symbol=ce_symbol,
                    pe_symbol=pe_symbol,
                    fut_symbol=fut_symbol,
                )

                if payload.get("engine_computing") and not payload.get("feed"):
                    async with SessionFactory() as session:
                        async with session.begin():
                            await apply_tenant_guc(session, context.tenant_id)
                            svc = NiftyEntrySheetService(session, context)
                            seeded, should_refresh = await svc.seed_cold_frame()
                            payload = seeded
                            if should_refresh:
                                _track(
                                    asyncio.create_task(
                                        refresh_tenant_snapshot(
                                            context.tenant_id,
                                            auth_org_id=context.auth_org_id,
                                        )
                                    )
                                )

                feed = payload.get("feed") if isinstance(payload.get("feed"), dict) else {}
                ce_symbol = str(feed.get("ce_symbol") or ce_symbol or "")
                pe_symbol = str(feed.get("pe_symbol") or pe_symbol or "")

                rev = sheet_stream_revision(payload)
                if rev == last_rev:
                    yield SSE_KEEPALIVE
                else:
                    last_rev = rev
                    frame = json.dumps(payload, separators=(",", ":"))
                    yield f"data: {frame}\n\n".encode()

                await asyncio.sleep(SHEET_STREAM_INTERVAL_MS / 1000)
        except asyncio.CancelledError:
            raise
        finally:
            from app.domains import signal_engine_cache as cache

            await cache.clear_watch_instrument(tenant_key, NIFTY_SYMBOL)

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
