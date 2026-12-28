/**
 * Memory: shared memory groups of people, things and facts. Agents and teams with
 * Memory learning on add what a model reads in a person's conversation (the scripted
 * model answers with a queued set of facts); with Memory retrieval on they recall the
 * closest facts the person may see. Learned facts stay with that person until an admin
 * approves sharing them. Admins manage groups and facts; each person sees and forgets
 * their own. The Personal memories tab manages Agno's per-person memories. Every test
 * has a workspace of its own, so counts are exact.
 */
import type { Page } from "@playwright/test";

import { Api, type OutboxEntry, type Standins } from "../../support/api";
import { addPerson, publishedAgent, publishedFlow, publishedTeam, runAgent, runFlow, runTeam, unique, workspaceOfOne } from "../../support/build";
import { API_URL } from "../../support/env";
import { at, expect, expectRendered, test } from "../../support/fixtures";

type Group = {
  id: string;
  slug: string;
  name: string;
  description: string;
  is_default: boolean;
  shared_facts: number;
  personal_facts: number;
  requested: number;
  outdated: number;
  entities: number;
  people: number;
  used_by: number;
  customized: boolean;
  used_by_list: { id: string; name: string; kind: string; learning: boolean; retrieval: boolean }[];
};
type Fact = {
  id: string;
  group_id: string;
  fact: string;
  kind: string;
  subject: string | null;
  relation: string;
  object: string | null;
  scope: "shared" | "personal";
  owner_user_id: string | null;
  owner_label: string | null;
  origin: string;
  source_type: string | null;
  source_id: string | null;
  source_name: string | null;
  source_activity_id: string | null;
  share_status: string;
  share_note: string;
  replaces_id: string | null;
  replaces_fact: string | null;
  share_decided_by: string | null;
  invalid_at: string | null;
  embedded: boolean;
  use_count: number;
  created_by: string;
};
type Request = Fact & { group_name: string };
type Page_<T> = { items: T[]; total: number };
type Settings = { values: Record<string, number | string>; defaults: Record<string, number | string>; changed: string[] };
type Entity = { id: string; name: string; kind: string; summary: string; facts: number };
type Audit = { action: string; actor_label: string; group_id: string | null; group_name: string | null; details: Record<string, unknown> };
type MyFact = { id: string; fact: string; kind: string; group_name: string; source_name: string | null; share_status: string };
type Learned = {
  entities?: { name: string; kind?: string; summary?: string }[];
  facts?: { fact: string; kind?: string; subject?: string; relation?: string; object?: string; about?: "person" | "everyone"; replaces?: number }[];
  outdated?: number[];
};
type ModelBody = { last_user?: string; system?: string };
type AgnoMemory = { memory_id: string; memory: string; topics?: string[] | null; user_id: string };

const G = "/admin/memory";
const ME = "/api/me/memory";
const NOWHERE = "00000000-0000-4000-8000-000000000000";
/** In every learning call's instructions, whatever the group's prompt says. */
const LEARNING = "- entities: the people, organisations";

async function expectDetail(api: Api, method: string, path: string, data: unknown, status: number, detail?: string | RegExp) {
  const response = await api.raw(method, path, { data });
  const text = await response.text();
  expect(response.status(), `${method} ${path}: ${text}`).toBe(status);
  if (typeof detail === "string") expect((JSON.parse(text) as { detail: unknown }).detail).toBe(detail);
  if (detail instanceof RegExp) expect(String((JSON.parse(text) as { detail: unknown }).detail)).toMatch(detail);
}

async function defaultGroup(admin: Api): Promise<Group> {
  const found = (await admin.get<Group[]>(`${G}/groups`)).find((row) => row.is_default);
  return admin.get<Group>(`${G}/groups/${found!.id}`);
}

/** Memory learning and retrieval for an agent or team (its group, or the default), published. */
async function withMemory(admin: Api, kind: "agents" | "teams", id: string, memory: { learning?: boolean; retrieval?: boolean; group?: string | null }) {
  await admin.patch(`/admin/${kind}/${id}`, {
    settings: { memory_learning: Boolean(memory.learning), memory_retrieval: Boolean(memory.retrieval), memory_group_id: memory.group ?? null },
  });
  await admin.post(`/admin/${kind}/${id}/publish`, undefined, 200);
}

/** What the model answers when it reads a conversation that has this text. */
async function learns(standins: Standins, when: string, answer: Learned | string) {
  const text = typeof answer === "string" ? answer : JSON.stringify({ entities: [], facts: [], outdated: [], ...answer });
  await standins.queueModel([{ when, text }]);
}

/** Nothing worth remembering in the conversation with this text. */
async function quiet(standins: Standins, text: string) {
  await learns(standins, `Person: ${text}`, {});
}

function bodies(entries: OutboxEntry[]): ModelBody[] {
  return entries.filter((entry) => entry.note !== "embeddings").map((entry) => (entry.body ?? {}) as ModelBody);
}

async function learningCalls(standins: Standins, text: string): Promise<ModelBody[]> {
  return bodies(await standins.outbox("model")).filter((body) => body.system?.includes(LEARNING) && body.last_user?.includes(text));
}

/** The calls of a run itself (not learning) whose newest message has this text. */
async function runCalls(standins: Standins, text: string): Promise<ModelBody[]> {
  return bodies(await standins.outbox("model")).filter((body) => !body.system?.includes(LEARNING) && body.last_user?.includes(text));
}

async function facts(admin: Api, groupId: string, query = ""): Promise<Page_<Fact>> {
  return admin.get<Page_<Fact>>(`${G}/groups/${groupId}/facts${query}`);
}

/** The group's current facts once there are this many. */
async function factsOnce(admin: Api, groupId: string, count: number, query = ""): Promise<Fact[]> {
  let found: Page_<Fact> = { items: [], total: 0 };
  await expect
    .poll(async () => {
      found = await facts(admin, groupId, query);
      return found.total;
    }, { timeout: 20_000 })
    .toBe(count);
  return found.items;
}

async function activityWith(admin: Api, text: string): Promise<{ id: string; name: string }> {
  let found: { id: string; name: string } | undefined;
  await expect
    .poll(async () => {
      found = (await admin.get<{ items: { id: string; name: string }[] }>(`/admin/activities?q=${encodeURIComponent(text)}`)).items[0];
      return Boolean(found);
    })
    .toBe(true);
  return found!;
}

/** A guest's run of a public team (the customer chat page and embeds use this). */
async function guestRun(slug: string, teamSlug: string, message: string): Promise<number> {
  const form = new FormData();
  form.set("message", message);
  form.set("session_id", crypto.randomUUID());
  const response = await fetch(`${API_URL}/public/t/${slug}/teams/${teamSlug}/runs`, { method: "POST", body: form });
  await response.text();
  return response.status;
}

function tab(page: Page, name: string | RegExp) {
  return page.getByRole("tab", { name, exact: typeof name === "string" });
}

function stat(page: Page, label: string) {
  return page.locator("p.th-label", { hasText: new RegExp(`^${label}$`) }).locator("..");
}

function factRows(page: Page) {
  return page.getByRole("list", { name: "Facts" }).getByRole("listitem");
}

