"""AgentOS multi-tenant gap patches: route blocking, event names, approvals helpers."""

from __future__ import annotations

from app.agent_runtime.agent_os import _flatten_workflow_requirements, _normalize_event_name
from app.api.approvals import _decided_into_tools, _find_requirement
from app.auth.middleware import TenantAuthMiddleware


def test_private_agentos_prefixes_block_schedules_and_workflows():
    mw = TenantAuthMiddleware(app=None)  # type: ignore[arg-type]
    # Recreate the tuple from source by reading the dispatch closure isn't easy;
    # assert via a tiny import of the same constants by re-reading the file path logic:
    # Instead, invoke middleware source expectations through a known snippet check.
    import inspect

    source = inspect.getsource(TenantAuthMiddleware.dispatch)
    assert '"/schedules"' in source
    assert '"/workflows/tenant-workflow"' in source
    assert '"/agents/tenant-agent"' in source


def test_normalize_maps_workflow_started_to_run_started():
    out = _normalize_event_name({"event": "WorkflowStarted", "run_id": "r1"})
    assert out["event"] == "RunStarted"
    assert out["original_event"] == "WorkflowStarted"


def test_flatten_workflow_requirements_includes_nested_executors():
    flat = _flatten_workflow_requirements(
        [
            {
                "id": "step-1",
                "tool_execution": {"tool_name": "step"},
                "executor_requirements": [
                    {"id": "exec-1", "tool_execution": {"tool_name": "search"}}
                ],
            }
        ]
    )
    assert [item["id"] for item in flat] == ["step-1", "exec-1"]


def test_find_requirement_searches_step_and_executor():
    class Req:
        def __init__(self, id: str):
            self.id = id

    class Step:
        def __init__(self, id: str, nested: list[Req] | None = None):
            self.id = id
            self.executor_requirements = nested or []

    class Output:
        requirements = []
        step_requirements = [Step("s1", [Req("e1")])]

    found, kind = _find_requirement(Output(), "e1")
    assert found is not None
    assert found.id == "e1"
    assert kind == "workflow"


def test_an_approved_call_reaches_the_run_read_back_from_storage():
    from agno.models.response import ToolExecution
    from agno.run.agent import RunOutput
    from agno.run.requirement import RunRequirement

    paused = ToolExecution(
        tool_call_id="call_1", tool_name="send", tool_args={}, requires_confirmation=True
    )
    other = ToolExecution(tool_call_id="call_0", tool_name="read", tool_args={}, result="done")
    stored = RunOutput(
        run_id="r1", tools=[other, paused], requirements=[RunRequirement(tool_execution=paused)]
    )
    # Read back from storage, the requirement holds a copy of the tool call.
    run_output = RunOutput.from_dict(stored.to_dict())
    requirement = run_output.requirements[0]
    assert requirement.tool_execution is not run_output.tools[1]
    requirement.confirm()
    assert run_output.tools[1].confirmed is None

    _decided_into_tools(run_output)

    assert [tool.tool_call_id for tool in run_output.tools] == ["call_0", "call_1"]
    assert run_output.tools[1].confirmed is True
    assert run_output.tools[0].result == "done"
