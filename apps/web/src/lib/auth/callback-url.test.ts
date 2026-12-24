import { describe, expect, it, vi } from "vitest";

import { safeAuthCallbackUrl } from "@/lib/auth/callback-url";

describe("safeAuthCallbackUrl", () => {
  it("keeps relative deep links", () => {
    expect(safeAuthCallbackUrl("/admin/users")).toBe("/admin/users");
    expect(safeAuthCallbackUrl("/admin/workflows?x=1")).toBe(
      "/admin/workflows?x=1",
    );
  });

  it("rejects absolute or protocol-relative URLs", () => {
    expect(safeAuthCallbackUrl("https://evil.example/phish")).toBe("/admin");
    expect(safeAuthCallbackUrl("//evil.example/phish")).toBe("/admin");
    expect(safeAuthCallbackUrl(null)).toBe("/admin");
  });

  it("rejects paths a browser would read as another site", () => {
    for (const raw of ["/\\evil.example", "/\t/evil.example", "/x\n/evil.example"]) {
      expect(safeAuthCallbackUrl(raw)).toBe("/admin");
    }
    // Encoded characters are only text in a path, and stay.
    expect(safeAuthCallbackUrl("/admin/%5Cx")).toBe("/admin/%5Cx");
  });

  it("checks a same-origin URL again once reduced to its path", () => {
    vi.stubGlobal("window", { location: { origin: "https://app.example" } });
    try {
      expect(safeAuthCallbackUrl("https://app.example/admin?x=1")).toBe("/admin?x=1");
      expect(safeAuthCallbackUrl("https://app.example//evil.example/x")).toBe("/admin");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