test.describe("memory groups", () => {
  test("[MEMORY-001] create memory groups on the page, rename them and change their settings", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("m").slice(-6);
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/memory"));
    await expectRendered(page);
    // Every workspace starts with its default group.
    await expect(page.getByText("1 group · at most 20")).toBeVisible();
    const groups = page.getByRole("list", { name: "Memory groups" }).getByRole("listitem");
    await expect(groups).toHaveCount(1);
    await expect(groups.first()).toContainText("Workspace memory");
    await expect(groups.first()).toContainText("Default");
    await expect(groups.first()).toContainText("Not used");
    await expect(groups.first()).toContainText("workspace · Shared by every agent and team that doesn't choose another group.");

    // New group: checked before sending; the URL name follows the name until edited.
    await page.getByRole("button", { name: "New group" }).click();
    const form = page.getByRole("form", { name: "New memory group" });
    await form.getByRole("button", { name: "Create group" }).click();
    await expect(page.getByRole("alert")).toHaveText("Give the group a name.");
    await page.locator("#mem-name").fill(`Sales Floor ${tag}!`);
    await expect(page.locator("#mem-slug")).toHaveValue(`sales-floor-${tag}`);
    await page.locator("#mem-slug").fill("-Bad");
    await expect(page.locator("#mem-slug")).toHaveValue("-bad");
    await form.getByRole("button", { name: "Create group" }).click();
    await expect(page.getByRole("alert")).toHaveText("URL name: Use 2–63 lower-case letters, numbers or dashes, starting with a letter or number.");
    await page.locator("#mem-slug").fill("workspace");
    await page.locator("#mem-description").fill("What the sales agents learn.");
    await form.getByRole("button", { name: "Create group" }).click();
    await expect(page.getByRole("alert")).toHaveText(/^409: There is already a memory group called workspace$/);
    await page.locator("#mem-slug").fill(`sales-${tag}`);
    await form.getByRole("button", { name: "Create group" }).click();
    await expect(page).toHaveURL(/\/admin\/memory\/[0-9a-f-]{36}$/);
    await expectRendered(page);
    const id = page.url().split("/").pop()!;
    await expect(page.getByRole("heading", { name: `Sales Floor ${tag}!` })).toBeVisible();
    await expect(page.getByText(`sales-${tag} · What the sales agents learn.`)).toBeVisible();
    for (const [label, value] of [["Shared facts", "0"], ["Personal facts", "0"], ["Waiting to be shared", "0"], ["People & things", "0"], ["Used by", "0 agents and teams"]]) {
      await expect(stat(page, label)).toContainText(value);
    }
    await expect(page.getByText("Nothing remembered yet. Turn on Memory learning for an agent or team, or add a fact.")).toBeVisible();
    // Deleting asks first.
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe(`Delete Sales Floor ${tag}! and everything it remembers?`);
      void dialog.dismiss();
    });
    await page.getByRole("button", { name: "Delete group" }).click();
    await expect(page).toHaveURL(new RegExp(`/admin/memory/${id}$`));

    // Settings: name and description.
    await tab(page, "Settings").click();
    await page.locator("#mem-edit-name").fill(" ");
    await page.getByRole("button", { name: "Save name and description" }).click();
    await expect(page.getByRole("alert")).toHaveText("Give the group a name.");
    await page.locator("#mem-edit-name").fill(`Sales ${tag}`);
    await page.locator("#mem-edit-description").fill("Leads and accounts.");
    await page.getByRole("button", { name: "Save name and description" }).click();
    await expect(page.getByRole("status")).toHaveText("Saved");
    await expect(page.getByRole("heading", { name: `Sales ${tag}` })).toBeVisible();
    await expect(page.getByText(`sales-${tag} · Leads and accounts.`)).toBeVisible();

    // The ten settings: defaults, checks, save, restore.
    await expect(page.locator("#mem-prompt")).toHaveValue(/^You read part of a conversation between a person and an AI assistant/);
    await expect(page.getByText(/^[\d,]+ of 12,000 characters used$/)).toBeVisible();
    await page.getByText("Show the default prompt").click();
    await expect(page.locator("details pre")).toContainText("Never keep secrets: passwords, keys, tokens");
    const save = page.getByRole("button", { name: "Save settings" });
    await expect(save).toBeDisabled();
    await expect(page.getByRole("button", { name: "Restore defaults" })).toBeDisabled();
    const field = (key: string) => page.locator(`#mem-${key}`);
    const hint = (key: string) => field(key).locator("xpath=following-sibling::*[1]");
    await expect(hint("max_facts")).toHaveText("Default");
    await page.locator("#mem-prompt").fill("Too short");
    await expect(page.getByText(/characters used · Write at least 20 characters\.$/)).toBeVisible();
    await expect(save).toBeDisabled();
    await page.locator("#mem-prompt").fill(`Keep only what ${tag} customers decided, one sentence each.`);
    for (const [key, bad, message] of [
      ["temperature", "1.5", "Between 0 and 1."],
      ["max_response_tokens", "100", "Between 256 and 16,384."],
      ["recent_messages", "2.5", "A whole number."],
      ["chars_per_message", "199", "Between 200 and 20,000."],
      ["tool_results_per_message", "101", "Between 0 and 100."],
      ["chars_per_tool_result", "99", "Between 100 and 20,000."],
      ["total_excerpt_chars", "50001", "Between 1,000 and 50,000."],
      ["max_facts", "0", "Between 1 and 50."],
      ["max_retrieval_chars", "", "Between 500 and 30,000."],
    ] as const) {
      await field(key).fill(bad);
      await expect(hint(key), key).toHaveText(message);
      await expect(save).toBeDisabled();
    }
    const good: Record<string, string> = {
      temperature: "0.2",
      max_response_tokens: "4096",
      recent_messages: "4",
      chars_per_message: "2000",
      tool_results_per_message: "0",
      chars_per_tool_result: "1800",
      total_excerpt_chars: "9000",
      max_facts: "3",
      max_retrieval_chars: "6000",
    };
    for (const [key, value] of Object.entries(good)) await field(key).fill(value);
    await expect(hint("max_facts")).toHaveText("Default 8");
    await expect(hint("chars_per_tool_result")).toHaveText("Default");
    await expect(page.getByText("0 leaves tool results out")).toBeVisible();
    await save.click();
    await expect(page.getByRole("status")).toHaveText("Settings saved");
    await expect(page.getByText("Custom settings")).toBeVisible();
    const saved = await admin.get<Settings>(`${G}/groups/${id}/settings`);
    expect(saved.values).toMatchObject({ temperature: 0.2, max_response_tokens: 4096, recent_messages: 4, chars_per_message: 2000, tool_results_per_message: 0, total_excerpt_chars: 9000, max_facts: 3, extraction_prompt: `Keep only what ${tag} customers decided, one sentence each.` });
    expect(saved.changed).toEqual(["chars_per_message", "extraction_prompt", "max_facts", "max_response_tokens", "recent_messages", "temperature", "tool_results_per_message", "total_excerpt_chars"]);
    // Unsaved edits go back with Reload.
    await field("max_facts").fill("9");
    await page.getByRole("button", { name: "Reload saved settings" }).click();
    await expect(page.getByRole("status")).toHaveText("Reloaded the saved settings");
    await expect(field("max_facts")).toHaveValue("3");
    // Restore defaults, confirmed; the group keeps what it remembers.
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe("Restore the default settings? Memories are kept.");
      void dialog.dismiss();
    });
    await page.getByRole("button", { name: "Restore defaults" }).click();
    await expect(field("max_facts")).toHaveValue("3");
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Restore defaults" }).click();
    await expect(page.getByRole("status")).toHaveText("Defaults restored");
    await expect(field("max_facts")).toHaveValue("8");
    await expect(page.getByText("Custom settings")).toHaveCount(0);
    expect((await admin.get<Settings>(`${G}/groups/${id}/settings`)).changed).toEqual([]);

    // Used by: an agent that learns into it, chosen on the agent's page.
    await expect(page.getByText("No agent or team uses this group yet. Turn on Memory learning or retrieval in their settings and choose this group.")).toBeVisible();
    const agent = await publishedAgent(admin, `Closer ${tag}`);
    await page.goto(at(`/admin/agents/${agent.id}`));
    await expectRendered(page);
    const section = page.locator("section").filter({ has: page.getByRole("heading", { name: "Memory", exact: true }) });
    await expect(section).toContainText("Off");
    await expect(section.locator("#agent-memory-group")).toHaveCount(0);
    await section.getByRole("switch", { name: /Memory learning/ }).check();
    await expect(section).toContainText("Learns");
    await expect(section.locator("#agent-memory-group option")).toHaveText(["Workspace memory (default)", `Sales ${tag}`]);
    await section.getByRole("switch", { name: /Memory retrieval/ }).check();
    await expect(section).toContainText("Learns and recalls");
    await section.getByRole("switch", { name: /Memory learning/ }).uncheck();
    await expect(section).toContainText("Recalls");
    await section.getByRole("switch", { name: /Memory learning/ }).check();
    await section.locator("#agent-memory-group").selectOption({ label: `Sales ${tag}` });
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect
      .poll(async () => (await admin.get<{ draft: { settings: Record<string, unknown> } | null }>(`/admin/agents/${agent.id}`)).draft?.settings)
      .toMatchObject({ memory_learning: true, memory_retrieval: true, memory_group_id: id });
    await page.goto(at(`/admin/memory/${id}`));
    await expectRendered(page);
    await expect(stat(page, "Used by")).toContainText("1 agent or team");
    await tab(page, "Settings").click();
    const usedBy = page.getByRole("list", { name: "Used by" }).getByRole("listitem");
    await expect(usedBy).toHaveText([`${agent.name}agentlearnsrecalls`]);
    await expect(usedBy.getByRole("link")).toHaveAttribute("href", new RegExp(`/admin/agents/${agent.id}$`));
    // A group in use can't be deleted.
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Delete group" }).click();
    await expect(page.getByRole("alert")).toHaveText(new RegExp(`^409: Still used by ${agent.name}\\. Choose another group there first\\.$`));

    // The groups list shows it; an unused group is deleted from its page.
    const spare = await admin.post<Group>(`${G}/groups`, { name: `Spare ${tag}` }, 201);
    expect(spare.slug).toBe(`spare-${tag}`);
    await page.goto(at("/admin/memory"));
    await expectRendered(page);
    await expect(page.getByText("3 groups · at most 20")).toBeVisible();
    await expect(groups).toHaveCount(3);
    await expect(groups.nth(1)).toContainText(`Sales ${tag}`);
    await expect(groups.nth(1)).not.toContainText("Not used");
    await expect(groups.nth(2)).toContainText(`Spare ${tag}`);
    await page.getByRole("link", { name: `Open Spare ${tag}` }).click();
    await expect(page).toHaveURL(new RegExp(`/admin/memory/${spare.id}$`));
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Delete group" }).click();
    await expect(page).toHaveURL(/\/admin\/memory$/);
    await expect(groups).toHaveCount(2);
    // The default group has no delete button.
    await groups.first().getByRole("link").first().click();
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "Workspace memory" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Delete group" })).toHaveCount(0);
  });

  test("[MEMORY-001] the API: names, at most 20 groups, settings, admins only, nothing across workspaces", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("m").slice(-6);
    const fallback = await defaultGroup(admin);
    expect(fallback).toMatchObject({ slug: "workspace", name: "Workspace memory", is_default: true, used_by: 0, customized: false, used_by_list: [] });

    await expectDetail(admin, "POST", `${G}/groups`, { name: "   " }, 422, "The name is empty");
    await expectDetail(admin, "POST", `${G}/groups`, { name: "" }, 422);
    await expectDetail(admin, "POST", `${G}/groups`, { name: "x".repeat(81) }, 422);
    await expectDetail(admin, "POST", `${G}/groups`, { name: "Ok", slug: "-bad" }, 422, "The URL name is 2–63 lower-case letters, numbers or dashes, starting with a letter or number");
    await expectDetail(admin, "POST", `${G}/groups`, { name: "Ok", slug: "workspace" }, 409, "There is already a memory group called workspace");
    // A one-letter name still gets a URL name.
    expect((await admin.post<Group>(`${G}/groups`, { name: "Q" }, 201)).slug).toBe("memory-q");
    const made = await admin.post<Group>(`${G}/groups`, { name: `  Night   shift ${tag} `, slug: ` NIGHT-${tag} `, description: "  The night team.  " }, 201);
    expect(made).toMatchObject({ name: `Night shift ${tag}`, slug: `night-${tag}`, description: "The night team.", is_default: false, shared_facts: 0, used_by: 0 });
    // Renaming keeps the URL name.
    expect(await admin.patch<Group>(`${G}/groups/${made.id}`, { name: "Nights", description: "" })).toMatchObject({ name: "Nights", slug: `night-${tag}`, description: "" });
    await expectDetail(admin, "PATCH", `${G}/groups/${made.id}`, { name: "  " }, 422, "The name is empty");
    await expectDetail(admin, "PATCH", `${G}/groups/${NOWHERE}`, { name: "x" }, 404, "Memory group not found");

    // Settings: only changes are kept; bad values are refused; defaults come back.
    const settings = await admin.get<Settings>(`${G}/groups/${made.id}/settings`);
    expect(settings.values).toEqual(settings.defaults);
    expect(settings.defaults).toMatchObject({ temperature: 0, max_response_tokens: 8192, recent_messages: 6, chars_per_message: 3000, tool_results_per_message: 30, chars_per_tool_result: 1800, total_excerpt_chars: 12000, max_facts: 8, max_retrieval_chars: 6000 });
    for (const bad of [{ temperature: 2 }, { max_facts: 0 }, { max_facts: 51 }, { extraction_prompt: "short" }, { extraction_prompt: "x".repeat(12_001) }, { recent_messages: 1.5 }]) {
      await expectDetail(admin, "PUT", `${G}/groups/${made.id}/settings`, { ...settings.values, ...bad }, 422);
    }
    const changed = await admin.put<Settings>(`${G}/groups/${made.id}/settings`, { ...settings.values, max_facts: 2, temperature: 0.5 });
    expect(changed.changed).toEqual(["max_facts", "temperature"]);
    expect((await admin.get<Group>(`${G}/groups/${made.id}`)).customized).toBe(true);
    // Saving the defaults back is the same as having none.
    expect((await admin.put<Settings>(`${G}/groups/${made.id}/settings`, settings.values)).changed).toEqual([]);
    expect((await admin.get<Group>(`${G}/groups/${made.id}`)).customized).toBe(false);
    await admin.put(`${G}/groups/${made.id}/settings`, { ...settings.values, max_facts: 4 });
    expect((await admin.delete<Settings>(`${G}/groups/${made.id}/settings`, 200)).changed).toEqual([]);
    await expectDetail(admin, "GET", `${G}/groups/${NOWHERE}/settings`, undefined, 404, "Memory group not found");

    // Used by: live and draft versions of agents and teams that learn or recall from it.
    const agent = await publishedAgent(admin, `Night agent ${tag}`);
    await withMemory(admin, "agents", agent.id, { retrieval: true, group: made.id });
    const team = await publishedTeam(admin, agent.id, `Night team ${tag}`);
    await admin.patch(`/admin/teams/${team.id}`, { settings: { memory_learning: true, memory_group_id: made.id } });
    const plain = await publishedAgent(admin, `Plain ${tag}`);
    await withMemory(admin, "agents", plain.id, { learning: true });
    expect((await admin.get<Group>(`${G}/groups/${made.id}`)).used_by_list).toEqual([
      { id: agent.id, name: agent.name, kind: "agent", learning: false, retrieval: true },
      { id: team.id, name: team.name, kind: "team", learning: true, retrieval: false },
    ]);
    expect((await admin.get<Group>(`${G}/groups/${fallback.id}`)).used_by_list.map((row) => row.name)).toEqual([plain.name]);
    await expectDetail(admin, "DELETE", `${G}/groups/${made.id}`, undefined, 409, `Still used by ${agent.name}, ${team.name}. Choose another group there first.`);
    await expectDetail(admin, "DELETE", `${G}/groups/${fallback.id}`, undefined, 409, "The default memory group can't be deleted");
    // A group that isn't this workspace's can't be chosen.
    await expectDetail(admin, "PATCH", `/admin/agents/${plain.id}`, { settings: { memory_learning: true, memory_group_id: NOWHERE } }, 422);

    // Builders pick a group in their editors but don't manage memory; members neither.
    const builder = await addPerson(admin, apiAs, "builder", "Bo");
    const member = await addPerson(admin, apiAs, "end_user", "Mo");
    expect((await builder.api.get<{ slug: string }[]>(`${G}/dropdown`)).map((row) => row.slug)).toEqual(["workspace", `night-${tag}`, "memory-q"]);
    for (const [method, path] of [["GET", `${G}/groups`], ["GET", `${G}/groups/${made.id}`], ["POST", `${G}/groups`], ["GET", `${G}/requests`], ["GET", `${G}/audit`], ["GET", `${G}/groups/${made.id}/facts`]] as const) {
      await expectDetail(builder.api, method, path, method === "POST" ? { name: "x" } : undefined, 403);
    }
    await expectDetail(member.api, "GET", `${G}/dropdown`, undefined, 403);

    // Another workspace's admin sees none of it.
    const other = await workspaceOfOne(standins, apiAs);
    for (const [method, path, body] of [
      ["GET", `${G}/groups/${made.id}`, undefined],
      ["PATCH", `${G}/groups/${made.id}`, { name: "Mine" }],
      ["DELETE", `${G}/groups/${made.id}`, undefined],
      ["GET", `${G}/groups/${made.id}/settings`, undefined],
      ["PUT", `${G}/groups/${made.id}/settings`, settings.values],
      ["DELETE", `${G}/groups/${made.id}/settings`, undefined],
      ["GET", `${G}/groups/${made.id}/facts`, undefined],
      ["POST", `${G}/groups/${made.id}/facts`, { fact: "Planted" }],
      ["GET", `${G}/groups/${made.id}/entities`, undefined],
      ["POST", `${G}/groups/${made.id}/embed`, undefined],
    ] as const) {
      await expectDetail(other.api, method, path, body, 404, "Memory group not found");
    }
    expect((await other.api.get<Group[]>(`${G}/groups`)).map((row) => row.slug)).toEqual(["workspace"]);

    // At most 20 groups; the button is off once full.
    const count = (await admin.get<Group[]>(`${G}/groups`)).length;
    for (let index = count; index < 20; index += 1) await admin.post(`${G}/groups`, { name: `Fill ${index} ${tag}` }, 201);
    await expectDetail(admin, "POST", `${G}/groups`, { name: "One too many" }, 409, "A workspace can have at most 20 memory groups");
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/memory"));
    await expectRendered(page);
    await expect(page.getByText("20 groups · at most 20")).toBeVisible();
    await expect(page.getByRole("button", { name: "New group" })).toBeDisabled();
  });
});

