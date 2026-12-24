import { describe, expect, it } from "vitest";

import {
  MAX_GUIDANCE,
  embeddingLabel,
  exampleProblem,
  examplesQuery,
  plural,
  scorePercent,
} from "@/lib/api/training";

describe("examplesQuery", () => {
  it("leaves out empty and default filters", () => {
    expect(examplesQuery({})).toBe("");
    expect(examplesQuery({ target_type: "", status: "", embedding: "all", q: "" })).toBe("");
  });

  it("keeps real filters, encoded", () => {
    expect(examplesQuery({ target_type: "agent", status: "draft", q: "reset & password", limit: 20 })).toBe(
      "?target_type=agent&status=draft&q=reset+%26+password&limit=20",
    );
    expect(examplesQuery({ embedding: "pending", offset: 0 })).toBe("?embedding=pending&offset=0");
  });
});

describe("exampleProblem", () => {
  const ok = { question: "How do I reset my password?", answer: "Use the link.", guidance: "" };

  it("accepts a question and an answer", () => {
    expect(exampleProblem(ok)).toBeNull();
  });

  it("catches what the server would refuse", () => {
    expect(exampleProblem({ ...ok, question: "  " })).toMatch(/question/);
    expect(exampleProblem({ ...ok, answer: "" })).toMatch(/answer/);
    expect(exampleProblem({ ...ok, guidance: "x".repeat(MAX_GUIDANCE + 1) })).toMatch(/guidance is longer/);
  });
});

describe("embeddingLabel", () => {
  it("tells current, outdated and missing embeddings apart", () => {
    expect(embeddingLabel({ has_embedding: true, embedding_current: true }).label).toBe("Embedded");
    expect(embeddingLabel({ has_embedding: true, embedding_current: false }).tone).toBe("warning");
    expect(embeddingLabel({ has_embedding: false, embedding_current: false }).label).toBe("Keywords only");
  });
});

describe("scorePercent", () => {
  it("rounds and clamps", () => {
    expect(scorePercent(0.876)).toBe("88%");
    expect(scorePercent(1.4)).toBe("100%");
    expect(scorePercent(-0.2)).toBe("0%");
  });
});

describe("plural", () => {
  it("counts in words", () => {
    expect(plural(1, "run")).toBe("1 run");
    expect(plural(3, "run")).toBe("3 runs");
    expect(plural(0, "activity", "activities")).toBe("0 activities");
  });
});
