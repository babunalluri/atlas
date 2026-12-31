/**
 * Integrations: apps people connect to their own Gmail, Outlook or LinkedIn account,
 * the agent tools that act with that connection, and the admin page's other tabs.
 * The providers are the API's stand-ins (app/e2e/apps.py); every test has a workspace
 * of its own, because which apps are on is a workspace-wide setting.
 */
import type { APIRequestContext, Page } from "@playwright/test";

import type { Api, Standins } from "../../support/api";
import { consentParams, standInApps, START, type AppAccount } from "../../support/apps";
import { addPerson, publishedAgent, publishedFlow, publishedTeam, runFlow, unique, workspaceOfOne } from "../../support/build";
import { API_URL, WEB_URL } from "../../support/env";
import { at, expect, expectRendered, test } from "../../support/fixtures";

type Instance = { id: string; name: string; scopes: string[]; client_id: string; has_secret: boolean; connections: number };
type AdminItem = {
  key: string;
  name: string;
  provider: string;
  category: string;
  enabled: boolean;
  shared_app: boolean;
  connections: number;
  required_scopes: string[];
  default_scopes: string[];
  tools: { name: string; approval: boolean }[];
  instances: Instance[];
};
type AdminState = { items: AdminItem[]; categories: string[]; redirect_origins: string[]; callback_url: string; app_origin: string };
type Connection = {
  id: string;
  integration_key: string;
  instance_id: string;
  instance_name: string;
  account_label: string;
  scopes: string[];
  status: string;
  last_used_at: string | null;
  user_id?: string | null;
  user_name?: string | null;
  user_email?: string | null;
};
type MyItem = { key: string; name: string; options: { instance_id: string; name: string; scopes: string[]; ready: boolean }[]; connections: Connection[]; tools: { name: string }[] };
type Tool = { id: string; slug: string; name: string; kind: string; category: string; active: boolean; config: Record<string, unknown> };

const ADMIN = "/admin/integrations";
const ME = "/api/me/integrations";
const GMAIL = "https://www.googleapis.com/auth/gmail";
const CALLBACK = `${API_URL}/api/integrations/callback`;

type Workspace = Awaited<ReturnType<typeof workspaceOfOne>>;

/** A workspace of its own, with these apps on. */
async function workspace(standins: Standins, apiAs: (who: { email: string }) => Promise<Api>, ...keys: string[]): Promise<Workspace> {
  const ws = await workspaceOfOne(standins, apiAs);
  for (const key of keys) await ws.api.put(`${ADMIN}/${key}`, { enabled: true });
  return ws;
}

function item(state: AdminState, key: string): AdminItem {
  return state.items.find((entry) => entry.key === key)!;
}

async function mine(api: Api, key: string): Promise<MyItem | undefined> {
  return (await api.get<{ items: MyItem[] }>(ME)).items.find((entry) => entry.key === key);
}

function account(tag: string, name = "Pat"): AppAccount {
  return { email: `${name.toLowerCase()}.${tag}@mail.e2e.example`, name: `${name} ${tag}` };
}

/**
 * The whole connect flow through the API, as one browser (`request` keeps the flow's
 * cookie between the calls). Answers the consent URL and where the callback sent the
 * browser.
 */
async function connectByApi(
  api: Api,
  key: string,
  who: AppAccount | null,
  body: { instance_id?: string; return_to?: string } = {},
  consent: { deny?: boolean; grantScopes?: string[]; request?: APIRequestContext } = {},
): Promise<{ consent: string; landing: string }> {
  const { url } = await api.post<{ url: string }>(`${ME}/${key}/connect`, body, 200);
  expect(url.startsWith(`${START}?flow=`)).toBe(true);
  const browser = consent.request ?? api.request;
  const start = await browser.fetch(url, { maxRedirects: 0, failOnStatusCode: false });
  expect(start.status()).toBe(302);
  expect(start.headers()["cache-control"]).toBe("no-store");
  const consentUrl = start.headers()["location"];
  if (consentUrl.startsWith(WEB_URL)) return { consent: "", landing: consentUrl };
  const answer = await api.request.post(`${API_URL}/e2e/apps/authorize`, {
    data: { authorize_url: consentUrl, account: who, deny: Boolean(consent.deny), grant_scopes: consent.grantScopes ?? null },
  });
  expect(answer.status(), await answer.text()).toBe(200);
  const { redirect } = (await answer.json()) as { redirect: string };
  const back = await browser.fetch(redirect, { maxRedirects: 0, failOnStatusCode: false });
  expect(back.status()).toBe(302);
  return { consent: consentUrl, landing: back.headers()["location"] };
}

function result(landing: string): Record<string, string> {
  const params = new URL(landing).searchParams;
  return Object.fromEntries(["integration", "integration_status", "integration_error"].filter((k) => params.has(k)).map((k) => [k, params.get(k)!]));
}

async function settingsPage(page: Page, slug: string) {
  await page.goto(at(`/t/${slug}/settings`));
  await expectRendered(page);
  const section = page.locator("section#integrations");
  await expect(section.getByRole("heading", { name: "Connected apps" })).toBeVisible();
  return section;
}

/** Click Connect and wait until the provider has sent the browser back. */
async function clickConnect(page: Page, card: ReturnType<Page["locator"]>) {
  const back = page.waitForURL((url) => url.searchParams.has("integration_status"), { waitUntil: "commit" });
  await card.getByRole("button", { name: "Connect", exact: true }).click();
  await back;
  await expectRendered(page);
}

function appCard(section: ReturnType<Page["locator"]>, name: string) {
  return section.getByRole("listitem").filter({ has: section.page().getByText(name, { exact: true }) }).first();
}

