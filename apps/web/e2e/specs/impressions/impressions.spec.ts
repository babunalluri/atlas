/**
 * Impressions: what an agent or team has learned about one person (how they like to
 * work, their feedback on replies, and facts). With an agent's or team's Impressions
 * switch on, a model reads the person's latest conversation after their runs (the
 * scripted model answers with a queued impression), and the result is added to their
 * later runs. Admins see and edit every impression; each person sees and forgets their
 * own. Every test has a workspace of its own, so counts are exact.
 */
import type { Page } from "@playwright/test";

import { Api, type OutboxEntry, type Standins } from "../../support/api";
import { addPerson, publishedAgent, publishedFlow, publishedTeam, runAgent, runFlow, runTeam, unique, wing, workspaceOfOne } from "../../support/build";
import { API_URL } from "../../support/env";
import { at, expect, expectRendered, test } from "../../support/fixtures";

type Fact = { id: string; fact: string; origin: string; source_activity_id: string | null; source_activity_name: string | null };
type Impression = {
  id: string;
  target_type: "agent" | "team";
  target_id: string;
  target_name: string | null;
  user_id: string;
  user_label: string;
  impression: string;
  feedback: string;
  facts_count: number;
  learned_at: string | null;
};
type Detail = Impression & { facts: Fact[]; impressions_on: boolean };
type Listing = { items: Impression[]; total: number };
type Stats = { total: number; with_impression: number; with_feedback: number; recent: number; facts: number };
type Learned = { impression?: string; feedback?: string; new_facts?: string[]; outdated_facts?: number[] };
type ModelBody = { last_user?: string; system?: string; response_format?: string | null };
type Activity = { id: string; name: string };

const I = "/admin/impressions";
const ME = "/api/me/impressions";
const NOWHERE = "00000000-0000-4000-8000-000000000000";
const LEARNING = "You keep an AI";

/** Turn the Impressions switch on (or off) and publish, so runs use it. */
async function switchImpressions(admin: Api, kind: "agents" | "teams", id: string, on = true) {
  await admin.patch(`/admin/${kind}/${id}`, { settings: { impressions: on } });
  await admin.post(`/admin/${kind}/${id}/publish`, undefined, 200);
}

/** What the model answers when it reads a conversation that has this text. */
async function learns(standins: Standins, when: string, answer: Learned | string) {
  const text = typeof answer === "string" ? answer : JSON.stringify({ impression: "", feedback: "", new_facts: [], outdated_facts: [], ...answer });
  await standins.queueModel([{ when, text }]);
}

function bodies(entries: OutboxEntry[]): ModelBody[] {
  return entries.filter((entry) => entry.note !== "embeddings").map((entry) => (entry.body ?? {}) as ModelBody);
}

/** The model calls that read a conversation to learn about a person, for this text. */
async function learningCalls(standins: Standins, text: string): Promise<ModelBody[]> {
  return bodies(await standins.outbox("model")).filter((body) => body.system?.includes(LEARNING) && body.last_user?.includes(text));
}

/** The calls of a run itself (not learning) whose newest message has this text. */
async function runCalls(standins: Standins, text: string): Promise<ModelBody[]> {
  return bodies(await standins.outbox("model")).filter((body) => !body.system?.includes(LEARNING) && body.last_user?.includes(text));
}

async function listing(admin: Api, query = ""): Promise<Listing> {
  return admin.get<Listing>(`${I}${query}`);
}

/** The impression of this agent or team of this person, once there is one. */
async function impressionOf(admin: Api, targetId: string, userId: string, until: (row: Impression) => boolean = () => true): Promise<Detail> {
  let found: Impression | undefined;
  await expect
    .poll(async () => {
      found = (await listing(admin, `?target_id=${targetId}`)).items.find((row) => row.user_id === userId);
      return Boolean(found && until(found));
    }, { timeout: 20_000 })
    .toBe(true);
  return admin.get<Detail>(`${I}/${found!.id}`);
}

async function expectDetail(api: Api, method: string, path: string, data: unknown, status: number, detail?: string) {
  const response = await api.raw(method, path, { data });
  const text = await response.text();
  expect(response.status(), `${method} ${path}: ${text}`).toBe(status);
  if (detail !== undefined) expect((JSON.parse(text) as { detail: unknown }).detail).toBe(detail);
}

async function activityWith(admin: Api, text: string): Promise<Activity> {
  let found: Activity | undefined;
  await expect
    .poll(async () => {
      found = (await admin.get<{ items: Activity[] }>(`/admin/activities?q=${encodeURIComponent(text)}`)).items[0];
      return Boolean(found);
    })
    .toBe(true);
  return found!;
}

/** A guest's run of a public team (the customer chat page and embeds use this). */
async function guestRun(slug: string, teamSlug: string, message: string, guestId?: string): Promise<number> {
  const form = new FormData();
  form.set("message", message);
  form.set("session_id", crypto.randomUUID());
  const response = await fetch(`${API_URL}/public/t/${slug}/teams/${teamSlug}/runs`, {
    method: "POST",
    headers: guestId ? { "x-guest-id": guestId } : {},
    body: form,
  });
  await response.text();
  return response.status;
}

function stat(page: Page, label: string) {
  return page.locator("p.th-label", { hasText: new RegExp(`^${label}$`) }).locator("..");
}

