import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_runtime.factory import (
    AgentFactoryService,
    RuntimeRequest,
    TeamFactoryService,
    TeamRuntimeRequest,
    WorkflowFactoryService,
    WorkflowRuntimeRequest,
)
from app.api.schemas import ApprovalOut, ApprovalResolveIn
from app.auth.dependencies import require_roles
from app.db.models import Role
from app.db.repositories import ApprovalRepository, SessionRepository
from app.db.session import tenant_session
from app.observability.tracing import redact
from app.tenancy.context import TenantContext

router = APIRouter(prefix="/admin/approvals", tags=["admin-approvals"])


def _out(row: object, external_session_id: str | None = None) -> ApprovalOut:
    return ApprovalOut(
        id=row.id,  # type: ignore[attr-defined]
        tool_name=row.tool_name,  # type: ignore[attr-defined]
        status=row.status.value,  # type: ignore[attr-defined]
        redacted_arguments=redact(row.redacted_arguments),  # type: ignore[attr-defined]
        resolved_by=row.resolved_by,  # type: ignore[attr-defined]
        decision_reason=row.decision_reason,  # type: ignore[attr-defined]
        session_id=external_session_id,
        run_id=row.run_id,  # type: ignore[attr-defined]
        continuation_error=row.continuation_error,  # type: ignore[attr-defined]
        expires_at=row.expires_at,  # type: ignore[attr-defined]
        created_at=row.created_at,  # type: ignore[attr-defined]
    )


def _find_requirement(run_output: Any, requirement_id: str) -> tuple[Any | None, str]:
    """Locate an agent/team requirement or workflow step/executor requirement."""
    for item in list(getattr(run_output, "requirements", None) or []):
        if str(getattr(item, "id", "")) == requirement_id:
            return item, "agent"
    for step in list(getattr(run_output, "step_requirements", None) or []):
        if str(getattr(step, "id", "")) == requirement_id:
            return step, "workflow"
        nested_items = getattr(step, "executor_requirements", None) or []
        for index, nested in enumerate(nested_items):
            # A paused agent or team step keeps its requirements as plain dicts.
            nested_id = nested.get("id") if isinstance(nested, dict) else getattr(nested, "id", "")
            if str(nested_id or "") != requirement_id:
                continue
            if isinstance(nested, dict):
                from agno.run.requirement import RunRequirement

                # Decided as an object here; written back as a dict before the
                # flow continues from this same list.
                nested = RunRequirement.from_dict(nested)
                nested_items[index] = nested
            return nested, "workflow"
    return None, ""


def _decided_into_tools(run_output: Any) -> None:
    """Put each decided requirement's tool call into the run's own tool list.

    A run read back from storage holds its requirements' tool calls as copies of the
    ones in ``run_output.tools``, which is what Agno reads when the run goes on: without
    this an approved call would be taken as rejected.
    """
    decided = {
        tool.tool_call_id: tool
        for tool in (
            getattr(item, "tool_execution", None)
            for item in list(getattr(run_output, "requirements", None) or [])
        )
        if tool is not None and getattr(tool, "tool_call_id", None)
    }
    tools = list(getattr(run_output, "tools", None) or [])
    if decided and tools:
        run_output.tools = [
            decided.get(getattr(tool, "tool_call_id", None), tool) for tool in tools
        ]