test.describe("admin", () => {
  test("[INTEGRATIONS-001] turn connected apps on and off, and set where a connect may return to", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspace(standins, apiAs);
    const admin = ws.api;
    const start = await admin.get<AdminState>(ADMIN);
    expect(start.items.map((entry) => [entry.key, entry.provider, entry.category, entry.enabled, entry.shared_app, entry.connections])).toEqual([
      ["gmail", "google", "communication", false, true, 0],
      ["outlook", "microsoft", "productivity", false, true, 0],
      ["linkedin", "linkedin", "communication", false, false, 0],
    ]);
    expect(start.categories).toEqual(["communication", "productivity"]);
    expect(start.callback_url).toBe(CALLBACK);
    expect(start.app_origin).toBe(WEB_URL);
    expect(start.redirect_origins).toEqual([]);
    expect(item(start, "gmail").required_scopes).toEqual(["openid", "email"]);
    expect(item(start, "gmail").tools.map((tool) => [tool.name, tool.approval])).toEqual([
      ["gmail_search", false],
      ["gmail_read", false],
      ["gmail_send", true],
    ]);
    // Nothing on: people see no apps.
    expect((await admin.get<{ items: MyItem[] }>(ME)).items).toEqual([]);

    // On: its tools become a tool agents can use; off takes it away, and on brings it back.
    const on = await admin.put<AdminState>(`${ADMIN}/gmail`, { enabled: true });
    expect(item(on, "gmail").enabled).toBe(true);
    const tool = (await admin.get<Tool[]>("/admin/tools")).find((entry) => entry.slug === "integration-gmail")!;
    expect(tool).toMatchObject({ name: "Gmail", kind: "integration", category: "Integrations", active: true, config: { integration: "gmail" } });
    expect((await mine(admin, "gmail"))?.options).toEqual([{ instance_id: "", name: "Default", scopes: ["openid", "email", `${GMAIL}.readonly`, `${GMAIL}.send`], ready: true }]);
    await admin.put(`${ADMIN}/gmail`, { enabled: false });
    expect((await admin.get<Tool>(`/admin/tools/${tool.id}`)).active).toBe(false);
    expect(await mine(admin, "gmail")).toBeUndefined();
    await admin.put(`${ADMIN}/gmail`, { enabled: true });
    expect((await admin.get<Tool[]>("/admin/tools")).filter((entry) => entry.slug === "integration-gmail").map((entry) => entry.active)).toEqual([true]);
    await admin.refused("PUT", `${ADMIN}/dropbox`, 404, { enabled: true });
    // A tool of another kind already using the slug stops it, and says why.
    await admin.post("/admin/tools", { name: "Not Outlook", slug: "integration-outlook", kind: "http", config: { base_url: "https://api.e2e.example", method: "GET", path: "/api/echo", request_schema: { type: "object", properties: {} } } }, 201);
    const clash = await admin.raw("PUT", `${ADMIN}/outlook`, { data: { enabled: true } });
    expect(clash.status()).toBe(409);
    expect((await clash.json()).detail).toBe("A tool with the slug integration-outlook already exists; rename it to turn Outlook on");

    // Where a connect flow may send people back to: origins only, https but for localhost.
    const saved = await admin.put<AdminState>(`${ADMIN}/settings/redirect-origins`, { origins: ["https://Portal.E2E.example", "https://portal.e2e.example", "http://localhost:4000"] });
    expect(saved.redirect_origins).toEqual(["https://portal.e2e.example", "http://localhost:4000"]);
    for (const [origin, problem] of [
      ["https://portal.e2e.example/path", "https://portal.e2e.example/path is not an origin: give scheme and host only, like https://app.example.com"],
      ["http://portal.e2e.example", "http://portal.e2e.example must use https (only localhost may use http)"],
      ["portal", "portal is not an origin: give scheme and host only, like https://app.example.com"],
    ]) {
      const refused = await admin.raw("PUT", `${ADMIN}/settings/redirect-origins`, { data: { origins: [origin] } });
      expect(refused.status(), origin).toBe(422);
      expect((await refused.json()).detail, origin).toBe(problem);
    }
    const many = Array.from({ length: 21 }, (_, i) => `https://site${i}.e2e.example`);
    await admin.refused("PUT", `${ADMIN}/settings/redirect-origins`, 422, { origins: many });

    // Only admins.
    const member = await addPerson(admin, apiAs);
    await member.api.refused("GET", ADMIN, 403);
    await member.api.refused("PUT", `${ADMIN}/gmail`, 403, { enabled: false });
    await member.api.refused("PUT", `${ADMIN}/settings/redirect-origins`, 403, { origins: [] });
    const builder = await addPerson(admin, apiAs, "builder", "Bo");
    await builder.api.refused("GET", ADMIN, 403);

    // The page.
    const page = await pageAs(ws.person);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto(at("/admin/integrations"));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "Integrations", level: 1 })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Connected apps" })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("1 of 3 apps on.", { exact: false })).toBeVisible();
    await expect(page.getByText("No shared LinkedIn app on this Atlas.", { exact: false })).toBeVisible();
    await page.getByLabel("Search integrations").fill("mail");
    await expect(page.getByRole("heading", { level: 3 })).toHaveText(["Gmail", "Outlook"]);
    await page.getByLabel("Category").selectOption({ label: "Productivity" });
    await expect(page.getByRole("heading", { level: 3 })).toHaveText(["Outlook"]);
    await page.getByLabel("Search integrations").fill("fax");
    await expect(page.getByText("No integrations match.")).toBeVisible();
    await page.getByLabel("Search integrations").fill("");
    await page.getByLabel("Category").selectOption({ label: "All categories" });
    await page.getByRole("switch", { name: "LinkedIn on" }).click();
    await expect(page.getByRole("status")).toHaveText("LinkedIn is on. People can connect it in Settings → Integrations, and its tools can be added to agents.");
    await expect(page.getByText("2 of 3 apps on.", { exact: false })).toBeVisible();
    await page.getByRole("switch", { name: "Gmail on" }).click();
    await expect(page.getByRole("status")).toHaveText("Gmail is off. Its tools are taken away from agents; existing connections are kept.");
    expect(item(await admin.get<AdminState>(ADMIN), "gmail").enabled).toBe(false);
    // Turning Outlook on can't work while the other tool has its slug.
    await page.getByRole("switch", { name: "Outlook on" }).click();
    await expect(page.getByText("A tool with the slug integration-outlook already exists; rename it to turn Outlook on")).toBeVisible();

    // Connect settings: the redirect URI to register, and the origins.
    await page.getByRole("button", { name: "Connect settings" }).click();
    const dialog = page.getByRole("dialog", { name: "Connect settings" });
    await expect(dialog.locator("code")).toHaveText(CALLBACK);
    await dialog.getByRole("button", { name: "Copy" }).click();
    await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(CALLBACK);
    await expect(dialog.getByLabel(/Allowed redirect origins/)).toHaveValue("https://portal.e2e.example\nhttp://localhost:4000");
    await dialog.getByLabel(/Allowed redirect origins/).fill("https://wing.e2e.example/app");
    await expect(dialog.getByText("https://wing.e2e.example/app is not an origin", { exact: false })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
    await dialog.getByLabel(/Allowed redirect origins/).fill("https://wing.e2e.example\nhttps://WING.e2e.example");
    await expect(dialog.getByText("1/20")).toBeVisible();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("status")).toHaveText("Connect settings saved.");
    expect((await admin.get<AdminState>(ADMIN)).redirect_origins).toEqual(["https://wing.e2e.example"]);
    // Refresh shows what changed elsewhere.
    await admin.put(`${ADMIN}/gmail`, { enabled: true });
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByRole("switch", { name: "Gmail on" })).toBeChecked();
  });

  test("[INTEGRATIONS-002] scoped connections: their own permissions or OAuth app; edit and delete", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspace(standins, apiAs, "gmail", "linkedin");
    const admin = ws.api;
    const made = await admin.post<AdminState>(`${ADMIN}/gmail/instances`, { name: "  Read   only inbox ", scopes: [`${GMAIL}.readonly`] }, 201);
    const readOnly = item(made, "gmail").instances[0];
    expect(readOnly).toMatchObject({ name: "Read only inbox", scopes: ["openid", "email", `${GMAIL}.readonly`], client_id: "", has_secret: false, connections: 0 });
    for (const [body, problem] of [
      [{ name: "Bad", scopes: ["https://mail.google.com/"] }, "Gmail doesn't offer: https://mail.google.com/"],
      [{ name: "Read only inbox", scopes: [] }, "Gmail already has a connection named Read only inbox"],
      [{ name: "   ", scopes: [] }, "Give the connection a name"],
      [{ name: "Own app", scopes: [], client_id: "own-client" }, "A client id needs its client secret"],
    ] as const) {
      const refused = await admin.raw("POST", `${ADMIN}/gmail/instances`, { data: body });
      expect(refused.status(), JSON.stringify(body)).toBe(422);
      expect((await refused.json()).detail).toBe(problem);
    }
    // No scopes picked: the defaults. An own app keeps its secret sealed, never shown.
    const own = await admin.post<AdminState>(`${ADMIN}/gmail/instances`, { name: "Own app", scopes: [], client_id: "own-google-client", client_secret: "own-google-secret" }, 201);
    const ownApp = item(own, "gmail").instances.find((entry) => entry.name === "Own app")!;
    expect(ownApp).toMatchObject({ scopes: ["openid", "email", `${GMAIL}.readonly`, `${GMAIL}.send`], client_id: "own-google-client", has_secret: true });
    expect(JSON.stringify(own)).not.toContain("own-google-secret");
    // Editing: a blank secret keeps the saved one; a new client id needs its own.
    const renamed = await admin.patch<AdminState>(`${ADMIN}/instances/${ownApp.id}`, { name: "Own app v2", scopes: [`${GMAIL}.modify`], client_id: "own-google-client" });
    expect(item(renamed, "gmail").instances.find((entry) => entry.id === ownApp.id)).toMatchObject({ name: "Own app v2", scopes: ["openid", "email", `${GMAIL}.modify`], has_secret: true });
    const moved = await admin.raw("PATCH", `${ADMIN}/instances/${ownApp.id}`, { data: { name: "Own app v2", scopes: [], client_id: "another-client" } });
    expect(moved.status()).toBe(422);
    expect((await moved.json()).detail).toBe("A client id needs its client secret");
    const shared = await admin.patch<AdminState>(`${ADMIN}/instances/${ownApp.id}`, { name: "Own app v2", scopes: [], client_id: "" });
    expect(item(shared, "gmail").instances.find((entry) => entry.id === ownApp.id)).toMatchObject({ client_id: "", has_secret: false });
    await admin.refused("PATCH", `${ADMIN}/instances/${crypto.randomUUID()}`, 404, { name: "x", scopes: [] });
    await admin.refused("POST", `${ADMIN}/nope/instances`, 404, { name: "x", scopes: [] });
    // At most ten per app.
    for (let i = item(shared, "gmail").instances.length; i < 10; i += 1) {
      await admin.post(`${ADMIN}/gmail/instances`, { name: `Extra ${i}`, scopes: [] }, 201);
    }
    const eleventh = await admin.raw("POST", `${ADMIN}/gmail/instances`, { data: { name: "Eleventh", scopes: [] } });
    expect((await eleventh.json()).detail).toBe("At most 10 scoped connections per integration");
    // People pick one when they connect: ready when it has an app to use.
    const options = (await mine(admin, "gmail"))!.options;
    expect(options[0]).toMatchObject({ instance_id: "", name: "Default", ready: true });
    expect(options.find((option) => option.instance_id === readOnly.id)).toMatchObject({ name: "Read only inbox", ready: true });
    // LinkedIn has no shared app here: only a scoped connection with its own app can be used.
    expect((await mine(admin, "linkedin"))!.options).toEqual([{ instance_id: "", name: "Default", scopes: ["openid", "profile", "email", "w_member_social"], ready: false }]);
    const notReady = await admin.raw("POST", `${ME}/linkedin/connect`, { data: {} });
    expect(notReady.status()).toBe(409);
    expect((await notReady.json()).detail).toBe("LinkedIn isn't set up on this Atlas: ask the platform team for its OAuth app, or give a scoped connection your own client id and secret");
    await admin.post(`${ADMIN}/linkedin/instances`, { name: "Company pages", scopes: ["w_member_social", "w_organization_social"], client_id: "own-linkedin-client", client_secret: "own-linkedin-secret" }, 201);
    expect((await mine(admin, "linkedin"))!.options.map((option) => [option.name, option.ready])).toEqual([["Default", false], ["Company pages", true]]);
    // Another workspace's admin can't touch them.
    const other = await apiAs("otherOrgAdmin");
    await other.refused("PATCH", `${ADMIN}/instances/${readOnly.id}`, 404, { name: "mine now", scopes: [] });
    await other.refused("DELETE", `${ADMIN}/instances/${readOnly.id}`, 404);
    // Deleting one disconnects whoever connected through it.
    await connectByApi(admin, "gmail", account(unique("d").slice(-6)), { instance_id: readOnly.id });
    const deleted = await admin.delete<AdminState & { disconnected: number }>(`${ADMIN}/instances/${readOnly.id}`, 200);
    expect(deleted.disconnected).toBe(1);
    expect((await mine(admin, "gmail"))!.connections).toEqual([]);
    await admin.refused("DELETE", `${ADMIN}/instances/${readOnly.id}`, 404);

    // The page: add one from a preset, edit it, delete it.
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/integrations"));
    await expectRendered(page);
    const card = page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Gmail", level: 3 }) });
    await expect(card).toContainText("0 connected · 9 scoped");
    await card.getByRole("button", { name: "Scoped connections" }).click();
    const dialog = page.getByRole("dialog", { name: "Gmail · scoped connections" });
    await dialog.getByRole("button", { name: "Add scoped connection" }).click();
    await expect(dialog.getByLabel("Client secret")).toBeDisabled();
    await expect(dialog.getByLabel("Client secret")).toHaveAttribute("placeholder", "Not needed");
    await dialog.getByLabel("Name").fill("Sender");
    await dialog.getByLabel("Permissions").selectOption("Read and send");
    await expect(dialog.getByRole("checkbox", { name: "Read email" })).toBeChecked();
    await expect(dialog.getByRole("checkbox", { name: "Send email" })).toBeChecked();
    await expect(dialog.getByRole("checkbox", { name: "Read, label and archive email" })).not.toBeChecked();
    await dialog.getByLabel("Client id").fill("ui-client");
    await expect(dialog.getByLabel("Client secret")).toHaveAttribute("placeholder", "Required");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByText("A client id needs its client secret")).toBeVisible();
    await dialog.getByLabel("Client secret").fill("ui-secret");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status")).toHaveText("Saved Sender.");
    // That made ten: no more can be added.
    await expect(dialog.getByRole("button", { name: "Add scoped connection" })).toBeDisabled();
    const row = dialog.getByRole("listitem").filter({ hasText: "Sender" });
    await expect(row).toContainText("Read email, Send email");
    await expect(row).toContainText("Own app ui-client · 0 connected");
    await row.getByRole("button", { name: "Edit Sender" }).click();
    await expect(dialog.getByLabel("Client secret")).toHaveAttribute("placeholder", "Saved; type to replace");
    await dialog.getByRole("checkbox", { name: "Send email" }).uncheck();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status")).toHaveText("Saved Sender.");
    await expect(row).toContainText("Read email");
    await expect(row).not.toContainText("Send email");
    page.once("dialog", (d) => void d.dismiss());
    await row.getByRole("button", { name: "Delete Sender" }).click();
    await expect(row).toBeVisible();
    page.once("dialog", (d) => {
      expect(d.message()).toBe("Delete Extra 9?");
      void d.accept();
    });
    await dialog.getByRole("button", { name: "Delete Extra 9" }).click();
    await expect(page.getByRole("status")).toHaveText("Deleted Extra 9.");
    await expect(dialog.getByRole("button", { name: "Add scoped connection" })).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });
});

