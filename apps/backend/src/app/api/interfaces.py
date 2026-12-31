"""JWT-authenticated AG-UI and A2A interfaces backed by Atlas factories.

Native AgentOS mcp_server / scheduler and control-plane routes stay disabled.
These Atlas-owned mounts resolve published agents/teams per tenant JWT and
dispatch through AgentFactoryService / TeamFactoryService.
"""

from __future__ import annotations

import uuid
from collections.abc import AsyncIterator
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_runtime.factory import (
    AgentFactoryService,
    RuntimeRequest,
    TeamFactoryService,
    TeamRuntimeRequest,
)
from app.agent_runtime.persistence import runtime_session_id, runtime_user_id
from app.agent_runtime.run_access import require_run_access
from app.auth.dependencies import require_tenant
from app.billing.enforcement import require_credits_for_run
from app.core.logging import get_logger
from app.db.repositories import AgentRepository, SessionRepository, TeamRepository
from app.db.session import tenant_session
from app.tenancy.context import TenantContext

logger = get_logger(__name__)

router = APIRouter(tags=["interfaces"])


async def _published_config(
    *,
    kind: Literal["agent", "team"],
    slug: str,
    session: AsyncSession,
    context: TenantContext,
) -> Any:
    """The published agent or team this caller may run, or 404 / 403.

    The same rule as Atlas's own run routes (``require_run_access``): builders run
    anything published; members only the teams given to them, and agents only from a
    wing dashboard (never through these interfaces).
    """
    config: Any
    if kind == "agent":
        config = await AgentRepository(session, context).get_config_by_slug(slug)
    else:
        config = await TeamRepository(session, context).get_config_by_slug(slug)
    if config is None or config.published_version_id is None:
        raise HTTPException(status_code=404, detail=f"Published {kind} not found")
    try:
        await require_run_access(session, context, kind, config.id)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    return config


async def _resolve_entity(
    *,
    kind: Literal["agent", "team"],
    slug: str,
    session: AsyncSession,
    context: TenantContext,
    session_id: str,
) -> Any:
    config = await _published_config(kind=kind, slug=slug, session=session, context=context)
    # The run's stored session is the org's, not the person's: one already started
    # by someone else is theirs alone (as on Atlas's own run routes).
    existing = await SessionRepository(session, context).get_by_external(session_id)
    if existing is not None and existing.user_id != context.user_id:
        raise HTTPException(status_code=403, detail="Session belongs to another user")
    await require_credits_for_run(session, context)
    try:
        if kind == "agent":
            return await AgentFactoryService(session, context).create(
                RuntimeRequest(
                    version_id=config.published_version_id,
                    session_id=session_id,
                    preview=False,
                )
            )
        return await TeamFactoryService(AgentFactoryService(session, context)).create(
            TeamRuntimeRequest(
                version_id=config.published_version_id,
                session_id=session_id,
                preview=False,
            )
        )
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/interfaces/agui/status")
async def agui_status(
    context: Annotated[TenantContext, Depends(require_tenant)],
) -> dict[str, str]:
    del context
    return {"status": "available", "protocol": "ag-ui"}


async def _agui_events(
    entity: Any,
    run_input: Any,
    *,
    kind: Literal["agent", "team"],
    user_id: str,
    session_id: str,
) -> AsyncIterator[Any]:
    """Run ``entity`` for an AG-UI request as the signed-in person, in AG-UI events.

    Agno's own AG-UI runners take the user from the request (``forwarded_props``) and
    store the run under the caller's thread id as it is; here the person and the
    org-scoped session come from Atlas, whatever the request says.
    """
    from ag_ui.core import EventType, RunErrorEvent, RunStartedEvent
    from agno.os.interfaces.agui.utils import (
        async_stream_agno_response_as_agui_events,
        extract_agui_user_input,
        validate_agui_state,
    )

    run_id = run_input.run_id or str(uuid.uuid4())
    thread_id = run_input.thread_id
    try:
        yield RunStartedEvent(type=EventType.RUN_STARTED, thread_id=thread_id, run_id=run_id)
        stream_flag = {"stream_events": True} if kind == "agent" else {"stream_steps": True}
        response_stream = entity.arun(
            input=extract_agui_user_input(run_input.messages or []),
            session_id=session_id,
            user_id=user_id,
            session_state=validate_agui_state(run_input.state, thread_id),
            run_id=run_id,
            stream=True,
            **stream_flag,
        )
        async for event in async_stream_agno_response_as_agui_events(
            response_stream=response_stream, thread_id=thread_id, run_id=run_id
        ):
            yield event
    except Exception:
        # What went wrong inside the run is for the logs, not the caller.
        logger.exception("agui_run_failed")
        yield RunErrorEvent(type=EventType.RUN_ERROR, message="The run failed")