test.describe("learning and recall", () => {
  test("[MEMORY-002] an agent learns facts about each person after their runs and recalls shared facts and the person's own", async ({ apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("m").slice(-6);
    const bea = await addPerson(admin, apiAs, "builder", "Bea");
    const sam = await addPerson(admin, apiAs, "builder", "Sam");
    const group = await admin.post<Group>(`${G}/groups`, { name: `Desk memory ${tag}` }, 201);
    const agent = await publishedAgent(admin, `Desk ${tag}`);
    await withMemory(admin, "agents", agent.id, { learning: true, retrieval: true, group: group.id });

    // Bea's run: the model reads it and her facts are kept as hers.
    const first = `I manage the Pune warehouse ${tag} and like short answers #reply noted`;
    await learns(standins, `Person: ${first}`, {
      entities: [
        { name: `Pune warehouse ${tag}`, kind: "place", summary: "The western depot." },
        { name: "Bea", kind: "person", summary: "Runs a warehouse." },
      ],
      facts: [
        { fact: `Bea manages the Pune warehouse ${tag}.`, kind: "other", subject: "Bea", relation: "Manages", object: `Pune warehouse ${tag}` },
        { fact: `  Bea   prefers short answers ${tag} `, kind: "preference" },
        { fact: `bea prefers short answers ${tag}` },
        { fact: "   " },
        { fact: "x".repeat(1001) },
      ],
    });
    expect((await runAgent(bea.api, agent.id, first)).status).toBe(200);
    const learned = await factsOnce(admin, group.id, 2);
    expect(learned.map((row) => row.fact).sort()).toEqual([`Bea manages the Pune warehouse ${tag}.`, `Bea prefers short answers ${tag}`]);
    const manages = learned.find((row) => row.fact.startsWith("Bea manages"))!;
    expect(manages).toMatchObject({
      scope: "personal",
      owner_user_id: bea.id,
      owner_label: bea.name,
      origin: "learned",
      source_type: "agent",
      source_id: agent.id,
      source_name: agent.name,
      share_status: "none",
      subject: "Bea",
      relation: "manages",
      object: `Pune warehouse ${tag}`,
      created_by: "Learning",
      embedded: true,
    });
    const activity = await activityWith(admin, first);
    expect(manages.source_activity_id).toBe(activity.id);
    expect(learned.find((row) => row.fact.startsWith("Bea prefers"))!.kind).toBe("preference");
    // What the model was asked.
    const [call] = await learningCalls(standins, first);
    expect(call.system).toContain("You read part of a conversation between a person and an AI assistant");
    expect(call.system).toContain("Answer with:");
    expect(call.last_user).toContain("Known facts:\n(none yet)");
    expect(call.last_user).toContain(`Conversation:\nPerson: ${first}\n\nAssistant: noted`);
    // People and things, with what the model said about them.
    const entities = (await admin.get<Page_<Entity>>(`${G}/groups/${group.id}/entities`)).items;
    expect(entities.map((row) => [row.name, row.kind, row.summary, row.facts])).toEqual([
      ["Bea", "person", "Runs a warehouse.", 1],
      [`Pune warehouse ${tag}`, "place", "The western depot.", 1],
    ]);
    expect((await admin.get<Page_<Entity>>(`${G}/groups/${group.id}/entities?q=pune`)).total).toBe(1);
    const counted = await admin.get<Group>(`${G}/groups/${group.id}`);
    expect(counted).toMatchObject({ shared_facts: 0, personal_facts: 2, people: 1, entities: 2, requested: 0 });
    // Learning is audited, with what it did.
    const audit = (await admin.get<Page_<Audit>>(`${G}/audit?group_id=${group.id}`)).items.find((row) => row.action === "memory.learn")!;
    expect(audit.details).toMatchObject({ activity_id: activity.id, facts_added: 2, share_requests: 0, facts_outdated: 0 });

    // An admin adds a fact for everyone.
    await admin.post(`${G}/groups/${group.id}/facts`, { fact: `The Pune warehouse ${tag} closes at 6 pm.`, kind: "procedure" }, 201);

    // Recall: Bea gets her own facts and the shared one; Sam only the shared one.
    const ask = `When does the Pune warehouse ${tag} close and who manages it`;
    await quiet(standins, `${ask}? Bea asks #reply ok`);
    await runAgent(bea.api, agent.id, `${ask}? Bea asks #reply ok`);
    const [beaRun] = await runCalls(standins, `${ask}? Bea asks`);
    expect(beaRun.last_user).toContain(`The Pune warehouse ${tag} closes at 6 pm.`);
    expect(beaRun.last_user).toContain(`Bea manages the Pune warehouse ${tag}.`);
    expect(beaRun.last_user).toMatch(/\(remembered \d{4}-\d{2}-\d{2}\)/);
    await quiet(standins, `${ask}? Sam asks #reply ok`);
    await runAgent(sam.api, agent.id, `${ask}? Sam asks #reply ok`);
    const [samRun] = await runCalls(standins, `${ask}? Sam asks`);
    expect(samRun.last_user).toContain(`The Pune warehouse ${tag} closes at 6 pm.`);
    expect(samRun.last_user).not.toContain("Bea manages");
    // Recalled facts are counted.
    await expect.poll(async () => (await facts(admin, group.id, `?q=closes`)).items[0].use_count).toBe(2);

    // Her next conversation: the model sees what's known, numbered, shared facts marked.
    const peek = `Peek ${tag}: the Pune warehouse ${tag} closes at 6 pm, Bea manages the Pune warehouse ${tag}, Bea prefers short answers ${tag} #reply noted`;
    await quiet(standins, peek);
    await runAgent(bea.api, agent.id, peek);
    await expect.poll(async () => (await learningCalls(standins, peek)).length).toBe(1);
    const known = (await learningCalls(standins, peek))[0].last_user!.split("\n").filter((line) => /^\d+\. /.test(line));
    const numberOf = (text: string) => Number(known.find((line) => line.includes(text))!.split(".")[0]);
    expect(known).toEqual(expect.arrayContaining([
      `${numberOf("closes at 6 pm")}. The Pune warehouse ${tag} closes at 6 pm. (shared)`,
      `${numberOf("Bea manages")}. Bea manages the Pune warehouse ${tag}.`,
      `${numberOf("Bea prefers")}. Bea prefers short answers ${tag}`,
    ]));
    // The same conversation again: the model corrects one of her facts, outdates another,
    // repeats a shared one (not kept twice) and names numbers that aren't there.
    const again = `${peek} (again)`;
    await learns(standins, `Person: ${again}`, {
      facts: [
        { fact: `Bea prefers long answers ${tag}.`, kind: "correction", replaces: numberOf("Bea prefers") },
        { fact: `The Pune warehouse ${tag} closes at 6 pm.` },
        { fact: `Bea reads every report ${tag}.`, replaces: 999 },
      ],
      outdated: [numberOf("Bea manages"), numberOf("closes at 6 pm"), 0, 999],
    });
    await runAgent(bea.api, agent.id, again);
    await expect.poll(async () => (await facts(admin, group.id, "?scope=outdated")).items.map((row) => row.fact).sort()).toEqual([`Bea manages the Pune warehouse ${tag}.`, `Bea prefers short answers ${tag}`]);
    // Only her own learned facts are outdated by learning; the shared one stays.
    expect((await facts(admin, group.id, "?scope=shared")).items.map((row) => [row.fact, row.invalid_at])).toEqual([[`The Pune warehouse ${tag} closes at 6 pm.`, null]]);
    expect((await facts(admin, group.id, "?scope=personal")).items.map((row) => row.fact).sort()).toEqual([`Bea prefers long answers ${tag}.`, `Bea reads every report ${tag}.`]);
    const latest = (await admin.get<Page_<Audit>>(`${G}/audit?group_id=${group.id}`)).items.find((row) => row.action === "memory.learn")!;
    expect(latest.details).toMatchObject({ facts_added: 2, share_requests: 0, facts_outdated: 2 });
  });

  test("[MEMORY-002] the group's prompt, evidence and recall limits apply; teams learn too; an admin learns from one activity now", async ({ apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("m").slice(-6);
    const bea = await addPerson(admin, apiAs, "builder", "Bea");
    const fallback = await defaultGroup(admin);
    const settings = await admin.get<Settings>(`${G}/groups/${fallback.id}/settings`);
    const prompt = `Keep only what ${tag} customers decided, one sentence each.`;
    await admin.put(`${G}/groups/${fallback.id}/settings`, { ...settings.values, extraction_prompt: prompt, chars_per_message: 200, max_facts: 1 });
    const agent = await publishedAgent(admin, `Desk ${tag}`);
    // No group chosen: the default one.
    await withMemory(admin, "agents", agent.id, { learning: true, retrieval: true });

    const long = `Long message ${tag} ${"padding ".repeat(40)}#reply fine`;
    await learns(standins, `Person: Long message ${tag}`, { facts: [{ fact: `Customer ${tag} decided on vendor B.`, kind: "decision" }] });
    await runAgent(bea.api, agent.id, long);
    await factsOnce(admin, fallback.id, 1);
    const [call] = await learningCalls(standins, `Long message ${tag}`);
    expect(call.system).toContain(prompt);
    expect(call.system).not.toContain("You read part of a conversation");
    expect(call.last_user).toContain(`Person: ${long.slice(0, 199).trimEnd()}…`);
    expect(call.last_user).not.toContain("#reply fine");

    // Recall keeps to the group's maximum facts.
    await admin.post(`${G}/groups/${fallback.id}/facts`, { fact: `Customer ${tag} decided on monthly billing.` }, 201);
    await quiet(standins, `What did customer ${tag} decide? #reply ok`);
    await runAgent(bea.api, agent.id, `What did customer ${tag} decide? #reply ok`);
    const [recall] = await runCalls(standins, `What did customer ${tag} decide?`);
    expect((recall.last_user!.match(new RegExp(`Customer ${tag} decided`, "g")) ?? []).length).toBe(1);

    // Retrieval off: nothing recalled; learning off: nothing learned.
    await withMemory(admin, "agents", agent.id, { learning: false, retrieval: false });
    const silent = `What did customer ${tag} decide this time? #reply ok`;
    await runAgent(bea.api, agent.id, silent);
    const [quietRun] = await runCalls(standins, silent.replace(" #reply ok", ""));
    expect(quietRun.last_user).not.toContain(`Customer ${tag} decided`);

    // A team learns from its conversations, too.
    const team = await publishedTeam(admin, agent.id, `Shift ${tag}`);
    await withMemory(admin, "teams", team.id, { learning: true });
    const teamAsk = `Team question ${tag}: the night shift starts at 10 #reply ok`;
    await learns(standins, `Person: ${teamAsk}`, { facts: [{ fact: `The night shift ${tag} starts at 10 pm.` }] });
    expect((await runTeam(bea.api, team.id, teamAsk)).status).toBe(200);
    await expect.poll(async () => (await facts(admin, fallback.id, `?q=night shift ${tag}`)).items.map((row) => [row.source_type, row.source_name])).toEqual([["team", team.name]]);

    // By hand: learn from one conversation now, whatever the switch says.
    const handAsk = `Hand-picked ${tag}: we always ship on Fridays #reply ok`;
    await runAgent(bea.api, agent.id, handAsk);
    const handActivity = await activityWith(admin, `Hand-picked ${tag}`);
    expect(await learningCalls(standins, `Hand-picked ${tag}`)).toEqual([]);
    const group = await admin.post<Group>(`${G}/groups`, { name: `Hand ${tag}` }, 201);
    await learns(standins, `Person: ${handAsk}`, { facts: [{ fact: `Shipping ${tag} is on Fridays.`, about: "everyone" }, { fact: `Bea ships ${tag}.` }] });
    expect(await admin.post(`${G}/learn`, { activity_id: handActivity.id, group_id: group.id }, 200)).toEqual({ added: 2, requested: 1, outdated: 0 });
    expect((await facts(admin, group.id)).total).toBe(2);
    // Just learned from: nothing more to do for now.
    await expectDetail(admin, "POST", `${G}/learn`, { activity_id: handActivity.id, group_id: group.id }, 409, "Nothing to learn: the activity has no messages, or it was just learned from");
    // Left out, the group the agent uses (the default one).
    await learns(standins, `Person: ${handAsk}`, { facts: [] });
    expect(await admin.post(`${G}/learn`, { activity_id: handActivity.id }, 200)).toEqual({ added: 0, requested: 0, outdated: 0 });
    await expectDetail(admin, "POST", `${G}/learn`, { activity_id: NOWHERE }, 404, "Activity not found");
    await expectDetail(admin, "POST", `${G}/learn`, { activity_id: handActivity.id, group_id: NOWHERE }, 404, "Memory group not found");
    // A model answer it can't read.
    const garbled = `Garbled ${tag} #reply ok`;
    await runAgent(bea.api, agent.id, garbled);
    const garbledActivity = await activityWith(admin, `Garbled ${tag}`);
    await learns(standins, `Person: ${garbled}`, "this is not JSON");
    await expectDetail(admin, "POST", `${G}/learn`, { activity_id: garbledActivity.id, group_id: group.id }, 502, "The model could not read this activity");
    // Flows learn through their agents and teams.
    const flow = await publishedFlow(admin, agent.id, `Flow ${tag}`);
    await runFlow(admin, flow.id, `Flowing ${tag} #reply ok`);
    const flowActivity = await activityWith(admin, `Flowing ${tag}`);
    await expectDetail(admin, "POST", `${G}/learn`, { activity_id: flowActivity.id }, 422, "Flows learn through their agents and teams");
    // Builders can't, and with no credits left nothing is learned.
    await expectDetail(bea.api, "POST", `${G}/learn`, { activity_id: handActivity.id }, 403);
    await standins.emptyCredits(ws.tenantId);
    await expectDetail(admin, "POST", `${G}/learn`, { activity_id: garbledActivity.id, group_id: group.id }, 402, "Organization has no credits remaining");
  });

  test("[MEMORY-002] never for guests, service accounts, previews or other workspaces' people", async ({ request, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("m").slice(-6);
    const fallback = await defaultGroup(admin);
    const agent = await publishedAgent(admin, `Front ${tag}`);
    await withMemory(admin, "agents", agent.id, { learning: true, retrieval: true });
    const team = await publishedTeam(admin, agent.id, `Lobby ${tag}`);
    await admin.patch(`/admin/teams/${team.id}`, { public_access: true, settings: { memory_learning: true, memory_retrieval: true } });
    await admin.post(`/admin/teams/${team.id}/publish`, undefined, 200);
    await admin.post(`${G}/groups/${fallback.id}/facts`, { fact: `Lobby ${tag} opens at nine.` }, 201);

    // A guest of the public team: recalls only shared facts, and is never learned about.
    const guest = `Guest asks when lobby ${tag} opens #reply welcome`;
    await learns(standins, `Person: ${guest}`, { facts: [{ fact: `A guest ${tag} visited.` }] });
    expect(await guestRun(ws.slug, team.slug, guest)).toBe(200);
    // A service account's key.
    const account = await admin.post<{ id: string }>("/admin/service-accounts", { name: `Robot ${tag}`, role: "tenant_admin" }, 201);
    const robotKey = await admin.post<{ key: string }>("/admin/api-keys", { kind: "service_account", service_account_id: account.id, description: `robot ${tag}`, role: "tenant_admin" }, 201);
    const robot = `Robot asks when lobby ${tag} opens #reply beep`;
    await learns(standins, `Person: ${robot}`, { facts: [{ fact: `A robot ${tag} asked.` }] });
    expect((await runAgent(new Api(request, robotKey.key), agent.id, robot)).status).toBe(200);
    const [robotRun] = await runCalls(standins, `Robot asks when lobby ${tag} opens`);
    expect(robotRun.last_user).toContain(`Lobby ${tag} opens at nine.`);
    // A preview of the draft.
    await admin.patch(`/admin/agents/${agent.id}`, { instructions: "Draft instructions." });
    const preview = `Preview asks ${tag} #reply drafted`;
    const previewed = await admin.raw("POST", "/v1/agents/tenant-agent/runs", {
      multipart: { message: preview, session_id: crypto.randomUUID(), agent_config_id: agent.id, stream: "true", background: "true", preview: "true" },
    });
    expect(previewed.status()).toBe(200);
    await previewed.text();
    // Meanwhile the admin's own run is learned (the switch works).
    const own = `Own question ${tag} #reply sure`;
    await learns(standins, `Person: ${own}`, { facts: [{ fact: `The admin ${tag} asked.` }] });
    await runAgent(admin, agent.id, own);
    await factsOnce(admin, fallback.id, 2);
    for (const text of [guest, robot, preview]) expect(await learningCalls(standins, text), text).toEqual([]);
    expect((await facts(admin, fallback.id)).items.map((row) => row.fact).sort()).toEqual([`Lobby ${tag} opens at nine.`, `The admin ${tag} asked.`]);
    // A guest's conversation can't be learned from by hand either.
    const guestActivity = await activityWith(admin, `Guest asks when lobby ${tag}`);
    await expectDetail(admin, "POST", `${G}/learn`, { activity_id: guestActivity.id }, 422, "Only conversations of people in this workspace are learned");
    // Another workspace can't learn from this one's activities.
    const other = await workspaceOfOne(standins, apiAs);
    await expectDetail(other.api, "POST", `${G}/learn`, { activity_id: guestActivity.id }, 404, "Activity not found");
    // Service accounts have no personal memory page.
    await expectDetail(new Api(request, robotKey.key), "GET", ME, undefined, 403, "Service accounts have no personal settings");
  });
});

test.describe("share requests", () => {
  test("[MEMORY-003] facts that would help everyone wait for an admin, who shares or declines them", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("m").slice(-6);
    const bea = await addPerson(admin, apiAs, "builder", "Bea");
    const sam = await addPerson(admin, apiAs, "builder", "Sam");
    const fallback = await defaultGroup(admin);
    const agent = await publishedAgent(admin, `Desk ${tag}`);
    await withMemory(admin, "agents", agent.id, { learning: true, retrieval: true });
    const old = await admin.post<Fact>(`${G}/groups/${fallback.id}/facts`, { fact: `Refunds ${tag} take 14 days.` }, 201);

    // Bea's conversation: two facts for everyone (one corrects a shared fact), one about her.
    const ask = `Refunds ${tag} take 30 days now, the dock code is 4411, I sit on floor 3 #reply noted`;
    await learns(standins, `Person: ${ask}`, {
      facts: [
        { fact: `Refunds ${tag} take 30 days.`, kind: "correction", about: "everyone", replaces: 1 },
        { fact: `The dock ${tag} opens at 7 am.`, about: "everyone" },
        { fact: `Bea ${tag} sits on floor 3.` },
      ],
    });
    await runAgent(bea.api, agent.id, ask);
    await factsOnce(admin, fallback.id, 1, "?scope=personal&q=sits");
    const [call] = await learningCalls(standins, ask);
    expect(call.last_user).toContain(`1. Refunds ${tag} take 14 days. (shared)`);
    const waiting = await admin.get<Page_<Request>>(`${G}/requests`);
    expect(waiting.total).toBe(2);
    expect(waiting.items.map((row) => [row.fact, row.scope, row.share_status, row.group_name, row.owner_label, row.source_name, row.replaces_fact])).toEqual([
      [`Refunds ${tag} take 30 days.`, "personal", "requested", "Workspace memory", bea.name, agent.name, `Refunds ${tag} take 14 days.`],
      [`The dock ${tag} opens at 7 am.`, "personal", "requested", "Workspace memory", bea.name, agent.name, null],
    ]);
    expect((await admin.get<Group>(`${G}/groups/${fallback.id}`)).requested).toBe(2);
    // Until it's shared, only Bea recalls it.
    await quiet(standins, `How long do refunds ${tag} take? Sam #reply ok`);
    await runAgent(sam.api, agent.id, `How long do refunds ${tag} take? Sam #reply ok`);
    expect((await runCalls(standins, `How long do refunds ${tag} take? Sam`))[0].last_user).not.toContain("30 days");
    await quiet(standins, `How long do refunds ${tag} take? Bea #reply ok`);
    await runAgent(bea.api, agent.id, `How long do refunds ${tag} take? Bea #reply ok`);
    expect((await runCalls(standins, `How long do refunds ${tag} take? Bea`))[0].last_user).toContain(`Refunds ${tag} take 30 days.`);

    // The admin decides on the Share requests tab.
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/memory?tab=requests"));
    await expectRendered(page);
    await expect(tab(page, "Share requests (2)")).toHaveAttribute("aria-selected", "true");
    const requests = page.getByRole("list", { name: "Share requests" }).getByRole("listitem");
    await expect(requests).toHaveCount(2);
    const refund = requests.filter({ hasText: `Refunds ${tag} take 30 days.` });
    await expect(refund).toContainText(`Would replace: “Refunds ${tag} take 14 days.”`);
    await expect(refund).toContainText(`Workspace memory · from ${bea.name}, learned by ${agent.name} ·`);
    const activity = await activityWith(admin, ask);
    await expect(refund.getByRole("link", { name: "Conversation" })).toHaveAttribute("href", new RegExp(`/admin/activities/${activity.id}$`));
    await refund.getByLabel("Note").fill("Checked with finance.");
    await page.getByRole("button", { name: `Approve “Refunds ${tag} take 30 days.”` }).click();
    await expect(page.getByRole("status")).toHaveText("Shared with everyone using the group");
    await expect(requests).toHaveCount(1);
    await page.getByRole("button", { name: `Decline “The dock ${tag} opens at 7 am.”` }).click();
    await expect(page.getByRole("status")).toHaveText("Kept personal");
    await expect(page.getByText("Nothing is waiting to be shared.")).toBeVisible();
    await page.locator("#mem-request-status").selectOption("approved");
    await expect(requests).toHaveCount(1);
    await expect(requests.first()).toContainText(new RegExp(`Approved by Admin [^ ]+ .*— “Checked with finance\\.”`));
    await page.locator("#mem-request-status").selectOption("rejected");
    await expect(requests.first()).toContainText(`The dock ${tag} opens at 7 am.`);
    await expect(requests.first()).toContainText("Declined by Admin");

    // Approved: everyone's now, and the fact it corrects is outdated. Declined: Bea's alone.
    const shared = (await facts(admin, fallback.id, "?scope=shared")).items;
    expect(shared.map((row) => [row.fact, row.share_status, row.share_note])).toEqual([[`Refunds ${tag} take 30 days.`, "approved", "Checked with finance."]]);
    expect((await facts(admin, fallback.id, "?scope=outdated")).items.map((row) => row.id)).toEqual([old.id]);
    const declined = (await facts(admin, fallback.id, "?q=dock")).items[0];
    expect(declined).toMatchObject({ scope: "personal", share_status: "rejected", owner_user_id: bea.id });
    await quiet(standins, `How long do refunds ${tag} take now? Sam #reply ok`);
    await runAgent(sam.api, agent.id, `How long do refunds ${tag} take now? Sam #reply ok`);
    const samCall = (await runCalls(standins, `How long do refunds ${tag} take now? Sam`))[0];
    expect(samCall.last_user).toContain(`Refunds ${tag} take 30 days.`);
    expect(samCall.last_user).not.toContain("14 days");
    // On the group's page, the statuses read as such.
    await page.goto(at(`/admin/memory/${fallback.id}`));
    await expectRendered(page);
    await expect(factRows(page).filter({ hasText: `The dock ${tag}` })).toContainText("Personal (sharing declined)");
    await expect(factRows(page).filter({ hasText: `Refunds ${tag} take 30 days.` })).toContainText("Shared");
    await tab(page, "Audit").click();
    const log = page.getByRole("list", { name: "Memory audit" }).getByRole("listitem");
    await expect(log.filter({ hasText: "approved sharing a fact" })).toContainText("“Checked with finance.”");
    await expect(log.filter({ hasText: "declined sharing a fact" })).toHaveCount(1);
    await expect(log.filter({ hasText: "3 facts added · 2 share requests" })).toContainText(`${bea.name} learned from a conversation`);

    // Decided once only; and a request for what everyone already has can only be declined.
    await expectDetail(admin, "POST", `${G}/requests/${declined.id}/approve`, {}, 409, "This fact isn't waiting to be shared");
    await expectDetail(admin, "POST", `${G}/requests/${shared[0].id}/reject`, {}, 409, "This fact isn't waiting to be shared");
    await expectDetail(admin, "POST", `${G}/requests/${NOWHERE}/approve`, {}, 404, "Fact not found");
    const again = `Again ${tag}: the dock ${tag} opens at 7 am #reply noted`;
    await admin.post(`${G}/groups/${fallback.id}/facts`, { fact: `Doors ${tag} lock at 8 pm.` }, 201);
    await learns(standins, `Person: ${again}`, { facts: [{ fact: `Doors ${tag} lock at 8 pm`, about: "everyone" }] });
    await runAgent(sam.api, agent.id, again);
    // Sam's request is the same words as a shared fact, so it isn't even kept.
    await expect.poll(async () => (await learningCalls(standins, again)).length).toBe(1);
    expect((await admin.get<Page_<Request>>(`${G}/requests`)).total).toBe(0);
    // A request that became a duplicate later.
    const later = `Later ${tag}: parking ${tag} is free #reply noted`;
    await learns(standins, `Person: ${later}`, { facts: [{ fact: `Parking ${tag} is free.`, about: "everyone" }] });
    await runAgent(sam.api, agent.id, later);
    await expect.poll(async () => (await admin.get<Page_<Request>>(`${G}/requests`)).total).toBe(1);
    const parking = (await admin.get<Page_<Request>>(`${G}/requests`)).items[0];
    await admin.post(`${G}/groups/${fallback.id}/facts`, { fact: `Parking ${tag} is free.` }, 201);
    await expectDetail(admin, "POST", `${G}/requests/${parking.id}/approve`, {}, 409, "Everyone already has this fact; reject the request instead");
    expect(await admin.post<Request>(`${G}/requests/${parking.id}/reject`, { note: "  Already   shared " }, 200)).toMatchObject({ share_status: "rejected", share_note: "Already shared", group_name: "Workspace memory" });
    // Outdating a waiting fact withdraws its request.
    const withdrawn = `Withdrawn ${tag}: the canteen ${tag} is closed #reply noted`;
    await learns(standins, `Person: ${withdrawn}`, { facts: [{ fact: `The canteen ${tag} is closed.`, about: "everyone" }] });
    await runAgent(sam.api, agent.id, withdrawn);
    await expect.poll(async () => (await admin.get<Page_<Request>>(`${G}/requests`)).total).toBe(1);
    const canteen = (await admin.get<Page_<Request>>(`${G}/requests`)).items[0];
    expect((await admin.post<Fact>(`${G}/facts/${canteen.id}/outdated`, undefined, 200)).share_status).toBe("none");
    expect((await admin.get<Page_<Request>>(`${G}/requests`)).total).toBe(0);
    // Members can't decide.
    await expectDetail(bea.api, "POST", `${G}/requests/${canteen.id}/approve`, {}, 403);
  });
});

test.describe("facts", () => {
  test("[MEMORY-004] an admin adds, edits, outdates, restores and deletes facts; searches, filters and pages; people and things; the audit", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("m").slice(-6);
    const bea = await addPerson(admin, apiAs, "builder", "Bea");
    const fallback = await defaultGroup(admin);
    const group = await admin.post<Group>(`${G}/groups`, { name: `Accounts ${tag}` }, 201);
    const page = await pageAs(ws.person);
    await page.goto(at(`/admin/memory/${group.id}`));
    await expectRendered(page);

    // Add on the page: checked, then shared with everyone.
    await page.getByRole("button", { name: "Add a fact" }).click();
    const form = page.getByRole("form", { name: "New fact" });
    await form.getByRole("button", { name: "Save fact" }).click();
    await expect(page.getByRole("alert")).toHaveText("Write the fact.");
    await page.locator("#mem-fact").fill(`Acme ${tag} renews in March.`);
    await page.locator("#mem-kind").selectOption("decision");
    await page.locator("#mem-subject").fill(`Acme ${tag}`);
    await page.locator("#mem-relation").fill("Renews In");
    await page.locator("#mem-object").fill("March");
    await form.getByRole("button", { name: "Save fact" }).click();
    await expect(page.getByRole("status")).toHaveText("Added and shared with everyone using the group");
    await expect(form).toHaveCount(0);
    const acme = factRows(page).filter({ hasText: `Acme ${tag} renews in March.` });
    await expect(acme).toContainText("Shared");
    await expect(acme).toContainText("decision");
    await expect(acme).toContainText(`Acme ${tag} —renews_in→ March`);
    await expect(acme).toContainText(`Added by Admin `);
    await expect(stat(page, "Shared facts")).toContainText("1");
    await expect(stat(page, "People & things")).toContainText("2");
    // The same words again are refused.
    await page.getByRole("button", { name: "Add a fact" }).click();
    await page.locator("#mem-fact").fill(`  acme ${tag}   RENEWS in March. `);
    await form.getByRole("button", { name: "Save fact" }).click();
    await expect(page.getByRole("alert")).toHaveText(/^409: That fact is already remembered$/);
    await form.getByRole("button", { name: "Cancel" }).click();

    // Edit the text and kind.
    await page.getByRole("button", { name: `Edit “Acme ${tag} renews in March.”` }).click();
    await page.getByLabel("Edit fact").fill(`Acme ${tag} renews in April.`);
    await page.getByLabel("Kind", { exact: true }).selectOption("correction");
    await page.getByRole("button", { name: "Save fact" }).click();
    await expect(page.getByRole("status")).toHaveText("Saved");
    const april = factRows(page).filter({ hasText: `Acme ${tag} renews in April.` });
    await expect(april).toContainText("correction");
    // Editing can be abandoned.
    await page.getByRole("button", { name: `Edit “Acme ${tag} renews in April.”` }).click();
    await page.getByLabel("Edit fact").fill("Never saved");
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(april).toBeVisible();

    // Outdated, then restored.
    await page.getByRole("button", { name: `Mark “Acme ${tag} renews in April.” outdated` }).click();
    await expect(page.getByRole("status")).toHaveText("Marked outdated");
    await expect(page.getByText("Nothing remembered yet. Turn on Memory learning for an agent or team, or add a fact.")).toBeVisible();
    await page.getByLabel("Show").selectOption("outdated");
    await expect(factRows(page)).toHaveCount(1);
    await expect(factRows(page).first()).toContainText("Outdated");
    await expect(factRows(page).first().locator("p.line-through")).toHaveText(`Acme ${tag} renews in April.`);
    await factRows(page).first().getByRole("button", { name: "Restore" }).click();
    await expect(page.getByRole("status")).toHaveText("Restored");
    await expect(page.getByText("No facts match.")).toBeVisible();
    await page.getByLabel("Show").selectOption("all");
    await expect(april).toBeVisible();
    // Restoring a fact whose words are current again is refused.
    const twin = await admin.post<Fact>(`${G}/groups/${group.id}/facts`, { fact: `Twin ${tag}.` }, 201);
    await admin.post(`${G}/facts/${twin.id}/outdated`, undefined, 200);
    const twinAgain = await admin.post<Fact>(`${G}/groups/${group.id}/facts`, { fact: `Twin ${tag}.` }, 201);
    await expectDetail(admin, "POST", `${G}/facts/${twin.id}/restore`, undefined, 409, "The same fact is already current");
    // Marking twice or restoring a current fact changes nothing.
    expect((await admin.post<Fact>(`${G}/facts/${twinAgain.id}/restore`, undefined, 200)).invalid_at).toBeNull();
    const firstOut = (await admin.post<Fact>(`${G}/facts/${twin.id}/outdated`, undefined, 200)).invalid_at;
    expect(firstOut).not.toBeNull();

    // Delete, confirmed.
    await page.reload();
    await expectRendered(page);
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe("Delete this fact for good?");
      void dialog.dismiss();
    });
    await page.getByRole("button", { name: `Delete “Twin ${tag}.”` }).click();
    await expect(factRows(page).filter({ hasText: `Twin ${tag}.` })).toHaveCount(1);
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: `Delete “Twin ${tag}.”` }).click();
    await expect(page.getByRole("status")).toHaveText("Deleted");
    await expect(factRows(page).filter({ hasText: `Twin ${tag}.` })).toHaveCount(0);

    // People and things: open one to see its facts.
    await tab(page, "People & things").click();
    const things = page.getByRole("list", { name: "People and things" }).getByRole("listitem");
    await expect(things).toHaveCount(2);
    await expect(things.first()).toContainText(`Acme ${tag}`);
    await expect(things.first()).toContainText("other");
    await page.getByLabel("Search people and things").fill("zzz");
    await expect(page.getByText("Nothing matches.")).toBeVisible();
    await page.getByLabel("Search people and things").fill("march");
    await expect(things).toHaveCount(1);
    await page.getByRole("button", { name: "Show facts about March" }).click();
    await expect(tab(page, "Memories")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("About March")).toBeVisible();
    await expect(factRows(page)).toHaveCount(1);
    await page.getByRole("button", { name: "Show facts about everything" }).click();
    await expect(page.getByText("About March")).toHaveCount(0);

    // Search, filters and pages of 25.
    for (let index = 1; index <= 27; index += 1) await admin.post(`${G}/groups/${group.id}/facts`, { fact: `Bulk fact ${String(index).padStart(2, "0")} ${tag}.` }, 201);
    const learner = await publishedAgent(admin, `Learner ${tag}`);
    await withMemory(admin, "agents", learner.id, { learning: true, group: group.id });
    const mine = `Bea's note ${tag} #reply ok`;
    await learns(standins, `Person: ${mine}`, { facts: [{ fact: `Bea ${tag} works nights.` }, { fact: `Bea ${tag} wants ${tag} shared.`, about: "everyone" }] });
    await runAgent(bea.api, learner.id, mine);
    await factsOnce(admin, group.id, 2, "?scope=personal");
    await page.reload();
    await expectRendered(page);
    await expect(factRows(page)).toHaveCount(25);
    await expect(page.getByText("1–25 of 30")).toBeVisible();
    await page.getByRole("button", { name: "Next" }).click();
    await expect(factRows(page)).toHaveCount(5);
    await expect(page.getByText("26–30 of 30")).toBeVisible();
    await expect(page.getByRole("button", { name: "Next" })).toBeDisabled();
    await page.getByRole("button", { name: "Previous" }).click();
    await expect(page.getByText("1–25 of 30")).toBeVisible();
    await page.getByLabel("Search facts").fill(`bulk fact 1`);
    await expect(factRows(page)).toHaveCount(10);
    await page.getByLabel("Search facts").fill("");
    await page.getByLabel("Show").selectOption("shared");
    await expect(page.getByText("1–25 of 28")).toBeVisible();
    await page.getByLabel("Show").selectOption("personal");
    await expect(factRows(page)).toHaveCount(2);
    await expect(factRows(page).filter({ hasText: `Bea ${tag} works nights.` })).toContainText(`Learned by ${learner.name} from ${bea.name}`);
    await page.getByLabel("Show").selectOption("requested");
    await expect(factRows(page)).toHaveCount(1);
    await expect(factRows(page).first()).toContainText("Waiting to be shared");
    await page.getByLabel("Show").selectOption("all");
    await page.getByLabel("Person").selectOption({ label: bea.name });
    await expect(factRows(page)).toHaveCount(2);
    await page.getByLabel("Person").selectOption({ label: "Everyone" });
    await expect(page.getByText("1–25 of 30")).toBeVisible();

    // Enough changes for the audit to page.
    for (let index = 1; index <= 15; index += 1) await admin.post(`${G}/groups/${group.id}/facts`, { fact: `Audit filler ${index} ${tag}.` }, 201);

    // Recall by meaning: embeddings are made for facts that lack them.
    await page.getByRole("button", { name: "Prepare recall by meaning" }).click();
    await expect(page.getByRole("status")).toHaveText(/^(Prepared \d+ facts? for recall by meaning|Every fact is ready)$/);
    await page.getByRole("button", { name: "Prepare recall by meaning" }).click();
    await expect(page.getByRole("status")).toHaveText("Every fact is ready");
    expect((await facts(admin, group.id, "?limit=200")).items.every((row) => row.embedded)).toBe(true);
    // Editing a fact's words drops its embedding until prepared again.
    const bulk = (await facts(admin, group.id, `?q=bulk fact 01`)).items[0];
    expect((await admin.patch<Fact>(`${G}/facts/${bulk.id}`, { fact: `Bulk fact one ${tag}.` })).embedded).toBe(false);
    expect(await admin.post(`${G}/groups/${group.id}/embed`, undefined, 200)).toEqual({ embedded: 1 });
    // Without an OpenAI key, recall uses keywords.
    await standins.fixtures({ embeddings_off: { [ws.tenantId]: true } });
    await expectDetail(admin, "POST", `${G}/groups/${group.id}/embed`, undefined, 409, "Add an OpenAI credential to recall by meaning; keywords work meanwhile");
    await standins.fixtures({ embeddings_off: {} });

    // The group's audit, and the workspace's.
    await tab(page, "Audit").click();
    const log = page.getByRole("list", { name: "Memory audit" }).getByRole("listitem");
    await expect(log.first()).toContainText(/Admin \S+ edited a fact/);
    await expect(log.filter({ hasText: "edited a fact" }).first()).toContainText("changed fact");
    // The newest 50 first; the group's beginning is further back.
    await expect(page.getByRole("button", { name: "Show more" })).toBeVisible();
    expect(await log.count()).toBe(50);
    await expect(log.filter({ hasText: "created the group" })).toHaveCount(0);
    await page.getByRole("button", { name: "Show more" }).click();
    await expect.poll(() => log.count()).toBeGreaterThan(50);
    while (await page.getByRole("button", { name: "Show more" }).isVisible()) {
      const shown = await log.count();
      await page.getByRole("button", { name: "Show more" }).click();
      await expect.poll(() => log.count()).toBeGreaterThan(shown);
    }
    for (const action of ["created the group", "added a fact", "edited a fact", "marked a fact outdated", "restored a fact", "deleted a fact", "learned from a conversation"]) {
      await expect(log.filter({ hasText: action }).first(), action).toBeVisible();
    }
    await page.goto(at("/admin/memory?tab=audit"));
    await expectRendered(page);
    await expect(log.first()).toContainText(`Accounts ${tag}`);
    const everything = await admin.get<Page_<Audit>>(`${G}/audit?limit=200`);
    expect(everything.items.every((row) => row.group_name === `Accounts ${tag}` || row.group_name === "Workspace memory")).toBe(true);
    expect((await admin.get<Page_<Audit>>(`${G}/audit?group_id=${fallback.id}`)).total).toBe(0);

    // The API's checks.
    await expectDetail(admin, "POST", `${G}/groups/${group.id}/facts`, { fact: "   " }, 422, "The fact is empty");
    await expectDetail(admin, "POST", `${G}/groups/${group.id}/facts`, { fact: "x".repeat(1001) }, 422, "A fact is at most 1,000 characters");
    await expectDetail(admin, "POST", `${G}/groups/${group.id}/facts`, { fact: "x".repeat(2001) }, 422);
    await expectDetail(admin, "POST", `${G}/groups/${group.id}/facts`, { fact: "Fine", kind: "rumour" }, 422, "Unknown kind of fact");
    await expectDetail(admin, "PATCH", `${G}/facts/${bulk.id}`, { kind: "rumour" }, 422, "Unknown kind of fact");
    await expectDetail(admin, "PATCH", `${G}/facts/${bulk.id}`, { fact: "  " }, 422, "The fact is empty");
    for (const [method, path] of [["PATCH", `${G}/facts/${NOWHERE}`], ["POST", `${G}/facts/${NOWHERE}/outdated`], ["POST", `${G}/facts/${NOWHERE}/restore`], ["DELETE", `${G}/facts/${NOWHERE}`]] as const) {
      await expectDetail(admin, method, path, method === "PATCH" ? { fact: "x" } : undefined, 404, "Fact not found");
    }
    await expectDetail(admin, "GET", `${G}/groups/${group.id}/facts?limit=201`, undefined, 422);
    // Another workspace can't touch these facts.
    const other = await workspaceOfOne(standins, apiAs);
    for (const [method, path] of [["PATCH", `${G}/facts/${bulk.id}`], ["POST", `${G}/facts/${bulk.id}/outdated`], ["POST", `${G}/facts/${bulk.id}/restore`], ["DELETE", `${G}/facts/${bulk.id}`], ["POST", `${G}/requests/${bulk.id}/approve`], ["POST", `${G}/requests/${bulk.id}/reject`]] as const) {
      await expectDetail(other.api, method, path, method === "PATCH" ? { fact: "Mine" } : {}, 404, "Fact not found");
    }
    expect((await other.api.get<Page_<Audit>>(`${G}/audit`)).total).toBe(0);
    expect((await other.api.get<Page_<Request>>(`${G}/requests`)).total).toBe(0);
  });
});

