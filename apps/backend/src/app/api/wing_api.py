"""Programmatic wing API: run a wing's teams and workflows, call its tools.

    GET  /v1/wings                                    wings the caller can use
    GET  /v1/wings/{wing}                             one wing and what it exposes
    POST /v1/wings/{wing}/teams/{team}/runs           run a team of the wing
    POST /v1/wings/{wing}/workflows/{workflow}/runs   run a workflow of the wing
    GET  /v1/wings/{wing}/tools/{tool}                a tool's functions and schemas
    POST /v1/wings/{wing}/tools/{tool}/call           call one tool function

`{wing}`, `{team}`, `{workflow}` and `{tool}` take an id or a slug.

Callers are signed-in users or service accounts. A user needs the wing
assigned (admins reach every wing). A service account reaches every active
wing of its tenant and needs the `wings:read`, `wings:run` or `wings:tools`
scope, which the auth middleware checks. Either way the wing decides what is
reachable: only its published teams and workflows and its active tools.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import AsyncIterator
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_runtime.factory import (
    AgentFactoryService,
    TeamFactoryService,
    TeamRuntimeRequest,
    WorkflowFactoryService,
    WorkflowRuntimeRequest,
)
from app.agent_runtime.persistence import runtime_session_id, runtime_user_id
from app.api.wings import ToolCallIn, call_wing_tool
from app.auth.dependencies import require_tenant
from app.core.logging import get_logger
from app.db import session as db_session
from app.db.models import ToolDefinition, Wing, WingStatus
from app.db.repositories import (
    MembershipRepository,
    SessionRepository,
    TeamRepository,
    WorkflowRepository,
)
from app.db.session import apply_tenant_guc, tenant_session
from app.db.wings import WingMemberView, WingRepository
from app.tenancy.context import TenantContext
from app.tools.direct_call import DirectCallError, describe_tool_functions

logger = get_logger(__name__)
router = APIRouter(prefix="/v1/wings", tags=["wing-api"])
Context = Annotated[TenantContext, Depends(require_tenant)]
TenantSession = Annotated[AsyncSession, Depends(tenant_session)]


class WingRunIn(BaseModel):
    message: str = Field(min_length=1, max_length=32_000)
    session_id: str | None = Field(
        default=None,
        min_length=1,
        max_length=200,
        description="Continue a conversation. Omit to start a new one.",
    )
    stream: bool = Field(default=False, description="Server-sent events instead of JSON.")


class WingTargetOut(BaseModel):
    id: uuid.UUID
    slug: str
    name: str
    description: str


class WingApiOut(BaseModel):
    id: uuid.UUID
    slug: str
    name: str
    designation: str
    status: str
    teams: list[WingTargetOut]
    workflows: list[WingTargetOut]
    tools: list[WingTargetOut]


class WingRunOut(BaseModel):
    session_id: str
    run_id: str | None
    status: Literal["completed", "paused", "cancelled", "error"]
    content: str
    error: str | None = None
    approval_ids: list[str] = Field(default_factory=list)


async def resolve_wing(session: AsyncSession, context: TenantContext, ref: str) -> Wing:
    """The wing named by id or slug, if the caller may use it; 404 otherwise."""
    membership = await MembershipRepository(session, context).get_by_user_id(context.user_id)
    if membership is not None and not membership.is_active:
        raise HTTPException(status_code=404, detail="Wing not found")
    repo = WingRepository(session, context)
    try:
        wing = await repo.get(uuid.UUID(ref))
    except ValueError:
        wing = await repo.get_by_slug(ref)
    if wing is None:
        raise HTTPException(status_code=404, detail="Wing not found")
    if context.can_administer():
        return wing
    if wing.status != WingStatus.active:
        raise HTTPException(status_code=404, detail="Wing not found")
    if context.principal_type == "service_account":
        return wing
    if context.user_id not in await repo.assigned_user_ids(wing.id):
        raise HTTPException(status_code=404, detail="Wing not found")
    return wing


def _target_out(member: WingMemberView) -> WingTargetOut:
    return WingTargetOut(
        id=member.config_id,
        slug=member.slug,
        name=member.name,
        description=member.description or "",
    )


async def _wing_out(repo: WingRepository, wing: Wing) -> WingApiOut:
    members = [m for m in await repo.list_members(wing.id) if m.published]
    return WingApiOut(
        id=wing.id,
        slug=wing.slug,
        name=wing.name,
        designation=wing.designation,
        status=wing.status.value if isinstance(wing.status, WingStatus) else str(wing.status),
        teams=[_target_out(m) for m in members if m.target_type == "team"],
        workflows=[_target_out(m) for m in members if m.target_type == "workflow"],
        tools=[_target_out(m) for m in members if m.target_type == "tool"],
    )


@router.get("", response_model=list[WingApiOut])
async def list_wings(context: Context, session: TenantSession) -> list[WingApiOut]:
    membership = await MembershipRepository(session, context).get_by_user_id(context.user_id)
    if membership is not None and not membership.is_active:
        return []
    repo = WingRepository(session, context)
    if context.can_administer() or context.principal_type == "service_account":
        wings = await repo.list_wings(status=WingStatus.active)
    else:
        wings = await repo.list_active_for_user(context.user_id)
    return [await _wing_out(repo, wing) for wing in wings]


@router.get("/{wing_ref}", response_model=WingApiOut)
async def get_wing(wing_ref: str, context: Context, session: TenantSession) -> WingApiOut:
    wing = await resolve_wing(session, context, wing_ref)
    return await _wing_out(WingRepository(session, context), wing)


@router.get("/{wing_ref}/tools/{tool_ref}")
async def describe_wing_tool(
    wing_ref: str, tool_ref: str, context: Context, session: TenantSession
) -> dict[str, Any]:
    wing = await resolve_wing(session, context, wing_ref)
    member = await WingRepository(session, context).find_member(wing.id, "tool", tool_ref)
    if member is None or not member.published:
        raise HTTPException(status_code=404, detail="This wing does not expose that tool")
    tool = await session.get(ToolDefinition, member.config_id)
    if tool is None or tool.tenant_id != context.tenant_id:
        raise HTTPException(status_code=404, detail="Tool not found")
    try:
        functions = await describe_tool_functions(session, context, tool)
    except DirectCallError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    return {"id": str(tool.id), "slug": tool.slug, "name": tool.name, "functions": functions}


@router.post("/{wing_ref}/tools/{tool_ref}/call")
async def call_tool(
    wing_ref: str,
    tool_ref: str,
    body: ToolCallIn,
    context: Context,
    session: TenantSession,
) -> dict[str, Any]:
    wing = await resolve_wing(session, context, wing_ref)
    result = await call_wing_tool(
        session,
        context,
        wing.id,
        tool_ref,
        body,
        action="wing.api.tool_call",
        details={"principal_type": context.principal_type},
    )
    return {"ok": True, "result": result}


@router.post("/{wing_ref}/teams/{team_ref}/runs", response_model=None)
async def run_team(
    wing_ref: str, team_ref: str, body: WingRunIn, context: Context
) -> WingRunOut | StreamingResponse:
    return await _run_member(context, wing_ref, "team", team_ref, body)


@router.post("/{wing_ref}/workflows/{workflow_ref}/runs", response_model=None)
async def run_workflow(
    wing_ref: str, workflow_ref: str, body: WingRunIn, context: Context
) -> WingRunOut | StreamingResponse:
    return await _run_member(context, wing_ref, "workflow", workflow_ref, body)


async def _run_member(
    context: TenantContext,
    wing_ref: str,
    target_type: Literal["team", "workflow"],
    target_ref: str,
    body: WingRunIn,
) -> WingRunOut | StreamingResponse:
    # Looked up on the module so tests can patch the runtime helpers.
    from app.agent_runtime import agent_os as runtime
    from app.billing.enforcement import require_credits_for_run

    session_id = body.session_id or f"wing-{uuid.uuid4().hex}"
    async with db_session.SessionFactory() as session:
        await apply_tenant_guc(session, context.tenant_id)
        session.info["tenant_id"] = context.tenant_id
        wing = await resolve_wing(session, context, wing_ref)
        wing_id, wing_slug = wing.id, wing.slug
        member = await WingRepository(session, context).find_member(
            wing_id, target_type, target_ref
        )
        if member is None or not member.published:
            raise HTTPException(
                status_code=404, detail=f"This wing has no published {target_type} {target_ref!r}"
            )
        await require_credits_for_run(session, context, preview=False)
        repo: Any = (
            TeamRepository(session, context)
            if target_type == "team"
            else WorkflowRepository(session, context)
        )
        config = await repo.get_config(member.config_id)
        if config is None or config.published_version_id is None:
            raise HTTPException(status_code=404, detail=f"Published {target_type} not found")
        version_id: uuid.UUID = config.published_version_id
        existing = await SessionRepository(session, context).get_by_external(session_id)
        if existing is not None:
            if existing.user_id != context.user_id:
                raise HTTPException(status_code=403, detail="Session belongs to another user")
            pinned_config = getattr(existing, f"{target_type}_config_id")
            if existing.target_type != target_type or pinned_config != config.id:
                raise HTTPException(
                    status_code=409, detail="Session is pinned to another team or workflow"
                )
            version_id = getattr(existing, f"{target_type}_version_id")
        factory = AgentFactoryService(session, context)
        try:
            if target_type == "team":
                runnable = await TeamFactoryService(factory).create(
                    TeamRuntimeRequest(version_id=version_id, session_id=session_id, preview=False)
                )
            else:
                runnable = await WorkflowFactoryService(factory).create(
                    WorkflowRuntimeRequest(
                        version_id=version_id, session_id=session_id, preview=False
                    )
                )
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        await session.commit()

    metadata = dict(getattr(runnable, "_saas_metadata", {}) or {})
    metadata.update({"wing_id": str(wing_id), "wing_slug": wing_slug, "via": "wing_api"})
    trace_id = await runtime._start_runtime_trace(
        context=context,
        external_session_id=session_id,
        target_id=uuid.UUID(str(metadata.get(f"{target_type}_id") or member.config_id)),
        version_id=version_id,
        name=f"Wing {target_type} run",
        message=body.message,
        metadata=metadata,
        channel="wing",
    )

    def frames() -> AsyncIterator[bytes]:
        return runtime._sse_from_agent(
            runnable,
            body.message,
            user_id=runtime_user_id(context),
            session_id=runtime_session_id(context, session_id),
            session_state=getattr(runnable, "_saas_session_state", None),
            event_handler=lambda payload: runtime._persist_runtime_event(
                payload,
                context=context,
                trace_id=trace_id,
                external_session_id=session_id,
                initial_title=body.message[:255],
            ),
        )

    if body.stream:

        async def event_stream() -> AsyncIterator[bytes]:
            yield f"data: {json.dumps({'event': 'Session', 'session_id': session_id})}\n\n".encode()
            try:
                async for frame in frames():
                    yield frame
            except Exception as exc:
                logger.exception("wing_run_failed", error=str(exc))
                await runtime._fail_runtime_trace(context, trace_id, "Wing run failed")
                yield b'data: {"event":"RunError","error":"Run failed"}\n\n'

        return StreamingResponse(event_stream(), media_type="text/event-stream")

    try:
        return await _collect(frames(), session_id)
    except Exception as exc:
        logger.exception("wing_run_failed", error=str(exc))
        await runtime._fail_runtime_trace(context, trace_id, "Wing run failed")
        raise HTTPException(status_code=502, detail="Run failed") from exc


async def _collect(frames: AsyncIterator[bytes], session_id: str) -> WingRunOut:
    """Drain an SSE run into one JSON answer."""
    chunks: list[str] = []
    last_content = ""
    run_id: str | None = None
    status: Literal["completed", "paused", "cancelled", "error"] = "completed"
    error: str | None = None
    approval_ids: list[str] = []
    async for raw in frames:
        line = raw.decode("utf-8", errors="replace").strip()
        if not line.startswith("data:"):
            continue
        try:
            payload = json.loads(line[5:].strip())
        except json.JSONDecodeError:
            continue
        if not isinstance(payload, dict):
            continue
        event = payload.get("event")
        run_id = str(payload["run_id"]) if payload.get("run_id") else run_id
        content = payload.get("content")
        if isinstance(content, str) and content:
            if event == "RunContent":
                chunks.append(content)
            last_content = content
        if event == "RunPaused":
            status = "paused"
            approval_ids.extend(str(i) for i in payload.get("approval_ids") or [])
        elif event == "RunCancelled":
            status = "cancelled"
        elif event == "RunError":
            status = "error"
            error = str(payload.get("error") or "Run failed")
    return WingRunOut(
        session_id=session_id,
        run_id=run_id,
        status=status,
        content="".join(chunks).strip() or last_content.strip(),
        error=error,
        approval_ids=approval_ids,
    )
