import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/session", () => ({
  getSession: vi.fn(),
  expireAccessToken: vi.fn(),
  useSession: vi.fn(() => ({ data: null, status: "unauthenticated" })),
}));

import { PLATFORM_TENANT_COOKIE } from "@/lib/auth/access-context";
import { expireAccessToken, getSession } from "@/lib/auth/session";
import { getAccessToken, invalidateAccessTokenCache } from "@/lib/auth/token";

function jwtWithClaims(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

describe("getAccessToken", () => {
  beforeEach(() => {
    vi.mocked(getSession).mockReset();
    vi.stubEnv("VITE_DEV_AUTH", "false");
    vi.stubGlobal("window", {} as Window & typeof globalThis);
    vi.stubGlobal("document", { cookie: "" } as Document);
  });

  it("returns null when signed out", async () => {
    vi.mocked(getSession).mockResolvedValue(null);
    expect(await getAccessToken()).toBeNull();
  });

  it("packs the selected platform tenant only for platform admins", async () => {
    const admin = jwtWithClaims({ sub: "u1", platform_admin: true });
    vi.mocked(getSession).mockResolvedValue({ accessToken: admin });
    (document as { cookie: string }).cookie = `${PLATFORM_TENANT_COOKIE}=tenant-a`;
    expect(await getAccessToken()).toContain("::atlas-platform-tenant=tenant-a");

    (document as { cookie: string }).cookie = "";
    expect(await getAccessToken()).toBe(admin);
  });

  it("never packs a tenant for ordinary users", async () => {
    const user = jwtWithClaims({ sub: "u2" });
    vi.mocked(getSession).mockResolvedValue({ accessToken: user });
    (document as { cookie: string }).cookie = `${PLATFORM_TENANT_COOKIE}=tenant-a`;
    expect(await getAccessToken()).toBe(user);
  });

  it("uses the dev token when dev auth is on", async () => {
    vi.stubEnv("VITE_DEV_AUTH", "true");
    expect(await getAccessToken()).toBe("dev-token");
    expect(getSession).not.toHaveBeenCalled();
  });

  it("invalidation asks the session store to renew", () => {
    invalidateAccessTokenCache();
    expect(expireAccessToken).toHaveBeenCalled();
  });
});