test.describe("a person's own memory", () => {
  test("[MEMORY-005] a person sees the facts memory keeps about them in Settings, and makes it forget any", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("m").slice(-6);
    const sam = await addPerson(admin, apiAs, "builder", "Sam");
    const bea = await addPerson(admin, apiAs, "builder", "Bea");
    const fallback = await defaultGroup(admin);
    const group = await admin.post<Group>(`${G}/groups`, { name: `Floor ${tag}` }, 201);
    const agent = await publishedAgent(admin, `Helper ${tag}`);
    await withMemory(admin, "agents", agent.id, { learning: true, group: group.id });
    const team = await publishedTeam(admin, agent.id, `Shift ${tag}`);
    await withMemory(admin, "teams", team.id, { learning: true });

    const page = await pageAs(sam);
    await page.goto(at(`/t/${ws.slug}/settings`));
    await expectRendered(page);
    const section = page.locator("section#memory");
    await expect(section.getByRole("heading", { name: "Facts in shared memory" })).toBeVisible();
    await expect(section.getByText("No shared memory keeps anything about you yet.")).toBeVisible();

    const toAgent = `Sam here ${tag}, I drive a forklift #reply hi`;
    await learns(standins, `Person: ${toAgent}`, { facts: [{ fact: `Sam ${tag} drives a forklift.` }, { fact: `Forklifts ${tag} need a licence.`, about: "everyone" }] });
    await runAgent(sam.api, agent.id, toAgent);
    const toTeam = `Sam again ${tag}, I speak Tamil #reply hi`;
    await learns(standins, `Person: ${toTeam}`, { facts: [{ fact: `Sam ${tag} speaks Tamil.` }] });
    await runTeam(sam.api, team.id, toTeam);
    const byBea = `Bea here ${tag} #reply hi`;
    await learns(standins, `Person: ${byBea}`, { facts: [{ fact: `Bea ${tag} likes tea.` }] });
    await runAgent(bea.api, agent.id, byBea);
    await admin.post(`${G}/groups/${group.id}/facts`, { fact: `Everyone ${tag} wears boots.` }, 201);
    await expect.poll(async () => (await sam.api.get<MyFact[]>(ME)).length, { timeout: 20_000 }).toBe(3);
    await factsOnce(admin, group.id, 1, `?person=${bea.id}`);

    // Only their own personal facts, newest first.
    const mine = await sam.api.get<MyFact[]>(ME);
    expect(mine.map((row) => [row.fact, row.group_name, row.source_name, row.share_status])).toEqual([
      [`Sam ${tag} speaks Tamil.`, "Workspace memory", team.name, "none"],
      [`Sam ${tag} drives a forklift.`, `Floor ${tag}`, agent.name, "none"],
      [`Forklifts ${tag} need a licence.`, `Floor ${tag}`, agent.name, "requested"],
    ].sort((a, b) => mine.findIndex((row) => row.fact === a[0]) - mine.findIndex((row) => row.fact === b[0])));
    expect((await bea.api.get<MyFact[]>(ME)).map((row) => row.fact)).toEqual([`Bea ${tag} likes tea.`]);
    expect(await admin.get<MyFact[]>(ME)).toEqual([]);
    // Nobody else's, nor shared ones, can be forgotten through it (they look missing).
    const beas = (await facts(admin, group.id, `?person=${bea.id}`)).items[0];
    const boots = (await facts(admin, group.id, "?scope=shared")).items[0];
    for (const id of [beas.id, boots.id, NOWHERE]) await expectDetail(sam.api, "DELETE", `${ME}/${id}`, undefined, 404, "Not found");
    // Admin pages stay closed to members.
    await expectDetail(sam.api, "GET", `${G}/groups/${group.id}/facts`, undefined, 403);

    await page.reload();
    await expectRendered(page);
    const rows = section.getByRole("list", { name: "Facts in shared memory" }).getByRole("listitem");
    await expect(rows).toHaveCount(3);
    await expect(rows.filter({ hasText: `Sam ${tag} drives a forklift.` })).toContainText(`Learned by ${agent.name} · Floor ${tag}`);
    await expect(rows.filter({ hasText: `Sam ${tag} speaks Tamil.` })).toContainText(`Learned by ${team.name} · Workspace memory`);
    await expect(rows.filter({ hasText: `Forklifts ${tag} need a licence.` })).toContainText("Waiting for an admin to share it");
    await expect(section).not.toContainText("likes tea");
    await expect(section).not.toContainText("wears boots");
    // Forget one; it's gone for good, and audited as the person's own choice.
    await section.getByRole("button", { name: `Forget “Sam ${tag} drives a forklift.”` }).click();
    await expect(rows).toHaveCount(2);
    expect((await facts(admin, group.id, `?q=drives`)).total).toBe(0);
    const audit = (await admin.get<Page_<Audit>>(`${G}/audit?group_id=${group.id}`)).items[0];
    expect([audit.action, audit.actor_label]).toEqual(["memory.fact.forget", sam.name]);
    // Forgetting a waiting fact withdraws the request.
    await section.getByRole("button", { name: `Forget “Forklifts ${tag} need a licence.”` }).click();
    await expect(rows).toHaveCount(1);
    expect((await admin.get<Page_<Request>>(`${G}/requests`)).total).toBe(0);
    // Once an admin shares a fact, it's everyone's and leaves the person's list.
    const share = `Share me ${tag} #reply ok`;
    await learns(standins, `Person: ${share}`, { facts: [{ fact: `The gate ${tag} code changes weekly.`, about: "everyone" }] });
    await runAgent(sam.api, agent.id, share);
    await expect.poll(async () => (await admin.get<Page_<Request>>(`${G}/requests`)).total).toBe(1);
    const gate = (await admin.get<Page_<Request>>(`${G}/requests`)).items[0];
    await admin.post(`${G}/requests/${gate.id}/approve`, {}, 200);
    expect((await sam.api.get<MyFact[]>(ME)).map((row) => row.fact)).toEqual([`Sam ${tag} speaks Tamil.`]);
    await expectDetail(sam.api, "DELETE", `${ME}/${gate.id}`, undefined, 404, "Not found");
    // An outdated fact isn't listed.
    const tamil = (await facts(admin, fallback.id, "?q=tamil")).items[0];
    await admin.post(`${G}/facts/${tamil.id}/outdated`, undefined, 200);
    await page.reload();
    await expectRendered(page);
    await expect(section.getByText("No shared memory keeps anything about you yet.")).toBeVisible();
  });
});

