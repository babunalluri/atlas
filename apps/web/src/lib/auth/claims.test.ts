import { describe, expect, it } from "vitest";

import { decodeJwtPayload, firstStringClaim, privilegedOrgRole } from "@/lib/auth/claims";

function jwtWithPayload(payload: Record<string, unknown>): string {
  const json = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `header.${json}.sig`;
}

describe("firstStringClaim", () => {
  it("reads a string or the first array value", () => {
    expect(firstStringClaim("org_demo_acme")).toBe("org_demo_acme");
    expect(firstStringClaim(["org_demo_acme", "other"])).toBe("org_demo_acme");
    expect(firstStringClaim("")).toBeUndefined();
    expect(firstStringClaim([])).toBeUndefined();
  });
});

describe("privilegedOrgRole", () => {
  it("prefers an admin role in a mixed list", () => {
    expect(privilegedOrgRole(["org:member", "org:admin"])).toBe("org:admin");
    expect(privilegedOrgRole("org:member")).toBe("org:member");
  });
});

describe("decodeJwtPayload", () => {
  it("decodes a compact JWT payload, including UTF-8", () => {
    const token = jwtWithPayload({ sub: "abc", name: "Zoë" });
    expect(decodeJwtPayload(token)).toMatchObject({ sub: "abc", name: "Zoë" });
  });
});
