import { describe, expect, it } from "vitest";

import {
  auditLabel,
  changedKeys,
  factStatus,
  settingsProblems,
  slugFrom,
  slugProblem,
  type GroupSettings,
} from "./memory";

const DEFAULTS: GroupSettings = {
  extraction_prompt: "Remember explicit preferences and confirmed decisions.",
  temperature: 0,
  max_response_tokens: 8192,
  recent_messages: 6,
  chars_per_message: 3000,
  tool_results_per_message: 30,
  chars_per_tool_result: 1800,
  total_excerpt_chars: 12000,
  max_facts: 8,
  max_retrieval_chars: 6000,
};

describe("memory helpers", () => {
  it("makes URL names", () => {
    expect(slugFrom("Sales Floor (India)")).toBe("sales-floor-india");
    expect(slugFrom("X")).toBe("memory-x");
    expect(slugProblem("sales-floor")).toBeNull();
    expect(slugProblem("Bad Slug")).toMatch(/lower-case/);
  });

  it("checks the settings like the server", () => {
    expect(settingsProblems(DEFAULTS)).toEqual({});
    const bad = settingsProblems({
      ...DEFAULTS,
      extraction_prompt: "short",
      max_facts: 0,
      recent_messages: 2.5,
      temperature: 1.5,
    });
    expect(Object.keys(bad).sort()).toEqual(["extraction_prompt", "max_facts", "recent_messages", "temperature"]);
    expect(settingsProblems({ ...DEFAULTS, temperature: 0.35 })).toEqual({});
    expect(settingsProblems({ ...DEFAULTS, extraction_prompt: "x".repeat(12_001) }).extraction_prompt).toMatch(/12,000/);
    expect(changedKeys({ ...DEFAULTS, max_facts: 3 }, DEFAULTS)).toEqual(["max_facts"]);
  });

  it("labels facts and audit entries", () => {
    expect(factStatus({ scope: "personal", share_status: "requested", invalid_at: null }).label).toBe(
      "Waiting to be shared",
    );
    expect(factStatus({ scope: "shared", share_status: "approved", invalid_at: null }).label).toBe("Shared");
    expect(factStatus({ scope: "shared", share_status: "none", invalid_at: "2026-12-24" }).label).toBe("Outdated");
    expect(auditLabel("memory.share.approve")).toBe("Approved sharing a fact");
    expect(auditLabel("memory.other")).toBe("memory.other");
  });
});
