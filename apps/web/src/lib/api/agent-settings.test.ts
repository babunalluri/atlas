import { describe, expect, it } from "vitest";

import { parseOutputSchema, validateAgentDraft } from "@/lib/validation/agent-form";
import { backendAgentSettings, mapAgentSettings } from "./admin";
import { MOCK_AGENT_DETAIL } from "./mocks";
import { DEFAULT_AGENT_SETTINGS } from "./types";

describe("agent settings mapping", () => {
  it("fills defaults when the server sends nothing", () => {
    expect(mapAgentSettings(null)).toEqual(DEFAULT_AGENT_SETTINGS);
    expect(mapAgentSettings({ goal: "Help" })).toEqual({ ...DEFAULT_AGENT_SETTINGS, goal: "Help" });
  });

  it("round-trips through the server shape", () => {
    const schema = { type: "object", properties: { answer: { type: "string" } } };
    const settings = {
      goal: "  Answer refunds  ",
      expectedOutput: "A short reply",
      toolCallLimit: 7,
      outputSchema: schema,
      learning: true,
      impressions: true,
      storage: true,
      storageScope: "selected" as const,
      storageIds: ["s-1"],
      storageWrite: true,
      memoryLearning: true,
      memoryRetrieval: false,
      memoryGroupId: "g-1",
    };
    const wire = backendAgentSettings(settings);
    expect(wire).toEqual({
      goal: "Answer refunds",
      expected_output: "A short reply",
      tool_call_limit: 7,
      output_schema: schema,
      learning: true,
      impressions: true,
      storage: true,
      storage_scope: "selected",
      storage_ids: ["s-1"],
      storage_write: true,
      memory_learning: true,
      memory_retrieval: false,
      memory_group_id: "g-1",
    });
    expect(mapAgentSettings(wire)).toEqual({ ...settings, goal: "Answer refunds" });
  });
});

describe("parseOutputSchema", () => {
  it("treats blank as no schema", () => {
    expect(parseOutputSchema("   ")).toEqual({ schema: null, error: null });
  });

  it("accepts an object schema", () => {
    const result = parseOutputSchema('{"type":"object","properties":{}}');
    expect(result.error).toBeNull();
    expect(result.schema).toEqual({ type: "object", properties: {} });
  });

  it.each([
    ["{nope", "not valid JSON"],
    ["[1,2]", "must be a JSON object"],
    ['{"type":"string"}', '"type": "object"'],
  ])("rejects %s", (text, message) => {
    expect(parseOutputSchema(text).error).toContain(message);
  });
});

describe("agent draft validation", () => {
  const base = {
    ...MOCK_AGENT_DETAIL,
    category: "Support",
    settings: { ...DEFAULT_AGENT_SETTINGS },
  };

  it("keeps category and settings", () => {
    const parsed = validateAgentDraft(base);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.category).toBe("Support");
      expect(parsed.data.settings.toolCallLimit).toBe(25);
    }
  });

  it("refuses a tool call limit out of range", () => {
    for (const limit of [0, 51, Number.NaN]) {
      const parsed = validateAgentDraft({
        ...base,
        settings: { ...base.settings, toolCallLimit: limit },
      });
      expect(parsed.success).toBe(false);
    }
  });
});
