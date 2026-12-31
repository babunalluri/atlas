import { describe, expect, it } from "vitest";

import {
  argumentSkeleton,
  parseToolArguments,
  stepProblem,
  type EditorStep,
} from "@/components/workflow-builder/flow-steps";
import { backendWorkflowStep, mapWorkflowStep } from "./admin";

function editorStep(patch: Partial<EditorStep>): EditorStep {
  return {
    key: "k",
    name: "Step",
    targetType: "agent",
    targetConfigId: "a1",
    argumentsText: "",
    ...patch,
  };
}

describe("flow step mapping", () => {
  it("maps parallel agents and tool steps from the API", () => {
    const agents = mapWorkflowStep({
      id: "s1",
      position: 0,
      name: "Both",
      target_type: "agents",
      target_config_id: null,
      target_version_id: null,
      target_name: "",
      target_slug: "",
      target_version: 0,
      target_status: "draft",
      agents: [
        { config_id: "a1", version_id: "v1", name: "A", slug: "a", version: 2, status: "published" },
      ],
      condition_expression: null,
    });
    expect(agents.targetConfigId).toBe("");
    expect(agents.agents).toEqual([
      { configId: "a1", versionId: "v1", name: "A", slug: "a", version: 2, status: "published" },
    ]);

    const tool = mapWorkflowStep({
      id: "s2",
      position: 1,
      name: "Look up",
      target_type: "tool",
      target_config_id: "t1",
      target_version_id: null,
      target_name: "Lookup",
      target_slug: "lookup",
      target_version: 0,
      target_status: "draft",
      tool_function: "find",
      tool_arguments: { q: "{{input}}" },
      condition_expression: null,
    });
    expect(tool.toolFunction).toBe("find");
    expect(tool.toolArguments).toEqual({ q: "{{input}}" });
  });

  it("sends only the fields each step type needs", () => {
    expect(
      backendWorkflowStep({
        name: "Both",
        targetType: "agents",
        targetConfigId: "",
        agents: [
          { configId: "a1", name: "A", slug: "a" },
          { configId: "a2", name: "B", slug: "b" },
        ],
      }),
    ).toEqual({
      name: "Both",
      target_type: "agents",
      condition_expression: null,
      agent_config_ids: ["a1", "a2"],
    });
    expect(
      backendWorkflowStep({
        name: "Call",
        targetType: "tool",
        targetConfigId: "t1",
        toolFunction: "find",
        toolArguments: { q: 1 },
        conditionExpression: "",
      }),
    ).toEqual({
      name: "Call",
      target_type: "tool",
      condition_expression: null,
      target_config_id: "t1",
      tool_function: "find",
      tool_arguments: { q: 1 },
    });
    expect(
      backendWorkflowStep({ name: "Team", targetType: "team", targetConfigId: "tm" }),
    ).toEqual({
      name: "Team",
      target_type: "team",
      condition_expression: null,
      target_config_id: "tm",
    });
  });
});

describe("flow editor helpers", () => {
  it("parses tool arguments as a JSON object only", () => {
    expect(parseToolArguments("")).toEqual({});
    expect(parseToolArguments('{"a": 1}')).toEqual({ a: 1 });
    expect(parseToolArguments("[1]")).toBeNull();
    expect(parseToolArguments("{oops")).toBeNull();
  });

  it("builds an empty argument per parameter", () => {
    expect(
      argumentSkeleton({ type: "object", properties: { city: {}, days: {} } }),
    ).toEqual({ city: "", days: "" });
    expect(argumentSkeleton({})).toEqual({});
  });

  it("explains what keeps a step from saving", () => {
    expect(stepProblem(editorStep({ name: " " }))).toBe("needs a name");
    expect(
      stepProblem(
        editorStep({ targetType: "agents", agents: [{ configId: "a", name: "A", slug: "a" }] }),
      ),
    ).toBe("needs at least 2 agents");
    expect(stepProblem(editorStep({ targetType: "tool", toolFunction: null }))).toBe(
      "needs a function",
    );
    expect(
      stepProblem(editorStep({ targetType: "tool", toolFunction: "f", argumentsText: "[" })),
    ).toBe("arguments must be a JSON object");
    expect(stepProblem(editorStep({}))).toBeNull();
  });
});
