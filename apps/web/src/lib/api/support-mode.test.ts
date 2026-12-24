import { describe, expect, it } from "vitest";

import { canEnd, roleLabel } from "./support-mode";

describe("support mode helpers", () => {
  it("lets only a waiting link or a live session be ended", () => {
    expect(canEnd({ status: "waiting" })).toBe(true);
    expect(canEnd({ status: "active" })).toBe(true);
    for (const status of ["ended", "expired", "cancelled"] as const) {
      expect(canEnd({ status })).toBe(false);
    }
  });

  it("names roles the way the Users page does", () => {
    expect(roleLabel("tenant_admin")).toBe("Admin");
    expect(roleLabel("end_user")).toBe("Member");
    expect(roleLabel("something_new")).toBe("something new");
  });
});