test.describe("connecting", () => {
  test("[INTEGRATIONS-003] a person connects Gmail, Outlook and LinkedIn with the provider's consent", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspace(standins, apiAs, "gmail", "outlook", "linkedin");
    const admin = ws.api;
    const tag = unique("c").slice(-6);
    const linkedinApp = item(
      await admin.post<AdminState>(`${ADMIN}/linkedin/instances`, { name: "Posting", scopes: ["w_member_social"], client_id: "own-linkedin-client", client_secret: "own-linkedin-secret" }, 201),
      "linkedin",
    ).instances[0];
    const person = await addPerson(admin, apiAs);

    // Gmail in the page: the shared app, offline access, PKCE; back with what happened.
    const page = await pageAs({ email: person.email });
    const seen: string[] = [];
    const gmailAccount = account(tag);
    await standInApps(page.context(), gmailAccount, { seen });
    let section = await settingsPage(page, ws.slug);
    const gmail = appCard(section, "Gmail");
    await expect(gmail).toContainText("Search, read and send email from a Google account.");
    await expect(gmail).toContainText("Agents can use: gmail_search, gmail_read, gmail_send");
    await clickConnect(page, gmail);
    expect(new URL(page.url()).pathname).toBe(at(`/t/${ws.slug}/settings`));
    section = page.locator("section#integrations");
    await expect(section.getByRole("status")).toHaveText("Connected. Agents you run can now use it.");
    // The address bar is tidied once read.
    await expect.poll(() => new URL(page.url()).search).toBe("");
    const gmailRow = appCard(section, "Gmail").getByRole("listitem").filter({ hasText: gmailAccount.email });
    await expect(gmailRow).toContainText("Default · Not used yet");
    await expect(gmailRow).toContainText("Connected");
    const asked = consentParams(seen[0]);
    expect(seen[0].startsWith("https://accounts.google.com/o/oauth2/v2/auth?")).toBe(true);
    expect(asked).toMatchObject({
      response_type: "code",
      client_id: "e2e-google-client",
      redirect_uri: CALLBACK,
      scope: `openid email ${GMAIL}.readonly ${GMAIL}.send`,
      access_type: "offline",
      prompt: "consent",
      code_challenge_method: "S256",
    });
    expect(asked.state.length).toBeGreaterThan(20);
    expect(asked.code_challenge.length).toBeGreaterThan(20);
    const [connected] = (await mine(person.api, "gmail"))!.connections;
    expect(connected).toMatchObject({ integration_key: "gmail", instance_id: "", instance_name: "Default", account_label: gmailAccount.email, scopes: ["openid", "email", `${GMAIL}.readonly`, `${GMAIL}.send`], status: "active", last_used_at: null });
    // The token exchange sent the verifier and secret, and the outbox kept neither.
    const exchanged = (await standins.outbox("apps")).filter((e) => e.host === "oauth2.googleapis.com" && e.note === "token authorization_code");
    expect(exchanged.length).toBeGreaterThan(0);
    expect(exchanged.at(-1)!.body).toMatchObject({ client_id: "e2e-google-client", client_secret: "<secret>", code: "<secret>", code_verifier: "<secret>", redirect_uri: CALLBACK });

    // Connecting the same account again keeps one connection.
    await clickConnect(page, appCard(section, "Gmail"));
    await expect(section.getByRole("status")).toHaveText("Connected. Agents you run can now use it.");
    expect((await mine(person.api, "gmail"))!.connections.map((c) => c.id)).toEqual([connected.id]);

    // Outlook: Microsoft's endpoints, its tenant, and its account label.
    const outlookAccount = account(tag, "Lee");
    seen.length = 0;
    await standInApps(page.context(), outlookAccount, { seen });
    await clickConnect(page, appCard(section, "Outlook"));
    await expect(section.getByRole("status")).toHaveText("Connected. Agents you run can now use it.");
    expect(seen[0].startsWith("https://login.microsoftonline.com/common/oauth2/v2.0/authorize?")).toBe(true);
    expect(consentParams(seen[0])).toMatchObject({ client_id: "e2e-microsoft-client", scope: "openid email offline_access User.Read Mail.Read Mail.Send Calendars.ReadWrite Files.Read", code_challenge_method: "S256" });
    await expect(appCard(section, "Outlook").getByRole("listitem").filter({ hasText: outlookAccount.email })).toContainText("Connected");

    // LinkedIn: only through the scoped connection with its own app; no PKCE there.
    const linkedin = appCard(section, "LinkedIn");
    const choose = linkedin.getByLabel("Connect LinkedIn with");
    await expect(choose).toHaveValue(linkedinApp.id);
    await expect(choose.locator("option", { hasText: "Default" })).toBeDisabled();
    const linkedinAccount = account(tag, "Kim");
    seen.length = 0;
    await standInApps(page.context(), linkedinAccount, { seen });
    await clickConnect(page, linkedin);
    await expect(section.getByRole("status")).toHaveText("Connected. Agents you run can now use it.");
    expect(seen[0].startsWith("https://www.linkedin.com/oauth/v2/authorization?")).toBe(true);
    const linkedinAsk = consentParams(seen[0]);
    expect(linkedinAsk).toMatchObject({ client_id: "own-linkedin-client", scope: "openid profile email w_member_social" });
    expect(linkedinAsk.code_challenge).toBeUndefined();
    await expect(appCard(section, "LinkedIn").getByRole("listitem").filter({ hasText: linkedinAccount.email })).toContainText("Posting · Not used yet");

    // Cancelling on the consent page.
    await standInApps(page.context(), outlookAccount, { deny: true });
    await clickConnect(page, appCard(section, "Outlook"));
    await expect(section.getByRole("status")).toHaveText("Connecting was cancelled.");

    // Unticking a permission: the connection has only what was granted.
    const narrow = await connectByApi(person.api, "gmail", gmailAccount, {}, { grantScopes: ["openid", "email", `${GMAIL}.readonly`] });
    expect(result(narrow.landing)).toEqual({ integration: "gmail", integration_status: "connected" });
    expect((await mine(person.api, "gmail"))!.connections[0].scopes).toEqual(["openid", "email", `${GMAIL}.readonly`]);
    // Without the email permission the provider won't say who it is.
    const anonymous = await connectByApi(person.api, "gmail", account(tag, "Nobody"), {}, { grantScopes: [`${GMAIL}.readonly`] });
    expect(result(anonymous.landing)).toEqual({ integration: "gmail", integration_status: "error", integration_error: "identity" });
    // A provider that is down.
    const down = account(tag, "Down");
    await standins.fixtures({ apps: { [down.email]: { down: true } } });
    expect(result((await connectByApi(person.api, "outlook", down)).landing)).toMatchObject({ integration_error: "unreachable" });
    // The default return is the person's settings; a return elsewhere must be an allowed origin.
    const home = await connectByApi(person.api, "gmail", gmailAccount);
    expect(home.landing.startsWith(`${WEB_URL}/t/${ws.slug}/settings?`)).toBe(true);
    const outside = await connectByApi(person.api, "gmail", gmailAccount, { return_to: "https://portal.e2e.example/after" });
    expect(outside.landing.startsWith(`${WEB_URL}/t/${ws.slug}/settings?`)).toBe(true);
    await admin.put(`${ADMIN}/settings/redirect-origins`, { origins: ["https://portal.e2e.example"] });
    const allowed = await connectByApi(person.api, "gmail", gmailAccount, { return_to: "https://portal.e2e.example/after?x=1" });
    expect(allowed.landing).toBe("https://portal.e2e.example/after?x=1&integration=gmail&integration_status=connected");
    // Turned off, or no longer a member, between starting and finishing.
    const { url } = await person.api.post<{ url: string }>(`${ME}/outlook/connect`, {}, 200);
    const started = await person.api.request.fetch(url, { maxRedirects: 0 });
    await admin.put(`${ADMIN}/outlook`, { enabled: false });
    const late = await person.api.request.post(`${API_URL}/e2e/apps/authorize`, { data: { authorize_url: started.headers()["location"], account: outlookAccount } });
    const back = await person.api.request.fetch(((await late.json()) as { redirect: string }).redirect, { maxRedirects: 0 });
    expect(result(back.headers()["location"])).toEqual({ integration: "outlook", integration_status: "error", integration_error: "disabled" });
    await admin.put(`${ADMIN}/outlook`, { enabled: true });
    const leaving = await person.api.post<{ url: string }>(`${ME}/outlook/connect`, {}, 200);
    const leavingStart = await person.api.request.fetch(leaving.url, { maxRedirects: 0 });
    await admin.patch(`/admin/users/${person.membershipId}`, { is_active: false });
    const gone = await person.api.request.post(`${API_URL}/e2e/apps/authorize`, { data: { authorize_url: leavingStart.headers()["location"], account: outlookAccount } });
    const goneBack = await person.api.request.fetch(((await gone.json()) as { redirect: string }).redirect, { maxRedirects: 0 });
    expect(result(goneBack.headers()["location"])).toMatchObject({ integration_error: "not_member" });
    await admin.patch(`/admin/users/${person.membershipId}`, { is_active: true });
    const back2 = await apiAs({ email: person.email });
    // An app that is off can't be started; an unknown one isn't there.
    await admin.put(`${ADMIN}/linkedin`, { enabled: false });
    const off = await back2.raw("POST", `${ME}/linkedin/connect`, { data: {} });
    expect(off.status()).toBe(409);
    expect((await off.json()).detail).toBe("LinkedIn is turned off in this workspace");
    await back2.refused("POST", `${ME}/dropbox/connect`, 404, {});
    await back2.refused("POST", `${ME}/gmail/connect`, 404, { instance_id: linkedinApp.id });
    await back2.refused("POST", `${ME}/gmail/connect`, 404, { instance_id: "not-an-id" });
    // In the page, the result messages for the other endings.
    const later = await pageAs({ email: person.email });
    for (const [reason, text] of [
      ["browser", "Connecting has to finish in the browser it started in. Try again here."],
      ["expired", "The connect link expired. Try again."],
      ["not_configured", "This app isn't set up on this Atlas yet. Ask an admin."],
      ["<b>odd</b>", "Connecting didn't work. Try again."],
    ]) {
      await later.goto(at(`/t/${ws.slug}/settings?integration=gmail&integration_status=error&integration_error=${encodeURIComponent(reason)}`));
      await expectRendered(later);
      await expect(later.locator("section#integrations").getByRole("status")).toHaveText(text);
    }
  });

  test("[INTEGRATIONS-004] the connect link opens once, only in the browser that asked for it", async ({ apiAs, standins, playwright }) => {
    const ws = await workspace(standins, apiAs, "gmail");
    const person = await addPerson(ws.api, apiAs);
    const who = account(unique("b").slice(-6));
    const { url } = await person.api.post<{ url: string }>(`${ME}/gmail/connect`, {}, 200);
    // The cookie that ties it to this browser is only for the flow's own paths.
    // Another browser (no cookie) is sent home with "browser".
    const elsewhere = await playwright.request.newContext();
    const stolen = await elsewhere.fetch(url, { maxRedirects: 0 });
    expect(stolen.status()).toBe(302);
    expect(result(stolen.headers()["location"])).toEqual({ integration_status: "error", integration_error: "browser" });
    expect(stolen.headers()["location"].startsWith(`${WEB_URL}/?`)).toBe(true);
    // The right browser opens it; a second open is "expired".
    const opened = await person.api.request.fetch(url, { maxRedirects: 0 });
    expect(opened.headers()["location"].startsWith("https://accounts.google.com/")).toBe(true);
    expect(opened.headers()["referrer-policy"]).toBe("no-referrer");
    const again = await person.api.request.fetch(url, { maxRedirects: 0 });
    expect(result(again.headers()["location"])).toEqual({ integration_status: "error", integration_error: "expired" });
    // The provider's answer, finished in another browser: refused, and used up.
    const consent = await person.api.request.post(`${API_URL}/e2e/apps/authorize`, { data: { authorize_url: opened.headers()["location"], account: who } });
    const redirect = ((await consent.json()) as { redirect: string }).redirect;
    const wrong = await elsewhere.fetch(redirect, { maxRedirects: 0 });
    expect(result(wrong.headers()["location"])).toEqual({ integration_status: "error", integration_error: "browser" });
    const late = await person.api.request.fetch(redirect, { maxRedirects: 0 });
    expect(result(late.headers()["location"])).toEqual({ integration_status: "error", integration_error: "expired" });
    expect((await mine(person.api, "gmail"))!.connections).toEqual([]);
    // A forged state, or none, is "expired"; odd links are refused.
    const forged = await person.api.request.fetch(`${CALLBACK}?state=${"x".repeat(40)}&code=abc`, { maxRedirects: 0 });
    expect(result(forged.headers()["location"])).toEqual({ integration_status: "error", integration_error: "expired" });
    const bare = await person.api.request.fetch(CALLBACK, { maxRedirects: 0 });
    expect(result(bare.headers()["location"])).toEqual({ integration_status: "error", integration_error: "expired" });
    expect((await person.api.request.fetch(`${START}?flow=short`, { maxRedirects: 0 })).status()).toBe(422);
    expect((await person.api.request.fetch(`${START}?flow=${"y".repeat(40)}`, { maxRedirects: 0 })).headers()["location"]).toContain("integration_error=expired");
    // Starting again replaces an earlier, unfinished start.
    const first = await person.api.post<{ url: string }>(`${ME}/gmail/connect`, {}, 200);
    await person.api.post(`${ME}/gmail/connect`, {}, 200);
    expect(result((await person.api.request.fetch(first.url, { maxRedirects: 0 })).headers()["location"])).toMatchObject({ integration_error: "expired" });
    await elsewhere.dispose();
  });
});

