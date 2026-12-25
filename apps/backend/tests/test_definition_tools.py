"""A workspace's HTTP tools reach the agents and teams they're attached to."""

from __future__ import annotations

import pytest
from agno.tools.function import Function

from app.tools.registry import build_definition_tool, marked_for_approval

SCHEMA = {
    "type": "object",
    "properties": {
        "q": {"type": "string", "description": "What to look up"},
        "limit": {"type": "integer"},
    },
    "required": ["q"],
}


@pytest.mark.parametrize("method", ["GET", "POST"])
def test_agno_can_add_an_http_tool_with_parameters(method):
    """Regression: the tool's parameters were only on its __signature__; Agno reads
    the annotations, failed with KeyError 'q' ("Could not add tool") and left the
    agent without it, so every call answered "The requested tool does not exist"."""
    invoke = build_definition_tool(
        None,  # type: ignore[arg-type]  # never called here
        name="lookup_orders",
        description="Look up orders",
        method=method,
        base_url="https://api.example.test",
        path_template="/orders",
        request_schema=SCHEMA,
    )
    function = Function.from_callable(invoke)
    assert function.name == "lookup_orders"
    parameters = function.parameters
    assert set(parameters["properties"]) == {"q", "limit"}
    assert parameters["properties"]["limit"]["type"] == "integer"
    assert "q" in parameters["required"]
    # A changing call still waits for a person.
    assert marked_for_approval(invoke) is (method == "POST")