@router.get("", response_model=list[ApprovalOut])
async def list_approvals(
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> list[ApprovalOut]:
    repo = ApprovalRepository(session, context)
    rows = await repo.list_pending()
    sessions = SessionRepository(session, context)
    output: list[ApprovalOut] = []
    for row in rows:
        conversation = await sessions.get(row.session_id)
        output.append(_out(row, conversation.external_session_id if conversation else None))
    return output


@router.post("/{approval_id}/resolve", response_model=ApprovalOut)
async def resolve_approval(
    approval_id: uuid.UUID,
    body: ApprovalResolveIn,
    context: Annotated[
        TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
    ],
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> ApprovalOut:
    repo = ApprovalRepository(session, context)
    row = await repo.get(approval_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Pending approval not found")
    if row.status.value != "pending":
        raise HTTPException(status_code=409, detail="Approval is already resolved")

    sessions = SessionRepository(session, context)
    conversation = await sessions.get(row.session_id)
    if conversation is None:
        raise HTTPException(status_code=409, detail="Paused session no longer exists")

    # Rebuild the immutable pinned component, load the exact native run, apply
    # the decision to its persisted requirement, and continue it.
    runtime_context = TenantContext(
        tenant_id=context.tenant_id,
        user_id=conversation.user_id,
        role=context.role,
        auth_org_id=context.auth_org_id,
        scopes=context.scopes,
    )
    agent_factory = AgentFactoryService(session, runtime_context)
    if conversation.target_type == "team":
        if conversation.team_version_id is None:
            raise HTTPException(status_code=409, detail="Pinned team version is missing")
        component = await TeamFactoryService(agent_factory).create(
            TeamRuntimeRequest(
                version_id=conversation.team_version_id,
                session_id=conversation.external_session_id,
            )
        )
    elif conversation.target_type == "workflow":
        if conversation.workflow_version_id is None:
            raise HTTPException(status_code=409, detail="Pinned workflow version is missing")
        component = await WorkflowFactoryService(agent_factory).create(
            WorkflowRuntimeRequest(
                version_id=conversation.workflow_version_id,
                session_id=conversation.external_session_id,
            )
        )
    else:
        if conversation.agent_version_id is None:
            raise HTTPException(status_code=409, detail="Pinned agent version is missing")
        component = await agent_factory.create(
            RuntimeRequest(
                version_id=conversation.agent_version_id,
                session_id=conversation.external_session_id,
                pin_session=False,
            )
        )

    # Agno looks a run up by its session alone (the session is this person's).
    run_output = await component.aget_run_output(
        run_id=row.run_id,
        session_id=conversation.runtime_session_id,
    )
    if run_output is None:
        raise HTTPException(status_code=409, detail="Paused run was not found or expired")
    requirement, kind = _find_requirement(run_output, row.requirement_id)
    if requirement is None:
        raise HTTPException(status_code=409, detail="Approval requirement is stale")
    try:
        resolved = await repo.resolve(approval_id, body.approved, body.reason)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    if resolved is None:
        raise HTTPException(status_code=409, detail="Approval is stale, expired, or resolved")
    row = resolved
    try:
        if body.approved:
            if hasattr(requirement, "confirm"):
                requirement.confirm()
        else:
            if hasattr(requirement, "reject"):
                requirement.reject(body.reason or "Rejected by tenant administrator")
        if kind == "workflow" or conversation.target_type == "workflow":
            # A decided step requirement goes back as the dict Agno stores
            # (an object there can't be saved, so the flow's run would be lost).
            step_requirements = list(getattr(run_output, "step_requirements", None) or [])
            for step in step_requirements:
                nested_items = getattr(step, "executor_requirements", None) or []
                for index, nested in enumerate(nested_items):
                    if not isinstance(nested, dict) and hasattr(nested, "to_dict"):
                        nested_items[index] = nested.to_dict()
            await component.acontinue_run(
                run_response=run_output,
                step_requirements=step_requirements,
                stream=False,
                session_id=conversation.runtime_session_id,
            )
        else:
            _decided_into_tools(run_output)
            await component.acontinue_run(
                run_response=run_output,
                requirements=list(getattr(run_output, "requirements", None) or []),
                stream=False,
                session_id=conversation.runtime_session_id,
                user_id=conversation.runtime_user_id,
            )
        await repo.mark_continued(approval_id)
        conversation.status = "completed"
    except Exception:
        await repo.mark_continued(approval_id, error="Provider continuation failed")
        conversation.status = "error"
    return _out(row, conversation.external_session_id)