@router.post("/interfaces/agui/{kind}/{slug}")
async def agui_run(
    kind: Literal["agent", "team"],
    slug: str,
    request: Request,
    context: Annotated[TenantContext, Depends(require_tenant)],
    # Request scope: the agent built from this session may still use it while the
    # response streams, so it closes (and commits) only after the stream ends.
    session: Annotated[AsyncSession, Depends(tenant_session)],
) -> StreamingResponse:
    try:
        from ag_ui.core import RunAgentInput
        from ag_ui.encoder import EventEncoder
    except ImportError as exc:
        raise HTTPException(
            status_code=503,
            detail="AG-UI dependencies unavailable (install ag-ui-protocol)",
        ) from exc

    body = await request.json()
    try:
        run_input = RunAgentInput.model_validate(body)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid AG-UI input: {exc}") from exc

    thread_id = run_input.thread_id or str(uuid.uuid4())
    run_input = run_input.model_copy(update={"thread_id": thread_id})
    entity = await _resolve_entity(
        kind=kind,
        slug=slug,
        session=session,
        context=context,
        session_id=thread_id,
    )
    await session.commit()
    encoder = EventEncoder()
    events = _agui_events(
        entity,
        run_input,
        kind=kind,
        user_id=runtime_user_id(context),
        session_id=runtime_session_id(context, thread_id),
    )

    async def event_generator() -> AsyncIterator[str]:
        async for event in events:
            yield encoder.encode(event)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Session-Id": thread_id,
        },
    )


@router.get("/interfaces/a2a/status")
async def a2a_status(
    context: Annotated[TenantContext, Depends(require_tenant)],
) -> dict[str, str]:
    del context
    return {"status": "available", "protocol": "a2a"}


@router.get("/interfaces/a2a/{kind}/{slug}/.well-known/agent-card.json")
async def a2a_agent_card(
    kind: Literal["agent", "team"],
    slug: str,
    request: Request,
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> JSONResponse:
    config = await _published_config(kind=kind, slug=slug, session=session, context=context)
    base = str(request.base_url).rstrip("/")
    card = {
        "name": config.name,
        "description": config.description or f"Atlas published {kind}",
        "url": f"{base}/interfaces/a2a/{kind}/{slug}",
        "version": "1.0.0",
        "protocolVersion": "0.3",
        "capabilities": {"streaming": False},
        "defaultInputModes": ["text/plain"],
        "defaultOutputModes": ["text/plain"],
        "skills": [
            {
                "id": "chat",
                "name": "Chat",
                "description": f"Run the published {kind}",
                "tags": ["atlas", kind],
            }
        ],
    }
    try:
        from a2a.types import AgentCard

        return JSONResponse(AgentCard.model_validate(card).model_dump(mode="json"))
    except Exception:
        return JSONResponse(card)


@router.post("/interfaces/a2a/{kind}/{slug}")
async def a2a_message(
    kind: Literal["agent", "team"],
    slug: str,
    request: Request,
    context: Annotated[TenantContext, Depends(require_tenant)],
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> JSONResponse:
    body = await request.json()
    message_text = ""
    session_id = str(uuid.uuid4())
    if isinstance(body, dict):
        session_id = str(body.get("sessionId") or body.get("session_id") or session_id)
        # JSON-RPC style
        params = body.get("params") if isinstance(body.get("params"), dict) else body
        message = params.get("message") if isinstance(params, dict) else None
        if isinstance(message, dict):
            parts = message.get("parts") or []
            for part in parts:
                if isinstance(part, dict) and part.get("kind") == "text":
                    message_text = str(part.get("text") or "")
                    break
                if isinstance(part, dict) and "text" in part:
                    message_text = str(part.get("text") or "")
                    break
            if not message_text:
                message_text = str(message.get("text") or "")
        elif isinstance(params, dict):
            message_text = str(params.get("message") or params.get("text") or "")
    if not message_text.strip():
        raise HTTPException(status_code=400, detail="Message text is required")

    entity = await _resolve_entity(
        kind=kind,
        slug=slug,
        session=session,
        context=context,
        session_id=session_id,
    )
    await session.commit()
    durable_user_id = runtime_user_id(context)
    durable_session_id = runtime_session_id(context, session_id)

    from app.api.public_email import _collect_run_text

    try:
        text, paused = await _collect_run_text(
            entity,
            message_text,
            user_id=durable_user_id,
            session_id=durable_session_id,
            context=context,
            trace_id=None,
            external_session_id=session_id,
            wall_seconds=120,
        )
    except Exception as exc:
        # What went wrong inside the run is for the logs, not the caller.
        logger.exception("a2a_run_failed", kind=kind, slug=slug)
        raise HTTPException(status_code=500, detail="The run failed") from exc

    if paused:
        text = text or "Run paused for approval."

    result = {
        "jsonrpc": "2.0",
        "id": body.get("id") if isinstance(body, dict) else None,
        "result": {
            "kind": "message",
            "role": "agent",
            "parts": [{"kind": "text", "text": text}],
            "messageId": str(uuid.uuid4()),
            "contextId": session_id,
        },
    }
    return JSONResponse(result)