type Approval = { id: string; tool_name: string; status: string; redacted_arguments: Record<string, unknown>; session_id: string | null };
type Tested = { status: string; content: string; tool_calls: { name: string; arguments: string; error: boolean }[] };

/** What a tool answered, from the scripted model's "Tool NAME said: …" reply. */
function said(tested: Tested, tool: string): string {
  const prefix = `Tool ${tool} said: `;
  expect(tested.content.startsWith(prefix), tested.content).toBe(true);
  return tested.content.slice(prefix.length);
}

function saidJson<T = Record<string, unknown>>(tested: Tested, tool: string): T {
  return JSON.parse(said(tested, tool)) as T;
}

async function expireTokens(api: Api, email: string, what: "access" | "all") {
  const response = await api.request.post(`${API_URL}/e2e/apps/expire`, { data: { email, what } });
  expect(response.status()).toBe(200);
}

async function pendingFor(admin: Api, tag: string): Promise<Approval> {
  let found: Approval | undefined;
  await expect
    .poll(async () => {
      found = (await admin.get<Approval[]>("/admin/approvals")).find((a) => JSON.stringify(a.redacted_arguments).includes(tag));
      return Boolean(found);
    }, { timeout: 20_000 })
    .toBe(true);
  return found!;
}

/** An agent with the tools of these apps, published. */
async function toolAgent(admin: Api, keys: string[]) {
  const tools = await admin.get<Tool[]>("/admin/tools");
  const slug = unique("apps");
  const agent = await admin.post<{ id: string }>(
    "/admin/agents",
    {
      slug,
      name: `Apps helper ${slug.slice(-6)}`,
      instructions: "You help with email, calendars and posts.",
      tools: keys.map((key) => ({ tool_definition_id: tools.find((tool) => tool.slug === `integration-${key}`)!.id, config: {} })),
    },
    201,
  );
  await admin.post(`/admin/agents/${agent.id}/publish`, undefined, 200);
  return {
    id: agent.id,
    say: (api: Api, input: string) => api.post<Tested>(`/admin/agents/${agent.id}/test`, { input, version: "published" }, 200),
  };
}

