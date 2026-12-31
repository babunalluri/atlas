import { describe, expect, it } from "vitest";

import { codeFor, nameProblem } from "./secrets-variables";

describe("secrets and variables names", () => {
  it("accepts names that start with a letter or underscore and use letters, numbers, _ and -", () => {
    for (const name of ["OPENAI_KEY", "_private", "slack-webhook", "a", "A1_b-2", "x".repeat(64)]) {
      expect(nameProblem(name)).toBeNull();
    }
  });

  it("refuses other names, reserved names and names that differ only by case", () => {
    for (const name of ["", "  ", "1abc", "-dash", "has space", "dot.name", "a$", "x".repeat(65)]) {
      expect(nameProblem(name)).not.toBeNull();
    }
    expect(nameProblem("storage_access")).toMatch(/reserved/);
    expect(nameProblem("openai_key", ["OPENAI_KEY"])).toMatch(/already exists/);
  });

  it("shows how a tool reads the value", () => {
    expect(codeFor("OPENAI_KEY")).toBe('self.pv["OPENAI_KEY"]');
  });
});