function row(page: Page, text: string) {
  return page.locator("section.table-shell li").filter({ hasText: text });
}

test.describe("learning about people", () => {
  test("[IMPRESS-001] an agent with Impressions on learns about each person after their runs and uses it with them next time", async ({ apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("i").slice(-6);
    const bea = await addPerson(admin, apiAs, "builder", "Bea");
    const agent = await publishedAgent(admin, `Desk ${tag}`);
    const quiet = await publishedAgent(admin, `Quiet ${tag}`);
    await switchImpressions(admin, "agents", agent.id);

    // Her first run: the model reads it and the agent now has an impression of her.
    const first = `I run the Pune warehouse and like short answers ${tag} #reply noted`;
    await learns(standins, `Person: ${first}`, {
      impression: "Runs the Pune warehouse; prefers short answers.",
      new_facts: ["Manages the Pune warehouse", "  Prefers   short answers ", "manages the pune warehouse."],
    });
    expect((await runAgent(bea.api, agent.id, first)).status).toBe(200);
    const learned = await impressionOf(admin, agent.id, bea.id);
    expect(learned).toMatchObject({
      target_type: "agent",
      target_name: agent.name,
      user_label: bea.name,
      impression: "Runs the Pune warehouse; prefers short answers.",
      feedback: "",
      facts_count: 2,
      impressions_on: true,
    });
    expect(learned.learned_at).toBeTruthy();
    expect(learned.facts.map((fact) => fact.fact).sort()).toEqual(["Manages the Pune warehouse", "Prefers short answers"]);
    const activity = await activityWith(admin, `Pune warehouse and like short answers ${tag}`);
    for (const fact of learned.facts) expect(fact).toMatchObject({ origin: "learned", source_activity_id: activity.id, source_activity_name: activity.name });
    const [reading] = await learningCalls(standins, first);
    expect(reading.system).toContain(`You keep an AI agent called "${agent.name}"`);
    expect(reading.last_user).toContain("Current impression: (none yet)");
    expect(reading.last_user).toContain("Known facts:\n(none yet)");
    expect(reading.last_user).toContain(`Person: ${first}\nReply: noted`);

    // Her next conversation starts with what the agent knows about her.
    const second = `What is on shelf nine today ${tag} #reply shelf`;
    const later = await runAgent(bea.api, agent.id, second);
    const [used] = await runCalls(standins, second);
    expect(used.system).toContain("<about_this_person>");
    expect(used.system).toContain("Impression: Runs the Pune warehouse; prefers short answers.");
    expect(used.system).toContain("- Manages the Pune warehouse");

    // Someone else's runs never see her impression; a reply the model can't read
    // teaches nothing and doesn't touch the run.
    const theirs = `Hello from the admin ${tag} #reply hi admin`;
    await learns(standins, `Person: ${theirs}`, "this is not an impression");
    const adminRun = await runAgent(admin, agent.id, theirs);
    expect(adminRun.status).toBe(200);
    const [adminCall] = await runCalls(standins, theirs);
    expect(adminCall.system ?? "").not.toContain("about_this_person");
    // An agent with the switch off neither learns nor uses impressions.
    const elsewhere = `Quiet question ${tag} #reply quiet`;
    await runAgent(bea.api, quiet.id, elsewhere);
    expect((await runCalls(standins, elsewhere))[0].system ?? "").not.toContain("about_this_person");

    // Her thumbs down is learned from at once: feedback, a new fact, an outdated
    // learned fact goes; a fact an admin wrote stays even if the model calls it outdated.
    const manual = await admin.post<Fact>(`${I}/${learned.id}/facts`, { fact: `Badge number ends in ${tag}` }, 201);
    const known = (await admin.get<Detail>(`${I}/${learned.id}`)).facts;
    const shortFact = known.findIndex((fact) => fact.fact === "Prefers short answers") + 1;
    const manualFact = known.findIndex((fact) => fact.id === manual.id) + 1;
    await learns(standins, `Their feedback: thumbs down — Still too long ${tag}`, {
      impression: "Runs the Pune warehouse; wants one-line answers.",
      feedback: "Found the answers too long.",
      new_facts: ["Works the night shift"],
      outdated_facts: [shortFact, manualFact, 99],
    });
    await bea.api.post(`/api/sessions/${later.sessionId}/feedback`, { rating: -1, comment: `Still too long ${tag}` }, 200);
    const updated = await impressionOf(admin, agent.id, bea.id, (row) => row.feedback !== "");
    expect(updated).toMatchObject({ impression: "Runs the Pune warehouse; wants one-line answers.", feedback: "Found the answers too long.", facts_count: 3 });
    expect(updated.facts.map((fact) => [fact.fact, fact.origin]).sort()).toEqual([
      [`Badge number ends in ${tag}`, "manual"],
      ["Manages the Pune warehouse", "learned"],
      ["Works the night shift", "learned"],
    ]);
    const [reread] = await learningCalls(standins, `Still too long ${tag}`);
    expect(reread.last_user).toContain("Current impression: Runs the Pune warehouse; prefers short answers.");
    expect(reread.last_user).toContain(`${manualFact}. Badge number ends in ${tag}`);
    expect(reread.last_user).toContain(`Person: ${second}`);
    expect(reread.last_user).not.toContain(first);

    // Nothing was kept from the admin's unreadable reply or the quiet agent.
    expect((await listing(admin, `?target_id=${agent.id}`)).items.map((item) => item.user_id)).toEqual([bea.id]);
    expect((await listing(admin, `?target_id=${quiet.id}`)).total).toBe(0);
    expect(await learningCalls(standins, elsewhere)).toEqual([]);

    // Switched off: the impression stays but isn't used.
    await switchImpressions(admin, "agents", agent.id, false);
    const off = `Anything new on shelf nine ${tag} #reply nothing`;
    await runAgent(bea.api, agent.id, off);
    expect((await runCalls(standins, off))[0].system ?? "").not.toContain("about_this_person");
    expect((await admin.get<Detail>(`${I}/${learned.id}`)).impressions_on).toBe(false);
  });

  test("[IMPRESS-001] a team with Impressions on learns once per run, and its member agents don't learn from team runs", async ({ apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("i").slice(-6);
    const sam = await addPerson(admin, apiAs, "end_user", "Sam");
    const member = await publishedAgent(admin, `Member ${tag}`);
    await switchImpressions(admin, "agents", member.id);
    const team = await publishedTeam(admin, member.id, `Crew ${tag}`);
    await switchImpressions(admin, "teams", team.id);
    await wing(admin, { members: [{ target_type: "team", config_id: team.id }], users: [sam.id] });

    const asked = `Please book the loading dock for Friday ${tag} #reply booked`;
    await learns(standins, `Person: ${asked}`, { impression: "Books the loading dock.", new_facts: ["Schedules Friday deliveries"] });
    expect((await runTeam(sam.api, team.id, asked)).status).toBe(200);
    const learned = await impressionOf(admin, team.id, sam.id);
    expect(learned).toMatchObject({ target_type: "team", target_name: team.name, impression: "Books the loading dock.", facts_count: 1 });
    const calls = await learningCalls(standins, asked);
    expect(calls).toHaveLength(1);
    expect(calls[0].system).toContain(`You keep an AI team called "${team.name}"`);
    expect((await listing(admin, `?target_id=${member.id}`)).total).toBe(0);

    const next = `And next Friday ${tag} #reply again`;
    await runTeam(sam.api, team.id, next);
    expect((await runCalls(standins, next)).some((body) => body.system?.includes("Impression: Books the loading dock."))).toBe(true);
    expect((await listing(admin, "")).total).toBe(1);
  });

  test("[IMPRESS-005] never learned from previews, scheduled runs, guests (public chat and embeds) or service accounts; a person's own API key counts", async ({ apiAs, standins, request }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("i").slice(-6);
    const agent = await publishedAgent(admin, `Front ${tag}`);
    await switchImpressions(admin, "agents", agent.id);
    const team = await publishedTeam(admin, agent.id, `Lobby ${tag}`);
    await switchImpressions(admin, "teams", team.id);
    await admin.patch(`/admin/teams/${team.id}`, { public_access: true });
    const sam = await addPerson(admin, apiAs, "end_user", "Sam");

    // A preview from the editor (of the draft being edited).
    await admin.patch(`/admin/agents/${agent.id}`, { instructions: "You help people at the front desk." });
    const preview = `Preview question ${tag} #reply previewed`;
    const previewed = await admin.raw("POST", "/v1/agents/tenant-agent/runs", {
      multipart: { message: preview, session_id: crypto.randomUUID(), agent_config_id: agent.id, stream: "true", background: "true", preview: "true" },
    });
    expect(previewed.status()).toBe(200);
    await previewed.text();
    // A scheduled run.
    const scheduled = `Scheduled question ${tag} #reply on schedule`;
    const schedule = await admin.post<{ id: string }>("/api/admin/schedules", { name: unique("sched"), target_type: "team", target_id: team.id, timing: { kind: "daily", time: "09:00" }, timezone: "UTC", message: scheduled }, 201);
    await admin.post(`/api/admin/schedules/${schedule.id}/run`, undefined, 202);
    await expect.poll(async () => (await admin.get<{ status: string }[]>(`/api/admin/schedules/${schedule.id}/runs`))[0]?.status, { timeout: 60_000 }).toBe("completed");
    // Guests of the public team: anonymous, with a guest id, and one claiming a member's id.
    const guest = `Guest question ${tag} #reply welcome`;
    expect(await guestRun(ws.slug, team.slug, guest)).toBe(200);
    expect(await guestRun(ws.slug, team.slug, `${guest} again`, `visitor-${tag}-0001`)).toBe(200);
    expect(await guestRun(ws.slug, team.slug, `${guest} as Sam`, sam.id)).toBe(200);
    // A service account's key.
    const account = await admin.post<{ id: string }>("/admin/service-accounts", { name: `Robot ${tag}`, role: "tenant_admin" }, 201);
    const robotKey = await admin.post<{ key: string }>("/admin/api-keys", { kind: "service_account", service_account_id: account.id, description: `robot ${tag}`, role: "tenant_admin" }, 201);
    const robot = `Robot question ${tag} #reply beep`;
    expect((await runAgent(new Api(request, robotKey.key), agent.id, robot)).status).toBe(200);
    // Meanwhile a person's own key is them: learned.
    const ownKey = await admin.post<{ key: string }>("/admin/api-keys", { kind: "personal", description: `mine ${tag}`, role: "tenant_admin" }, 201);
    const mine = `My own key question ${tag} #reply yours`;
    await learns(standins, `Person: ${mine}`, { impression: "Uses an API key." });
    await runAgent(new Api(request, ownKey.key), agent.id, mine);
    await impressionOf(admin, agent.id, ws.id);

    for (const text of [preview, scheduled, guest, robot]) expect(await learningCalls(standins, text), text).toEqual([]);
    const everyone = await listing(admin);
    expect(everyone.items.map((item) => [item.target_id, item.user_id])).toEqual([[agent.id, ws.id]]);
    // A guest isn't anyone's impression, even under a member's id.
    const guestCall = (await runCalls(standins, `${guest} as Sam`))[0];
    expect(guestCall.system ?? "").not.toContain("about_this_person");
    // And a guest's activity can't be learned from by hand.
    const guestActivity = await activityWith(admin, `${guest} again`);
    await expectDetail(admin, "POST", `${I}/learn`, { activity_id: guestActivity.id }, 422, "Only conversations of people in this workspace build impressions");
    // A service account has no personal pages, impressions included.
    await expectDetail(new Api(request, robotKey.key), "GET", ME, undefined, 403, "Service accounts have no personal settings");
  });
});

test.describe("what admins see and change", () => {
  test("[IMPRESS-002] create, find, edit and delete impressions and their facts on the pages", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("i").slice(-6);
    const sam = await addPerson(admin, apiAs, "end_user", "Sam");
    const agent = await publishedAgent(admin, `Concierge ${tag}`);
    const team = await publishedTeam(admin, agent.id, `Front desk ${tag}`);
    await switchImpressions(admin, "teams", team.id);
    const adminLabel = (await admin.get<{ user_id: string; label: string }[]>(`${I}/people`)).find((person) => person.user_id === ws.id)!.label;

    const page = await pageAs(ws.person);
    await page.goto(at("/admin/impressions"));
    await expectRendered(page);
    await expect(page.getByText("No impressions yet. They appear as people talk to agents and teams with Impressions on.")).toBeVisible();
    await expect(stat(page, "Total impressions")).toContainText("0 facts learned or added");

    // New: the agent's switch is off, which the form says; "Me" by default.
    await page.getByRole("link", { name: "New impression" }).click();
    await expect(page).toHaveURL(/\/admin\/impressions\/new$/);
    await expectRendered(page);
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("alert")).toHaveText("Choose an agent or a team");
    await page.getByLabel("Agent or team").selectOption({ label: agent.name });
    await expect(page.getByText(`Impressions are off for ${agent.name}: it won't use this until they're turned on in its settings.`)).toBeVisible();
    await page.getByLabel("Agent or team").selectOption({ label: team.name });
    await expect(page.getByText(/Impressions are off for/)).toBeHidden();
    await page.getByLabel("Agent or team").selectOption({ label: agent.name });
    await expect(page.getByLabel("Person")).toHaveValue("");
    await page.getByLabel("User impression").fill("Runs the front desk on weekends.");
    await page.getByLabel("Feedback").fill("Likes a greeting first.");
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page).toHaveURL(/\/admin\/impressions\/[0-9a-f-]{36}$/);
    const mineId = page.url().split("/").pop()!;
    await expectRendered(page);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(`${agent.name}’s impression of ${adminLabel}`);
    await expect(page.getByText(`Impressions are off for this agent, so it neither learns nor uses this.`)).toBeVisible();
    await expect(page.getByRole("link", { name: "Turn them on in its settings" })).toHaveAttribute("href", new RegExp(`/admin/agents/${agent.id}$`));
    await expect(page.getByText("Runs the front desk on weekends.")).toBeVisible();
    await expect(page.getByText("No facts yet. They're learned from conversations, or add one above.")).toBeVisible();

    // Edit, then cancel an edit.
    await page.getByRole("button", { name: "Edit impression" }).click();
    await page.getByLabel("User impression").fill("  Runs the   front desk\n\n on weekdays.  ");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("status")).toHaveText("Saved");
    await expect(page.getByText("Runs the front desk on weekdays.")).toBeVisible();
    await page.getByRole("button", { name: "Edit impression" }).click();
    await page.getByLabel("Feedback").fill("Changed my mind");
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByText("Likes a greeting first.")).toBeVisible();

    // Facts: add, a repeat is refused, edit (now an admin's wording), remove.
    const facts = page.getByRole("list", { name: "Facts" });
    await page.getByLabel("New fact").fill("Speaks Marathi");
    await page.getByRole("button", { name: "Add fact" }).click();
    await expect(facts).toContainText("Speaks Marathi");
    await expect(facts).toContainText("Added by an admin");
    await expect(page.getByText("1 of 30")).toBeVisible();
    await page.getByLabel("New fact").fill("speaks  marathi.");
    await page.getByLabel("New fact").press("Enter");
    await expect(page.getByRole("alert")).toHaveText("That fact is already there");
    await page.getByLabel("New fact").fill("Starts at seven");
    await page.getByRole("button", { name: "Add fact" }).click();
    await expect(page.getByText("2 of 30")).toBeVisible();
    await page.getByRole("button", { name: "Edit “Starts at seven”" }).click();
    await page.getByLabel("Edit fact").fill("Speaks Marathi");
    await page.getByRole("button", { name: "Save fact" }).click();
    await expect(page.getByRole("alert")).toHaveText("That fact is already there");
    await page.getByLabel("Edit fact").fill("Starts at eight");
    await page.getByLabel("Edit fact").press("Enter");
    await expect(facts).toContainText("Starts at eight");
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe("Remove “Speaks Marathi”?");
      void dialog.dismiss();
    });
    await page.getByRole("button", { name: "Remove “Speaks Marathi”" }).click();
    await expect(facts).toContainText("Speaks Marathi");
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Remove “Speaks Marathi”" }).click();
    await expect(facts).not.toContainText("Speaks Marathi");
    await expect(page.getByText("1 of 30")).toBeVisible();

    // A second impression of the same person by the same agent is refused.
    await page.goto(at("/admin/impressions/new"));
    await page.getByLabel("Agent or team").selectOption({ label: agent.name });
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("alert")).toHaveText(/This agent already has an impression of that person$/);
    // Of Sam, by the team.
    await page.getByLabel("Agent or team").selectOption({ label: team.name });
    await page.getByLabel("Person").selectOption({ label: `${sam.name} (${sam.email})` });
    await page.getByLabel("User impression").fill("New on the night shift.");
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(`${team.name}’s impression of ${sam.name}`);
    await expect(page.getByText(/Impressions are off for this/)).toBeHidden();

    // The list: stats, search by person or by agent, agents or teams.
    await page.goto(at("/admin/impressions"));
    await expect(stat(page, "Total impressions")).toContainText("2");
    await expect(stat(page, "Total impressions")).toContainText("1 fact learned or added");
    await expect(stat(page, "With an impression")).toContainText("2");
    await expect(stat(page, "With feedback")).toContainText("1");
    await expect(stat(page, "Recent")).toContainText("2");
    await expect(row(page, adminLabel)).toContainText("Runs the front desk on weekdays. · 1 fact");
    await expect(row(page, sam.name)).toContainText(team.name);
    await page.getByLabel("Search impressions").fill(sam.email);
    await expect(page.locator("section.table-shell li")).toHaveCount(1);
    await expect(page.getByText("1–1 of 1")).toBeVisible();
    await page.getByLabel("Search impressions").fill(`concierge ${tag}`);
    await expect(row(page, adminLabel)).toBeVisible();
    await expect(page.locator("section.table-shell li")).toHaveCount(1);
    await page.getByLabel("Agents or teams").selectOption("team");
    await expect(page.getByText("No impressions match.")).toBeVisible();
    await page.getByLabel("Search impressions").fill("");
    await expect(row(page, sam.name)).toBeVisible();
    await expect(page.locator("section.table-shell li")).toHaveCount(1);
    await page.getByLabel("Agents or teams").selectOption("");

    // Delete from the list (confirmed), and from the page.
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe(`Delete ${team.name}’s impression of ${sam.name}? The team forgets everything it learned about ${sam.name}.`);
      void dialog.accept();
    });
    await page.getByRole("button", { name: `Delete ${team.name}’s impression of ${sam.name}` }).click();
    await expect(row(page, sam.name)).toBeHidden();
    await expect(stat(page, "Total impressions")).toContainText("1");
    await page.getByRole("link", { name: `Open ${agent.name}’s impression of ${adminLabel}` }).click();
    await expect(page).toHaveURL(new RegExp(`/admin/impressions/${mineId}$`));
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe(`Delete ${agent.name}’s impression of ${adminLabel}? Its facts go too.`);
      void dialog.accept();
    });
    await page.getByRole("button", { name: "Delete" }).click();
    await expect(page).toHaveURL(/\/admin\/impressions$/);
    await expect(page.getByText("No impressions yet. They appear as people talk to agents and teams with Impressions on.")).toBeVisible();
    await expectDetail(admin, "GET", `${I}/${mineId}`, undefined, 404, "Impression not found");
  });

  test("[IMPRESS-002] the API checks people, agents and teams, lengths and the fact limit; admins only, and only their workspace's", async ({ apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("i").slice(-6);
    const bea = await addPerson(admin, apiAs, "builder", "Bea");
    const sam = await addPerson(admin, apiAs, "end_user", "Sam");
    const agent = await publishedAgent(admin, `Clerk ${tag}`);
    const team = await publishedTeam(admin, agent.id, `Counter ${tag}`);
    await switchImpressions(admin, "teams", team.id);

    // Who can use it: workspace admins only.
    for (const who of [bea.api, sam.api]) {
      for (const path of [I, `${I}/stats`, `${I}/targets`, `${I}/people`]) await expectDetail(who, "GET", path, undefined, 403);
      await expectDetail(who, "POST", I, { target_type: "agent", target_id: agent.id }, 403);
    }

    // What can be made.
    await expectDetail(admin, "POST", I, { target_type: "agent", target_id: NOWHERE }, 422, "That agent doesn't exist");
    await expectDetail(admin, "POST", I, { target_type: "team", target_id: agent.id }, 422, "That team doesn't exist");
    await expectDetail(admin, "POST", I, { target_type: "flow", target_id: agent.id }, 422);
    await expectDetail(admin, "POST", I, { target_type: "agent", target_id: agent.id, user_id: "someone-else" }, 422, "That person isn't in this workspace");
    await expectDetail(admin, "POST", I, { target_type: "agent", target_id: agent.id, user_id: sam.id, impression: "x".repeat(1001) }, 422, "Keep it to 1,000 characters");
    await expectDetail(admin, "POST", I, { target_type: "agent", target_id: agent.id, user_id: sam.id, feedback: "x".repeat(2001) }, 422);
    const ofSam = await admin.post<Detail>(I, { target_type: "agent", target_id: agent.id, user_id: ` ${sam.id} `, impression: " Quiet \n\n\n but   sharp ", feedback: "" }, 201);
    expect(ofSam).toMatchObject({ user_id: sam.id, user_label: sam.name, impression: "Quiet\nbut sharp", feedback: "", facts: [], facts_count: 0, impressions_on: false, learned_at: null });
    await expectDetail(admin, "POST", I, { target_type: "agent", target_id: agent.id, user_id: sam.id }, 409, "This agent already has an impression of that person");
    const ofMe = await admin.post<Detail>(I, { target_type: "team", target_id: team.id }, 201);
    expect(ofMe).toMatchObject({ user_id: ws.id, impressions_on: true });
    const ofBea = await admin.post<Detail>(I, { target_type: "team", target_id: team.id, user_id: bea.id, feedback: "Wants tables" }, 201);

    // Editing: only what's sent changes.
    expect(await admin.patch<Detail>(`${I}/${ofSam.id}`, { feedback: "Liked the summary" })).toMatchObject({ impression: "Quiet\nbut sharp", feedback: "Liked the summary" });
    expect(await admin.patch<Detail>(`${I}/${ofSam.id}`, { impression: "" })).toMatchObject({ impression: "", feedback: "Liked the summary" });
    await expectDetail(admin, "PATCH", `${I}/${ofSam.id}`, { impression: "y".repeat(1001) }, 422, "Keep it to 1,000 characters");

    // Facts: written, unique (case, spaces and a full stop aside), at most 500 characters, at most 30.
    const fact = await admin.post<Fact>(`${I}/${ofSam.id}/facts`, { fact: "  Works   nights " }, 201);
    expect(fact).toMatchObject({ fact: "Works nights", origin: "manual", source_activity_id: null });
    await expectDetail(admin, "POST", `${I}/${ofSam.id}/facts`, { fact: "works nights." }, 422, "That fact is already there");
    await expectDetail(admin, "POST", `${I}/${ofSam.id}/facts`, { fact: "   " }, 422, "Write the fact");
    await expectDetail(admin, "POST", `${I}/${ofSam.id}/facts`, { fact: "" }, 422);
    await expectDetail(admin, "POST", `${I}/${ofSam.id}/facts`, { fact: "z".repeat(501) }, 422, "Keep it to 500 characters");
    expect(await admin.patch<Fact>(`${I}/${ofSam.id}/facts/${fact.id}`, { fact: "Works early mornings" })).toMatchObject({ fact: "Works early mornings", origin: "manual" });
    await expectDetail(admin, "PATCH", `${I}/${ofSam.id}/facts/${fact.id}`, { fact: "  " }, 422, "Write the fact");
    await expectDetail(admin, "PATCH", `${I}/${ofSam.id}/facts/${NOWHERE}`, { fact: "Anything" }, 404, "Fact not found");
    await expectDetail(admin, "PATCH", `${I}/${ofMe.id}/facts/${fact.id}`, { fact: "Anything" }, 404, "Fact not found");
    for (let index = 1; index < 30; index += 1) await admin.post(`${I}/${ofSam.id}/facts`, { fact: `Fact number ${index}` }, 201);
    await expectDetail(admin, "POST", `${I}/${ofSam.id}/facts`, { fact: "One too many" }, 422, "An impression keeps at most 30 facts: remove one first");
    expect((await admin.get<Detail>(`${I}/${ofSam.id}`)).facts_count).toBe(30);
    await admin.delete(`${I}/${ofSam.id}/facts/${fact.id}`, 204);
    await expectDetail(admin, "DELETE", `${I}/${ofSam.id}/facts/${fact.id}`, undefined, 404, "Fact not found");
    await admin.post(`${I}/${ofSam.id}/facts`, { fact: "One more fits now" }, 201);

    // Finding: by person (name or email) or by agent or team; within one agent or team, by person only.
    expect(await admin.get<Stats>(`${I}/stats`)).toEqual({ total: 3, with_impression: 0, with_feedback: 2, recent: 3, facts: 30 });
    expect((await listing(admin, `?q=${encodeURIComponent(sam.email)}`)).items.map((item) => item.id)).toEqual([ofSam.id]);
    expect((await listing(admin, `?q=${encodeURIComponent(`counter ${tag}`)}`)).total).toBe(2);
    expect((await listing(admin, `?q=${encodeURIComponent(`counter ${tag}`)}&target_id=${team.id}`)).total).toBe(0);
    expect((await listing(admin, `?q=Bea&target_id=${team.id}`)).items.map((item) => item.id)).toEqual([ofBea.id]);
    expect((await listing(admin, "?target_type=agent")).items.map((item) => item.id)).toEqual([ofSam.id]);
    expect((await listing(admin, "?q=nobody-at-all")).total).toBe(0);
    expect((await listing(admin, "?limit=2")).items).toHaveLength(2);
    expect((await listing(admin, "?limit=2&offset=2")).items).toHaveLength(1);
    for (const query of ["?limit=0", "?limit=201", "?offset=-1", "?target_type=flow", `?q=${"q".repeat(201)}`]) await expectDetail(admin, "GET", `${I}${query}`, undefined, 422);
    expect(await admin.get<{ target_id: string; impressions_on: boolean; name: string }[]>(`${I}/targets`)).toEqual([
      { target_type: "agent", target_id: agent.id, name: agent.name, impressions_on: false },
      { target_type: "team", target_id: team.id, name: team.name, impressions_on: true },
    ]);
    expect((await admin.get<{ user_id: string }[]>(`${I}/people`)).map((person) => person.user_id).sort()).toEqual([ws.id, bea.id, sam.id].sort());

    // Another workspace's impressions are not found.
    const acme = await apiAs({ email: "admin@acme.example.com" });
    for (const [method, path, data] of [
      ["GET", `${I}/${ofSam.id}`, undefined],
      ["PATCH", `${I}/${ofSam.id}`, { impression: "mine now" }],
      ["DELETE", `${I}/${ofSam.id}`, undefined],
      ["POST", `${I}/${ofSam.id}/facts`, { fact: "Planted" }],
      ["DELETE", `${ME}/${ofSam.id}`, undefined],
    ] as const) {
      await expectDetail(acme, method, path, data, 404, "Impression not found");
    }
    await expectDetail(acme, "POST", I, { target_type: "agent", target_id: agent.id }, 422, "That agent doesn't exist");
    expect((await listing(acme, `?q=${encodeURIComponent(sam.email)}`)).total).toBe(0);
    await expectDetail(admin, "GET", `${I}/${NOWHERE}`, undefined, 404, "Impression not found");

    // Paging on the page, 25 at a time.
    for (let index = 0; index < 23; index += 1) {
      const extra = await admin.post<{ id: string }>("/admin/agents", { slug: unique("ag"), name: `Extra ${index} ${tag}`, instructions: "Hi" }, 201);
      await admin.post(I, { target_type: "agent", target_id: extra.id, user_id: sam.id, impression: `Extra ${index}` }, 201);
    }
    await admin.delete(`${I}/${ofMe.id}`, 204);
    expect((await listing(admin)).total).toBe(25);
    await admin.post(I, { target_type: "team", target_id: team.id, impression: "Back again" }, 201);
  });
});