test.describe("agent tools", () => {
  test("[INTEGRATIONS-005] integration tools act with the running person's own connection", async ({ apiAs, standins }) => {
    const ws = await workspace(standins, apiAs, "gmail", "outlook", "linkedin");
    const admin = ws.api;
    const tag = unique("t").slice(-6);
    const posting = item(
      await admin.post<AdminState>(`${ADMIN}/linkedin/instances`, { name: "Posting", scopes: ["w_member_social"], client_id: "own-linkedin-client", client_secret: "own-linkedin-secret" }, 201),
      "linkedin",
    ).instances[0];
    const agent = await toolAgent(admin, ["gmail", "outlook", "linkedin"]);
    const say = (input: string) => agent.say(admin, input);

    // Not connected yet: the agent hears how to fix it.
    expect(said(await say('#tool gmail_search {"query":"invoice"}'), "gmail_search")).toBe("You haven't connected Gmail. Connect it in Settings → Integrations, then try again.");
    const me = account(tag);
    await connectByApi(admin, "gmail", me);
    await connectByApi(admin, "outlook", me);
    await connectByApi(admin, "linkedin", me, { instance_id: posting.id });

    // Gmail: search and read.
    const found = saidJson<{ account: string; messages: Record<string, unknown>[] }>(await say('#tool gmail_search {"query":"invoice","max_results":5}'), "gmail_search");
    expect(found).toEqual({
      account: me.email,
      messages: [{ id: "msg-invoice", thread_id: "thr-invoice", from: "Priya Shah <priya@vendor.e2e.example>", to: me.email, subject: "Invoice 42 for December", date: "Tue, 22 Dec 2026 10:15:00 +0000", snippet: "Hello, invoice 42 is attached. Payment is due in 30 days." }],
    });
    expect(saidJson<{ messages: unknown[] }>(await say('#tool gmail_search {"query":""}'), "gmail_search").messages).toHaveLength(2);
    // HTML mail is read as text, without its scripts.
    const report = saidJson<{ subject: string; cc: string; text: string }>(await say('#tool gmail_read {"message_id":"msg-report"}'), "gmail_read");
    expect(report.subject).toBe("Weekly status");
    expect(report.cc).toBe("team@e2e.example");
    expect(report.text).toMatch(/^All systems\s+green\s+& quiet\.$/);
    expect(said(await say('#tool gmail_read {"message_id":"nope"}'), "gmail_read")).toBe("Gmail couldn't find that.");
    // The connection shows when it was last used.
    expect((await mine(admin, "gmail"))!.connections[0].last_used_at).not.toBeNull();
    // Sending asks for approval first, even here.
    const send = await say(`#tool gmail_send {"to":"lee@e2e.example","subject":"Hi ${tag}","body":"Hello"}`);
    expect(send.status).toBe("paused");

    // Outlook: mail, calendar and files.
    const outlookMail = saidJson<{ account: string; messages: Record<string, unknown>[] }>(await say('#tool outlook_search_mail {"query":"status"}'), "outlook_search_mail");
    expect(outlookMail).toEqual({
      account: me.email,
      messages: [{ id: "msg-report", subject: "Weekly status", from: "ops@e2e.example", received: "2026-12-22T10:15:00Z", preview: "All systems green", read: true }],
    });
    const invoice = saidJson(await say('#tool outlook_read_mail {"message_id":"msg-invoice"}'), "outlook_read_mail");
    expect(invoice).toMatchObject({ subject: "Invoice 42 for December", from: "priya@vendor.e2e.example", to: [me.email], cc: [], text: "Hello, invoice 42 is attached. Payment is due in 30 days." });
    const events = saidJson<{ events: Record<string, unknown>[] }>(await say('#tool outlook_list_events {"days":3}'), "outlook_list_events");
    expect(events.events).toEqual([expect.objectContaining({ id: "evt-planning", subject: "Quarterly planning", location: "Room 4", organizer: "lee@e2e.example", online: true })]);
    const top = saidJson<{ items: { name: string; kind: string }[] }>(await say('#tool outlook_list_files {"folder":""}'), "outlook_list_files");
    expect(top.items.map((entry) => [entry.name, entry.kind])).toEqual([["Reports", "folder"], ["notes.txt", "file"]]);
    const reports = saidJson<{ items: Record<string, unknown>[] }>(await say('#tool outlook_list_files {"folder":"/Reports/"}'), "outlook_list_files");
    expect(reports.items).toEqual([{ name: "Q4.xlsx", kind: "file", size: 20480, modified: "2026-12-18T09:00:00Z", link: "https://onedrive.e2e.example/Reports/Q4.xlsx" }]);
    expect(said(await say('#tool outlook_list_files {"folder":"Reports/../secrets"}'), "outlook_list_files")).toBe("Give a plain folder path.");
    expect(said(await say('#tool outlook_list_files {"folder":"Missing"}'), "outlook_list_files")).toBe("Outlook couldn't find that.");

    // LinkedIn: the profile.
    expect(saidJson(await say("#tool linkedin_profile {}"), "linkedin_profile")).toEqual({ name: me.name, email: me.email, locale: { country: "IN", language: "en" }, picture: "https://media.e2e.example/photo.jpg" });

    // Someone else running the same agent uses their own connection: they have none.
    const other = await addPerson(admin, apiAs, "builder", "Bo");
    expect(said(await agent.say(other.api, '#tool gmail_search {"query":"invoice"}'), "gmail_search")).toBe("You haven't connected Gmail. Connect it in Settings → Integrations, then try again.");

    // The provider's answers, in words the agent can use.
    const failures: [Record<string, unknown>, string][] = [
      [{ status: { "/messages": 429 } }, "Gmail is rate limiting; try again in a minute."],
      [{ status: { "/messages": 403 } }, "Gmail refused: your connection doesn't allow this. Ask an admin for a connection with the right permissions and reconnect."],
      [{ status: { "/messages": 500 } }, "Gmail returned an error (500)."],
      [{ down: true }, "Gmail can't be reached right now."],
    ];
    for (const [settings, words] of failures) {
      await standins.fixtures({ apps: { [me.email]: settings } });
      expect(said(await say('#tool gmail_search {"query":"invoice"}'), "gmail_search"), JSON.stringify(settings)).toBe(words);
    }
    await standins.fixtures({ apps: { [me.email]: {} } });

    // A token the provider stopped accepting is refreshed once, and the call goes on.
    await expireTokens(admin, me.email, "access");
    const refreshesBefore = (await standins.outbox("apps")).filter((e) => e.note === "token refresh_token").length;
    expect(saidJson<{ messages: unknown[] }>(await say('#tool gmail_search {"query":"invoice"}'), "gmail_search").messages).toHaveLength(1);
    const refreshes = (await standins.outbox("apps")).filter((e) => e.note === "token refresh_token");
    expect(refreshes.length).toBe(refreshesBefore + 1);
    expect(refreshes.at(-1)!.body).toMatchObject({ grant_type: "refresh_token", refresh_token: "<secret>", client_secret: "<secret>" });
    // Microsoft is asked for the same scopes again when refreshing.
    await expireTokens(admin, me.email, "access");
    expect(saidJson<{ events: unknown[] }>(await say('#tool outlook_list_events {"days":3}'), "outlook_list_events").events).toHaveLength(1);
    expect((await standins.outbox("apps")).filter((e) => e.note === "token refresh_token" && e.host === "login.microsoftonline.com").at(-1)!.body).toMatchObject({ scope: "openid email offline_access User.Read Mail.Read Mail.Send Calendars.ReadWrite Files.Read" });
    // A token about to expire is refreshed before it is used.
    const soon = account(tag, "Soon");
    await standins.fixtures({ apps: { [soon.email]: { expires_in: 30 } } });
    await connectByApi(other.api, "gmail", soon);
    // (The new token lasts long again, so one refresh covers the whole search.)
    await standins.fixtures({ apps: { [soon.email]: { expires_in: 3600 } } });
    const before = (await standins.outbox("apps")).filter((e) => e.note === "token refresh_token").length;
    expect(saidJson<{ account: string }>(await agent.say(other.api, '#tool gmail_search {"query":"invoice"}'), "gmail_search").account).toBe(soon.email);
    expect((await standins.outbox("apps")).filter((e) => e.note === "token refresh_token").length).toBe(before + 1);
    // A token still refused after a refresh: the connection needs reconnecting.
    await standins.fixtures({ apps: { [soon.email]: { expires_in: 3600, status: { "/messages": 401 } } } });
    expect(said(await agent.say(other.api, '#tool gmail_search {"query":"invoice"}'), "gmail_search")).toBe("Gmail no longer accepts your connection. Reconnect it in Settings → Integrations, then try again.");
    expect((await mine(other.api, "gmail"))!.connections[0].status).toBe("needs_reconnect");
    expect(said(await agent.say(other.api, '#tool gmail_search {"query":"invoice"}'), "gmail_search")).toBe("Your Gmail connection has expired. Reconnect it in Settings → Integrations, then try again.");
    // Reconnecting puts it right.
    await standins.fixtures({ apps: { [soon.email]: { expires_in: 3600 } } });
    await connectByApi(other.api, "gmail", soon);
    expect((await mine(other.api, "gmail"))!.connections[0].status).toBe("active");
    // Access revoked at the provider altogether: refreshing is refused too.
    await expireTokens(admin, me.email, "all");
    expect(said(await say('#tool linkedin_profile {}'), "linkedin_profile")).toBe("Your LinkedIn connection has expired. Reconnect it in Settings → Integrations, then try again.");
    expect((await mine(admin, "linkedin"))!.connections[0].status).toBe("needs_reconnect");
  });

  test("[INTEGRATIONS-005] sending, posting and creating events wait for an admin's approval", async ({ apiAs, standins }) => {
    const ws = await workspace(standins, apiAs, "gmail", "outlook", "linkedin");
    const admin = ws.api;
    const tag = unique("a").slice(-6);
    const posting = item(
      await admin.post<AdminState>(`${ADMIN}/linkedin/instances`, { name: "Posting", scopes: ["w_member_social"], client_id: "own-linkedin-client", client_secret: "own-linkedin-secret" }, 201),
      "linkedin",
    ).instances[0];
    const agent = await toolAgent(admin, ["gmail", "outlook", "linkedin"]);
    const flow = await publishedFlow(admin, agent.id, "Apps flow");
    const me = account(tag);
    await connectByApi(admin, "gmail", me);
    await connectByApi(admin, "outlook", me);
    await connectByApi(admin, "linkedin", me, { instance_id: posting.id });

    async function approve(message: string, marker: string, approved = true) {
      const run = await runFlow(admin, flow.id, message);
      expect(run.status, run.body).toBe(200);
      expect(run.events.map((e) => e.event)).toContain("RunPaused");
      const approval = await pendingFor(admin, marker);
      const decided = await admin.post<{ status: string }>(`/admin/approvals/${approval.id}/resolve`, approved ? { approved: true } : { approved: false, reason: `Not now ${marker}` }, 200);
      expect(decided.status).toBe(approved ? "approved" : "rejected");
      return approval;
    }

    // Gmail: nothing is sent until approved; then exactly what was asked.
    const subject = `Quarter close ${tag}`;
    const mail = await approve(`#tool gmail_send {"to":"lee@e2e.example, kim@e2e.example","cc":"ops@e2e.example","subject":"${subject}","body":"Numbers attached."}`, subject);
    expect(mail.tool_name).toBe("gmail_send");
    const sent = (await standins.outbox("gmail")).filter((e) => (e.body as { subject?: string } | null)?.subject === subject);
    expect(sent.map((e) => e.body)).toEqual([{ from: me.email, to: "lee@e2e.example, kim@e2e.example", cc: "ops@e2e.example", subject, text: "Numbers attached." }]);
    // A bad address is refused before anything is sent.
    const badSubject = `Bad ${tag}`;
    await approve(`#tool gmail_send {"to":"not an address","subject":"${badSubject}","body":"x"}`, badSubject);
    expect((await standins.outbox("gmail")).some((e) => (e.body as { subject?: string } | null)?.subject === badSubject)).toBe(false);
    // Rejected: never sent.
    const rejected = `Rejected ${tag}`;
    await approve(`#tool gmail_send {"to":"lee@e2e.example","subject":"${rejected}","body":"x"}`, rejected, false);
    expect((await standins.outbox("gmail")).some((e) => (e.body as { subject?: string } | null)?.subject === rejected)).toBe(false);

    // Outlook: mail and calendar events.
    const outlookSubject = `Outlook ${tag}`;
    await approve(`#tool outlook_send_mail {"to":"lee@e2e.example","subject":"${outlookSubject}","body":"Plain text"}`, outlookSubject);
    const outlookSent = (await standins.outbox("outlook")).find((e) => e.note === "send" && JSON.stringify(e.body).includes(outlookSubject))!;
    expect(outlookSent.body).toEqual({ message: { subject: outlookSubject, body: { contentType: "Text", content: "Plain text" }, toRecipients: [{ emailAddress: { address: "lee@e2e.example" } }] }, saveToSentItems: true });
    const eventTitle = `Review ${tag}`;
    await approve(`#tool outlook_create_event {"subject":"${eventTitle}","start":"2027-01-15T10:00","end":"2027-01-15T11:00","attendees":"lee@e2e.example","timezone":"Asia/Kolkata"}`, eventTitle);
    const created = (await standins.outbox("outlook")).find((e) => e.note === "event" && JSON.stringify(e.body).includes(eventTitle))!;
    expect(created.body).toEqual({
      subject: eventTitle,
      start: { dateTime: "2027-01-15T10:00:00", timeZone: "Asia/Kolkata" },
      end: { dateTime: "2027-01-15T11:00:00", timeZone: "Asia/Kolkata" },
      attendees: [{ emailAddress: { address: "lee@e2e.example" }, type: "required" }],
    });
    const backwards = `Backwards ${tag}`;
    await approve(`#tool outlook_create_event {"subject":"${backwards}","start":"2027-01-15T10:00","end":"2027-01-15T09:00"}`, backwards);
    expect((await standins.outbox("outlook")).some((e) => JSON.stringify(e.body).includes(backwards))).toBe(false);

    // LinkedIn: a post as the person, to their connections.
    const post = `Hello network ${tag}`;
    const posted = await approve(`#tool linkedin_create_post {"text":"${post}","visibility":"connections"}`, post);
    const share = (await standins.outbox("linkedin")).find((e) => JSON.stringify(e.body).includes(post))!;
    expect(share.body).toMatchObject({
      author: expect.stringMatching(/^urn:li:person:linkedin-[0-9a-f]{12}$/),
      lifecycleState: "PUBLISHED",
      specificContent: { "com.linkedin.ugc.ShareContent": { shareCommentary: { text: post }, shareMediaCategory: "NONE" } },
      visibility: { "com.linkedin.ugc.MemberNetworkVisibility": "CONNECTIONS" },
    });
    const history = await admin.get<{ history: unknown }>(`/api/sessions/${posted.session_id}`);
    expect(JSON.stringify(history.history)).toMatch(/published.*urn:li:share:\d+/);
    // As a company page, without the permission for it: refused by LinkedIn, told plainly.
    const page = `Company ${tag}`;
    const asPage = await approve(`#tool linkedin_create_post {"text":"${page}","organization_id":"12345"}`, page);
    expect(JSON.stringify((await admin.get<{ history: unknown }>(`/api/sessions/${asPage.session_id}`)).history)).toContain("LinkedIn refused: your connection doesn't allow this.");
    expect((await standins.outbox("linkedin")).some((e) => JSON.stringify(e.body).includes(page))).toBe(false);
  });
});

