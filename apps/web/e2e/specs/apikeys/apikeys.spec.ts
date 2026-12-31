/**
 * API keys, the public API and the MCP server. A key acts as its admin (personal) or a
 * service account; it is shown once, never carries more than its owner holds now, can
 * be read only, expires, is turned off, extended and deleted, and can never manage keys
 * or service accounts. A key runs teams and flows through the API (the public runs
 * route, the run routes and their resume). The MCP server, once an admin turns it on,
 * lets a client with MCP access list what it may run, run it, list its sessions and
 * cancel its own runs. Every test has a workspace of its own.
 */
import type { APIRequestContext, Page } from "@playwright/test";

import { Api } from "../../support/api";
import { addPerson, openRun, parseEvents, publishedAgent, publishedTeam, unique, wing, workspaceOfOne, type Made, type RunEvent } from "../../support/build";
import { API_URL } from "../../support/env";
import { at, expect, expectRendered, test } from "../../support/fixtures";

type Key = {
  id: string;
  description: string;
  key_prefix: string;
  subject_type: string;
  subject_id: string;
  acts_as: string;
  acts_as_detail: string;
  role: string;
  allowed_roles: string[];
  read_only: boolean;
  mcp: boolean;
  expires_at: string | null;
  status: "active" | "inactive" | "expired";
  last_used_at: string | null;
};
type Created = Key & { key: string };
type Account = { id: string; name: string; handle: string };
type Rpc = { jsonrpc: string; id: number | string | null; result?: { content?: { type: string; text: string }[]; isError?: boolean; [key: string]: unknown }; error?: { code: number; message: string } };

const NOWHERE = "00000000-0000-0000-0000-000000000000";
const MANAGE = "API keys can't manage API keys or service accounts";
const DAY = 24 * 60 * 60 * 1000;

async function expectDetail(api: Api, method: string, path: string, data: unknown, status: number, detail?: string | RegExp) {
  const response = await api.raw(method, path, { data });
  const text = await response.text();
  expect(response.status(), `${method} ${path}: ${text}`).toBe(status);
  if (typeof detail === "string") expect((JSON.parse(text) as { detail: unknown }).detail).toBe(detail);
  if (detail instanceof RegExp) expect(String((JSON.parse(text) as { detail: unknown }).detail)).toMatch(detail);
}

function keyed(request: APIRequestContext, key: string): Api {
  return new Api(request, key);
}

async function status(api: Api, method: string, path: string, data?: unknown): Promise<number> {
  return (await api.raw(method, path, { data })).status();
}

function rows(page: Page) {
  return page.getByRole("list", { name: "API keys" }).getByRole("listitem");
}

/** A published flow whose one step is this team (the public runs route needs one). */
async function teamFlow(api: Api, teamId: string, name: string): Promise<Made> {
  const slug = unique("flow");
  const flow = await api.post<{ id: string }>(
    "/admin/workflows",
    { slug, name, mode: "sequential", steps: [{ name: "Answer", target_type: "team", target_config_id: teamId }] },
    201,
  );
  const published = await api.post<Made>(`/admin/workflows/${flow.id}/publish`, undefined, 200);
  return { id: published.id, slug: published.slug, name: published.name };
}

async function publicRun(api: Api, data: Record<string, string>) {
  const response = await api.raw("POST", "/api/v1/public/runs", { multipart: data });
  const body = await response.text();
  return { status: response.status(), sessionId: response.headers()["x-session-id"], events: response.ok() ? parseEvents(body) : [], body };
}

function answer(events: RunEvent[]): string {
  const done = [...events].reverse().find((e) => /RunCompleted$/.test(e.event ?? "") && typeof e.content === "string");
  return (done?.content as string | undefined) ?? "";
}

async function rpc(api: Api, method: string, params?: Record<string, unknown>, id: number | null = 1): Promise<{ status: number; body: Rpc | null; text: string }> {
  const response = await api.raw("POST", "/mcp", { data: { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) } });
  const text = await response.text();
  return { status: response.status(), body: text ? (JSON.parse(text) as Rpc) : null, text };
}

/** Call an MCP tool; the parsed result, or the error text when the tool refused. */
async function tool<T = unknown>(api: Api, name: string, args: Record<string, unknown> = {}): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  const { status: code, body, text } = await rpc(api, "tools/call", { name, arguments: args });
  expect(code, text).toBe(200);
  const content = body!.result!.content![0].text;
  return body!.result!.isError ? { ok: false, error: content } : { ok: true, value: JSON.parse(content) as T };
}

async function toolValue<T = unknown>(api: Api, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const result = await tool<T>(api, name, args);
  if (!result.ok) throw new Error(`${name}: ${result.error}`);
  return result.value;
}

async function toolError(api: Api, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = await tool(api, name, args);
  expect(result.ok, `${name} should have been refused`).toBe(false);
  return (result as { error: string }).error;
}

