"""Regression: an approval inside a flow (a team or agent step that pauses) could not
be decided. It was bound to the step's own run, which the flow can't find ("Paused
run was not found"); and once found, the decided requirement was left as an object
in the flow's run, so the flow's run could not be saved and the conversation broke.
"""

from __future__ import annotations

import json
import uuid

import pytest
from agno.models.response import ToolExecution
from agno.run.requirement import RunRequirement
from agno.workflow.types import StepRequirement, StepType
from test_agent_settings import http_db  # noqa: F401  (fixture)
from test_agentos_foundations import _published_agent

from app.agent_runtime.agent_os import _persist_runtime_event
from app.agent_runtime.persistence import runtime_session_id, runtime_user_id
from app.api.approvals import resolve_approval
from app.api.schemas import ApprovalResolveIn
from app.db.models import Role
from app.db.repositories import ApprovalRepository, SessionRepository, WorkflowRepository
from app.tenancy.context import TenantContext


def _plan_requirement() -> RunRequirement:
    return RunRequirement(
        ToolExecution(
            tool_call_id="call-plan",
            tool_name="submit_plan",
            tool_args={"plan": "1. check"},
            requires_confirmation=True,
        ),
        id="requirement-plan",
    )


async def _flow_conversation(factory, tenant_id, external_id: str):
    context = TenantContext(tenant_id, "member-1", Role.end_user, "org_demo_acme")
    async with factory() as session:
        session.info["tenant_id"] = tenant_id
        admin = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
        agent, _ = await _published_agent(session, admin, f"{external_id}-agent")
        flows = WorkflowRepository(session, admin)
        flow = await flows.create_config(slug=f"{external_id}-flow", name="Flow")
        version = await flows.create_draft(
            config_id=flow.id,
            mode="sequential",
            steps=[{"name": "Plan", "target_type": "agent", "target_config_id": agent.id}],
        )
        await flows.publish(version.id)
        conversation = await SessionRepository(session, context).pin_workflow(
            external_session_id=external_id,
            workflow_config_id=flow.id,
            workflow_version_id=version.id,
            runtime_session_id=runtime_session_id(context, external_id),
            runtime_user_id=runtime_user_id(context),
        )
        await session.commit()
        return context, conversation


@pytest.mark.asyncio
async def test_a_paused_flow_step_is_approved_on_the_flows_run(http_db):  # noqa: F811
    factory, tenant_id = http_db["factory"], http_db["tenant_id"]
    context, _ = await _flow_conversation(factory, tenant_id, "flow-pause")

    # A team step pauses: its event carries its own run id and the flow's.
    payload = await _persist_runtime_event(
        {
            "event": "RunPaused",
            "run_id": "team-run",
            "workflow_run_id": "flow-run",
            "requirements": [_plan_requirement().to_dict()],
        },
        context=context,
        trace_id=uuid.uuid4(),
        external_session_id="flow-pause",
        initial_title="Plan",
    )
    assert len(payload["approval_ids"]) == 1
    async with factory() as session:
        session.info["tenant_id"] = tenant_id
        approval = await ApprovalRepository(session, context).get(
            uuid.UUID(payload["approval_ids"][0])
        )
        assert approval is not None
        assert approval.run_id == "flow-run"


@pytest.mark.asyncio
async def test_deciding_a_flow_step_keeps_the_flows_run_saveable(session, tenant_a, monkeypatch):
    session.info["tenant_id"] = tenant_a.tenant_id
    agent, _ = await _published_agent(session, tenant_a, "decide-agent")
    flows = WorkflowRepository(session, tenant_a)
    flow = await flows.create_config(slug="decide-flow", name="Flow")
    version = await flows.create_draft(
        config_id=flow.id,
        mode="sequential",
        steps=[{"name": "Plan", "target_type": "agent", "target_config_id": agent.id}],
    )
    await flows.publish(version.id)
    conversation = await SessionRepository(session, tenant_a).pin_workflow(
        external_session_id="flow-decide",
        workflow_config_id=flow.id,
        workflow_version_id=version.id,
        runtime_session_id=runtime_session_id(tenant_a, "flow-decide"),
        runtime_user_id=runtime_user_id(tenant_a),
    )
    requirement = _plan_requirement()
    approval = await ApprovalRepository(session, tenant_a).create_from_requirement(
        conversation=conversation, run_id="flow-run", requirement=requirement.to_dict()
    )

    # What Agno stores for the paused flow: the step's requirements as plain dicts.
    paused = StepRequirement(
        step_id="step-1",
        step_name="Plan",
        step_index=0,
        step_type=StepType.STEP,
        requires_executor_input=True,
        executor_requirements=[requirement.to_dict()],
        executor_run_id="team-run",
        executor_type="team",
    )
    continued: dict[str, object] = {}

    class FakeFlow:
        async def aget_run_output(self, run_id: str, session_id: str | None = None):
            assert run_id == "flow-run"
            return type("Paused", (), {"run_id": run_id, "step_requirements": [paused]})()

        async def acontinue_run(self, **kwargs):
            continued.update(kwargs)
            return kwargs["run_response"]

    async def fake_create(*_args, **_kwargs):
        return FakeFlow()

    monkeypatch.setattr("app.api.approvals.WorkflowFactoryService.create", fake_create)
    result = await resolve_approval(
        approval.id, ApprovalResolveIn(approved=True), tenant_a, session
    )
    assert result.status == "approved"
    assert result.continuation_error is None
    steps = continued["step_requirements"]
    stored = steps[0].executor_requirements[0]  # type: ignore[index]
    # Back as a dict Agno can save, carrying the decision.
    assert isinstance(stored, dict)
    assert stored["tool_execution"]["confirmed"] is True
    json.dumps(steps[0].to_dict())  # type: ignore[index]
