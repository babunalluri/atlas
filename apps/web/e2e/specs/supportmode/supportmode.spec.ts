/**
 * Support Mode: a platform admin signs in as someone in an organization, for support.
 * They pick the org, the person and where to land, and say why; the one-time link (10
 * minutes) starts a support session (at most an hour) with a banner on screen. The
 * person sees it among their signed-in devices, and either side can end it. A support
 * session can't make anything that outlives it or touch the person's own sign-in, and
 * nobody can sign in as a platform admin. Every step is in the platform audit log.
 */
import type { APIRequestContext, Page } from "@playwright/test";

import { Api } from "../../support/api";
import { addPerson, unique, workspaceOfOne } from "../../support/build";
import { API_URL, at, expect, expectRendered, settle, test } from "../../support/fixtures";

type Person = { id: string; name: string; email: string; role: string; admin_ui: boolean };
type Link = { id: string; url: string; expires_at: string };
type Grant = {
  id: string;
  org_name: string;
  org_slug: string;
  user_email: string;
  user_name: string;
  target: "user" | "admin";
  reason: string;
  by: string;
  status: "waiting" | "active" | "ended" | "expired" | "cancelled";
  session_ends_at: string | null;
};
type Device = { id: string; method: string; current: boolean; support_by: string | null };
type AuditEvent = { action: string; tenant_id: string | null; details: Record<string, unknown> };

const BASE = "/admin/platform/support-mode";
const REFUSED = "Not allowed in a support session";
const AUTH = { "x-atlas-auth": "1" };

/** Support links are limited per address: each check, sign-in and page comes from its own. */
function freshIp(): string {
  return `198.18.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 254) + 1}`;
}
const NOWHERE = "00000000-0000-0000-0000-000000000000";

/** An organization with an admin, a builder and a member; its maker (`owner`) is a platform admin. */
async function setUp(standins: Parameters<typeof workspaceOfOne>[0], apiAs: Parameters<typeof workspaceOfOne>[1]) {
  const ws = await workspaceOfOne(standins, apiAs);
  const mia = await addPerson(ws.api, apiAs, "end_user", "Mia");
  const bo = await addPerson(ws.api, apiAs, "builder", "Bo");
  const people = await ws.owner.get<Person[]>(`${BASE}/orgs/${ws.tenantId}/people`);
  const idOf = (email: string) => people.find((p) => p.email === email)!.id;
  return { ws, mia, bo, platform: ws.owner, by: ws.ownerEmail, idOf, people };
}

function tokenOf(link: Link): string {
  return decodeURIComponent(link.url.split("#token=")[1]);
}

async function makeLink(platform: Api, orgId: string, userId: string, target: "user" | "admin" = "user", reason = `Ticket ${unique("t").slice(-5)}: can't see a wing`) {
  return platform.post<Link>(`${BASE}/links`, { org_id: orgId, user_id: userId, target, reason }, 201);
}

