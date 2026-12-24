import { describe, expect, it } from "vitest";

import {
  fieldNameProblem,
  fieldType,
  formatBytes,
  nameFrom,
  nameProblem,
  parseDefault,
  parseParams,
  parseRecord,
  quotaProblem,
  tableNameProblem,
  toolStorageSettings,
  usedPercent,
  withToolStorageSettings,
} from "./storages";

describe("storage names", () => {
  it("derives the name agents use from the display name", () => {
    expect(nameFrom("Customer CRM 2026")).toBe("customer-crm-2026");
    expect(nameFrom("  42 Leads!! ")).toBe("leads");
    expect(nameProblem(nameFrom("Customer CRM"))).toBeNull();
  });

  it("explains bad names", () => {
    expect(nameProblem("")).toMatch(/Give/);
    expect(nameProblem("Has Spaces")).toMatch(/lowercase/);
    expect(nameProblem("a")).toMatch(/2–63/);
    expect(tableNameProblem("leads")).toBeNull();
    expect(tableNameProblem("2leads")).toMatch(/starting/);
    expect(fieldNameProblem("address.city")).toBeNull();
    expect(fieldNameProblem("id")).toMatch(/record id/);
    expect(fieldNameProblem("a..b")).toMatch(/dots/);
    expect(quotaProblem(100)).toBeNull();
    expect(quotaProblem(0)).toMatch(/1 to/);
    expect(quotaProblem(1.5)).toMatch(/whole/);
  });
});

describe("sizes", () => {
  it("formats bytes and how full a storage is", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(usedPercent({ used_bytes: 25 * 1024 * 1024, quota_mb: 100 })).toBe(25);
    expect(usedPercent({ used_bytes: 500 * 1024 * 1024, quota_mb: 100 })).toBe(100);
  });
});

describe("JSON typed by admins", () => {
  it("accepts objects only", () => {
    expect(parseRecord('{"name": "Asha"}')).toEqual({ value: { name: "Asha" } });
    expect(parseRecord("[1]")).toEqual({ problem: expect.stringMatching(/JSON object/) });
    expect(parseRecord("{name}")).toEqual({ problem: expect.stringMatching(/Not valid JSON/) });
    expect(parseParams("")).toEqual({ value: {} });
    expect(parseParams("3")).toEqual({ problem: expect.stringMatching(/^Parameters/) });
  });

  it("reads defaults and builds field types", () => {
    expect(parseDefault("0")).toBe(0);
    expect(parseDefault("[]")).toEqual([]);
    expect(parseDefault("open")).toBe("open");
    expect(fieldType("string", { optional: false, list: false })).toBe("string");
    expect(fieldType("string", { optional: true, list: true })).toBe("option<array<string>>");
    expect(fieldType("any", { optional: true, list: false })).toBe("any");
  });
});

describe("a Python tool's storage access", () => {
  it("defaults to reading every storage", () => {
    expect(toolStorageSettings({})).toEqual({ access: "read", scope: "all", storage_ids: [] });
    expect(toolStorageSettings({ storage_access: { access: "admin" } }).access).toBe("read");
  });

  it("keeps other settings and drops picks when every storage is allowed", () => {
    const next = withToolStorageSettings(
      { base_url: "https://x.io" },
      { access: "write", scope: "all", storage_ids: ["a"] },
    );
    expect(next).toEqual({
      base_url: "https://x.io",
      storage_access: { access: "write", scope: "all", storage_ids: [] },
    });
    expect(toolStorageSettings(next).access).toBe("write");
  });
});