test.describe("disconnecting", () => {
  test("[INTEGRATIONS-006] people disconnect their own; admins see who connected and can disconnect anyone", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspace(standins, apiAs, "gmail", "outlook");
    const admin = ws.api;
    const tag = unique("x").slice(-6);
    const person = await addPerson(admin, apiAs, "end_user", "Ria");
    const other = await addPerson(admin, apiAs, "builder", "Om");
    const riaGmail = account(tag, "Ria");
    await connectByApi(person.api, "gmail", riaGmail);
    await connectByApi(person.api, "outlook", riaGmail);
    const omGmail = account(tag, "Om");
    await connectByApi(other.api, "gmail", omGmail);
    const riaConnection = (await mine(person.api, "gmail"))!.connections[0];

    // What admins see: who, which account, never the tokens.
    const listed = await admin.get<{ items: Connection[]; total: number }>(`${ADMIN}/connections?key=gmail`);
    expect(listed.total).toBe(2);
    expect(listed.items.map((c) => [c.user_name, c.user_email, c.account_label, c.instance_name, c.status]).sort()).toEqual([
      [other.name, other.email, omGmail.email, "Default", "active"],
      [person.name, person.email, riaGmail.email, "Default", "active"],
    ]);
    expect(JSON.stringify(listed)).not.toMatch(/e2e-(at|rt)-/);
    expect((await admin.get<{ items: Connection[]; total: number }>(`${ADMIN}/connections`)).total).toBe(3);
    const paged = await admin.get<{ items: Connection[]; total: number }>(`${ADMIN}/connections?limit=1&offset=1`);
    expect([paged.items.length, paged.total]).toEqual([1, 3]);
    await admin.refused("GET", `${ADMIN}/connections?limit=0`, 422);
    await person.api.refused("GET", `${ADMIN}/connections`, 403);
    // A person's own list has no one else's, and theirs can't be touched by others.
    expect((await mine(other.api, "gmail"))!.connections.map((c) => c.account_label)).toEqual([omGmail.email]);
    await other.api.refused("DELETE", `${ME}/connections/${riaConnection.id}`, 404);
    await (await apiAs("otherOrgAdmin")).refused("DELETE", `${ADMIN}/connections/${riaConnection.id}`, 404);

    // A person disconnects their own in Settings; the provider is asked to forget the token.
    const page = await pageAs({ email: person.email });
    const section = await settingsPage(page, ws.slug);
    const row = appCard(section, "Gmail").getByRole("listitem").filter({ hasText: riaGmail.email });
    page.once("dialog", (d) => void d.dismiss());
    await row.getByRole("button", { name: "Disconnect" }).click();
    await expect(row).toBeVisible();
    page.once("dialog", (d) => {
      expect(d.message()).toBe(`Disconnect ${riaGmail.email} from Gmail?`);
      void d.accept();
    });
    await row.getByRole("button", { name: "Disconnect" }).click();
    await expect(section.getByRole("status")).toHaveText("Disconnected.");
    await expect(row).toHaveCount(0);
    await expect.poll(async () => (await standins.outbox("google")).filter((e) => e.note === "revoke").map((e) => e.body)).toContainEqual({ known: true });
    await person.api.refused("DELETE", `${ME}/connections/${riaConnection.id}`, 404);
    // Their Outlook stays; Microsoft has no revoke, so nothing is asked of it.
    expect((await mine(person.api, "outlook"))!.connections).toHaveLength(1);

    // A connection that needs reconnecting says so, to the person and to admins.
    await expireTokens(admin, omGmail.email, "all");
    const agent = await toolAgent(admin, ["gmail"]);
    await agent.say(other.api, '#tool gmail_search {"query":"x"}');
    const omPage = await pageAs({ email: other.email });
    const omSection = await settingsPage(omPage, ws.slug);
    await expect(appCard(omSection, "Gmail").getByRole("listitem").filter({ hasText: omGmail.email })).toContainText("Needs reconnect");

    // Admins: the People list, and disconnecting someone.
    const adminPage = await pageAs(ws.person);
    await adminPage.goto(at("/admin/integrations"));
    await expectRendered(adminPage);
    const card = adminPage.getByRole("listitem").filter({ has: adminPage.getByRole("heading", { name: "Gmail", level: 3 }) });
    await expect(card).toContainText("1 connected · 0 scoped");
    await card.getByRole("button", { name: "People" }).click();
    const people = adminPage.getByRole("dialog", { name: "Gmail · people" });
    const omRow = people.getByRole("listitem").filter({ hasText: omGmail.email });
    await expect(omRow).toContainText(other.name);
    await expect(omRow).toContainText("Needs reconnect");
    await expect(omRow).toContainText("Default · connected");
    adminPage.once("dialog", (d) => {
      expect(d.message()).toBe(`Disconnect ${other.name}'s Gmail (${omGmail.email})?`);
      void d.accept();
    });
    await omRow.getByRole("button", { name: "Disconnect" }).click();
    await expect(people.getByText("Nobody has connected Gmail yet.")).toBeVisible();
    await adminPage.keyboard.press("Escape");
    await expect(card).toContainText("0 connected · 0 scoped");
    expect((await mine(other.api, "gmail"))!.connections).toEqual([]);
    await admin.refused("DELETE", `${ADMIN}/connections/${riaConnection.id}`, 404);
    // Outlook's People list, through the API.
    const outlook = (await admin.get<{ items: Connection[] }>(`${ADMIN}/connections?key=outlook`)).items;
    expect(outlook.map((c) => c.account_label)).toEqual([riaGmail.email]);
    await admin.delete(`${ADMIN}/connections/${outlook[0].id}`, 204);
    expect((await mine(person.api, "outlook"))!.connections).toEqual([]);
  });
});

