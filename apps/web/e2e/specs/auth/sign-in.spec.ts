/** Sign-in and sessions: password, providers, reset, devices, sign-out, renewal. */
import type { APIRequestContext, Page } from "@playwright/test";

import { ACCOUNTS, PASSWORD, type RoleKey } from "../../support/accounts";
import { API_URL } from "../../support/env";
import { at, expect, expectRendered, pathOf, settle, test } from "../../support/fixtures";
import { standInProvider } from "../../support/idp";

const AUTH = { "x-atlas-auth": "1" };

/** A made-up client address per test, so the per-address sign-in limits don't collide. */
function freshIp(): string {
  return `203.0.113.${Math.floor(Math.random() * 250) + 1}`;
}

async function openSignIn(page: Page, query = ""): Promise<void> {
  await page.setExtraHTTPHeaders({ "x-forwarded-for": freshIp() });
  await page.goto(`${at("")}?signin=1${query}`);
  await expect(page.getByLabel("Username or email")).toBeVisible();
}

async function submitSignIn(page: Page, email: string, password: string): Promise<void> {
  await page.getByLabel("Username or email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).last().click();
}

async function apiLogin(request: APIRequestContext, email: string, password: string, ip = freshIp()) {
  return request.post(`${API_URL}/auth/login`, {
    headers: { ...AUTH, "x-forwarded-for": ip },
    data: { username: email, password },
  });
}

/**
 * Tests here change their accounts (passwords, lockouts, linked providers). Each puts
 * its account back as seeded before it starts and after it ends, so the suite can run
 * again against the same servers and nobody else's account is touched.
 */
async function restore(request: APIRequestContext, role: RoleKey): Promise<void> {
  const response = await request.post(`${API_URL}/e2e/accounts/restore`, { data: { email: ACCOUNTS[role].email } });
  expect(response.status()).toBe(200);
}

const CHANGES: Record<string, RoleKey> = {
  "AUTH-003": "authLockout",
  "AUTH-004": "authCallback",
  "AUTH-005": "authReset",
  "AUTH-008": "authSignOut",
  "AUTH-009": "authDevices",
  "AUTH-010": "authDisable",
  "AUTH-013": "authPassword",
  "AUTH-012] Google sign-in links": "authGoogle",
  "AUTH-012] Microsoft": "authMicrosoft",
};

function changedAccount(title: string): RoleKey | undefined {
  return Object.entries(CHANGES).find(([mark]) => title.includes(mark))?.[1];
}

test.beforeEach(async ({ request }, info) => {
  const role = changedAccount(info.title);
  if (role) await restore(request, role);
});

test.afterEach(async ({ request }, info) => {
  const role = changedAccount(info.title);
  if (role) await restore(request, role);
});

/** The bearer token a page sends, captured from its next API call. */
function captureToken(page: Page): () => string | null {
  let token: string | null = null;
  page.on("request", (request) => {
    const header = request.headers()["authorization"];
    if (header?.startsWith("Bearer ") && request.url().startsWith(API_URL)) token = header.slice(7);
  });
  return () => token;
}

async function status(request: APIRequestContext, token: string, path = "/admin/workspace"): Promise<number> {
  return (await request.get(`${API_URL}${path}`, { headers: { authorization: `Bearer ${token}` } })).status();
}

test.describe("password sign-in", () => {
  const homes: [RoleKey, string][] = [
    ["platformAdmin", "/admin/organizations"],
    ["tenantAdmin", "/admin/teams"],
    ["builder", "/admin/wings"],
    ["supportL1", "/admin/support-tickets"],
    ["member", "/t/acme/chat"],
  ];
  for (const [role, home] of homes) {
    test(`[AUTH-001] ${role} signs in from the dialog and lands on ${home}`, async ({ page }) => {
      await openSignIn(page);
      await submitSignIn(page, ACCOUNTS[role].email, PASSWORD);
      await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at(home));
      await expectRendered(page);
    });
  }

  test("[AUTH-002] a wrong password and an unknown email get the same answer", async ({ page, request }) => {
    await openSignIn(page);
    await submitSignIn(page, ACCOUNTS.member.email, "not-the-password-1");
    await expect(page.getByText("Invalid email or password")).toBeVisible();
    await submitSignIn(page, "nobody@acme.example.com", "not-the-password-1");
    await expect(page.getByText("Invalid email or password")).toBeVisible();
    expect(pathOf(page)).toBe(at(""));

    const wrong = await apiLogin(request, ACCOUNTS.member.email, "not-the-password-1");
    const unknown = await apiLogin(request, "nobody@acme.example.com", "not-the-password-1");
    expect(wrong.status()).toBe(401);
    expect(unknown.status()).toBe(401);
    expect(await wrong.json()).toEqual(await unknown.json());
  });

  test("[AUTH-003] wrong passwords lock the account for that address only", async ({ request }) => {
    const email = ACCOUNTS.authLockout.email;
    const stranger = freshIp();
    for (let i = 0; i < 5; i++) {
      expect((await apiLogin(request, email, `wrong-password-${i}`, stranger)).status()).toBe(401);
    }
    // The right password from the stranger's address is refused now…
    expect((await apiLogin(request, email, PASSWORD, stranger)).status()).toBe(401);
    // …but the owner, from their own address, still gets in.
    const owner = await apiLogin(request, email, PASSWORD, "198.51.100.77");
    expect(owner.status()).toBe(200);
  });

  test("[AUTH-011] the dialog offers the configured providers", async ({ page, anonApi }) => {
    const config = await anonApi.get<{ providers: string[]; password: boolean }>("/auth/config");
    expect(config.providers.sort()).toEqual(["google", "microsoft"]);
    await openSignIn(page);
    await expect(page.getByRole("button", { name: "Continue with Google" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue with Microsoft" })).toBeVisible();
  });
});

test.describe("where sign-in leads", () => {
  // One account signs in through the real /auth/login many times here: one test at a time.
  test.describe.configure({ mode: "default" });

  test("[AUTH-004] sign-in returns to an in-app callbackUrl", async ({ page }) => {
    await openSignIn(page, `&callbackUrl=${encodeURIComponent(at("/admin/tools"))}`);
    await submitSignIn(page, ACCOUNTS.authCallback.email, PASSWORD);
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at("/admin/tools"));
  });

  test("[AUTH-004] a signed-out visit to an admin page signs in and comes back to it", async ({ page }) => {
    await page.setExtraHTTPHeaders({ "x-forwarded-for": freshIp() });
    await page.goto(at("/admin/tools"));
    await expect(page.getByLabel("Username or email")).toBeVisible();
    await submitSignIn(page, ACCOUNTS.authCallback.email, PASSWORD);
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at("/admin/tools"));
  });

  test("[AUTH-004] the old /sign-in page opens the dialog and keeps its callbackUrl", async ({ page }) => {
    await page.setExtraHTTPHeaders({ "x-forwarded-for": freshIp() });
    await page.goto(`${at("/sign-in")}?callbackUrl=${encodeURIComponent(at("/admin/tools"))}`);
    await expect(page.getByLabel("Username or email")).toBeVisible();
    await expectRendered(page);
    await submitSignIn(page, ACCOUNTS.authCallback.email, PASSWORD);
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at("/admin/tools"));
  });

  for (const target of ["//evil.example/x", "/\\evil.example/x", "/\t/evil.example/x", "https://evil.example/x"]) {
    test(`[AUTH-004] a tricky callbackUrl stays inside Atlas: ${JSON.stringify(target)}`, async ({ page }) => {
      await openSignIn(page, `&callbackUrl=${encodeURIComponent(target)}`);
      await submitSignIn(page, ACCOUNTS.authCallback.email, PASSWORD);
      await expect.poll(() => pathOf(page), { timeout: 20_000 }).toMatch(/^\/en\/admin\//);
      await settle(page);
      expect(new URL(page.url()).hostname).toBe("localhost");
    });
  }
});

test.describe("password reset", () => {
  test("[AUTH-005] [AUTH-006] forgot password → emailed link → new password; the old one and the link stop working", async ({ page, request, standins }) => {
    const email = ACCOUNTS.authReset.email;
    // Unknown and known emails get the same answer.
    const unknown = await request.post(`${API_URL}/auth/password/forgot`, { headers: AUTH, data: { email: "nobody@acme.example.com" } });
    expect(unknown.status()).toBe(202);

    await openSignIn(page);
    await page.getByRole("button", { name: "Forgot Password?" }).click();
    await page.getByLabel("Email").fill(email);
    await page.getByRole("button", { name: "Send reset link" }).click();
    await expect(page.getByText("If an account exists for that email")).toBeVisible();

    const mail = await standins.waitFor("resend", (e) => JSON.stringify(e.body).includes(email));
    const text = (mail.body as { text: string }).text;
    const link = /https?:\/\/\S+#token=[\w-]+/.exec(text)?.[0];
    expect(link, text).toBeTruthy();
    expect(new URL(link!).host).toBe(new URL(page.url()).host);
    expect(JSON.stringify(await standins.outbox("resend"))).not.toContain("nobody@acme.example.com");

    await page.goto(link!);
    await expect(page.getByLabel("New password")).toBeVisible();
    // The token leaves the address bar once read.
    expect(page.url()).not.toContain("token=");
    // [AUTH-006] too short, then not matching.
    await page.getByLabel("New password").fill("short");
    await page.getByLabel("Confirm password").fill("short");
    await page.getByRole("button", { name: "Set password" }).click();
    await expect(page.getByText("Password must be at least 8 characters")).toBeVisible();
    await page.getByLabel("New password").fill("Reset-pass-2026");
    await page.getByLabel("Confirm password").fill("Reset-pass-2027");
    await page.getByRole("button", { name: "Set password" }).click();
    await expect(page.getByText("Passwords do not match")).toBeVisible();
    await page.getByLabel("Confirm password").fill("Reset-pass-2026");
    await page.getByRole("button", { name: "Set password" }).click();
    // Signed straight in.
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at("/t/acme/chat"));

    expect((await apiLogin(request, email, PASSWORD)).status()).toBe(401);
    expect((await apiLogin(request, email, "Reset-pass-2026")).status()).toBe(200);

    // The link works once.
    await page.goto(link!);
    await expect(page.getByText("This link has expired or was already used")).toBeVisible();
    const token = link!.split("#token=")[1];
    const reuse = await request.post(`${API_URL}/auth/password/reset`, {
      headers: AUTH,
      data: { token, password: "Another-pass-2026", confirm_password: "Another-pass-2026" },
    });
    expect([400, 410]).toContain(reuse.status());
    // [AUTH-006] the API checks strength itself.
    const short = await request.post(`${API_URL}/auth/password/reset`, {
      headers: AUTH,
      data: { token: "x".repeat(40), password: "short", confirm_password: "short" },
    });
    expect(short.status()).toBeGreaterThanOrEqual(400);
  });
});

