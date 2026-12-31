import { afterEach, describe, expect, it, vi } from "vitest";

import {
  checkPasswordLink,
  embedSignIn,
  getSession,
  isEmbeddedSession,
  refreshSession,
  signOut,
  startEmbeddedSession,
  PasswordLinkError,
  requestPasswordReset,
  resetSessionForTests,
  setPasswordFromLink,
  SignInError,
  signInWithPassword,
} from "@/lib/auth/session";

function respond(status: number, body: unknown = {}) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetSessionForTests();
});

describe("password sign-in", () => {
  it("sends the CSRF header and keeps the token in memory", async () => {
    const fetchMock = respond(200, {
      access_token: "at",
      expires_at: Math.floor(Date.now() / 1000) + 600,
      user: { id: "u1", email: "a@x.test", name: "A", org_id: "org", org_role: "org:admin" },
    });
    vi.stubGlobal("fetch", fetchMock);
    const session = await signInWithPassword("a@x.test", "pw-123456");
    expect(session.accessToken).toBe("at");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/auth\/login$/);
    expect(init.credentials).toBe("include");
    expect((init.headers as Record<string, string>)["X-Atlas-Auth"]).toBe("1");
  });

  it("maps wrong passwords and rate limits", async () => {
    vi.stubGlobal("fetch", respond(401));
    await expect(signInWithPassword("a", "b")).rejects.toMatchObject({
      code: "invalid_credentials",
    });
    vi.stubGlobal("fetch", respond(429));
    await expect(signInWithPassword("a", "b")).rejects.toBeInstanceOf(SignInError);
  });
});

describe("password links", () => {
  it("asks for a reset link and reports rate limits", async () => {
    vi.stubGlobal("fetch", respond(202));
    await expect(requestPasswordReset("a@x.test")).resolves.toBeUndefined();
    vi.stubGlobal("fetch", respond(429));
    await expect(requestPasswordReset("a@x.test")).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("checks and redeems a link", async () => {
    vi.stubGlobal("fetch", respond(200, { valid: true, purpose: "invite", email: "a@x.test" }));
    await expect(checkPasswordLink("tok")).resolves.toEqual({
      valid: true,
      purpose: "invite",
      email: "a@x.test",
    });
    vi.stubGlobal("fetch", respond(200, { email: "a@x.test" }));
    await expect(setPasswordFromLink("tok", "pw-123456", "pw-123456")).resolves.toBe("a@x.test");
  });

  it("reports a used link with its status", async () => {
    vi.stubGlobal("fetch", respond(410, { detail: "This link has expired or was already used" }));
    const failure = await setPasswordFromLink("tok", "pw-123456", "pw-123456").catch((e) => e);
    expect(failure).toBeInstanceOf(PasswordLinkError);
    expect(failure.status).toBe(410);
  });
});

describe("embedded sessions", () => {
  const payload = (token: string) => ({
    access_token: token,
    expires_at: Math.floor(Date.now() / 1000) + 600,
    user: { id: "u1", email: "a@x.test", name: "A", org_id: "org", org_role: "org:member" },
  });

  it("signs in with the host's token, without cookies", async () => {
    const fetchMock = respond(200, payload("embed-1"));
    vi.stubGlobal("fetch", fetchMock);
    const got = await embedSignIn("acme", "host-token");
    expect(got.access_token).toBe("embed-1");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/auth\/embed\/acme\/sign-in$/);
    expect(init.credentials).toBeUndefined();
    expect(JSON.parse(String(init.body))).toEqual({ token: "host-token", kind: "token" });
    vi.stubGlobal("fetch", respond(403));
    await expect(embedSignIn("acme", "bad")).rejects.toMatchObject({ code: "invalid_credentials" });
  });

  it("renews through the host and never through the refresh cookie", async () => {
    const fetchMock = respond(200, payload("cookie-session"));
    vi.stubGlobal("fetch", fetchMock);
    const renew = vi.fn(async () => payload("embed-2"));
    startEmbeddedSession(payload("embed-1"), renew);
    expect(isEmbeddedSession()).toBe(true);
    expect((await getSession())?.accessToken).toBe("embed-1");
    expect((await refreshSession())?.accessToken).toBe("embed-2");
    expect(renew).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    await signOut();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(isEmbeddedSession()).toBe(false);
  });

  it("ends when the host has no fresh token", async () => {
    startEmbeddedSession(payload("embed-1"), async () => null);
    expect(await refreshSession()).toBeNull();
  });
});
