import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/router", () => ({ RouterView: () => null }));

import { resolvePath } from "@/App";

describe("resolvePath", () => {
  it("adds the preferred locale to bare paths", () => {
    vi.stubGlobal("window", { localStorage: { getItem: () => "fr" } });
    expect(resolvePath("/", "")).toBe("/fr");
    expect(resolvePath("/admin/teams", "q=1")).toBe("/fr/admin/teams?q=1");
    vi.unstubAllGlobals();
  });

  it("leaves localized paths alone", () => {
    expect(resolvePath("/en/admin/teams", "")).toBeNull();
  });

  it("forwards moved admin sections", () => {
    expect(resolvePath("/en/admin/activities", "")).toBeNull();
    expect(resolvePath("/en/admin/traces", "")).toBe("/en/admin/activities");
    expect(resolvePath("/en/admin/traces/abc", "")).toBe("/en/admin/activities");
    expect(resolvePath("/en/admin/sessions/a/b", "")).toBe("/en/admin/activities");
  });

  it("sends service account lists to Users, but keeps each account's page", () => {
    expect(resolvePath("/en/admin/service-accounts", "")).toBe("/en/admin/users?type=service");
    expect(resolvePath("/en/admin/service-accounts/new", "")).toBe(
      "/en/admin/users/new?type=service",
    );
    expect(resolvePath("/en/admin/service-accounts/abc", "")).toBeNull();
  });
});
