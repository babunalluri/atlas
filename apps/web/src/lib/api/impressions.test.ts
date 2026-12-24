import { describe, expect, it } from "vitest";

import {
  MAX_FACT,
  factProblem,
  impressionsQuery,
  parseTargetKey,
  plural,
  targetKey,
  textProblem,
  title,
} from "@/lib/api/impressions";

describe("impressionsQuery", () => {
  it("leaves out empty filters and encodes the rest", () => {
    expect(impressionsQuery({})).toBe("");
    expect(impressionsQuery({ q: "  ", target_type: "" })).toBe("");
    expect(impressionsQuery({ q: "uma & co", target_type: "team", limit: 25, offset: 0 })).toBe(
      "?q=uma+%26+co&target_type=team&limit=25&offset=0",
    );
  });
});

describe("validation", () => {
  it("checks text length like the server", () => {
    expect(textProblem("Feedback", "x".repeat(1000))).toBeNull();
    expect(textProblem("Feedback", "x".repeat(1001))).toMatch(/Feedback is longer than 1,000/);
  });

  it("checks facts, including duplicates written differently", () => {
    expect(factProblem("  ")).toMatch(/Write/);
    expect(factProblem("x".repeat(MAX_FACT + 1))).toMatch(/under 500/);
    expect(factProblem("Works in  Pune.", [{ fact: "works in pune" }])).toMatch(/already/);
    expect(factProblem("Works in Mumbai", [{ fact: "works in pune" }])).toBeNull();
  });
});

describe("targets and titles", () => {
  it("round-trips a target key", () => {
    const key = targetKey({ target_type: "agent", target_id: "a1" });
    expect(key).toBe("agent:a1");
    expect(parseTargetKey(key)).toEqual({ target_type: "agent", target_id: "a1" });
    expect(parseTargetKey("flow:x")).toBeNull();
    expect(parseTargetKey("")).toBeNull();
  });

  it("titles an impression like Command", () => {
    expect(title({ target_name: "Contact Centre", target_type: "team", user_label: "Uma" })).toBe(
      "Contact Centre’s impression of Uma",
    );
    expect(title({ target_name: null, target_type: "agent", user_label: "Uma" })).toBe(
      "A deleted agent’s impression of Uma",
    );
    expect(plural(1, "fact")).toBe("1 fact");
    expect(plural(3, "fact")).toBe("3 facts");
  });
});