async function check(request: APIRequestContext, token: string) {
  const response = await request.post(`${API_URL}/auth/support/check`, { data: { token }, headers: { ...AUTH, "x-forwarded-for": freshIp() } });
  expect(response.status()).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

/** Use a link through the API: the support session's API, and where it lands. */
async function redeem(request: APIRequestContext, token: string) {
  const response = await request.post(`${API_URL}/auth/support/sign-in`, { data: { token }, headers: { ...AUTH, "x-forwarded-for": freshIp() } });
  const body = (await response.json()) as { access_token?: string; go?: string; detail?: string; support?: Record<string, unknown>; user?: { email: string } };
  return { status: response.status(), body, api: body.access_token ? new Api(request, body.access_token) : null };
}

async function grantOf(platform: Api, id: string): Promise<Grant> {
  return (await platform.get<Grant[]>(`${BASE}/grants`)).find((grant) => grant.id === id)!;
}

async function alive(api: Api): Promise<number> {
  return (await api.raw("GET", "/auth/sessions")).status();
}

async function expectRefused(api: Api, method: string, path: string, data: unknown = {}) {
  const response = await api.raw(method, path, { data, headers: AUTH });
  const text = await response.text();
  expect(response.status(), `${method} ${path}: ${text}`).toBe(403);
  expect((JSON.parse(text) as { detail: unknown }).detail).toBe(REFUSED);
}

async function expectDetail(api: Api, method: string, path: string, data: unknown, status: number, detail: string) {
  const response = await api.raw(method, path, { data });
  const text = await response.text();
  expect(response.status(), `${method} ${path}: ${text}`).toBe(status);
  expect((JSON.parse(text) as { detail: unknown }).detail).toBe(detail);
}

async function openSecurity(page: Page, slug: string) {
  await page.goto(at(`/t/${slug}/chat`));
  await expectRendered(page);
  await page.getByRole("button", { name: "Security" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Signed-in devices")).toBeVisible();
  return dialog;
}

test.describe("support links", () => {
  test("[SUPPORTMODE-001] the platform admin picks an organization, a person and where to land, says why, and gets a one-time link", async ({ pageAs, standins, apiAs }) => {
    const { ws, mia, bo } = await setUp(standins, apiAs);
    const page = await pageAs("platformAdmin");
    await page.goto(at("/admin/support-mode"));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "Support Mode" })).toBeVisible();
    const generate = page.getByRole("button", { name: "Generate Login URL (for Incognito)" });
    await expect(generate).toBeDisabled();
    await expect(page.locator("#sm-user")).toBeDisabled();

    // The organization's people who can be chosen: not its platform-admin maker.
    await page.locator("#sm-org").selectOption(ws.tenantId);
    await expect(page.locator("#sm-org option:checked")).toHaveText(`${ws.name} (3 people)`);
    const user = page.locator("#sm-user");
    await expect(user.locator("option", { hasText: mia.email })).toHaveText(new RegExp(`^${mia.name} · ${mia.email.replace(/[.]/g, "\\.")} · \\S`));
    await expect(user.locator("option", { hasText: bo.email })).toHaveCount(1);
    await expect(user.locator("option", { hasText: ws.person.email })).toHaveCount(1);
    await expect(user.locator("option", { hasText: ws.ownerEmail })).toHaveCount(0);

    // A member can't be taken to the admin console.
    await user.selectOption((await user.locator("option", { hasText: mia.email }).getAttribute("value"))!);
    const adminUi = page.getByRole("radio", { name: /Admin UI/ });
    await expect(adminUi).toBeDisabled();
    await expect(page.getByText("— this person can't open it")).toBeVisible();
    await expect(page.getByRole("radio", { name: /User UI/ })).toBeChecked();
    // A builder can.
    await user.selectOption((await user.locator("option", { hasText: bo.email }).getAttribute("value"))!);
    await expect(adminUi).toBeEnabled();
    await adminUi.check();
    // A reason is needed.
    await page.locator("#sm-reason").fill("help");
    await expect(generate).toBeDisabled();
    const reason = `Ticket ${unique("t").slice(-5)}: can't see the Sales wing`;
    await page.locator("#sm-reason").fill(reason);
    await generate.click();

    const shown = page.getByLabel("Login URL");
    await expect(shown.getByText(`Login URL for ${bo.email}`)).toBeVisible();
    const url = (await shown.locator("code").textContent())!;
    expect(url).toMatch(/\/support-sign-in#token=[A-Za-z0-9_-]{40,}$/);
    await expect(page.locator("#sm-reason")).toHaveValue("");

    const row = page.getByRole("list", { name: "Support sessions" }).getByRole("listitem").filter({ hasText: reason });
    await expect(row).toContainText(bo.email);
    await expect(row).toContainText(ws.name);
    await expect(row).toContainText("Admin UI");
    await expect(row).toContainText("platform@atlas.example.com");
    await expect(row).toContainText("link not used");

    // The link isn't used by looking at it, and cancelling it from the list makes it useless.
    const platform = await apiAs("platformAdmin");
    const token = decodeURIComponent(url.split("#token=")[1]);
    expect(await check(platform.request, token)).toEqual({ valid: true, email: bo.email, name: bo.name, org: ws.name, target: "admin", by: "platform@atlas.example.com" });
    await row.getByRole("button", { name: `End support for ${bo.email}` }).click();
    await expect(row).toContainText("cancelled");
    await expect(row.getByRole("button", { name: `End support for ${bo.email}` })).toHaveCount(0);
    await expect(shown).toHaveCount(0);
    expect(await check(platform.request, token)).toEqual({ valid: false });
  });

  test("[SUPPORTMODE-001] only platform admins make links, for an active organization's own people, with a reason", async ({ standins, apiAs }) => {
    const { ws, mia, platform, idOf } = await setUp(standins, apiAs);
    const miaId = idOf(mia.email);
    const orgs = await platform.get<{ id: string; name: string; slug: string; people: number }[]>(`${BASE}/orgs`);
    expect(orgs.find((org) => org.id === ws.tenantId)).toEqual({ id: ws.tenantId, name: ws.name, slug: ws.slug, people: 3 });

    const link = { org_id: ws.tenantId, user_id: miaId, target: "user", reason: "Ticket 77: wing missing" };
    await expectDetail(platform, "POST", `${BASE}/links`, { ...link, reason: "  why  " }, 400, "Say why, in a few words: it goes in the audit log");
    await expectDetail(platform, "POST", `${BASE}/links`, { ...link, target: "admin" }, 400, "This person can't open the admin console");
    await expectDetail(platform, "POST", `${BASE}/links`, { ...link, user_id: NOWHERE }, 404, "That person can't be chosen here");
    await expectDetail(platform, "POST", `${BASE}/links`, { ...link, org_id: NOWHERE }, 404, "Organization not found");
    // Someone of another organization can't be chosen through this one.
    const acme = (await platform.get<{ id: string; slug: string }[]>(`${BASE}/orgs`)).find((org) => org.slug === "acme")!;
    await expectDetail(platform, "POST", `${BASE}/links`, { ...link, org_id: acme.id }, 404, "That person can't be chosen here");
    await platform.refused("GET", `${BASE}/orgs/${NOWHERE}/people`, 404);

    // Someone whose access is off can't be chosen.
    await ws.api.patch(`/admin/users/${mia.membershipId}`, { is_active: false });
    expect((await platform.get<Person[]>(`${BASE}/orgs/${ws.tenantId}/people`)).map((p) => p.email)).not.toContain(mia.email);
    await expectDetail(platform, "POST", `${BASE}/links`, link, 404, "That person can't be chosen here");
    await ws.api.patch(`/admin/users/${mia.membershipId}`, { is_active: true });
    expect((await makeLink(platform, ws.tenantId, miaId)).url).toContain("/support-sign-in#token=");

    // Nobody else, not even the org's own admin.
    // Turning her off signed her out: she signs in again.
    for (const api of [ws.api, await apiAs({ email: mia.email }), await apiAs("tenantAdmin")]) {
      await api.refused("GET", `${BASE}/orgs`, 403);
      await api.refused("GET", `${BASE}/orgs/${ws.tenantId}/people`, 403);
      await api.refused("GET", `${BASE}/grants`, 403);
      await api.refused("POST", `${BASE}/links`, 403, link);
    }
  });
});

test.describe("support sessions", () => {
  test("[SUPPORTMODE-002] the link asks first, signs in once as the person with a banner, and shows among their signed-in devices", async ({ page, pageAs, standins, apiAs, request }) => {
    const { ws, mia, platform, by, idOf } = await setUp(standins, apiAs);
    const link = await makeLink(platform, ws.tenantId, idOf(mia.email));

    // Opening the link asks before anything happens.
    await page.setExtraHTTPHeaders({ "x-forwarded-for": freshIp() });
    await page.goto(link.url);
    await expect(page.getByRole("heading", { name: "Sign in for support" })).toBeVisible();
    await expect(page.getByText(`Sign in as ${mia.name} (${mia.email}) in ${ws.name}, and open the workspace.`)).toBeVisible();
    await expect(page.getByText(`Link made by ${by}.`)).toBeVisible();
    // The token is taken out of the address bar.
    expect(page.url()).not.toContain("token=");
    expect((await grantOf(platform, link.id)).status).toBe("waiting");
    await page.getByRole("button", { name: `Continue as ${mia.name}` }).click();
    const banner = page.getByRole("status", { name: "Support session" });
    await expect(banner).toBeVisible({ timeout: 20_000 });
    await expect(banner).toContainText(`Signed in as ${mia.email} by ${by}`);
    await expect(banner).toContainText("ends at");
    await settle(page);
    expect(new URL(page.url()).pathname).not.toContain("support-sign-in");
    // It stays on screen on every page.
    await page.goto(at(`/t/${ws.slug}/chat`));
    await expectRendered(page);
    await expect(banner).toBeVisible();

    const grant = await grantOf(platform, link.id);
    expect(grant).toMatchObject({ status: "active", user_email: mia.email, org_slug: ws.slug, target: "user", by });
    const minutes = (Date.parse(grant.session_ends_at!) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(50);
    expect(minutes).toBeLessThanOrEqual(60);

    // Once only.
    expect(await check(request, tokenOf(link))).toEqual({ valid: false });
    const again = await redeem(request, tokenOf(link));
    expect(again.status).toBe(410);
    expect(again.body.detail).toBe("This support link has expired or was already used");
    const second = await (await pageAs({ email: mia.email })).context().newPage();
    await second.setExtraHTTPHeaders({ "x-forwarded-for": freshIp() });
    await second.goto(link.url);
    await expect(second.getByText("This support link has expired or was already used.")).toBeVisible();

    // The person sees the session among their devices, and who started it.
    const devices = await mia.api.get<Device[]>("/auth/sessions");
    expect(devices.filter((d) => d.method === "support")).toEqual([expect.objectContaining({ current: false, support_by: by })]);
    const theirs = await pageAs({ email: mia.email });
    const dialog = await openSecurity(theirs, ws.slug);
    const row = dialog.locator("li").filter({ hasText: `Signed in as you by ${by} (platform support)` });
    await expect(row).toHaveCount(1);
    await expect(row.getByText("support", { exact: true })).toBeVisible();
    await expect(theirs.getByRole("status", { name: "Support session" })).toHaveCount(0);

    // Through the API: the session says it is a support session, and where it lands.
    const builderLink = await makeLink(platform, ws.tenantId, idOf(ws.person.email), "admin");
    const used = await redeem(request, tokenOf(builderLink));
    expect(used.status).toBe(200);
    expect(used.body).toMatchObject({ go: "/admin", user: { email: ws.person.email }, support: { by, target: "admin" } });
    expect((await used.api!.get<{ id: string }[]>("/admin/agents")).length).toBeGreaterThanOrEqual(0);
  });

  test("[SUPPORTMODE-003] the platform admin, the person, or the support window itself ends the session", async ({ page, pageAs, standins, apiAs, request }) => {
    const { ws, mia, bo, platform, idOf } = await setUp(standins, apiAs);

    // The platform admin ends it from the Support Mode page.
    const first = await makeLink(platform, ws.tenantId, idOf(mia.email));
    const support = (await redeem(request, tokenOf(first))).api!;
    expect(await alive(support)).toBe(200);
    const admin = await pageAs({ email: ws.ownerEmail });
    await admin.goto(at("/admin/support-mode"));
    await expectRendered(admin);
    const row = admin.getByRole("list", { name: "Support sessions" }).getByRole("listitem").filter({ has: admin.getByText(mia.email, { exact: true }) });
    await expect(row).toContainText("signed in");
    await expect(row).toContainText("until");
    await row.getByRole("button", { name: `End support for ${mia.email}` }).click();
    await expect(row).toContainText("ended");
    expect(await alive(support)).toBe(401);
    // Ending again changes nothing.
    expect((await platform.post<Grant>(`${BASE}/grants/${first.id}/end`, undefined, 200)).status).toBe("ended");
    await platform.refused("POST", `${BASE}/grants/${NOWHERE}/end`, 404);

    // The person signs it out from their devices.
    const secondLink = await makeLink(platform, ws.tenantId, idOf(mia.email));
    const second = (await redeem(request, tokenOf(secondLink))).api!;
    const dialog = await openSecurity(await pageAs({ email: mia.email }), ws.slug);
    const device = dialog.locator("li").filter({ hasText: "(platform support)" });
    await device.getByRole("button", { name: "Sign out" }).click();
    await expect(device).toHaveCount(0);
    expect(await alive(second)).toBe(401);
    expect((await grantOf(platform, secondLink.id)).status).toBe("ended");

    // The support window ends itself from the banner.
    const third = await makeLink(platform, ws.tenantId, idOf(bo.email));
    await page.setExtraHTTPHeaders({ "x-forwarded-for": freshIp() });
    await page.goto(third.url);
    await page.getByRole("button", { name: `Continue as ${bo.name}` }).click();
    const banner = page.getByRole("status", { name: "Support session" });
    await expect(banner).toBeVisible({ timeout: 20_000 });
    await banner.getByRole("button", { name: "End support session" }).click();
    await expect.poll(async () => (await grantOf(platform, third.id)).status, { timeout: 20_000 }).toBe("ended");
    await expect(page.getByRole("status", { name: "Support session" })).toHaveCount(0);
    // A support session may also end itself through the API.
    const fourth = await makeLink(platform, ws.tenantId, idOf(bo.email));
    const own = (await redeem(request, tokenOf(fourth))).api!;
    const mine = (await own.get<Device[]>("/auth/sessions")).find((d) => d.current)!;
    expect((await own.raw("DELETE", `/auth/sessions/${mine.id}`, { headers: AUTH })).status()).toBe(204);
    expect(await alive(own)).toBe(401);
  });

  test("[SUPPORTMODE-004] a support session can't make keys, connect accounts, add devices, or touch anyone's password, vault or other devices", async ({ standins, apiAs, request }) => {
    const { ws, mia, platform, idOf } = await setUp(standins, apiAs);
    const support = (await redeem(request, tokenOf(await makeLink(platform, ws.tenantId, idOf(ws.person.email), "admin")))).api!;
    const theirs = await ws.api.get<Device[]>("/auth/sessions");
    const otherDevice = theirs.find((d) => d.method !== "support")!;

    // It reads what the person reads.
    expect((await support.raw("GET", "/admin/api-keys")).status()).toBe(200);
    expect((await support.raw("GET", "/api/me/vault")).status()).toBe(200);
    // And does ordinary work in the organization.
    const agent = await support.post<{ id: string }>("/admin/agents", { slug: unique("sup"), name: `Made in support ${unique("s").slice(-5)}`, instructions: "You help." }, 201);
    expect(agent.id).toBeTruthy();

    // Nothing that outlives the session.
    await expectRefused(support, "POST", "/admin/api-keys", { name: "Kept", role: "end_user" });
    await expectRefused(support, "POST", "/admin/service-accounts", { name: "Bot" });
    await expectRefused(support, "POST", "/api/me/integrations/gmail/connect");
    await expectRefused(support, "POST", "/api/me/notifications/push/subscriptions", { endpoint: "https://push.e2e.example/x" });
    // Nothing about anyone's sign-in or secrets.
    await expectRefused(support, "POST", "/admin/users/me/password", { current_password: "x", password: "Another-pass-2026", password_confirm: "Another-pass-2026" });
    await expectRefused(support, "PUT", "/api/me/vault/github_token", { value: "ghp_e2e" });
    await expectRefused(support, "DELETE", "/api/me/vault/github_token");
    await expectRefused(support, "POST", `/admin/users/${mia.membershipId}/password`, { password: "Another-pass-2026" });
    await expectRefused(support, "POST", `/admin/users/${mia.membershipId}/sign-in-link`);
    await expectRefused(support, "POST", `/admin/users/${mia.membershipId}/invite`);
    await expectRefused(support, "POST", `/admin/users/${mia.membershipId}/password-reset`);
    await expectRefused(support, "POST", "/auth/sessions/revoke-others");
    await expectRefused(support, "DELETE", `/auth/sessions/${otherDevice.id}`);
    // The person's own devices are untouched.
    expect((await ws.api.get<Device[]>("/auth/sessions")).map((d) => d.id)).toContain(otherDevice.id);
    expect(await alive(ws.api)).toBe(200);
  });

  test("[SUPPORTMODE-005] never as a platform admin; a person who changed since the link can't be signed in as; every step is audited", async ({ standins, apiAs, request }) => {
    const { ws, mia, bo, platform, by, idOf, people } = await setUp(standins, apiAs);
    // Platform admins are never offered, not even the org's own maker or the seeded one.
    expect(people.map((p) => p.email).sort()).toEqual([bo.email, mia.email, ws.person.email].sort());
    const seeded = await apiAs("platformAdmin");
    const acme = (await platform.get<{ id: string; slug: string }[]>(`${BASE}/orgs`)).find((org) => org.slug === "acme")!;
    expect((await platform.get<Person[]>(`${BASE}/orgs/${acme.id}/people`)).map((p) => p.email)).not.toContain("platform@atlas.example.com");
    const ownerId = (await seeded.get<Person[]>(`${BASE}/orgs/${ws.tenantId}/people`)).find((p) => p.email === ws.ownerEmail);
    expect(ownerId).toBeUndefined();

    // Who they are is checked again when the link is used.
    const demoted = await makeLink(platform, ws.tenantId, idOf(bo.email), "admin");
    await ws.api.patch(`/admin/users/${bo.membershipId}`, { role: "end_user" });
    const refused = await redeem(request, tokenOf(demoted));
    expect(refused.status).toBe(410);
    expect(refused.body.detail).toBe("This person can no longer be signed in as");
    // The link is spent all the same.
    expect(await check(request, tokenOf(demoted))).toEqual({ valid: false });
    const turnedOff = await makeLink(platform, ws.tenantId, idOf(mia.email));
    await ws.api.patch(`/admin/users/${mia.membershipId}`, { is_active: false });
    expect(await check(request, tokenOf(turnedOff))).toEqual({ valid: false });
    expect((await redeem(request, tokenOf(turnedOff))).status).toBe(410);
    await ws.api.patch(`/admin/users/${mia.membershipId}`, { is_active: true });

    // The trail: the link, the sign-in, the end, a cancelled link.
    const used = await makeLink(platform, ws.tenantId, idOf(mia.email), "user", "Ticket 4242: chat is empty");
    const session = (await redeem(request, tokenOf(used))).api!;
    expect(await alive(session)).toBe(200);
    await platform.post(`${BASE}/grants/${used.id}/end`, undefined, 200);
    const unused = await makeLink(platform, ws.tenantId, idOf(mia.email));
    await platform.post(`${BASE}/grants/${unused.id}/end`, undefined, 200);
    expect((await grantOf(platform, unused.id)).status).toBe("cancelled");
    expect((await redeem(request, tokenOf(unused))).status).toBe(410);

    const audit = await platform.get<AuditEvent[]>("/admin/platform/audit?limit=200");
    const about = (grant: string) => audit.filter((event) => event.details.grant === grant).map((event) => event.action).sort();
    expect(about(used.id)).toEqual(["support.ended", "support.link", "support.sign_in"]);
    expect(about(unused.id)).toEqual(["support.cancelled", "support.link"]);
    expect(about(demoted.id)).toEqual(["support.link"]);
    const linkEvent = audit.find((event) => event.details.grant === used.id && event.action === "support.link")!;
    expect(linkEvent).toMatchObject({ tenant_id: ws.tenantId, details: { email: mia.email, target: "user", reason: "Ticket 4242: chat is empty" } });
    const signIn = audit.find((event) => event.details.grant === used.id && event.action === "support.sign_in")!;
    expect(signIn.details).toMatchObject({ email: mia.email });
    expect((await grantOf(platform, used.id)).by).toBe(by);
  });
});