type Binding = { id: string; provider: string; credential_id: string; target_type: string; target_config_id: string; external_config: Record<string, unknown>; active: boolean; webhook_url: string };

/** Pick an option of a searchable select by typing part of its label. */
async function pick(page: Page, id: string, label: string) {
  const box = page.locator(`#${id}`);
  await box.click();
  await box.fill(label);
  await page.getByRole("option", { name: label }).click();
}

test.describe("the page's other tabs", () => {
  test("[INTEGRATIONS-007] Channels tab: bind Slack, Telegram and WhatsApp to a published team or flow", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("ch").slice(-6);
    const agent = await publishedAgent(admin);
    const team = await publishedTeam(admin, agent.id, "Desk");
    const flow = await publishedFlow(admin, agent.id, "Intake");
    const credential = (provider: string, value: string) => admin.post<{ id: string; name: string }>("/admin/credentials", { name: `${provider} ${tag}`, provider, value }, 201);
    const slack = await credential("slack", "e2e-signing-secret|xoxb-e2e-bot");
    const telegram = await credential("telegram", "123456:e2e-bot-token");
    const whatsapp = await credential("whatsapp", "e2e-access-token|e2e-app-secret");

    // What a binding may be, checked by the API.
    const draft = await admin.post<{ id: string }>("/admin/teams", { slug: unique("draft"), name: `Draft ${tag}`, member_config_ids: [agent.id] }, 201);
    for (const [body, status, detail] of [
      [{ provider: "whatsapp", credential_id: whatsapp.id, target_type: "team", target_config_id: team.id, external_config: { verify_token: "short" } }, 400, "verify_token must be 16 to 200 characters"],
      [{ provider: "telegram", credential_id: telegram.id, target_type: "team", target_config_id: team.id, external_config: { people: "match" } }, 400, "Only Slack can match people to members"],
      [{ provider: "slack", credential_id: slack.id, target_type: "team", target_config_id: team.id, external_config: { people: "everyone" } }, 400, "people must be guests, match or members"],
      [{ provider: "slack", credential_id: slack.id, target_type: "team", target_config_id: draft.id }, 400, "Team must be published"],
      [{ provider: "slack", credential_id: slack.id, target_type: "team", target_config_id: crypto.randomUUID() }, 404, "Team not found"],
      [{ provider: "slack", credential_id: slack.id, target_type: "workflow", target_config_id: crypto.randomUUID() }, 404, "Workflow not found"],
    ] as const) {
      const refused = await admin.raw("POST", "/admin/channels", { data: body });
      expect(refused.status(), detail).toBe(status);
      expect((await refused.json()).detail).toBe(detail);
    }
    await admin.refused("POST", "/admin/channels", 404, { provider: "slack", credential_id: crypto.randomUUID(), target_type: "team", target_config_id: team.id });
    await admin.refused("POST", "/admin/channels", 422, { provider: "discord", credential_id: slack.id, target_type: "team", target_config_id: team.id });
    const toFlow = await admin.post<Binding>("/admin/channels", { provider: "telegram", credential_id: telegram.id, target_type: "workflow", target_config_id: flow.id }, 201);
    expect(toFlow).toMatchObject({ provider: "telegram", target_type: "workflow", target_config_id: flow.id, active: true, external_config: {} });
    expect(toFlow.webhook_url).toBe(`${API_URL}/public/webhooks/telegram?tenant=${ws.slug}&binding_id=${toFlow.id}`);
    const meta = await admin.post<Binding>("/admin/channels", { provider: "whatsapp", credential_id: whatsapp.id, target_type: "team", target_config_id: team.id, external_config: { phone_number_id: "15550001", verify_token: "e2e-verify-token-1234" } }, 201);
    // Edits: switched off, and back on.
    expect((await admin.patch<Binding>(`/admin/channels/${meta.id}`, { active: false })).active).toBe(false);
    await admin.refused("PATCH", `/admin/channels/${meta.id}`, 400, { external_config: { verify_token: "short" } });
    await admin.refused("PATCH", `/admin/channels/${crypto.randomUUID()}`, 404, { active: true });
    // Only this workspace's admins.
    const member = await addPerson(admin, apiAs);
    await member.api.refused("GET", "/admin/channels", 403);
    await (await apiAs("otherOrgAdmin")).refused("DELETE", `/admin/channels/${meta.id}`, 404);

    // The tab.
    const page = await pageAs(ws.person);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto(at("/admin/integrations?tab=channels"));
    await expectRendered(page);
    await expect(page.getByRole("tab", { name: "Channels" })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("heading", { name: "Messaging channels" })).toBeVisible();
    const rows = page.getByRole("tabpanel").locator("ul > li");
    await expect(rows).toHaveCount(2);
    const metaRow = rows.filter({ hasText: "whatsapp → team" });
    await expect(metaRow).toContainText("inactive");
    await expect(metaRow).toContainText('{"phone_number_id":"15550001","verify_token":"e2e-verify-token-1234"}');
    // Add a Slack binding in the form.
    await page.locator("#channel-provider").selectOption("slack");
    await expect(page.getByTestId("channel-setup")).toHaveText("Credential: signing_secret|xoxb-bot-token. Slack signs every event; unsigned ones are refused.");
    await pick(page, "channel-credential", slack.name);
    await page.locator("#channel-target-type").selectOption("team");
    await pick(page, "channel-target", team.name);
    await page.locator("#channel-people").selectOption({ label: "Match members in direct messages" });
    await page.locator("#channel-external").fill("{not json");
    await page.getByRole("button", { name: "Add binding" }).click();
    await expect(page.getByText("external_config must be valid JSON")).toBeVisible();
    await page.locator("#channel-external").fill('{"channel_id":"C0E2E"}');
    await page.getByRole("button", { name: "Add binding" }).click();
    const slackRow = rows.filter({ hasText: "slack → team" });
    await expect(slackRow).toContainText('{"channel_id":"C0E2E","people":"match"}');
    await expect(rows).toHaveCount(3);
    const made = (await admin.get<Binding[]>("/admin/channels")).find((b) => b.provider === "slack")!;
    expect(made).toMatchObject({ credential_id: slack.id, target_config_id: team.id, external_config: { channel_id: "C0E2E", people: "match" } });
    // Copy its webhook address.
    await slackRow.getByRole("button", { name: "Copy webhook address" }).click();
    await expect(slackRow).toContainText("Webhook address copied.");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(made.webhook_url);
    // Who Slack people are: none matched yet; and who may use it.
    await slackRow.getByRole("button", { name: "People", exact: true }).click();
    await expect(slackRow).toContainText("Nobody has been matched yet.");
    expect(await admin.get(`/admin/channels/${made.id}/people`)).toEqual([]);
    await slackRow.getByRole("button", { name: "Hide people" }).click();
    await expect(slackRow).not.toContainText("Nobody has been matched yet.");
    await slackRow.getByLabel("Slack people").selectOption({ label: "Members only" });
    await expect.poll(async () => (await admin.get<Binding[]>("/admin/channels")).find((b) => b.id === made.id)!.external_config.people).toBe("members");
    // Telegram: registering the webhook needs the API's public https address, which
    // this local API (http) doesn't have: it says so, and Telegram is never called.
    const telegramRow = rows.filter({ hasText: "telegram → workflow" });
    await telegramRow.getByRole("button", { name: "Connect webhook" }).click();
    await expect(page.getByRole("tabpanel")).toContainText("Telegram only calls https addresses: set API_PUBLIC_URL to the API's public https URL");
    expect((await standins.outbox("telegram")).some((e) => e.note === "setWebhook" && JSON.stringify(e.body).includes(toFlow.id))).toBe(false);
    await admin.refused("POST", `/admin/channels/${meta.id}/telegram-webhook`, 404);
    // A credential that isn't a bot token is caught first.
    const notBot = await credential("telegram", "not-a-bot-token");
    const wrong = await admin.post<Binding>("/admin/channels", { provider: "telegram", credential_id: notBot.id, target_type: "team", target_config_id: team.id }, 201);
    const refusedBot = await admin.raw("POST", `/admin/channels/${wrong.id}/telegram-webhook`);
    expect(refusedBot.status()).toBe(400);
    expect((await refusedBot.json()).detail).toBe("The credential doesn't look like a Telegram bot token");
    await admin.delete(`/admin/channels/${wrong.id}`, 204);
    // Delete.
    await metaRow.getByRole("button", { name: "Delete" }).click();
    await expect(rows).toHaveCount(2);
    await admin.refused("DELETE", `/admin/channels/${meta.id}`, 404);
    await admin.delete(`/admin/channels/${toFlow.id}`, 204);
    await page.reload();
    await expectRendered(page);
    await expect(rows).toHaveCount(1);
  });

  test("[INTEGRATIONS-008] Toolkits tab: find a toolkit, add its credential, create its tool with options", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const page = await pageAs(ws.person);
    // Reported, waiting on a decision: the tab shows toolkit logos from Google's
    // favicon service, so each visit asks Google for ~90 icons. Held here (aborted,
    // so letter tiles show) rather than let them count as leaving the machine.
    await page.context().route("https://www.google.com/s2/favicons**", (route) => route.abort("blockedbyclient"));
    await page.goto(at("/admin/integrations"));
    await expectRendered(page);
    await page.getByRole("tab", { name: "Toolkits" }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("tab")).toBe("toolkits");
    await expect(page.getByRole("heading", { name: "Toolkit catalog" })).toBeVisible();
    const panel = page.getByRole("tabpanel");
    const search = panel.getByLabel("Search toolkits");
    // One that needs a credential: none yet, so it can't be created.
    await search.fill("linear");
    await panel.getByRole("button", { name: /Linear/ }).click();
    await expect(panel.getByRole("heading", { name: "Required credential" })).toBeVisible();
    await expect(panel.getByText("Provider: linear", { exact: false })).toBeVisible();
    await expect(panel.getByText("Missing", { exact: true })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Create toolkit tool" })).toBeDisabled();
    await panel.getByLabel("Label").fill(`Linear key ${ws.slug}`);
    await panel.getByLabel("Secret value").fill("lin_api_e2e_secret_value");
    await panel.getByRole("button", { name: "Save credential" }).click();
    await expect(panel.getByText("Credential encrypted and selected.")).toBeVisible();
    await expect(panel.getByText("Ready", { exact: true })).toBeVisible();
    const credentials = await admin.get<{ id: string; name: string; provider: string }[]>("/admin/credentials");
    const saved = credentials.find((c) => c.name === `Linear key ${ws.slug}`)!;
    expect(saved.provider).toBe("linear");
    expect(JSON.stringify(credentials)).not.toContain("lin_api_e2e_secret_value");
    await panel.getByRole("button", { name: "Create toolkit tool" }).click();
    await expect(panel.getByText("Toolkit tool created. Open it to review individual capabilities.")).toBeVisible();
    await expect(panel.getByRole("link", { name: /Linear.*Open →/ })).toBeVisible();
    const linear = (await admin.get<(Tool & { credential_id: string | null })[]>("/admin/tools")).find((t) => t.kind === "python_toolkit" && t.config.toolkit === "linear")!;
    expect(linear).toMatchObject({ slug: "linear", credential_id: saved.id, active: true });
    // Filters.
    await search.fill("");
    await panel.getByRole("button", { name: "Configured", exact: true }).click();
    await expect(panel.locator("button").filter({ hasText: "· linear" })).toHaveCount(1);
    await expect(panel.locator("button").filter({ hasText: "· calculator" })).toHaveCount(0);
    await panel.getByRole("button", { name: "Unavailable", exact: true }).click();
    const newspaper = panel.locator("button").filter({ hasText: "· newspaper" });
    await expect(newspaper.locator('[title="Unavailable"]')).toHaveCount(1);
    await newspaper.click();
    await expect(panel.getByRole("button", { name: "Create toolkit tool" })).toBeDisabled();
    await search.fill("zzz-nothing");
    await expect(panel.getByText("No toolkits match this filter.")).toBeVisible();
    await search.fill("");
    await panel.getByRole("button", { name: "All", exact: true }).click();
    // One with options and no credential.
    await search.fill("web_search");
    await panel.getByRole("button", { name: /Web Search \(DDGS\)/ }).click();
    await expect(panel.getByText("Not required", { exact: true })).toBeVisible();
    await panel.locator("#integration-option-max_results").fill("3");
    await panel.getByRole("button", { name: "Create toolkit tool" }).click();
    await expect(panel.getByText("Toolkit tool created. Open it to review individual capabilities.")).toBeVisible();
    const searchTool = (await admin.get<Tool[]>("/admin/tools")).find((t) => t.kind === "python_toolkit" && t.config.toolkit === "web_search")!;
    expect(searchTool.config).toMatchObject({ options: { max_results: 3 } });
    // A second one of the same toolkit gets its own slug.
    await panel.getByRole("button", { name: "Create toolkit tool" }).click();
    await expect(panel.getByRole("link", { name: /Open →/ })).toHaveCount(2);
    const both = (await admin.get<Tool[]>("/admin/tools")).filter((t) => t.config.toolkit === "web_search").map((t) => t.slug).sort();
    expect(both).toEqual([searchTool.slug, `${searchTool.slug}-2`].sort());
    // The link opens the tool.
    await panel.getByRole("link", { name: /Open →/ }).first().click();
    await expect.poll(() => new URL(page.url()).pathname).toMatch(new RegExp(`${at("/admin/tools/")}[0-9a-f-]{36}$`));
  });
});