test.describe("personal memories", () => {
  test("[MEMORY-006] the Personal memories tab: choose a person, add, edit, delete and summarize what agents keep about them", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("m").slice(-6);
    const sam = await addPerson(admin, apiAs, "end_user", "Sam");
    const page = await pageAs(ws.person);
    // The old address leads to the tab.
    await page.goto(at("/admin/memories"));
    await expect(page).toHaveURL(/\/admin\/memory\?tab=personal$/);
    await expectRendered(page);
    await expect(tab(page, "Personal memories")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("No memories loaded yet.")).toBeVisible();
    await page.getByRole("button", { name: "Load" }).click();
    await expect(page.getByText("Choose a person to load their memories.")).toBeVisible();
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByText("Choose a person and write the memory.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Optimize" })).toBeDisabled();
    await expect(page.locator("#memory-user option")).toHaveText(["Choose a person", `Admin ${ws.person.email.split("@")[0].replace("admin-", "")} (${ws.person.email})`, `${sam.name} (${sam.email})`]);

    // Sam's memories.
    await page.locator("#memory-user").selectOption({ label: `${sam.name} (${sam.email})` });
    await expect(page.getByText("No memories loaded yet.")).toBeVisible();
    const items = page.locator("section.table-shell > div");
    for (const text of [`Sam ${tag} likes short answers.`, `Sam ${tag} works nights.`]) {
      await page.locator("#memory-draft").fill(text);
      await page.getByRole("button", { name: "Create" }).click();
      await expect(items.filter({ hasText: text })).toBeVisible();
    }
    await expect(items).toHaveCount(2);
    // Edit one (and cancel an edit).
    await items.filter({ hasText: `works nights` }).getByRole("button", { name: "Edit" }).click();
    await expect(page.getByText("Update memory")).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.locator("#memory-draft")).toHaveValue("");
    await items.filter({ hasText: `works nights` }).getByRole("button", { name: "Edit" }).click();
    await expect(page.locator("#memory-draft")).toHaveValue(`Sam ${tag} works nights.`);
    await page.locator("#memory-draft").fill(`Sam ${tag} works days now.`);
    await page.getByRole("button", { name: "Update" }).click();
    await expect(items.filter({ hasText: "works days now" })).toBeVisible();
    await expect(items.filter({ hasText: "works nights" })).toHaveCount(0);
    // Through the API, Sam sees his own; the admin sees them by his id.
    const listed = await sam.api.get<AgnoMemory[]>("/api/memories");
    expect(listed.map((row) => row.memory).sort()).toEqual([`Sam ${tag} likes short answers.`, `Sam ${tag} works days now.`]);
    expect((await admin.get<AgnoMemory[]>(`/api/memories?user_id=${sam.id}`)).length).toBe(2);
    expect(await admin.get<AgnoMemory[]>("/api/memories")).toEqual([]);

    // Summarize: the model folds them into one.
    await standins.queueModel([{ when: `Sam ${tag} likes short answers.`, text: `Sam ${tag} works days and likes short answers.` }]);
    await page.getByRole("button", { name: "Optimize" }).click();
    await expect(items).toHaveCount(1);
    await expect(items.first()).toContainText(`Sam ${tag} works days and likes short answers.`);
    const summary = await sam.api.get<AgnoMemory[]>("/api/memories");
    expect(summary.map((row) => row.memory)).toEqual([`Sam ${tag} works days and likes short answers.`]);
    // A dry run leaves them be.
    const dry = await admin.post<{ memories_before: number; memories_after: number; applied: boolean; user_id: string }>("/api/memories/optimize", { user_id: sam.id, apply: false }, 200);
    expect(dry).toMatchObject({ memories_before: 1, memories_after: 1, applied: false, user_id: sam.id });
    // Delete.
    await items.first().getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("No memories loaded yet.")).toBeVisible();
    expect(await sam.api.get<AgnoMemory[]>("/api/memories")).toEqual([]);
    await expectDetail(admin, "POST", "/api/memories/optimize", { user_id: sam.id }, 404, "No memories found for user");

    // People manage only their own; admins anyone's in their workspace.
    const own = await sam.api.post<AgnoMemory>("/api/memories", { memory: `My own ${tag}`, topics: ["self"] }, 201);
    expect(own).toMatchObject({ memory: `My own ${tag}`, topics: ["self"] });
    await expectDetail(sam.api, "GET", `/api/memories?user_id=${ws.id}`, undefined, 403, "Administrator role required");
    await expectDetail(sam.api, "POST", "/api/memories", { memory: "Planted", user_id: ws.id }, 403, "Administrator role required");
    await expectDetail(sam.api, "POST", "/api/memories", { memory: "" }, 422);
    await expectDetail(sam.api, "PATCH", `/api/memories/${NOWHERE}`, { memory: "x" }, 404, "Memory not found");
    await expectDetail(sam.api, "DELETE", `/api/memories/${NOWHERE}`, undefined, 404, "Memory not found");
    // The admin's own id space is separate from Sam's: his memory isn't theirs to edit unnamed.
    await expectDetail(admin, "PATCH", `/api/memories/${own.memory_id}`, { memory: "Edited" }, 404, "Memory not found");
    expect(await admin.patch<AgnoMemory>(`/api/memories/${own.memory_id}`, { memory: `Edited ${tag}`, user_id: sam.id })).toMatchObject({ memory: `Edited ${tag}` });
    // Another workspace's admin can't reach Sam's memories even by his id.
    const other = await workspaceOfOne(standins, apiAs);
    expect(await other.api.get<AgnoMemory[]>(`/api/memories?user_id=${sam.id}`)).toEqual([]);
    await expectDetail(other.api, "DELETE", `/api/memories/${own.memory_id}?user_id=${sam.id}`, undefined, 404, "Memory not found");
    await expectDetail(other.api, "PATCH", `/api/memories/${own.memory_id}`, { memory: "Mine", user_id: sam.id }, 404, "Memory not found");
    expect((await sam.api.get<AgnoMemory[]>("/api/memories")).map((row) => row.memory)).toEqual([`Edited ${tag}`]);

    // Summarizing calls a model, so it needs credits.
    await page.locator("#memory-user").selectOption({ label: `${sam.name} (${sam.email})` });
    await expect(items).toHaveCount(1);
    await standins.emptyCredits(ws.tenantId);
    await page.getByRole("button", { name: "Optimize" }).click();
    await expect(page.locator("p.text-rose")).toHaveText(/Organization has no credits remaining/);
    await expectDetail(sam.api, "POST", "/api/memories/optimize", {}, 402, "Organization has no credits remaining");
    await expect(items).toHaveCount(1);
  });
});
