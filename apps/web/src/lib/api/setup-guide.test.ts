import { describe, expect, it } from "vitest";

import { firstOpenStep, isSetupStep, itemHref, type SetupStep } from "./setup-guide";

const step = (key: SetupStep["key"], done: boolean, locked = false): SetupStep => ({
  key,
  done,
  count: 0,
  locked,
  items: [],
  stats: {},
});

describe("setup guide helpers", () => {
  it("opens the first step that is neither done nor locked", () => {
    expect(firstOpenStep([step("wings", true), step("flows", false)])).toBe("flows");
    expect(firstOpenStep([step("wings", true), step("people", false, true)])).toBe("wings");
    expect(firstOpenStep([])).toBe("wings");
  });

  it("opens each item where it is managed", () => {
    const item = { id: "a/b", name: "x", detail: "Flow", status: "" };
    expect(itemHref("flows", item)).toBe("/admin/workflows/a%2Fb");
    expect(itemHref("flows", { ...item, detail: "Team" })).toBe("/admin/teams/a%2Fb");
    expect(itemHref("tools", { ...item, detail: "integration" })).toBe("/admin/integrations");
    expect(itemHref("tools", { ...item, detail: "agentmail" })).toBeNull();
    expect(itemHref("people", item)).toBeNull();
  });

  it("only accepts known steps", () => {
    expect(isSetupStep("llms")).toBe(true);
    expect(isSetupStep("billing")).toBe(false);
    expect(isSetupStep(null)).toBe(false);
  });
});