test.describe("sessions", () => {
  test("[AUTH-007] a reload keeps the person signed in, and an expired access token renews itself", async ({ pageAs }) => {
    const page = await pageAs("member2");
    await page.clock.install();
    await page.goto(at("/t/acme/chat"));
    await expectRendered(page);
    await page.reload();
    await settle(page);
    expect(pathOf(page)).toBe(at("/t/acme/chat"));

    const refreshes: number[] = [];
    page.on("response", (r) => {
      if (r.url() === `${API_URL}/auth/refresh`) refreshes.push(r.status());
    });
    // Past the access token's lifetime (10 minutes): the next API call renews it first.
    await page.clock.fastForward("00:20:00");
    await page.getByRole("button", { name: "Security" }).click();
    await expect(page.getByText("this device")).toBeVisible();
    expect(refreshes).toEqual([200]);
  });

  test("[AUTH-008] sign out ends the session on the server", async ({ pageAs, request }) => {
    const page = await pageAs("authSignOut");
    const token = captureToken(page);
    await page.goto(at("/t/acme/chat"));
    await expectRendered(page);
    await expect.poll(token).not.toBeNull();
    const before = token()!;
    expect(await status(request, before)).toBe(200);

    await page.getByRole("button", { name: "Sign out" }).click();
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at(""));
    expect(await status(request, before)).toBe(401);
    // The refresh cookie is gone too: workspace pages ask to sign in again.
    await page.goto(at("/t/acme/chat"));
    await expect(page.getByLabel("Username or email")).toBeVisible();
  });

  test("[AUTH-009] devices: see sessions, end one, end all the others", async ({ pageAs, apiAs, request }) => {
    const other1 = await apiAs("authDevices");
    const other2 = await apiAs("authDevices");
    const page = await pageAs("authDevices");
    await page.goto(at("/t/acme/chat"));
    await expectRendered(page);
    await page.getByRole("button", { name: "Security" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Signed-in devices")).toBeVisible();
    const rows = dialog.locator("li");
    await expect(rows).toHaveCount(3);
    await expect(dialog.getByText("this device")).toHaveCount(1);

    await rows.filter({ hasNot: page.getByText("this device") }).first().getByRole("button", { name: "Sign out" }).click();
    await expect(rows).toHaveCount(2);
    const alive = [await status(request, other1.token!), await status(request, other2.token!)];
    expect(alive.sort()).toEqual([200, 401]);

    await dialog.getByRole("button", { name: "Sign out other devices" }).click();
    await expect(rows).toHaveCount(1);
    expect(await status(request, other1.token!)).toBe(401);
    expect(await status(request, other2.token!)).toBe(401);
    // This device stays signed in.
    await page.reload();
    await expectRendered(page);
    expect(pathOf(page)).toBe(at("/t/acme/chat"));
  });

  test("[AUTH-010] a disabled person is signed out at once and can't sign in", async ({ pageAs, apiAs, request }) => {
    const admin = await apiAs("tenantAdmin");
    const person = await apiAs("authDisable");
    const page = await pageAs("authDisable");
    await page.goto(at("/t/acme/chat"));
    await expectRendered(page);

    const users = await admin.get<{ items?: { id: string; email: string }[] } | { id: string; email: string }[]>("/admin/users?page_size=200");
    const list = Array.isArray(users) ? users : users.items ?? [];
    const membership = list.find((u) => u.email === ACCOUNTS.authDisable.email);
    expect(membership).toBeTruthy();
    await admin.patch(`/admin/users/${membership!.id}`, { is_active: false });

    expect(await status(request, person.token!)).toBe(401);
    await page.reload();
    await expect(page.getByLabel("Username or email")).toBeVisible();
    expect((await apiLogin(request, ACCOUNTS.authDisable.email, PASSWORD)).status()).toBe(401);

    await admin.patch(`/admin/users/${membership!.id}`, { is_active: true });
    expect((await apiLogin(request, ACCOUNTS.authDisable.email, PASSWORD)).status()).toBe(200);
  });

  test("[AUTH-013] change your own password from Security; other devices are signed out", async ({ pageAs, apiAs, request }) => {
    const elsewhere = await apiAs("authPassword");
    const page = await pageAs("authPassword");
    await page.goto(at("/t/acme/chat"));
    await expectRendered(page);
    await page.getByRole("button", { name: "Security" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Current password").fill("not-my-password");
    await dialog.getByLabel("New password").fill("Changed-pass-2026");
    await dialog.getByLabel("Confirm password").fill("Changed-pass-2026");
    await dialog.getByRole("button", { name: "Change password" }).click();
    await expect(dialog.getByText(/current password/i).last()).toBeVisible();
    expect((await apiLogin(request, ACCOUNTS.authPassword.email, PASSWORD)).status()).toBe(200);

    await dialog.getByLabel("Current password").fill(PASSWORD);
    await dialog.getByRole("button", { name: "Change password" }).click();
    await expect.poll(async () => status(request, elsewhere.token!)).toBe(401);
    expect((await apiLogin(request, ACCOUNTS.authPassword.email, PASSWORD)).status()).toBe(401);
    expect((await apiLogin(request, ACCOUNTS.authPassword.email, "Changed-pass-2026")).status()).toBe(200);
    // This device stays signed in.
    await page.reload();
    await expectRendered(page);
  });

  test("[AUTH-014] API calls without a valid token are refused with 401", async ({ request }) => {
    const forged = [
      "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9",
      "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJzdWIiOiJ4IiwiYXVkIjoiYXRsYXMifQ.",
      "not-a-token",
    ];
    for (const path of ["/admin/workspace", "/admin/agents", "/api/me/notifications", "/auth/sessions"]) {
      expect((await request.get(`${API_URL}${path}`)).status(), path).toBe(401);
      for (const token of forged) {
        expect(await status(request, token, path), `${path} ${token}`).toBe(401);
      }
    }
    expect((await request.post(`${API_URL}/auth/refresh`, { headers: AUTH })).status()).toBe(401);
    // Services check tokens against the public keys; nothing private is published.
    const jwks = (await (await request.get(`${API_URL}/auth/jwks.json`)).json()) as { keys: Record<string, unknown>[] };
    expect(jwks.keys.length).toBeGreaterThan(0);
    for (const key of jwks.keys) {
      expect(key.kid).toBeTruthy();
      for (const secret of ["d", "p", "q", "dp", "dq", "qi"]) expect(key, secret).not.toHaveProperty(secret);
    }
    // State-changing auth calls need the X-Atlas-Auth header.
    expect((await request.post(`${API_URL}/auth/login`, { data: { username: "a", password: "b" } })).status()).toBe(403);
  });
});

test.describe("Google and Microsoft", () => {
  test("[AUTH-012] Google sign-in links a verified email to the existing account", async ({ page }) => {
    const seen: string[] = [];
    await standInProvider(page.context(), { email: ACCOUNTS.authGoogle.email, name: "Google Tester" }, { seen });
    await openSignIn(page);
    await page.getByRole("button", { name: "Continue with Google" }).click();
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at("/t/acme/chat"));
    await expectRendered(page);

    const asked = new URL(seen[0]);
    expect(asked.hostname).toBe("accounts.google.com");
    expect(asked.searchParams.get("client_id")).toBe("e2e-google-client");
    expect(asked.searchParams.get("redirect_uri")).toBe(`${API_URL}/auth/oidc/callback`);
    expect(asked.searchParams.get("code_challenge_method")).toBe("S256");
    expect(asked.searchParams.get("nonce")).toBeTruthy();
    expect(asked.searchParams.get("state")).toBeTruthy();
    expect(asked.searchParams.get("scope")).toBe("openid email profile");
  });

  test("[AUTH-012] Microsoft sign-in with a work account", async ({ page }) => {
    await standInProvider(page.context(), { email: ACCOUNTS.authMicrosoft.email, name: "Microsoft Tester" });
    await openSignIn(page);
    await page.getByRole("button", { name: "Continue with Microsoft" }).click();
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at("/t/acme/chat"));
  });

  const refusals: [string, Parameters<typeof standInProvider>[1], Parameters<typeof standInProvider>[2], string][] = [
    ["an email with no Atlas account", { email: "stranger@elsewhere.example.com" }, {}, "That account isn't set up in Atlas"],
    ["an email Google didn't verify", { email: ACCOUNTS.member.email, email_verified: false }, {}, "That account isn't set up in Atlas"],
    ["the person cancelling at the provider", null, { deny: true }, "didn't complete"],
    ["a forged state", { email: ACCOUNTS.member.email }, { tamperState: true }, "didn't complete"],
  ];
  for (const [what, account, options, message] of refusals) {
    test(`[AUTH-012] Google sign-in is refused for ${what}`, async ({ page }) => {
      await standInProvider(page.context(), account, options);
      await openSignIn(page);
      await page.getByRole("button", { name: "Continue with Google" }).click();
      await expect(page.getByText(message)).toBeVisible({ timeout: 20_000 });
      expect(pathOf(page)).toBe(at(""));
    });
  }
});