test.describe("making keys", () => {
  test("[APIKEYS-001] make a personal key and a service account's key on the page; each is shown once and works", async ({ request, pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("k").slice(-6);
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/api-keys"));
    await expectRendered(page);
    await expect(page.getByText("No API keys yet.")).toBeVisible();
    await expect(page.getByRole("definition")).toHaveText(["0", "0", "0", "0"]);

    // Personal: what the dialog checks, then the key, shown once.
    await page.getByRole("button", { name: "Create API key" }).click();
    let dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Create API key" })).toBeVisible();
    await expect(dialog.getByRole("radio", { name: /^Personal/ })).toBeChecked();
    await dialog.getByRole("radio", { name: /^Service account/ }).check();
    await expect(dialog.getByText("No service accounts yet.")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Create key" })).toBeDisabled();
    await dialog.getByRole("radio", { name: /^Personal/ }).check();
    await dialog.getByRole("button", { name: "Create key" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Description is required");
    await dialog.getByLabel("Description").fill(`Reports ${tag}`);
    await expect(dialog.locator("#key-role option")).toHaveText(["App access", "Builder", "Support · L1", "Support · L2", "Admin"]);
    await dialog.locator("#key-role").selectOption({ label: "Admin" });
    await dialog.getByLabel("Expires in (days)").fill("0");
    await dialog.getByRole("button", { name: "Create key" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Expires in must be a whole number of days, 1 to 3650");
    await dialog.getByLabel("Expires in (days)").fill("90");
    await dialog.getByRole("button", { name: "Create key" }).click();
    await expect(dialog).toHaveCount(0);
    const notice = page.getByRole("status");
    await expect(notice).toContainText(`Copy the key for Reports ${tag} now. It is shown only this once`);
    const secret = await page.getByLabel("New API key").inputValue();
    expect(secret).toMatch(/^agno_pat_[\w-]{22}_[\w-]+$/);
    await expect(rows(page)).toHaveCount(1);
    const row = rows(page).first();
    await expect(row).toContainText(`Reports ${tag}`);
    await expect(row).toContainText(`Personal · ${ws.person.email}`);
    await expect(row).toContainText("Admin");
    await expect(row).toContainText(new Date(Date.now() + 90 * DAY).toLocaleDateString());
    await expect(row).toContainText("active");
    await expect(row).toContainText("Never");
    await page.getByRole("button", { name: "Close" }).click();
    await expect(page.getByLabel("New API key")).toHaveCount(0);
    // Atlas keeps only a fingerprint: the key is in no list and no page.
    const listed = await ws.api.get<Key[]>("/admin/api-keys");
    expect(JSON.stringify(listed)).not.toContain(secret.slice(-20));
    expect(listed[0]).toMatchObject({ description: `Reports ${tag}`, subject_type: "user", subject_id: ws.id, acts_as_detail: ws.person.email, role: "tenant_admin", status: "active", read_only: false, mcp: false });
    expect(secret).toContain(listed[0].key_prefix.split("…")[1]);
    await page.reload();
    await expectRendered(page);
    expect(await page.content()).not.toContain(secret);
    // It works, as its admin; the list records its use.
    const reports = keyed(request, secret);
    expect((await reports.get<{ email: string }[]>("/admin/users")).map((user) => user.email)).toEqual([ws.person.email]);
    await expect.poll(async () => (await ws.api.get<Key[]>("/admin/api-keys"))[0].last_used_at).not.toBeNull();

    // A service account's key: started from the account's page.
    const robot = await ws.api.post<Account>("/admin/service-accounts", { name: `Robot ${tag}`, role: "end_user" }, 201);
    await page.goto(at(`/admin/service-accounts/${robot.id}`));
    await expectRendered(page);
    await page.getByRole("link", { name: "Create key" }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("account")).toBe(robot.id);
    await expectRendered(page);
    dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("radio", { name: /^Service account/ })).toBeChecked();
    await expect(dialog.locator("#key-account")).toHaveValue(robot.id);
    // A member account's keys can only be members.
    await expect(dialog.locator("#key-role option")).toHaveText(["App access"]);
    await dialog.getByLabel("Description").fill(`Nightly ${tag}`);
    await dialog.getByLabel("Read only").check();
    await dialog.getByLabel("MCP access").check();
    await dialog.getByRole("button", { name: "Create key" }).click();
    await expect(page.getByRole("status")).toContainText(`Copy the key for Nightly ${tag} now.`);
    const robotKey = await page.getByLabel("New API key").inputValue();
    const robotRow = rows(page).filter({ hasText: `Nightly ${tag}` });
    await expect(robotRow).toContainText(`Service account · ${robot.handle}`);
    await expect(robotRow).toContainText("Read only");
    await expect(robotRow).toContainText("MCP");
    await expect(page.getByRole("definition")).toHaveText(["2", "2", "0", "0"]);
    await robotRow.getByRole("link", { name: `Robot ${tag}` }).click();
    await expect(page.getByRole("heading", { name: `Robot ${tag}` })).toBeVisible();
    await expect(page.getByRole("list", { name: "Keys" })).toContainText(`Nightly ${tag}`);
    expect(await status(keyed(request, robotKey), "GET", "/api/wings/available")).toBe(200);

    // Search and status filters.
    await page.goto(at("/admin/api-keys"));
    await expectRendered(page);
    await page.getByLabel("Search keys").fill(robot.handle);
    await expect(rows(page)).toHaveCount(1);
    await page.getByLabel("Search keys").fill("nothing like it");
    await expect(page.getByText("No keys match.")).toBeVisible();
    await page.getByLabel("Search keys").fill("");
    await page.getByLabel("Status").selectOption("expiring");
    await expect(rows(page)).toHaveCount(0);
    await page.getByLabel("Status").selectOption("active");
    await expect(rows(page)).toHaveCount(2);

    // Who a key can act as, and what the API checks.
    const subjects = await ws.api.get<{ kind: string; id: string; allowed_roles: string[] }[]>("/admin/api-keys/subjects");
    expect(subjects.map((subject) => [subject.kind, subject.id, subject.allowed_roles])).toEqual([
      ["personal", ws.id, ["end_user", "builder", "support_l1", "support_l2", "tenant_admin"]],
      ["service_account", robot.id, ["end_user"]],
    ]);
    await expectDetail(ws.api, "POST", "/admin/api-keys", { kind: "service_account", service_account_id: robot.id, description: "x", role: "builder" }, 403, "That permission is more than this key's owner has");
    await expectDetail(ws.api, "POST", "/admin/api-keys", { kind: "service_account", description: "x" }, 422);
    await expectDetail(ws.api, "POST", "/admin/api-keys", { kind: "service_account", service_account_id: NOWHERE, description: "x" }, 404, "Service account not found");
    await expectDetail(ws.api, "POST", "/admin/api-keys", { kind: "personal", description: "   " }, 422);
    await expectDetail(ws.api, "POST", "/admin/api-keys", { kind: "personal", description: "x", expires_in_days: 3651 }, 422);
    await ws.api.patch(`/admin/service-accounts/${robot.id}`, { is_active: false });
    await expectDetail(ws.api, "POST", "/admin/api-keys", { kind: "service_account", service_account_id: robot.id, description: "x" }, 409, "Turn this service account on first");
    // The platform admin who made the workspace isn't one of its people: no personal key here.
    await expectDetail(ws.owner, "POST", "/admin/api-keys", { kind: "personal", description: "x" }, 409, "Only members of this workspace can have a personal key here");
    const builder = await addPerson(ws.api, apiAs, "builder", "Bo");
    await builder.api.refused("GET", "/admin/api-keys", 403);
    await builder.api.refused("POST", "/admin/api-keys", 403, { kind: "personal", description: "mine" });
  });
});

test.describe("looking after keys", () => {
  test("[APIKEYS-002] extend, edit, turn off and on, expire and delete keys; a key off or gone stops at once", async ({ request, pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("x").slice(-6);
    const make = (description: string, extra: Record<string, unknown> = {}) =>
      ws.api.post<Created>("/admin/api-keys", { kind: "personal", description: `${description} ${tag}`, role: "tenant_admin", ...extra }, 201);
    const soon = await make("Soon", { expires_in_days: 3 });
    const later = await make("Later", { expires_in_days: 10 });
    const forever = await make("Forever");
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/api-keys"));
    await expectRendered(page);
    await expect(page.getByRole("definition")).toHaveText(["3", "3", "1", "0"]);
    await page.getByLabel("Status").selectOption("expiring");
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText(`Soon ${tag}`);
    await page.getByLabel("Status").selectOption("all");

    // Extend: added to the current expiry. A key that never expires can't be.
    await expect(page.getByRole("button", { name: `Extend Forever ${tag}` })).toBeDisabled();
    await expectDetail(ws.api, "POST", `/admin/api-keys/${forever.id}/extend`, { days: 5 }, 409, "This key never expires");
    await page.getByRole("button", { name: `Extend Later ${tag}` }).click();
    const extend = page.getByRole("dialog");
    await expect(extend.getByRole("heading", { name: "Extend expiry" })).toBeVisible();
    await extend.getByLabel("Additional days").fill("0");
    await extend.getByRole("button", { name: "Extend" }).click();
    await expect(extend.getByRole("alert")).toHaveText("Must be at least 1 day");
    await extend.getByLabel("Additional days").fill("4000");
    await extend.getByRole("button", { name: "Extend" }).click();
    await expect(extend.getByRole("alert")).toHaveText("At most 3650 days");
    await extend.getByLabel("Additional days").fill("30");
    await extend.getByRole("button", { name: "Extend" }).click();
    await expect(page.getByRole("status")).toContainText(`Later ${tag} now expires`);
    const extended = (await ws.api.get<Key[]>("/admin/api-keys")).find((key) => key.id === later.id)!;
    expect(new Date(extended.expires_at!).getTime() - new Date(later.expires_at!).getTime()).toBe(30 * DAY);
    await expect(page.getByRole("status")).toHaveText(`Later ${tag} now expires ${new Date(extended.expires_at!).toLocaleDateString()}`);
    await expectDetail(ws.api, "POST", `/admin/api-keys/${later.id}/extend`, { days: 0 }, 422);

    // Turn off and on from the list: off, it is refused at once.
    const laterKey = keyed(request, later.key);
    expect(await status(laterKey, "GET", "/admin/agents")).toBe(200);
    await page.getByRole("button", { name: `Turn off Later ${tag}` }).click();
    await expect(page.getByRole("status")).toHaveText(`Later ${tag} is turned off`);
    await expect(rows(page).filter({ hasText: `Later ${tag}` })).toContainText("inactive");
    expect(await status(laterKey, "GET", "/admin/agents")).toBe(401);
    await page.getByLabel("Status").selectOption("inactive");
    await expect(rows(page)).toHaveCount(1);
    await page.getByLabel("Status").selectOption("all");
    await page.getByRole("button", { name: `Turn on Later ${tag}` }).click();
    await expect(page.getByRole("status")).toHaveText(`Later ${tag} is on again`);
    expect(await status(laterKey, "GET", "/admin/agents")).toBe(200);
    expect((await ws.api.post<Key>(`/admin/api-keys/${later.id}/revoke`, undefined, 200)).status).toBe("inactive");
    expect(await status(laterKey, "GET", "/admin/agents")).toBe(401);
    expect((await ws.api.patch<Key>(`/admin/api-keys/${later.id}`, { is_active: true })).status).toBe("active");

    // Edit: description, permissions, read only, MCP, expiry and status.
    await page.reload();
    await expectRendered(page);
    await page.getByRole("button", { name: `Edit Forever ${tag}` }).click();
    const edit = page.getByRole("dialog");
    await expect(edit).toContainText(`${forever.key_prefix} · acts as ${forever.acts_as}`);
    await edit.getByLabel("Description").fill("");
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(edit.getByRole("alert")).toHaveText("Description is required");
    await edit.getByLabel("Description").fill(`Kept ${tag}`);
    await edit.locator("#edit-key-role").selectOption({ label: "Builder" });
    await edit.getByLabel("Read only").check();
    await edit.getByLabel("MCP access").check();
    const yesterday = new Date(Date.now() - DAY);
    const pad = (n: number) => String(n).padStart(2, "0");
    await edit.getByLabel("Expires at").fill(`${yesterday.getFullYear()}-${pad(yesterday.getMonth() + 1)}-${pad(yesterday.getDate())}`);
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(edit.getByRole("alert")).toHaveText("The expiry must be in the future");
    const inAWeek = new Date(Date.now() + 5 * DAY);
    await edit.getByLabel("Expires at").fill(`${inAWeek.getFullYear()}-${pad(inAWeek.getMonth() + 1)}-${pad(inAWeek.getDate())}`);
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status")).toHaveText(`Saved Kept ${tag}`);
    const kept = (await ws.api.get<Key[]>("/admin/api-keys")).find((key) => key.id === forever.id)!;
    expect(kept).toMatchObject({ description: `Kept ${tag}`, role: "builder", read_only: true, mcp: true, status: "active" });
    expect(new Date(kept.expires_at!).toLocaleDateString()).toBe(inAWeek.toLocaleDateString());
    // A key never expiring again, through the API; and back to what it was.
    expect((await ws.api.patch<Key>(`/admin/api-keys/${forever.id}`, { expires_at: null, read_only: false, mcp: false, role: "tenant_admin" })).expires_at).toBeNull();
    await expectDetail(ws.api, "PATCH", `/admin/api-keys/${forever.id}`, { expires_at: "2020-01-01T00:00:00Z" }, 422);
    await expectDetail(ws.api, "PATCH", `/admin/api-keys/${forever.id}`, { description: "" }, 422);

    // Expired: refused; extending starts from today.
    await standins.expireKey(ws.tenantId, soon.id);
    expect(await status(keyed(request, soon.key), "GET", "/admin/agents")).toBe(401);
    await page.reload();
    await expectRendered(page);
    await expect(page.getByRole("definition")).toHaveText(["3", "2", "0", "1"]);
    await page.getByLabel("Status").selectOption("expired");
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText("expired");
    await page.getByRole("button", { name: `Extend Soon ${tag}` }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Extend" }).click();
    await expect(page.getByRole("status")).toContainText(`Soon ${tag} now expires`);
    const renewed = (await ws.api.get<Key[]>("/admin/api-keys")).find((key) => key.id === soon.id)!;
    expect(renewed.status).toBe("active");
    expect(Math.abs(new Date(renewed.expires_at!).getTime() - (Date.now() + 30 * DAY))).toBeLessThan(5 * 60 * 1000);
    expect(await status(keyed(request, soon.key), "GET", "/admin/agents")).toBe(200);

    // Delete: gone at once.
    await page.getByLabel("Status").selectOption("all");
    await page.getByRole("button", { name: `Delete Later ${tag}` }).click();
    const remove = page.getByRole("dialog");
    await expect(remove).toContainText(`Delete Later ${tag} (${later.key_prefix})? Anything using it stops working at once.`);
    await remove.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: `Delete Later ${tag}` }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect(page.getByRole("status")).toHaveText(`Later ${tag} was deleted`);
    await expect(rows(page)).toHaveCount(2);
    expect(await status(laterKey, "GET", "/admin/agents")).toBe(401);
    for (const [method, path, data] of [
      ["PATCH", "", { description: "x" }],
      ["POST", "/extend", { days: 1 }],
      ["POST", "/revoke", undefined],
      ["DELETE", "", undefined],
    ] as const) {
      await expectDetail(ws.api, method, `/admin/api-keys/${later.id}${path}`, data, 404, "API key not found");
    }
    // A key that isn't a key, or a broken one.
    for (const bad of ["agno_pat_short", `agno_pat_${"A".repeat(22)}_nope`, "not-a-key"]) {
      expect(await status(keyed(request, bad), "GET", "/admin/agents")).toBe(401);
    }
  });
});

test.describe("what a key may do", () => {
  test("[APIKEYS-003] a key never has more than its owner has now; read-only keys only read", async ({ request, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("r").slice(-6);
    const ola = await addPerson(ws.api, apiAs, "tenant_admin", "Ola");
    const olaKey = await ola.api.post<Created>("/admin/api-keys", { kind: "personal", description: `Ola ${tag}`, role: "tenant_admin" }, 201);
    const asOla = keyed(request, olaKey.key);
    const olaBuilds = keyed(request, (await ola.api.post<Created>("/admin/api-keys", { kind: "personal", description: `Builds ${tag}`, role: "builder" }, 201)).key);
    expect(await status(asOla, "GET", "/admin/users")).toBe(200);
    // Made a builder: an admin key is more than she holds, so it acts as a member at once.
    await ws.api.patch(`/admin/users/${ola.membershipId}`, { role: "builder" });
    expect(await status(asOla, "GET", "/admin/users")).toBe(403);
    expect(await status(asOla, "GET", "/admin/agents")).toBe(403);
    expect(await status(asOla, "GET", "/api/wings/available")).toBe(200);
    const shown = (await ws.api.get<Key[]>("/admin/api-keys")).find((key) => key.id === olaKey.id)!;
    expect(shown).toMatchObject({ role: "tenant_admin", allowed_roles: ["end_user", "builder"] });
    await expectDetail(ws.api, "PATCH", `/admin/api-keys/${olaKey.id}`, { role: "support_l1" }, 403, "That permission is more than this key's owner has");
    // A builder key for her builds.
    expect(await status(olaBuilds, "GET", "/admin/agents")).toBe(200);
    // A member now: that one doesn't.
    await ws.api.patch(`/admin/users/${ola.membershipId}`, { role: "end_user" });
    expect(await status(olaBuilds, "GET", "/admin/agents")).toBe(403);
    expect(await status(olaBuilds, "GET", "/api/wings/available")).toBe(200);
    // Turned off, or removed: the key stops.
    await ws.api.patch(`/admin/users/${ola.membershipId}`, { is_active: false });
    expect(await status(asOla, "GET", "/api/wings/available")).toBe(401);
    await ws.api.patch(`/admin/users/${ola.membershipId}`, { is_active: true, role: "tenant_admin" });
    expect(await status(asOla, "GET", "/admin/users")).toBe(200);
    await ws.api.patch(`/admin/users/${ola.membershipId}`, { role: "builder" });
    await ws.api.delete(`/admin/users/${ola.membershipId}`, 204);
    expect(await status(asOla, "GET", "/api/wings/available")).toBe(401);

    // A key below its owner: only what the key says.
    const low = await ws.api.post<Created>("/admin/api-keys", { kind: "personal", description: `Low ${tag}`, role: "end_user" }, 201);
    expect(await status(keyed(request, low.key), "GET", "/admin/agents")).toBe(403);
    expect(await status(keyed(request, low.key), "GET", "/api/wings/available")).toBe(200);
    // A service account's keys follow the account.
    const robot = await ws.api.post<Account>("/admin/service-accounts", { name: `Robot ${tag}`, role: "builder" }, 201);
    const robotKey = await ws.api.post<Created>("/admin/api-keys", { kind: "service_account", service_account_id: robot.id, description: `Robot ${tag}`, role: "builder" }, 201);
    const asRobot = keyed(request, robotKey.key);
    expect(await status(asRobot, "GET", "/admin/agents")).toBe(200);
    expect(await status(asRobot, "GET", "/admin/users")).toBe(403);
    await ws.api.patch(`/admin/service-accounts/${robot.id}`, { role: "end_user" });
    expect(await status(asRobot, "GET", "/admin/agents")).toBe(403);
    await ws.api.patch(`/admin/service-accounts/${robot.id}`, { is_active: false });
    expect(await status(asRobot, "GET", "/api/wings/available")).toBe(401);

    // Read only: reads, nothing else.
    const reader = await ws.api.post<Created>("/admin/api-keys", { kind: "personal", description: `Reader ${tag}`, role: "tenant_admin", read_only: true }, 201);
    const asReader = keyed(request, reader.key);
    expect(await status(asReader, "GET", "/admin/users")).toBe(200);
    for (const [method, path, data] of [
      ["POST", "/admin/agents", { slug: unique("agent"), name: "Nope" }],
      ["PATCH", "/admin/mcp", { enabled: true }],
      ["DELETE", `/admin/users/${NOWHERE}`, undefined],
      ["PUT", "/admin/vault/users/x/y", { value: "z", kind: "secret" }],
    ] as const) {
      await expectDetail(asReader, method, path, data, 403, "This API key is read only");
    }
    const agent = await publishedAgent(ws.api, `Agent ${tag}`);
    const run = await asReader.raw("POST", "/v1/agents/tenant-agent/runs", { multipart: { message: "#reply hi", session_id: crypto.randomUUID(), agent_config_id: agent.id, stream: "true" } });
    expect(run.status()).toBe(403);
  });

  test("[APIKEYS-004] keys can't make, change or delete keys or service accounts; service accounts have no personal settings", async ({ request, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("m").slice(-6);
    const admin = await ws.api.post<Created>("/admin/api-keys", { kind: "personal", description: `Admin ${tag}`, role: "tenant_admin" }, 201);
    const robot = await ws.api.post<Account>("/admin/service-accounts", { name: `Robot ${tag}`, role: "tenant_admin" }, 201);
    const robotKey = await ws.api.post<Created>("/admin/api-keys", { kind: "service_account", service_account_id: robot.id, description: `Robot ${tag}`, role: "tenant_admin" }, 201);
    for (const key of [admin.key, robotKey.key]) {
      const api = keyed(request, key);
      for (const [method, path, data] of [
        ["POST", "/admin/api-keys", { kind: "personal", description: "another" }],
        ["PATCH", `/admin/api-keys/${admin.id}`, { role: "tenant_admin" }],
        ["POST", `/admin/api-keys/${admin.id}/extend`, { days: 30 }],
        ["POST", `/admin/api-keys/${robotKey.id}/revoke`, undefined],
        ["DELETE", `/admin/api-keys/${robotKey.id}`, undefined],
        ["POST", "/admin/service-accounts", { name: "Another" }],
        ["PATCH", `/admin/service-accounts/${robot.id}`, { role: "tenant_admin" }],
        ["DELETE", `/admin/service-accounts/${robot.id}`, undefined],
      ] as const) {
        await expectDetail(api, method, path, data, 403, MANAGE);
      }
      // Reading them is fine for an admin key.
      expect((await api.get<Key[]>("/admin/api-keys")).length).toBe(2);
      expect((await api.get<Account[]>("/admin/service-accounts")).map((row) => row.id)).toEqual([robot.id]);
    }
    // Nothing changed.
    expect((await ws.api.get<Key[]>("/admin/api-keys")).map((key) => key.status)).toEqual(["active", "active"]);
    const asRobot = keyed(request, robotKey.key);
    for (const path of ["/api/me/vault", "/api/me/schedules"]) {
      await expectDetail(asRobot, "GET", path, undefined, 403, "Service accounts have no personal settings");
    }
    expect(await status(keyed(request, admin.key), "GET", "/api/me/vault")).toBe(200);
    // A key belongs to its workspace: naming another changes nothing.
    const other = await workspaceOfOne(standins, apiAs);
    const theirs = await publishedAgent(other.api, `Theirs ${tag}`);
    const response = await request.get(`${API_URL}/admin/agents`, { headers: { Authorization: `Bearer ${admin.key}`, "X-Platform-Tenant-Id": other.tenantId } });
    expect(JSON.stringify(await response.json().catch(() => ({})))).not.toContain(theirs.id);
    expect(await status(keyed(request, admin.key), "GET", `/admin/agents/${theirs.id}`)).toBe(404);
  });
});

test.describe("the public API", () => {
  test("[APIKEYS-005] the Public API page runs a flow's team with a key; keys run teams through the API and pick up a run again", async ({ request, pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("p").slice(-6);
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/public-api"));
    await expectRendered(page);
    await expect(page.getByText("No published flows yet. Publish a flow first.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();

    const agent = await publishedAgent(ws.api, `Agent ${tag}`);
    const team = await publishedTeam(ws.api, agent.id, `Desk ${tag}`);
    const flow = await teamFlow(ws.api, team.id, `Front door ${tag}`);
    const key = await ws.api.post<Created>("/admin/api-keys", { kind: "personal", description: `Public ${tag}`, role: "tenant_admin" }, 201);
    await page.reload();
    await expectRendered(page);
    await expect(page.locator("#testbed-workflow")).toHaveValue(flow.id);
    await expect(page.locator("#testbed-team option")).toHaveText([`Answer: ${team.name}`]);
    const message = page.getByPlaceholder("Message");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText("Paste an API key first.")).toBeVisible();
    await page.getByLabel("Service account token").fill(key.key);
    await message.fill("#reply hello from the public API");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText("hello from the public API")).toBeVisible();
    await expect(page.getByText("Done", { exact: true })).toBeVisible();
    const sessionLabel = page.getByText(/^session [0-9a-f]{8}…$/);
    await expect(sessionLabel).toBeVisible();
    // The next message continues the same conversation.
    await message.fill("#reply and again");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText("and again")).toBeVisible();
    await page.getByRole("button", { name: "Show cURL" }).click();
    const curl = page.locator("pre").filter({ hasText: "/api/v1/public/runs" });
    await expect(curl).toContainText(`${API_URL}/api/v1/public/runs`);
    await expect(curl).toContainText(`workflow_id=${flow.id}`);
    await expect(curl).toContainText(`team_id=${team.id}`);
    await expect(curl).toContainText("session_id=");
    await page.getByRole("button", { name: "Hide cURL" }).click();

    // The route itself: a conversation started, continued, or started again.
    const api = keyed(request, key.key);
    const first = await publicRun(api, { message: "#reply one", workflow_id: flow.id, team_id: team.id });
    expect(first.status, first.body).toBe(200);
    expect(first.events[0]).toMatchObject({ event: "SessionStarted", session_id: first.sessionId, new_session: true });
    expect(answer(first.events)).toBe("one");
    const next = await publicRun(api, { message: "#reply two", workflow_id: flow.id, team_id: team.id, session_id: first.sessionId });
    expect(next.sessionId).toBe(first.sessionId);
    expect(next.events[0]).toMatchObject({ new_session: false });
    expect(answer(next.events)).toBe("two");
    const fresh = await publicRun(api, { message: "#reply three", workflow_id: flow.id, team_id: team.id, session_id: first.sessionId, new_session: "true" });
    expect(fresh.sessionId).not.toBe(first.sessionId);
    // What it refuses.
    const other = await publishedTeam(ws.api, agent.id, `Other ${tag}`);
    for (const [data, code, detail] of [
      [{ message: "x", workflow_id: flow.id, team_id: other.id }, 404, "Team is not a step in this published workflow"],
      [{ message: "   ", workflow_id: flow.id, team_id: team.id }, 400, "message must not be empty"],
    ] as const) {
      const refused = await publicRun(api, data);
      expect(refused.status, refused.body).toBe(code);
      expect(JSON.parse(refused.body).detail).toBe(detail);
    }
    expect((await publicRun(keyed(request, "agno_pat_nope"), { message: "x", workflow_id: flow.id, team_id: team.id })).status).toBe(401);
    // A member's key: only flows or teams they hold, and only their own conversations.
    const robot = await ws.api.post<Account>("/admin/service-accounts", { name: `Robot ${tag}`, role: "end_user" }, 201);
    const robotKey = keyed(request, (await ws.api.post<Created>("/admin/api-keys", { kind: "service_account", service_account_id: robot.id, description: `Robot ${tag}` }, 201)).key);
    const unassigned = await publicRun(robotKey, { message: "x", workflow_id: flow.id, team_id: team.id });
    expect(unassigned.status).toBe(403);
    expect(JSON.parse(unassigned.body).detail).toBe("Team is not assigned to this user");
    const desk = await wing(ws.api, { name: `Desk wing ${tag}`, members: [{ target_type: "team", config_id: team.id }] });
    await ws.api.patch(`/admin/service-accounts/${robot.id}`, { wing_ids: [desk.id] });
    const allowed = await publicRun(robotKey, { message: "#reply robot here", workflow_id: flow.id, team_id: team.id });
    expect(answer(allowed.events)).toBe("robot here");
    const borrowed = await publicRun(robotKey, { message: "x", workflow_id: flow.id, team_id: team.id, session_id: first.sessionId });
    expect(borrowed.status).toBe(403);
    expect(JSON.parse(borrowed.body).detail).toBe("Session belongs to another user");

    // A key runs a team through the run routes, in the background, and picks the run up again.
    const steady = await openRun(api, "team", team.id, "#slow 3 #reply worth picking up");
    const early = await steady.until((events) => events.some((e) => typeof e.run_id === "string" && /RunContent$/.test(e.event ?? "")));
    const runId = early.find((e) => typeof e.run_id === "string")!.run_id!;
    await steady.drop();
    const resumed = await api.raw("POST", `/v1/teams/tenant-team/runs/${runId}/resume`, { multipart: { session_id: steady.sessionId, team_config_id: team.id } });
    expect(resumed.status()).toBe(200);
    const rest = parseEvents(await resumed.text());
    expect(rest.find((e) => /RunCompleted$/.test(e.event ?? "") && e.run_id === runId)?.content).toBe("worth picking up");
    // Someone else can't pick it up.
    const notMine = await robotKey.raw("POST", `/v1/teams/tenant-team/runs/${runId}/resume`, { multipart: { session_id: steady.sessionId, team_config_id: team.id } });
    expect(notMine.status()).toBeGreaterThanOrEqual(400);

    // The API Builder on the keys page writes the command; the key never appears in it.
    await page.goto(at("/admin/api-keys"));
    await expectRendered(page);
    const builder = page.getByRole("region", { name: "API Builder" });
    await builder.getByLabel("Key").selectOption({ label: `Public ${tag} · ${key.key_prefix}` });
    await builder.getByLabel("Endpoint").selectOption({ label: "Run a team · POST /v1/wings/{wing}/teams/{team}/runs" });
    await expect(builder.getByText(/^Still needed: /)).toBeVisible();
    await builder.getByLabel("Wing").selectOption({ label: desk.name });
    await builder.getByLabel("Team").selectOption({ label: team.name });
    await builder.getByLabel("Message").fill("Hello there");
    const command = builder.getByLabel("curl command");
    await expect(command).toContainText(`${API_URL}/v1/wings/${desk.slug}/teams/${team.slug}/runs`);
    await expect(command).toContainText("$ATLAS_API_KEY");
    await expect(command).not.toContainText(key.key);
    await expect(builder.getByRole("button", { name: "Copy" })).toBeEnabled();
  });
});

test.describe("the MCP server", () => {
  test("[APIKEYS-006] turn the MCP server on; a client with MCP access lists what it may run, runs it, sees its sessions and cancels its own runs", async ({ request, pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("c").slice(-6);
    const agent = await publishedAgent(ws.api, `Agent ${tag}`);
    const team = await publishedTeam(ws.api, agent.id, `Desk ${tag}`);
    const hidden = await publishedTeam(ws.api, agent.id, `Hidden ${tag}`);
    const flow = await teamFlow(ws.api, team.id, `Front door ${tag}`);
    const robot = await ws.api.post<Account>("/admin/service-accounts", { name: `Robot ${tag}`, role: "end_user" }, 201);
    const make = async (extra: Record<string, unknown>) => (await ws.api.post<Created>("/admin/api-keys", { description: unique("mcp"), ...extra }, 201)).key;
    const client = keyed(request, await make({ kind: "service_account", service_account_id: robot.id, mcp: true }));
    const noMcp = keyed(request, await make({ kind: "service_account", service_account_id: robot.id }));
    const adminNoMcp = keyed(request, await make({ kind: "personal", role: "tenant_admin" }));
    const adminMcp = keyed(request, await make({ kind: "personal", role: "tenant_admin", mcp: true }));
    const reader = keyed(request, await make({ kind: "personal", role: "tenant_admin", mcp: true, read_only: true }));

    // Off: nobody gets in.
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/mcp"));
    await expectRendered(page);
    await expect(page.getByText("disabled", { exact: true })).toBeVisible();
    await expect(page.getByText(`${API_URL}/mcp`, { exact: true })).toBeVisible();
    await expect(page.getByText("Streamable HTTP endpoint (MCP 2025-03-26)")).toBeVisible();
    expect((await rpc(client, "initialize")).text).toContain("MCP is disabled for this tenant");
    expect((await rpc(ws.api, "initialize")).status).toBe(403);
    await page.getByRole("button", { name: "Enable server" }).click();
    await expect(page.getByText("ready", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Disable server" })).toBeVisible();
    expect(await ws.api.get("/admin/mcp")).toMatchObject({ enabled: true, status: "ready", endpoint: "/mcp", required_scopes: ["mcp:access", "mcp:read", "mcp:run", "mcp:sessions:read"] });

    // Who gets in: a key with MCP access (whatever its role), or a signed-in admin.
    const init = await rpc(client, "initialize");
    expect(init.body).toEqual({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "Atlas tenant MCP gateway", version: "1.0" } } });
    expect((await rpc(ws.api, "ping")).body).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect((await rpc(adminMcp, "ping")).status).toBe(200);
    for (const api of [noMcp, adminNoMcp]) {
      const refused = await rpc(api, "ping");
      expect(refused.status).toBe(403);
      expect(refused.text).toContain("mcp:access scope is required");
    }
    expect((await rpc(reader, "ping")).text).toContain("This API key is read only");
    const member = await addPerson(ws.api, apiAs, "end_user", "Sam");
    expect((await rpc(member.api, "ping")).text).toContain("mcp:access scope is required");
    await member.api.refused("PATCH", "/admin/mcp", 403, { enabled: false });
    await member.api.refused("GET", "/admin/mcp", 403);

    // The protocol.
    const listed = await rpc(client, "tools/list");
    expect((listed.body!.result!.tools as { name: string }[]).map((item) => item.name)).toEqual([
      "atlas_list_agents",
      "atlas_list_teams",
      "atlas_list_workflows",
      "atlas_run_agent",
      "atlas_run_team",
      "atlas_run_workflow",
      "atlas_list_sessions",
      "atlas_cancel_run",
    ]);
    expect((await rpc(client, "notifications/initialized", undefined, null)).status).toBe(204);
    expect((await rpc(client, "resources/list")).body!.error).toEqual({ code: -32601, message: "Method not found" });
    const notObject = await client.raw("POST", "/mcp", { data: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "atlas_list_teams", arguments: [1] } } });
    expect((await notObject.json()).error).toEqual({ code: -32602, message: "arguments must be an object" });
    expect(await toolError(client, "atlas_nope")).toBe("Unknown MCP tool: atlas_nope");
    expect(await toolError(client, "atlas_run_team", { config_id: "nope", message: "x" })).toBe("config_id must be a UUID and message is required");

    // What it may run, and nothing more.
    type Resource = { id: string; name: string; slug: string };
    for (const name of ["atlas_list_agents", "atlas_list_teams", "atlas_list_workflows"]) expect(await toolValue(client, name)).toEqual([]);
    expect(await toolError(client, "atlas_run_team", { config_id: team.id, message: "x" })).toBe("Team is not assigned to this user");
    const desk = await wing(ws.api, { name: `Desk wing ${tag}`, members: [{ target_type: "team", config_id: team.id }, { target_type: "workflow", config_id: flow.id }] });
    await ws.api.patch(`/admin/service-accounts/${robot.id}`, { wing_ids: [desk.id] });
    expect((await toolValue<Resource[]>(client, "atlas_list_teams")).map((row) => row.id)).toEqual([team.id]);
    expect((await toolValue<Resource[]>(client, "atlas_list_workflows")).map((row) => row.id)).toEqual([flow.id]);
    expect(await toolValue(client, "atlas_list_agents")).toEqual([]);
    expect(await toolError(client, "atlas_run_agent", { config_id: agent.id, message: "x" })).toBe("Agents can be run only by admins or from a wing dashboard that allows them");
    expect(await toolError(client, "atlas_run_team", { config_id: hidden.id, message: "x" })).toBe("Team is not assigned to this user");
    // An admin sees everything published.
    expect((await toolValue<Resource[]>(ws.api, "atlas_list_teams")).map((row) => row.id).sort()).toEqual([team.id, hidden.id].sort());
    expect((await toolValue<Resource[]>(adminMcp, "atlas_list_agents")).map((row) => row.id)).toEqual([agent.id]);

    // Runs.
    const session = `mcp-${tag}`;
    const ran = await toolValue<{ session_id: string; result: { content: string; status: string; run_id: string } }>(client, "atlas_run_team", { config_id: team.id, message: "#reply through MCP", session_id: session });
    expect(ran).toMatchObject({ session_id: session, result: { content: "through MCP", status: "RunCompleted" } });
    const flowRun = await toolValue<{ result: { content: string } }>(client, "atlas_run_workflow", { config_id: flow.id, message: "#reply a flow through MCP" });
    expect(flowRun.result.content).toContain("a flow through MCP");
    expect(await toolError(ws.api, "atlas_run_team", { config_id: team.id, message: "x", session_id: session })).toBe("Session belongs to another user");
    expect(await toolError(client, "atlas_run_team", { config_id: NOWHERE, message: "x" })).toBe("Published team not found");
    // Sessions: its own; an admin sees everyone's.
    type Session = { id: string; target_type: string; user_id: string; status: string; last_run_id: string };
    const mine = await toolValue<Session[]>(client, "atlas_list_sessions");
    expect(mine.find((row) => row.id === session)).toMatchObject({ target_type: "team", user_id: `sa:${robot.id}`, status: "completed", last_run_id: ran.result.run_id });
    expect(mine.every((row) => row.user_id === `sa:${robot.id}`)).toBe(true);
    await toolValue(ws.api, "atlas_run_team", { config_id: team.id, message: "#reply the admin's own" });
    expect((await toolValue<Session[]>(client, "atlas_list_sessions")).length).toBe(mine.length);
    expect((await toolValue<Session[]>(ws.api, "atlas_list_sessions")).length).toBeGreaterThan(mine.length);

    // Cancel its own run in flight; never someone else's.
    const slow = await openRun(client, "team", team.id, "#slow 20 #reply a slow answer");
    const early = await slow.until((events) => events.some((e) => typeof e.run_id === "string" && /RunContent$/.test(e.event ?? "")));
    const runId = early.find((e) => typeof e.run_id === "string")!.run_id!;
    expect(await toolError(adminMcp, "atlas_cancel_run", { run_id: runId, session_id: slow.sessionId, kind: "team", config_id: team.id })).toBe("Run not found");
    expect(await toolError(client, "atlas_cancel_run", { run_id: runId, session_id: slow.sessionId, kind: "robot", config_id: team.id })).toBe("kind must be agent, team, or workflow");
    expect(await toolValue(client, "atlas_cancel_run", { run_id: runId, session_id: slow.sessionId, kind: "team", config_id: team.id })).toEqual({ ok: true, run_id: runId, status: "cancelled" });
    expect((await slow.rest()).map((e) => e.event ?? "").some((name) => /RunCancelled$/.test(name))).toBe(true);
    expect(await toolError(client, "atlas_cancel_run", { run_id: runId })).toBe("run_id, session_id, kind, and config_id are required");

    // Another workspace's client sees none of it.
    const other = await workspaceOfOne(standins, apiAs);
    await other.api.patch("/admin/mcp", { enabled: true });
    expect(await toolValue(other.api, "atlas_list_teams")).toEqual([]);
    expect(await toolError(other.api, "atlas_run_team", { config_id: team.id, message: "x" })).toBe("Published team not found");

    // Off again: refused, even for the client that just ran.
    await page.getByRole("button", { name: "Disable server" }).click();
    await expect(page.getByText("disabled", { exact: true })).toBeVisible();
    expect((await rpc(client, "ping")).text).toContain("MCP is disabled for this tenant");
    expect((await ws.api.patch<{ enabled: boolean }>("/admin/mcp", { enabled: true })).enabled).toBe(true);
  });
});
