import { afterEach, describe, expect, it, vi } from "vitest";

import { agentDraftSchema, modelIdSchema } from "@/lib/validation/agent-form";

import { createLLM, formatCosts, parseExtraConfig, testLLM, updateLLM } from "./llms";
import { isWorkspaceModel, toBackendModelId } from "./types";

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(body: unknown) {
  const fetchMock = vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function sentBody(fetchMock: ReturnType<typeof stubFetch>) {
  return JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
}

const ROW = {
  id: "11111111-1111-1111-1111-111111111111",
  model_id: "llm:11111111-1111-1111-1111-111111111111",
  nickname: "Fast GPT",
  provider: "openai",
  provider_label: "OpenAI",
  model_name: "gpt-4.1-mini",
  base_url: null,
  has_api_key: true,
  extra_config: {},
  input_cost_per_million: 0.4,
  output_cost_per_million: null,
  active: true,
  is_default: true,
  is_lite_default: false,
  last_tested_at: null,
  last_test_ok: null,
  last_test_error: null,
  usage_count: 3,
  updated_at: "2026-12-23T00:00:00Z",
};

const INPUT = {
  nickname: " Fast GPT ",
  provider: "openai" as const,
  modelName: " gpt-4.1-mini ",
  apiKey: "",
  baseUrl: "",
  extraConfig: { max_tokens: 100 },
  inputCostPerMillion: 0.4,
  outputCostPerMillion: null,
  active: true,
  isDefault: true,
  isLiteDefault: false,
};

describe("workspace model ids", () => {
  it("passes llm ids through and prefixes platform ids", () => {
    expect(toBackendModelId("llm:abc")).toBe("llm:abc");
    expect(toBackendModelId("gpt-4.1-mini")).toBe("openai:gpt-4.1-mini");
    expect(isWorkspaceModel("llm:abc")).toBe(true);
    expect(isWorkspaceModel("gpt-4.1")).toBe(false);
  });

  it("validates model ids", () => {
    expect(modelIdSchema.safeParse(ROW.model_id).success).toBe(true);
    expect(modelIdSchema.safeParse("claude-sonnet-4").success).toBe(true);
    expect(modelIdSchema.safeParse("llm:not-an-id").success).toBe(false);
    expect(modelIdSchema.safeParse("made-up").success).toBe(false);
    expect(agentDraftSchema.shape.model.safeParse(ROW.model_id).success).toBe(true);
  });
});

describe("llm api", () => {
  it("never sends a blank key and locks provider and model on edit", async () => {
    const fetchMock = stubFetch(ROW);
    const created = await createLLM("t", INPUT);
    expect(created).toMatchObject({ modelId: ROW.model_id, hasApiKey: true, usageCount: 3 });
    const body = sentBody(fetchMock);
    expect(body).toMatchObject({ nickname: "Fast GPT", provider: "openai", model_name: "gpt-4.1-mini" });
    expect(body).not.toHaveProperty("api_key");
    expect(body.base_url).toBeNull();

    const editMock = stubFetch(ROW);
    await updateLLM("t", ROW.id, { ...INPUT, apiKey: "sk-new", clearApiKey: true });
    const edit = sentBody(editMock);
    expect(edit.api_key).toBe("sk-new");
    expect(edit).not.toHaveProperty("provider");
    expect(edit).not.toHaveProperty("model_name");
    expect(edit).not.toHaveProperty("clear_api_key");
  });

  it("tests a saved model by id", async () => {
    const fetchMock = stubFetch({ ok: false, reply: "", error: "401", latency_ms: 9 });
    const result = await testLLM("t", { llmId: ROW.id, apiKey: "  " });
    expect(result).toEqual({ ok: false, reply: "", error: "401", latencyMs: 9 });
    expect(sentBody(fetchMock)).toEqual({ llm_id: ROW.id });
  });
});

describe("llm helpers", () => {
  it("parses the advanced settings box", () => {
    expect(parseExtraConfig("")).toEqual({ value: {}, error: null });
    expect(parseExtraConfig('{"top_p": 0.9}')).toEqual({ value: { top_p: 0.9 }, error: null });
    expect(parseExtraConfig("[1]").error).toMatch(/object/);
    expect(parseExtraConfig("{oops").error).toMatch(/JSON/);
    expect(parseExtraConfig('{"temperature": 1}').error).toMatch(/each agent/);
  });

  it("formats costs", () => {
    expect(formatCosts({ inputCostPerMillion: 0.4, outputCostPerMillion: 1.6 })).toBe("$0.40 / $1.60");
    expect(formatCosts({ inputCostPerMillion: 3, outputCostPerMillion: null })).toBe("$3.00 / —");
    expect(formatCosts({ inputCostPerMillion: null, outputCostPerMillion: null })).toBe("—");
  });
});