test.describe("learning from one activity", () => {
  test("[IMPRESS-003] an admin learns an impression from an activity, whatever the switch says; what can't be learned from", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("i").slice(-6);
    const bea = await addPerson(admin, apiAs, "builder", "Bea");
    const agent = await publishedAgent(admin, `Archivist ${tag}`);
    const flow = await publishedFlow(admin, agent.id, `Pipeline ${tag}`);

    // A conversation of Bea's with an agent whose switch is off: nothing learned by itself.
    const said = `I keep the archive in Nagpur ${tag} #reply filed`;
    await runAgent(bea.api, agent.id, said);
    const activity = await activityWith(admin, `archive in Nagpur ${tag}`);
    expect(await learningCalls(standins, said)).toEqual([]);

    const page = await pageAs(ws.person);
    await page.goto(at(`/admin/activities/${activity.id}`));
    await expectRendered(page);
    await learns(standins, `Person: ${said}`, { impression: "Keeps the Nagpur archive.", new_facts: ["Based in Nagpur"] });
    await page.getByRole("button", { name: "Learn impression" }).click();
    await expect(page.getByRole("status")).toContainText(`Updated what ${agent.name} knows about ${bea.name}.`);
    await page.getByRole("link", { name: "Open the impression" }).click();
    await expect(page).toHaveURL(/\/admin\/impressions\/[0-9a-f-]{36}$/);
    await expect(page.getByText("Keeps the Nagpur archive.")).toBeVisible();
    const facts = page.getByRole("list", { name: "Facts" });
    await expect(facts).toContainText("Based in Nagpur");
    await expect(facts).toContainText("Learned");
    await expect(page.getByText(`Impressions are off for this agent, so it neither learns nor uses this.`)).toBeVisible();
    await facts.getByRole("link", { name: activity.name }).click();
    await expect(page).toHaveURL(new RegExp(`/admin/activities/${activity.id}$`));

    // Again straight away: nothing new to learn.
    await expectRendered(page);
    await page.getByRole("button", { name: "Learn impression" }).click();
    await expect(page.getByText("Nothing to learn: the activity has no messages, or it was just learned from")).toBeVisible();
    // The model's answer can't be read.
    const other = `Second conversation ${tag} #reply ok`;
    await runAgent(bea.api, agent.id, other);
    const otherActivity = await activityWith(admin, `Second conversation ${tag}`);
    await learns(standins, `Person: ${other}`, "not an impression at all");
    await expectDetail(admin, "POST", `${I}/learn`, { activity_id: otherActivity.id }, 502, "The model could not read this activity");
    // A model the workspace can't use.
    await expectDetail(admin, "POST", `${I}/learn`, { activity_id: otherActivity.id, model_id: "no-such-model" }, 400);

    // Flows learn through their agents and teams: no button, and the API says so.
    const flowRun = `Flow question ${tag} #reply flowed`;
    await runFlow(admin, flow.id, flowRun);
    const flowActivity = await activityWith(admin, `Flow question ${tag}`);
    await page.goto(at(`/admin/activities/${flowActivity.id}`));
    await expectRendered(page);
    await expect(page.getByRole("button", { name: "Edit name" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Learn impression" })).toBeHidden();
    await expectDetail(admin, "POST", `${I}/learn`, { activity_id: flowActivity.id }, 422, "Flows learn through their agents and teams");
    await expectDetail(admin, "POST", `${I}/learn`, { activity_id: NOWHERE }, 404, "Activity not found");
    await expectDetail(bea.api, "POST", `${I}/learn`, { activity_id: activity.id }, 403);
    const acme = await apiAs({ email: "admin@acme.example.com" });
    await expectDetail(acme, "POST", `${I}/learn`, { activity_id: activity.id }, 404, "Activity not found");
  });
});

test.describe("each person's own", () => {
  test("[IMPRESS-004] a person sees what agents and teams remember about them in Settings, and makes them forget", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("i").slice(-6);
    const sam = await addPerson(admin, apiAs, "end_user", "Sam");
    const bea = await addPerson(admin, apiAs, "builder", "Bea");
    const agent = await publishedAgent(admin, `Helper ${tag}`);
    const team = await publishedTeam(admin, agent.id, `Shift ${tag}`);
    await wing(admin, { members: [{ target_type: "team", config_id: team.id }], users: [sam.id] });
    const byTeam = await admin.post<Detail>(I, { target_type: "team", target_id: team.id, user_id: sam.id, impression: "Covers the night shift.", feedback: "Likes checklists." }, 201);
    for (const fact of ["Speaks Tamil", "Drives a forklift"]) await admin.post(`${I}/${byTeam.id}/facts`, { fact }, 201);
    const byAgent = await admin.post<Detail>(I, { target_type: "agent", target_id: agent.id, user_id: sam.id, impression: "Asks about rotas." }, 201);
    const ofBea = await admin.post<Detail>(I, { target_type: "agent", target_id: agent.id, user_id: bea.id, impression: "Not Sam." }, 201);

    // Only their own.
    expect((await sam.api.get<Detail[]>(ME)).map((item) => item.id).sort()).toEqual([byTeam.id, byAgent.id].sort());
    expect((await bea.api.get<Detail[]>(ME)).map((item) => item.id)).toEqual([ofBea.id]);
    expect(await admin.get<Detail[]>(ME)).toEqual([]);
    await expectDetail(sam.api, "DELETE", `${ME}/${ofBea.id}`, undefined, 404, "Impression not found");
    await expectDetail(sam.api, "DELETE", `${ME}/${ofBea.id}/facts/${NOWHERE}`, undefined, 404, "Impression not found");
    await expectDetail(sam.api, "DELETE", `${ME}/${byTeam.id}/facts/${NOWHERE}`, undefined, 404, "Fact not found");
    await expectDetail(sam.api, "GET", `${I}/${byTeam.id}`, undefined, 403);

    const page = await pageAs(sam);
    await page.goto(at(`/t/${ws.slug}/settings`));
    await expectRendered(page);
    const section = page.locator("section#impressions");
    await expect(section.getByRole("heading", { name: "What agents remember about you" })).toBeVisible();
    const teamCard = section.locator("article").filter({ hasText: team.name });
    await expect(teamCard).toContainText("Team");
    await expect(teamCard).toContainText("Covers the night shift.");
    await expect(teamCard).toContainText("Your feedback: Likes checklists.");
    await expect(teamCard.getByRole("list", { name: "Facts" }).getByRole("listitem")).toHaveCount(2);
    await expect(section.locator("article").filter({ hasText: agent.name })).toContainText("Asks about rotas.");
    await expect(section).not.toContainText("Not Sam.");

    // Forget one fact, then everything the team learned (confirmed).
    await teamCard.getByRole("button", { name: "Forget “Speaks Tamil”" }).click();
    await expect(teamCard).not.toContainText("Speaks Tamil");
    expect((await admin.get<Detail>(`${I}/${byTeam.id}`)).facts.map((fact) => fact.fact)).toEqual(["Drives a forklift"]);
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe(`Make ${team.name} forget everything it learned about you?`);
      void dialog.dismiss();
    });
    await teamCard.getByRole("button", { name: "Forget", exact: true }).click();
    await expect(teamCard).toBeVisible();
    page.once("dialog", (dialog) => void dialog.accept());
    await teamCard.getByRole("button", { name: "Forget", exact: true }).click();
    await expect(teamCard).toBeHidden();
    await expectDetail(admin, "GET", `${I}/${byTeam.id}`, undefined, 404, "Impression not found");
    await sam.api.delete(`${ME}/${byAgent.id}`, 204);
    await page.reload();
    await expect(section.getByText("No agent or team remembers anything about you yet.")).toBeVisible();
    expect((await listing(admin)).items.map((item) => item.id)).toEqual([ofBea.id]);
  });
});
