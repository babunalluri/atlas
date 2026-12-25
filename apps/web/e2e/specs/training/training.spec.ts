/**
 * Training: analyse an agent's or team's conversation to draft examples of good
 * answers, review and approve them, and let approved ones guide later runs on
 * similar questions. Every test has a workspace of its own: the settings are
 * workspace-wide and the counts on the page are exact.
 */
import type { Locator, Page } from "@playwright/test";

import type { Api, OutboxEntry, Standins } from "../../support/api";
import {
  addPerson,
  echoTool,
  publishedAgent,
  publishedFlow,
  publishedTeam,
  runAgent,
  runFlow,
  runTeam,
  unique,
  wing,
  workspaceOfOne,
} from "../../support/build";
import { at, expect, expectRendered, test } from "../../support/fixtures";

type Example = {
  id: string;
  target_type: "agent" | "team";
  target_id: string;
  target_name: string | null;
  source_activity_id: string | null;
  question: string;
  answer: string;
  guidance: string;
  status: "draft" | "approved";
  has_embedding: boolean;
  embedding_current: boolean;
  use_count: number;
  last_used_at: string | null;
  approved_at: string | null;
};
type Analysis = { id: string; activity_id: string; summary: string; went_well: string[]; to_improve: string[]; example_count: number };
type Target = { target_type: string; target_id: string; name: string; wings: string[]; activities: number; completed: number; approved: number; drafts: number };
type Activity = { id: string; name: string; channel: string; status: string | null; run_count: number; thumbs_up: number; thumbs_down: number; analyzed: boolean; examples: number };
type Stats = {
  activities: number;
  activities_analyzed: number;
  examples: number;
  approved: number;
  drafts: number;
  with_embeddings: number;
  pending_embeddings: number;
  coverage: number;
  times_used: number;
  settings: { use_in_runs: boolean; max_examples: number };
  embeddings_available: boolean;
};
type Hit = Example & { score: number; matched_by: "meaning" | "keywords"; would_guide: boolean };
type Draft = { question: string; answer: string; guidance?: string };
type ModelBody = { last_user: string; system: string; response_format: string | null };

const T = "/admin/training";
const NOWHERE = "00000000-0000-4000-8000-000000000000";

type Workspace = Awaited<ReturnType<typeof workspaceOfOne>>;

/** This agent's or team's activities, once `count` of them are recorded. */
async function activitiesOf(admin: Api, kind: "agent" | "team", id: string, count = 1): Promise<Activity[]> {
  let items: Activity[] = [];
  await expect
    .poll(async () => {
      items = (await admin.get<{ items: Activity[] }>(`${T}/targets/${kind}/${id}/activities`)).items;
      return items.length;
    })
    .toBe(count);
  return items;
}

/** Queue what the model answers to the analysis of a conversation whose first message has `when`. */
async function analysisAnswer(standins: Standins, when: string, answer: { summary?: string; went_well?: string[]; to_improve?: string[]; examples?: Draft[] } | string) {
  await standins.queueModel([{ when: `[Run 1] Person: ${when}`, text: typeof answer === "string" ? answer : JSON.stringify(answer) }]);
}

async function example(admin: Api, target: { type: "agent" | "team"; id: string }, question: string, answer: string, extra: { guidance?: string; status?: "draft" | "approved" } = {}): Promise<Example> {
  return admin.post<Example>(`${T}/examples`, { target_type: target.type, target_id: target.id, question, answer, ...extra }, 201);
}

async function stats(admin: Api): Promise<Stats> {
  return admin.get<Stats>(`${T}/stats`);
}

/** The model calls whose newest message has this text. */
async function modelCalls(standins: Standins, text: string): Promise<ModelBody[]> {
  return (await standins.outbox("model"))
    .filter((entry: OutboxEntry) => entry.note !== "embeddings")
    .map((entry) => entry.body as ModelBody)
    .filter((body) => body?.last_user?.includes(text));
}

async function expectStatus(admin: Api, method: string, path: string, data: unknown, status: number, detail?: string) {
  const response = await admin.raw(method, path, { data });
  const text = await response.text();
  expect(response.status(), `${method} ${path}: ${text}`).toBe(status);
  if (detail !== undefined) expect((JSON.parse(text) as { detail: unknown }).detail).toBe(detail);
}

async function trainingPage(pageAs: (who: { email: string }) => Promise<Page>, ws: Workspace, tab = ""): Promise<Page> {
  const page = await pageAs(ws.person);
  await page.goto(at(`/admin/training${tab ? `?tab=${tab}` : ""}`));
  await expectRendered(page);
  await expect(page.getByRole("heading", { name: "Training", exact: true })).toBeVisible();
  return page;
}

/** One of the counters at the top of the page. */
function stat(page: Page, label: string): Locator {
  return page.locator("p.th-label").filter({ hasText: new RegExp(`^${label}$`) }).first().locator("..");
}

/** A row of the Examples tab. */
function row(page: Page, question: string): Locator {
  return page.getByRole("tabpanel").getByRole("listitem").filter({ hasText: question });
}

/** Change a filter on the Examples tab and wait for the list it loads (a new list clears the selection). */
async function filterBy(page: Page, label: string, option: string | { label: string }) {
  const loaded = page.waitForResponse((response) => response.url().includes(`${T}/examples`) && response.request().method() === "GET");
  await page.getByRole("tabpanel").getByLabel(label).selectOption(option);
  await loaded;
}

function accept(page: Page) {
  page.once("dialog", (dialog) => void dialog.accept());
}

function dismiss(page: Page) {
  page.once("dialog", (dialog) => void dialog.dismiss());
}

test.describe("learning from activities", () => {
  test("[TRAINING-001] analyse an activity: the model reads the conversation and its feedback, and drafts up to five examples", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("t").slice(-6);
    const tool = await echoTool(admin, `Lookup ${tag}`);
    const slug = unique("agent");
    const agent = await admin.post<{ id: string; name: string }>(
      "/admin/agents",
      { slug, name: `Support desk ${tag}`, instructions: "Help people sign in.", tools: [{ tool_definition_id: tool.id }] },
      201,
    );
    await admin.post(`/admin/agents/${agent.id}/publish`, undefined, 200);
    const session = crypto.randomUUID();
    const asked = `How do I reset my password ${tag}?`;
    await runAgent(admin, agent.id, `${asked} #reply Open Settings, then Security.`, session);
    await runAgent(admin, agent.id, `#tool ${tool.fn} {"q": "reset link ${tag}"}`, session);
    await admin.post(`/api/sessions/${session}/feedback`, { rating: -1, comment: `It never gave the link ${tag}` }, 200);
    const [activity] = await activitiesOf(admin, "agent", agent.id);
    expect(activity).toMatchObject({ run_count: 2, thumbs_up: 0, thumbs_down: 1, analyzed: false, examples: 0, status: "completed" });
    expect(await stats(admin)).toMatchObject({ activities: 1, activities_analyzed: 0, examples: 0, times_used: 0, embeddings_available: true });

    // Up to five examples are kept, blank ones dropped; points are tidied and capped at five.
    await analysisAnswer(standins, asked, {
      summary: `Someone asked how to reset a password ${tag}; the reply missed the link.`,
      went_well: ["Answered quickly", "  Used   the lookup tool  ", " ", "Three", "Four", "Five", "Six"],
      to_improve: [`Give the reset link ${tag}`],
      examples: [
        { question: `How do I reset my password ${tag}?`, answer: "Open Settings, then Security, then Reset password.", guidance: "Always give the whole path." },
        { question: `Where is the reset link ${tag}?`, answer: "Settings, then Security, then Reset password." },
        { question: "   ", answer: "Dropped: it has no question." },
        { question: `Can I reset it from my phone ${tag}?`, answer: "Yes: the same steps work in the mobile app." },
        { question: `What if the reset email never comes ${tag}?`, answer: "Check spam, then ask an admin to send it again." },
        { question: `A sixth example ${tag}`, answer: "Never kept: five at most are read." },
      ],
    });

    const page = await trainingPage(pageAs, ws);
    await expect(stat(page, "Activities analysed")).toContainText("0");
    await expect(stat(page, "Activities analysed")).toContainText("of 1 agent and team activities");
    const target = page.getByRole("button", { name: new RegExp(`Support desk ${tag}`) });
    await expect(target).toHaveAttribute("aria-pressed", "true");
    await expect(target).toContainText("1 activity");
    await expect(target).toContainText("0 approved");
    const activityRow = page.getByRole("tabpanel").getByRole("listitem").filter({ hasText: activity.name });
    await expect(activityRow).toContainText("2 runs");
    await expect(activityRow).toContainText("▼ 1");
    await activityRow.getByRole("button", { name: "Analyse" }).click();
    const dialog = page.getByRole("dialog", { name: activity.name });
    await expect(dialog).toContainText(`Support desk ${tag} · 2 runs`);
    await expect(dialog.getByText("Analyse the activity to draft examples.")).toBeVisible();
    await expect(dialog.getByRole("link", { name: "Open activity" })).toHaveAttribute("href", new RegExp(`/admin/activities/${activity.id}$`));
    await dialog.getByRole("button", { name: "Analyse", exact: true }).click();
    await expect(dialog.getByText(`Someone asked how to reset a password ${tag}; the reply missed the link.`)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Analyse again" })).toBeVisible();
    await expect(dialog.getByRole("listitem")).toHaveText(["Answered quickly", "Used the lookup tool", "Three", "Four", "Five", `Give the reset link ${tag}`]);
    await expect(dialog.getByText("4 to review")).toBeVisible();
    await expect(dialog.getByRole("article")).toHaveCount(4);
    const first = dialog.getByRole("article").filter({ hasText: `How do I reset my password ${tag}?` });
    await expect(first).toContainText("Draft");
    await expect(first).toContainText("Keywords only");
    await expect(first).toContainText("Always give the whole path.");
    await expect(dialog).not.toContainText("Dropped: it has no question.");
    await expect(dialog).not.toContainText(`A sixth example ${tag}`);
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(activityRow.getByText("Analysed · 4 examples")).toBeVisible();
    await expect(activityRow.getByRole("button", { name: "Review" })).toBeVisible();
    await expect(stat(page, "Activities analysed")).toContainText("1");
    await expect(stat(page, "Drafts to review")).toContainText("4");
    await expect(page.getByRole("tab", { name: /^Examples\s*4$/ })).toBeVisible();
    await expect(target).toContainText("4 to review");

    // What the model was given: the whole conversation, the tool it used and the
    // feedback, with the rules (generalise, no personal details, no invented facts).
    const [call] = await modelCalls(standins, `[Run 1] Person: ${asked}`);
    expect(call.last_user).toContain("Conversation:");
    expect(call.last_user).toContain("Reply: Open Settings, then Security.");
    expect(call.last_user).toContain(`[Run 2] Person: #tool ${tool.fn}`);
    expect(call.last_user).toContain(`Tools used: ${tool.fn}`);
    expect(call.last_user).toContain(`Feedback: thumbs down — It never gave the link ${tag}`);
    expect(call.system).toContain(`an AI agent called "Support desk ${tag}"`);
    expect(call.system).toContain("Remove");
    expect(call.system).toContain("personal details");
    expect(call.system).toContain("Never invent policies");
    expect(call.response_format).toMatch(/json/);

    const saved = await admin.get<{ analysis: Analysis; examples: Example[] }>(`${T}/activities/${activity.id}`);
    expect(saved.analysis).toMatchObject({ activity_id: activity.id, example_count: 4, to_improve: [`Give the reset link ${tag}`] });
    expect(saved.examples).toHaveLength(4);
    for (const made of saved.examples) {
      expect(made).toMatchObject({ status: "draft", target_type: "agent", target_id: agent.id, target_name: `Support desk ${tag}`, source_activity_id: activity.id, has_embedding: false, use_count: 0, approved_at: null });
    }

    // Analysing again keeps the earlier examples and shows the newest analysis.
    await analysisAnswer(standins, asked, { summary: `Nothing new ${tag}`, examples: [] });
    await activityRow.getByRole("button", { name: "Review" }).click();
    await dialog.getByRole("button", { name: "Analyse again" }).click();
    await expect(dialog.getByText(`Nothing new ${tag}`)).toBeVisible();
    await expect(dialog.getByRole("article")).toHaveCount(4);
    await expect(dialog.getByText("Went well").locator("..")).toContainText("—");
    const again = await admin.get<{ analysis: Analysis; examples: Example[] }>(`${T}/activities/${activity.id}`);
    expect(again.analysis).toMatchObject({ summary: `Nothing new ${tag}`, example_count: 0, went_well: [] });
    expect(again.examples).toHaveLength(4);
    expect(await stats(admin)).toMatchObject({ activities: 1, activities_analyzed: 1, examples: 4, drafts: 4, approved: 0 });
  });

  test("[TRAINING-001] what can't be analysed: flows, another workspace's activity, an unreadable answer, a model it doesn't have", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("t").slice(-6);
    const agent = await publishedAgent(admin, `Desk ${tag}`);
    const asked = `Where is my order ${tag}?`;
    await runAgent(admin, agent.id, `${asked} #reply It ships tomorrow.`);
    const [activity] = await activitiesOf(admin, "agent", agent.id);
    // An agent that has talked to people can't be deleted, so its activities stay analysable.
    await expectStatus(admin, "DELETE", `/admin/agents/${agent.id}`, undefined, 409, "Agent is referenced by sessions or schedules and cannot be deleted");

    // The model answers something that isn't an analysis: nothing is kept, and the
    // page says so without the model's words.
    await analysisAnswer(standins, asked, `Sorry, the provider is down ${tag}`);
    const page = await trainingPage(pageAs, ws);
    await page.getByRole("tabpanel").getByRole("button", { name: "Analyse", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: activity.name });
    await dialog.getByRole("button", { name: "Analyse", exact: true }).click();
    await expect(dialog.getByText("The model could not analyse this activity")).toBeVisible();
    await expect(dialog).not.toContainText("provider is down");
    expect((await admin.get<{ analysis: Analysis | null }>(`${T}/activities/${activity.id}`)).analysis).toBeNull();
    await analysisAnswer(standins, asked, `{"summary": 42, "examples": "none ${tag}"}`);
    await expectStatus(admin, "POST", `${T}/analyze`, { activity_id: activity.id }, 502, "The model could not analyse this activity");
    expect(await stats(admin)).toMatchObject({ activities_analyzed: 0, examples: 0 });

    // A model the workspace doesn't have.
    await expectStatus(admin, "POST", `${T}/analyze`, { activity_id: activity.id, model_id: "openai:no-such-model" }, 400);

    // Flows learn through their agents and teams.
    const flow = await publishedFlow(admin, agent.id, `Flow ${tag}`);
    const flowRun = await runFlow(admin, flow.id, `#reply flow answer ${tag}`);
    expect(flowRun.status).toBe(200);
    let flowActivity = "";
    await expect
      .poll(async () => {
        const found = await admin.get<{ items: { id: string; target_type: string }[] }>(`/admin/activities?q=${encodeURIComponent(`flow answer ${tag}`)}`);
        flowActivity = found.items.find((item) => item.target_type === "workflow")?.id ?? "";
        return flowActivity;
      })
      .not.toBe("");
    await expectStatus(admin, "POST", `${T}/analyze`, { activity_id: flowActivity }, 422, "Flows learn through their agents and teams: analyse those instead");
    expect((await stats(admin)).activities).toBe(1);

    // Another workspace's activity, or none at all.
    const acme = await apiAs({ email: "admin@acme.example.com" });
    const theirs = await publishedAgent(acme, `Acme desk ${tag}`);
    await runAgent(acme, theirs.id, `#reply acme only ${tag}`);
    const [their] = await activitiesOf(acme, "agent", theirs.id);
    await expectStatus(admin, "POST", `${T}/analyze`, { activity_id: their.id }, 404, "Activity not found");
    await expectStatus(admin, "GET", `${T}/activities/${their.id}`, undefined, 404, "Activity not found");
    await expectStatus(admin, "POST", `${T}/analyze`, { activity_id: NOWHERE }, 404, "Activity not found");
    await expectStatus(admin, "GET", `${T}/targets/agent/${theirs.id}/activities`, undefined, 200);
    expect((await admin.get<{ total: number }>(`${T}/targets/agent/${theirs.id}/activities`)).total).toBe(0);


    // Only admins train.
    for (const role of ["builder", "end_user"] as const) {
      const person = await addPerson(admin, apiAs, role, role === "builder" ? "Bo" : "Em");
      for (const [method, path] of [["GET", `${T}/stats`], ["GET", `${T}/targets`], ["GET", `${T}/examples`], ["POST", `${T}/analyze`]] as const) {
        await person.api.refused(method, path, 403, method === "POST" ? { activity_id: activity.id } : undefined);
      }
    }
  });
});

test.describe("reviewing examples", () => {
  test("[TRAINING-002] under an analysis: approve, send back to draft, edit and delete", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("t").slice(-6);
    const agent = await publishedAgent(admin, `Billing ${tag}`);
    const asked = `Why was I charged twice ${tag}?`;
    await runAgent(admin, agent.id, `${asked} #reply One charge is a hold that drops off.`);
    const [activity] = await activitiesOf(admin, "agent", agent.id);
    await analysisAnswer(standins, asked, {
      summary: `Double charge ${tag}`,
      examples: [
        { question: `Why was I charged twice ${tag}?`, answer: "One of them is a card hold; it drops off in a few days." },
        { question: `When does a card hold drop off ${tag}?`, answer: "Within five working days.", guidance: "Banks differ." },
        { question: `Can I get an invoice ${tag}?`, answer: "Yes, from Billing." },
      ],
    });
    await admin.post(`${T}/analyze`, { activity_id: activity.id }, 200);

    const page = await trainingPage(pageAs, ws);
    await page.getByRole("tabpanel").getByRole("button", { name: "Review", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: activity.name });
    await expect(dialog.getByText("3 to review")).toBeVisible();
    const charged = dialog.getByRole("article").filter({ hasText: `Why was I charged twice ${tag}?` });
    await charged.getByRole("button", { name: "Approve" }).click();
    await expect(charged).toContainText("Approved");
    await expect(dialog.getByText("2 to review")).toBeVisible();
    await expect(stat(page, "Approved examples")).toContainText("1");
    let rows = (await admin.get<{ items: Example[] }>(`${T}/examples?status=approved`)).items;
    expect(rows.map((item) => item.question)).toEqual([`Why was I charged twice ${tag}?`]);
    expect(rows[0].approved_at).toBeTruthy();
    await charged.getByRole("button", { name: "Back to draft" }).click();
    await expect(charged.getByRole("button", { name: "Approve" })).toBeVisible();
    await expect(dialog.getByText("3 to review")).toBeVisible();
    rows = (await admin.get<{ items: Example[] }>(`${T}/examples?status=approved`)).items;
    expect(rows).toEqual([]);
    await charged.getByRole("button", { name: "Approve" }).click();
    await expect(charged).toContainText("Approved");

    // Edit a draft: the editor shows which agent it's for, and checks before saving.
    const hold = dialog.getByRole("article").filter({ hasText: `When does a card hold drop off ${tag}?` });
    await hold.getByRole("button", { name: "Edit example" }).click();
    const editor = page.getByRole("dialog", { name: "Edit example" });
    await expect(editor).toContainText(`Billing ${tag}`);
    await expect(editor.getByLabel("Agent or team")).toHaveCount(0);
    await expect(editor.getByText("Examples are found by how close their question is to the person's message.")).toBeVisible();
    await editor.getByLabel("Good answer").fill("");
    await expect(editor.getByRole("button", { name: "Save" })).toBeDisabled();
    await editor.getByLabel("Good answer").fill(`Within five working days; ask your bank after that ${tag}.`);
    await editor.getByLabel("Why (optional)").fill("Never promise a date the bank sets.");
    await editor.getByLabel("Approved").check();
    await editor.getByRole("button", { name: "Save" }).click();
    await expect(editor).toBeHidden();
    await expect(hold).toContainText(`Within five working days; ask your bank after that ${tag}.`);
    await expect(hold).toContainText("Never promise a date the bank sets.");
    await expect(hold).toContainText("Approved");
    await expect(dialog.getByText("1 to review")).toBeVisible();

    // Cancelling the editor changes nothing.
    await hold.getByRole("button", { name: "Edit example" }).click();
    await editor.getByLabel("Question").fill("not saved");
    await editor.getByRole("button", { name: "Cancel" }).click();
    await expect(hold).toContainText(`When does a card hold drop off ${tag}?`);

    // Delete: only once it's confirmed.
    const invoice = dialog.getByRole("article").filter({ hasText: `Can I get an invoice ${tag}?` });
    dismiss(page);
    await invoice.getByRole("button", { name: "Delete example" }).click();
    await expect(invoice).toBeVisible();
    accept(page);
    await invoice.getByRole("button", { name: "Delete example" }).click();
    await expect(invoice).toHaveCount(0);
    await expect(dialog.getByText("to review")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(page.getByRole("tabpanel").getByText("Analysed · 2 examples")).toBeVisible();

    const left = (await admin.get<{ items: Example[]; total: number }>(`${T}/examples`)).items;
    expect(left.map((item) => [item.question, item.status, item.guidance]).sort()).toEqual([
      [`When does a card hold drop off ${tag}?`, "approved", "Never promise a date the bank sets."],
      [`Why was I charged twice ${tag}?`, "approved", ""],
    ]);
    expect(await stats(admin)).toMatchObject({ examples: 2, approved: 2, drafts: 0 });
  });

  test("[TRAINING-002] the Examples tab: add by hand, filter, approve, edit, bulk approve and delete, page through", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("t").slice(-6);
    const agent = await publishedAgent(admin, `Help ${tag}`);
    const team = await publishedTeam(admin, agent.id, `Crew ${tag}`);
    const page = await trainingPage(pageAs, ws, "examples");
    await expect(page.getByRole("tab", { name: "Examples" })).toHaveAttribute("aria-selected", "true");
    const panel = page.getByRole("tabpanel");
    await expect(panel.getByText("No examples yet. Analyse an activity, or add one by hand.")).toBeVisible();

    // Add one by hand, for the team, approved straight away.
    await panel.getByRole("button", { name: "Add example" }).click();
    const editor = page.getByRole("dialog", { name: "Add an example" });
    await expect(editor.getByRole("button", { name: "Add example" })).toBeDisabled();
    await editor.getByLabel("Agent or team").selectOption({ label: `${team.name} (team)` });
    await editor.getByLabel("Question").fill(`How do I invite a teammate ${tag}?`);
    await expect(editor.getByRole("button", { name: "Add example" })).toBeDisabled();
    await editor.getByLabel("Good answer").fill("Open People and choose Invite.");
    await expect(editor.getByText(`${`How do I invite a teammate ${tag}?`.length} / 4,000`)).toBeVisible();
    await editor.getByLabel("Approved").check();
    await editor.getByRole("button", { name: "Add example" }).click();
    await expect(panel.getByRole("status")).toHaveText("Example added.");
    const invite = row(page, `How do I invite a teammate ${tag}?`);
    await expect(invite).toContainText(team.name);
    await expect(invite).toContainText("team");
    await expect(invite).toContainText("Approved");
    await expect(invite).toContainText("Keywords only");
    await expect(invite.getByRole("button", { name: "Approve" })).toHaveCount(0);

    const agentTarget = { type: "agent" as const, id: agent.id };
    const refund = await example(admin, agentTarget, `How do refunds work ${tag}?`, "Refunds go back to the card in five days.");
    await example(admin, agentTarget, `Can I change my plan ${tag}?`, "Yes, from Billing, any time.");
    await example(admin, agentTarget, `Is there a student discount ${tag}?`, "Not at the moment.", { status: "approved" });
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(panel.getByRole("listitem")).toHaveCount(4);

    // Filters: which agent or team, status, embedding, and a search of questions and answers.
    await panel.getByLabel("Agent or team").selectOption({ label: `${agent.name} (agent)` });
    await expect(panel.getByRole("listitem")).toHaveCount(3);
    await panel.getByLabel("Status").selectOption("Drafts");
    await expect(panel.getByRole("listitem")).toHaveCount(2);
    await panel.getByLabel("Embedding").selectOption("Embedded");
    await expect(panel.getByText("No examples match these filters.")).toBeVisible();
    await panel.getByLabel("Embedding").selectOption("Not embedded");
    await expect(panel.getByRole("listitem")).toHaveCount(2);
    await panel.getByLabel("Search examples").fill("FIVE DAYS");
    await expect(panel.getByRole("listitem")).toHaveCount(1);
    await expect(row(page, `How do refunds work ${tag}?`)).toBeVisible();
    await panel.getByLabel("Search examples").fill("");
    await panel.getByLabel("Agent or team").selectOption({ label: "All agents and teams" });
    await panel.getByLabel("Status").selectOption("Approved");
    await panel.getByLabel("Embedding").selectOption("Any embedding");
    await expect(panel.getByRole("listitem")).toHaveCount(2);
    await filterBy(page, "Status", "Any status");
    await expect(panel.getByRole("listitem")).toHaveCount(4);
    const filtered = await admin.get<{ items: Example[]; total: number }>(`${T}/examples?target_type=agent&target_id=${agent.id}&status=draft&embedding=pending&q=${encodeURIComponent("refunds")}`);
    expect(filtered.items.map((item) => item.id)).toEqual([refund.id]);
    expect(filtered.total).toBe(1);

    // Approve one row; edit one.
    await row(page, `How do refunds work ${tag}?`).getByRole("button", { name: "Approve" }).click();
    await expect(row(page, `How do refunds work ${tag}?`)).toContainText("Approved");
    await expect(stat(page, "Approved examples")).toContainText("3");
    await row(page, `Can I change my plan ${tag}?`).getByRole("button", { name: "Edit" }).click();
    const edit = page.getByRole("dialog", { name: "Edit example" });
    await edit.getByLabel("Good answer").fill(`Yes, from Billing; the change starts next cycle ${tag}.`);
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(panel.getByRole("status")).toHaveText("Example saved.");
    await expect(row(page, `Can I change my plan ${tag}?`)).toContainText("the change starts next cycle");

    // Bulk: approving counts only those that change; delete asks first.
    await row(page, `Can I change my plan ${tag}?`).getByRole("checkbox").check();
    await row(page, `How do refunds work ${tag}?`).getByRole("checkbox").check();
    await expect(panel.getByText("2 examples selected")).toBeVisible();
    await panel.getByRole("button", { name: "Approve", exact: true }).first().click();
    await expect(panel.getByRole("status")).toHaveText("Approved 1 example.");
    await expect(stat(page, "Drafts to review")).toContainText("0");
    await expect(panel.getByText("selected")).toHaveCount(0);
    await panel.getByLabel("Select all on this page").check();
    await expect(panel.getByText("4 examples selected")).toBeVisible();
    await panel.getByRole("button", { name: "Clear selection" }).click();
    await expect(panel.getByText("selected")).toHaveCount(0);
    await row(page, `Can I change my plan ${tag}?`).getByRole("checkbox").check();
    await row(page, `Is there a student discount ${tag}?`).getByRole("checkbox").check();
    dismiss(page);
    await panel.getByRole("button", { name: "Delete", exact: true }).first().click();
    await expect(panel.getByRole("listitem")).toHaveCount(4);
    accept(page);
    await panel.getByRole("button", { name: "Delete", exact: true }).first().click();
    await expect(panel.getByRole("status")).toHaveText("Deleted 2 examples.");
    await expect(panel.getByRole("listitem")).toHaveCount(2);

    // One row's delete.
    accept(page);
    await row(page, `How do refunds work ${tag}?`).getByRole("button", { name: "Delete" }).click();
    await expect(panel.getByRole("status")).toHaveText("Example deleted.");
    await expect(panel.getByRole("listitem")).toHaveCount(1);

    // More than a page.
    await Promise.all(Array.from({ length: 50 }, (_, index) => example(admin, agentTarget, `Paged question ${index} ${tag}`, `Paged answer ${index}`)));
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByText("1–50 of 51")).toBeVisible();
    await expect(panel.getByRole("listitem")).toHaveCount(50);
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByText("51–51 of 51")).toBeVisible();
    await expect(panel.getByRole("listitem")).toHaveCount(1);
    await page.getByRole("button", { name: "Previous" }).click();
    await expect(page.getByText("1–50 of 51")).toBeVisible();
  });

  test("[TRAINING-002] examples through the API: checked, kept to their workspace, and bulk changes count only what changed", async ({ apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("t").slice(-6);
    const agent = await publishedAgent(admin, `Desk ${tag}`);
    const target = { type: "agent" as const, id: agent.id };
    const create = (data: Record<string, unknown>) => admin.raw("POST", `${T}/examples`, { data: { target_type: "agent", target_id: agent.id, question: "q", answer: "a", ...data } });

    for (const [data, detail] of [
      [{ question: "   " }, "The question is empty"],
      [{ answer: "" }, "The answer is empty"],
    ] as const) {
      const refused = await create(data);
      expect(refused.status()).toBe(422);
      expect((await refused.json()).detail).toBe(detail);
    }
    for (const data of [{ question: "x".repeat(4001) }, { answer: "x".repeat(12_001) }, { guidance: "x".repeat(2001) }, { target_type: "workflow" }, { status: "archived" }]) {
      expect((await create(data)).status()).toBe(422);
    }
    expect((await create({ target_id: NOWHERE })).status()).toBe(404);
    expect((await create({ target_type: "team" })).status()).toBe(404);
    const acme = await apiAs({ email: "admin@acme.example.com" });
    const theirAgent = await publishedAgent(acme, `Acme ${tag}`);
    const foreign = await create({ target_id: theirAgent.id });
    expect(foreign.status()).toBe(404);
    expect((await foreign.json()).detail).toBe("Agent or team not found");

    // Saved trimmed; approving stamps when, back to draft clears it.
    const made = await example(admin, target, `   How do I export my data ${tag}?  `, "  From Settings, then Export.  ", { guidance: "  Mention the email it arrives by.  " });
    expect(made).toMatchObject({ question: `How do I export my data ${tag}?`, answer: "From Settings, then Export.", guidance: "Mention the email it arrives by.", status: "draft", approved_at: null, target_name: agent.name, source_activity_id: null });
    const approved = await admin.patch<Example>(`${T}/examples/${made.id}`, { status: "approved" });
    expect(approved.approved_at).toBeTruthy();
    const again = await admin.patch<Example>(`${T}/examples/${made.id}`, { answer: "From Settings, then Export data." });
    expect(again).toMatchObject({ status: "approved", approved_at: approved.approved_at, answer: "From Settings, then Export data." });
    expect(await admin.patch<Example>(`${T}/examples/${made.id}`, { status: "draft" })).toMatchObject({ status: "draft", approved_at: null });
    await expectStatus(admin, "PATCH", `${T}/examples/${made.id}`, { question: " " }, 422, "The question is empty");
    await expectStatus(admin, "PATCH", `${T}/examples/${made.id}`, { status: "archived" }, 422);
    await expectStatus(admin, "PATCH", `${T}/examples/${NOWHERE}`, { answer: "x" }, 404, "Example not found");

    // Another workspace's examples can't be read, changed or deleted, even in bulk.
    const theirs = await example(acme, { type: "agent", id: theirAgent.id }, `Acme only ${tag}`, "Acme answer");
    await expectStatus(admin, "PATCH", `${T}/examples/${theirs.id}`, { status: "approved" }, 404, "Example not found");
    await expectStatus(admin, "DELETE", `${T}/examples/${theirs.id}`, undefined, 404, "Example not found");
    await expectStatus(admin, "DELETE", `${T}/examples/${theirs.id}/embedding`, undefined, 404, "Example not found");
    expect((await admin.get<{ items: Example[] }>(`${T}/examples?q=${encodeURIComponent(`Acme only ${tag}`)}`)).items).toEqual([]);
    const second = await example(admin, target, `How do I close my account ${tag}?`, "Ask an admin.");
    expect(await admin.post(`${T}/examples/bulk-status`, { ids: [made.id, second.id, theirs.id], status: "approved" })).toEqual({ updated: 2 });
    expect(await admin.post(`${T}/examples/bulk-status`, { ids: [made.id, second.id], status: "approved" })).toEqual({ updated: 0 });
    expect(await admin.post(`${T}/examples/bulk-status`, { ids: [made.id], status: "draft" })).toEqual({ updated: 1 });
    expect(await admin.post(`${T}/examples/bulk-delete`, { ids: [made.id, theirs.id] })).toEqual({ deleted: 1 });
    expect(await admin.post(`${T}/examples/bulk-delete`, { ids: [] })).toEqual({ deleted: 0 });
    await expectStatus(admin, "POST", `${T}/examples/bulk-status`, { ids: [second.id], status: "archived" }, 422);
    await expectStatus(admin, "POST", `${T}/examples/bulk-delete`, { ids: Array.from({ length: 501 }, () => NOWHERE) }, 422);
    expect((await acme.get<{ items: Example[] }>(`${T}/examples?q=${encodeURIComponent(`Acme only ${tag}`)}`)).items[0]).toMatchObject({ id: theirs.id, status: "draft" });
    await admin.delete(`${T}/examples/${second.id}`, 204);
    expect(await stats(admin)).toMatchObject({ examples: 0 });
    await acme.delete(`${T}/examples/${theirs.id}`, 204);
  });
});

test.describe("guiding runs", () => {
  test("[TRAINING-003] approved examples guide later runs on similar questions; drafts, other agents' and far-off ones don't", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("t").slice(-6);
    const agent = await publishedAgent(admin, `Desk ${tag}`);
    const other = await publishedAgent(admin, `Other ${tag}`);
    const mine = { type: "agent" as const, id: agent.id };
    const guide = await example(admin, mine, "How do I reset my password", `Open Settings, then Security ${tag}.`, { guidance: "Give the whole path.", status: "approved" });
    await example(admin, mine, "How do I reset my password on mobile", `DRAFT ${tag}`);
    await example(admin, { type: "agent", id: other.id }, "How do I reset my password", `OTHER AGENT ${tag}`, { status: "approved" });

    // Matched by keywords: no example has an embedding yet.
    const close = `please reset my password #reply ok ${tag}-1`;
    await runAgent(admin, agent.id, close);
    const [call] = await modelCalls(standins, `ok ${tag}-1`);
    expect(call.last_user).toContain("Question: How do I reset my password");
    expect(call.last_user).toContain(`Good answer: Open Settings, then Security ${tag}.`);
    expect(call.last_user).toContain("Why: Give the whole path.");
    expect(call.last_user).not.toContain(`DRAFT ${tag}`);
    expect(call.last_user).not.toContain(`OTHER AGENT ${tag}`);
    let used = await admin.get<{ items: Example[] }>(`${T}/examples?status=approved&target_id=${agent.id}`);
    expect(used.items[0]).toMatchObject({ id: guide.id, use_count: 1 });
    expect(used.items[0].last_used_at).toBeTruthy();
    expect((await stats(admin)).times_used).toBe(1);

    // Far off: nothing joins the run.
    await runAgent(admin, agent.id, `#reply what is the weather today ${tag}-2`);
    const [far] = await modelCalls(standins, `weather today ${tag}-2`);
    expect(far.last_user).not.toContain("Good answer:");

    // By meaning, once embedded.
    expect(await admin.post(`${T}/examples/embed`, { ids: [guide.id] })).toEqual({ generated: 1, pending: 2 });
    await runAgent(admin, agent.id, `I forgot my password, how do I reset it #reply ok ${tag}-3`);
    const [meant] = await modelCalls(standins, `ok ${tag}-3`);
    expect(meant.last_user).toContain(`Good answer: Open Settings, then Security ${tag}.`);
    used = await admin.get<{ items: Example[] }>(`${T}/examples?status=approved&target_id=${agent.id}`);
    expect(used.items[0].use_count).toBe(2);

    // At most the number set per run, closest first.
    await example(admin, mine, "Reset my password please", `SECOND ${tag}`, { status: "approved" });
    await example(admin, mine, "Password reset steps", `THIRD ${tag}`, { status: "approved" });
    await admin.put(`${T}/settings`, { use_in_runs: true, max_examples: 2 });
    await runAgent(admin, agent.id, `reset my password #reply ok ${tag}-4`);
    const [capped] = await modelCalls(standins, `ok ${tag}-4`);
    expect(capped.last_user.match(/Good answer:/g)).toHaveLength(2);
    expect(capped.last_user).toContain(`Good answer: SECOND ${tag}`);
    expect(capped.last_user).toContain(`Good answer: THIRD ${tag}`);

    // Turned off: examples are kept, but no run sees them.
    await admin.put(`${T}/settings`, { use_in_runs: false, max_examples: 2 });
    await runAgent(admin, agent.id, `please reset my password #reply ok ${tag}-5`);
    const [off] = await modelCalls(standins, `ok ${tag}-5`);
    expect(off.last_user).not.toContain("Good answer:");
    const before = (await stats(admin)).times_used;
    await admin.put(`${T}/settings`, { use_in_runs: true, max_examples: 3 });

    // Teams are guided by their own examples.
    const team = await publishedTeam(admin, agent.id, `Crew ${tag}`);
    await example(admin, { type: "team", id: team.id }, "How do I reset my password", `TEAM ANSWER ${tag}`, { status: "approved" });
    const teamRun = await runTeam(admin, team.id, `please reset my password #reply ok ${tag}-6`);
    expect(teamRun.status).toBe(200);
    const teamCalls = await modelCalls(standins, `ok ${tag}-6`);
    expect(teamCalls.some((body) => body.last_user.includes(`Good answer: TEAM ANSWER ${tag}`))).toBe(true);
    expect(teamCalls.every((body) => !body.last_user.includes(`OTHER AGENT ${tag}`))).toBe(true);
    expect((await stats(admin)).times_used).toBeGreaterThan(before);

    // The page shows how often each was used.
    const page = await trainingPage(pageAs, ws, "examples");
    await expect(stat(page, "Times used")).toContainText(String((await stats(admin)).times_used));
    await filterBy(page, "Agent or team", { label: `${agent.name} (agent)` });
    const guideRow = page.getByRole("tabpanel").getByRole("listitem").filter({ hasText: `Open Settings, then Security ${tag}.` });
    await expect(guideRow.locator("p.tabular-nums")).toHaveText("2");
    await expect(guideRow).toContainText("just now");
  });

  test("[TRAINING-003] an example drafted from an activity shows how many runs it guided", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("t").slice(-6);
    const agent = await publishedAgent(admin, `Desk ${tag}`);
    const asked = `How do I download my invoice ${tag}?`;
    await runAgent(admin, agent.id, `${asked} #reply From Billing.`);
    const [activity] = await activitiesOf(admin, "agent", agent.id);
    await analysisAnswer(standins, asked, { summary: "Invoices", examples: [{ question: "How do I download my invoice", answer: `Billing, then Invoices, then Download ${tag}.` }] });
    const analysed = await admin.post<{ examples: Example[] }>(`${T}/analyze`, { activity_id: activity.id }, 200);
    await admin.patch(`${T}/examples/${analysed.examples[0].id}`, { status: "approved" });
    await runAgent(admin, agent.id, `download my invoice #reply ok ${tag}-a`);
    await runAgent(admin, agent.id, `where can I download an invoice #reply ok ${tag}-b`);
    const page = await trainingPage(pageAs, ws);
    await page.getByRole("tabpanel").getByRole("listitem").filter({ hasText: activity.name }).getByRole("button", { name: "Review" }).click();
    const card = page.getByRole("dialog", { name: activity.name }).getByRole("article");
    await expect(card).toContainText("Guided 2 runs");
    await expect(card).toContainText("Approved");
  });
});

test.describe("embeddings and search", () => {
  test("[TRAINING-004] embed examples, remove embeddings, and an edited question goes back to keywords", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("t").slice(-6);
    const agent = await publishedAgent(admin, `Desk ${tag}`);
    const mine = { type: "agent" as const, id: agent.id };
    const reset = await example(admin, mine, `How do I reset my password ${tag}`, "Settings, then Security.", { status: "approved" });
    const billing = await example(admin, mine, `Where do I change my billing address ${tag}`, "Billing, then Address.");
    const page = await trainingPage(pageAs, ws, "examples");
    const panel = page.getByRole("tabpanel");
    await expect(page.getByText("No OpenAI credential")).toHaveCount(0);
    await expect(stat(page, "Embedded")).toContainText("0%");
    await expect(stat(page, "Embedded")).toContainText("2 waiting");

    const embeddingsBefore = (await standins.outbox("model")).filter((entry) => entry.note === "embeddings").length;
    await panel.getByRole("button", { name: "Embed pending" }).click();
    await expect(panel.getByRole("status")).toHaveText("Embedded 2 examples.");
    await expect(row(page, `How do I reset my password ${tag}`)).toContainText("Embedded");
    await expect(stat(page, "Embedded")).toContainText("100%");
    await expect(stat(page, "Embedded")).toContainText("All matched by meaning");
    expect((await standins.outbox("model")).filter((entry) => entry.note === "embeddings").length).toBeGreaterThan(embeddingsBefore);
    await panel.getByRole("button", { name: "Embed pending" }).click();
    await expect(panel.getByRole("status")).toHaveText("Every example already has an embedding.");
    await panel.getByLabel("Embedding").selectOption("Not embedded");
    await expect(panel.getByText("No examples match these filters.")).toBeVisible();
    await panel.getByLabel("Embedding").selectOption("Embedded");
    await expect(panel.getByRole("listitem")).toHaveCount(2);
    await filterBy(page, "Embedding", "Any embedding");

    // Remove one's embedding, then make it again for just that one.
    await row(page, `How do I reset my password ${tag}`).getByRole("checkbox").check();
    await panel.getByRole("button", { name: "Remove embeddings" }).click();
    await expect(panel.getByRole("status")).toHaveText("Removed 1 embedding; those examples are matched by keywords.");
    await expect(row(page, `How do I reset my password ${tag}`)).toContainText("Keywords only");
    await expect(stat(page, "Embedded")).toContainText("50%");
    await row(page, `How do I reset my password ${tag}`).getByRole("checkbox").check();
    await panel.getByRole("button", { name: "Embed", exact: true }).click();
    await expect(panel.getByRole("status")).toHaveText("Embedded 1 example.");
    await expect(row(page, `How do I reset my password ${tag}`)).toContainText("Embedded");

    // A new question needs a new embedding.
    await row(page, `Where do I change my billing address ${tag}`).getByRole("button", { name: "Edit" }).click();
    const editor = page.getByRole("dialog", { name: "Edit example" });
    await editor.getByLabel("Question").fill(`Where do I update my billing address ${tag}`);
    await expect(editor.getByText("A new question needs a new embedding: until it has one, it's matched by keywords.")).toBeVisible();
    await editor.getByRole("button", { name: "Save" }).click();
    await expect(row(page, `Where do I update my billing address ${tag}`)).toContainText("Keywords only");
    const unchanged = await admin.patch<Example>(`${T}/examples/${reset.id}`, { question: `How do I reset my password ${tag}`, answer: "Settings, then Security, then Reset." });
    expect(unchanged).toMatchObject({ has_embedding: true, embedding_current: true });

    // The API: one example's embedding, and embedding what's pending.
    const cleared = await admin.delete<Example>(`${T}/examples/${reset.id}/embedding`, 200);
    expect(cleared).toMatchObject({ has_embedding: false, embedding_current: false });
    expect(await admin.post(`${T}/examples/embed`, {})).toEqual({ generated: 2, pending: 0 });
    expect(await admin.post(`${T}/examples/embed`, {})).toEqual({ generated: 0, pending: 0 });
    expect(await admin.post(`${T}/examples/embed`, { ids: [billing.id] })).toEqual({ generated: 0, pending: 0 });
    expect(await admin.post(`${T}/examples/bulk-delete`, { ids: [reset.id, billing.id], embeddings_only: true })).toEqual({ embeddings_deleted: 2 });
    expect(await admin.post(`${T}/examples/bulk-delete`, { ids: [reset.id], embeddings_only: true })).toEqual({ embeddings_deleted: 0 });
    expect(await stats(admin)).toMatchObject({ examples: 2, with_embeddings: 0, pending_embeddings: 2, coverage: 0 });
  });

  test("[TRAINING-004] try a message: which examples are closest, and which would guide the run", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("t").slice(-6);
    const agent = await publishedAgent(admin, `Desk ${tag}`);
    const other = await publishedAgent(admin, `Other ${tag}`);
    const mine = { type: "agent" as const, id: agent.id };
    await example(admin, mine, "How do I reset my password", "Settings, then Security.", { status: "approved" });
    await example(admin, mine, "How do I reset my password from my phone", "Same steps in the app.");
    await example(admin, { type: "agent", id: other.id }, "Reset my password", "Other agent's answer.", { status: "approved" });
    await example(admin, mine, "Change the billing address on invoices", "Billing, then Address.", { status: "approved" });
    await admin.post(`${T}/examples/embed`, {});

    const page = await trainingPage(pageAs, ws, "try");
    const panel = page.getByRole("tabpanel");
    await expect(panel.getByText("Results show here, closest first.")).toBeVisible();
    await expect(panel.getByRole("button", { name: "Find examples" })).toBeDisabled();
    await expect(panel.getByText("A run gets up to 3 approved examples close enough to the message")).toBeVisible();
    await panel.getByLabel("A person's message").fill("I forgot my password, how do I reset it?");
    await panel.getByRole("button", { name: "Find examples" }).click();
    await expect(panel.getByText("Pick an agent or team to see what would guide its run.")).toBeVisible();
    await expect(panel.getByText("Matched by meaning (embeddings).")).toBeVisible();
    const results = panel.getByRole("listitem");
    await expect(results).toHaveCount(4);
    await expect(results.first()).toContainText("meaning");
    await expect(panel.getByText("Would guide", { exact: true })).toHaveCount(0);

    await panel.getByLabel("Agent or team").selectOption({ label: `${agent.name} (agent)` });
    await panel.getByRole("button", { name: "Find examples" }).click();
    await expect(panel.getByText("1 example would guide this run.")).toBeVisible();
    await expect(results).toHaveCount(3);
    const best = results.filter({ hasText: "How do I reset my password" }).filter({ hasText: "Settings, then Security." });
    await expect(best).toContainText("Would guide");
    await expect(best).toContainText("approved");
    await expect(best).toContainText(agent.name);
    await expect(best).toContainText(/\d+%/);
    const draft = results.filter({ hasText: "Same steps in the app." });
    await expect(draft).toContainText("draft");
    await expect(draft).not.toContainText("Would guide");
    await expect(results.filter({ hasText: "billing address" })).not.toContainText("Would guide");
    await panel.getByLabel("Approved examples only").check();
    await panel.getByRole("button", { name: "Find examples" }).click();
    await expect(results).toHaveCount(2);
    await expect(results.filter({ hasText: "Same steps in the app." })).toHaveCount(0);

    // What the API answers, including the score and why.
    const search = await admin.post<{ mode: string; items: Hit[] }>(`${T}/search`, { query: "how do I reset my password", target_type: "agent", target_id: agent.id });
    expect(search.mode).toBe("meaning");
    expect(search.items[0]).toMatchObject({ question: "How do I reset my password", matched_by: "meaning", would_guide: true });
    expect(search.items[0].score).toBeCloseTo(1, 3);
    for (const body of [{ query: "" }, { query: "x".repeat(4001) }, { query: "x", limit: 51 }, { query: "x", limit: 0 }, { query: "x", target_type: "workflow" }]) {
      await expectStatus(admin, "POST", `${T}/search`, body, 422);
    }
    const acme = await apiAs({ email: "admin@acme.example.com" });
    expect((await acme.post<{ items: Hit[] }>(`${T}/search`, { query: "reset my password", target_type: "agent", target_id: agent.id })).items).toEqual([]);

    // Without embeddings, examples are found by the words they share, or not at all.
    const all = await admin.get<{ items: Example[] }>(`${T}/examples`);
    await admin.post(`${T}/examples/bulk-delete`, { ids: all.items.map((item) => item.id), embeddings_only: true });
    const words = await admin.post<{ items: Hit[] }>(`${T}/search`, { query: "reset password", target_type: "agent", target_id: agent.id, approved_only: true });
    expect(words.items.map((item) => [item.question, item.matched_by, item.would_guide, item.score])).toEqual([["How do I reset my password", "keywords", true, 1]]);
    await panel.getByLabel("A person's message").fill("What's the weather tomorrow?");
    await panel.getByRole("button", { name: "Find examples" }).click();
    await expect(panel.getByText("No example shares anything with this message.")).toBeVisible();
    await expect(panel.getByText("No example is close enough to guide this run.")).toBeVisible();
  });
});

test.describe("settings and targets", () => {
  test("[TRAINING-005] guide runs on or off and how many examples a run gets; the API checks the numbers", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    expect((await stats(admin)).settings).toEqual({ use_in_runs: true, max_examples: 3 });
    const page = await trainingPage(pageAs, ws);
    await expect(page.getByText("No agents or teams yet. Build one, talk to it, then come back to learn from its conversations.")).toBeVisible();
    const toggle = page.getByRole("switch", { name: "Guide runs with approved examples" });
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect(page.getByText("On: the closest approved examples join each run's context.")).toBeVisible();
    await page.getByLabel("Examples per run").selectOption("5");
    await expect.poll(async () => (await stats(admin)).settings).toEqual({ use_in_runs: true, max_examples: 5 });
    await toggle.click();
    await expect(page.getByText("Off: examples are kept, but no run sees them.")).toBeVisible();
    await expect(page.getByLabel("Examples per run")).toBeDisabled();
    await expect.poll(async () => (await stats(admin)).settings).toEqual({ use_in_runs: false, max_examples: 5 });
    await page.reload();
    await expect(page.getByRole("switch", { name: "Guide runs with approved examples" })).toHaveAttribute("aria-checked", "false");
    await expect(page.getByLabel("Examples per run")).toHaveValue("5");
    await page.getByRole("switch", { name: "Guide runs with approved examples" }).click();
    await expect(page.getByLabel("Examples per run")).toBeEnabled();
    await page.getByRole("tab", { name: "Try a message" }).click();
    await expect(page).toHaveURL(/\?tab=try$/);
    await expect(page.getByText("A run gets up to 5 approved examples close enough to the message")).toBeVisible();
    await page.getByRole("tab", { name: "Learn from activities" }).click();
    await expect(page).not.toHaveURL(/tab=/);

    for (const body of [{ use_in_runs: true, max_examples: 0 }, { use_in_runs: true, max_examples: 11 }, { max_examples: 3 }, { use_in_runs: true }]) {
      await expectStatus(admin, "PUT", `${T}/settings`, body, 422);
    }
    expect(await admin.put(`${T}/settings`, { use_in_runs: true, max_examples: 10 })).toEqual({ use_in_runs: true, max_examples: 10 });
    const builder = await addPerson(admin, apiAs, "builder", "Bo");
    await builder.api.refused("PUT", `${T}/settings`, 403, { use_in_runs: false, max_examples: 1 });
    expect((await stats(admin)).settings).toEqual({ use_in_runs: true, max_examples: 10 });
  });

  test("[TRAINING-005] agents and teams to learn from: activity counts, wings, finding one, and paging through activities", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("t").slice(-6);
    const busy = await publishedAgent(admin, `Busy ${tag}`);
    const quiet = await publishedAgent(admin, `Quiet ${tag}`);
    const team = await publishedTeam(admin, busy.id, `Crew ${tag}`);
    await wing(admin, { name: `Front office ${tag}`, members: [{ target_type: "team", config_id: team.id }] });
    await Promise.all(Array.from({ length: 26 }, (_, index) => runAgent(admin, busy.id, `#reply answer ${index} ${tag}`)));
    await runTeam(admin, team.id, `#reply team answer ${tag}`);
    await activitiesOf(admin, "agent", busy.id, 25);
    await expect.poll(async () => (await admin.get<{ total: number }>(`${T}/targets/agent/${busy.id}/activities`)).total).toBe(26);
    await activitiesOf(admin, "team", team.id, 1);
    await example(admin, { type: "agent", id: busy.id }, "An approved one", "Yes", { status: "approved" });
    await example(admin, { type: "agent", id: busy.id }, "A draft one", "Yes");

    const targets = (await admin.get<{ items: Target[] }>(`${T}/targets`)).items;
    expect(targets.map((item) => [item.name, item.target_type, item.activities, item.approved, item.drafts, item.wings])).toEqual([
      [busy.name, "agent", 26, 1, 1, []],
      [team.name, "team", 1, 0, 0, [`Front office ${tag}`]],
      [quiet.name, "agent", 0, 0, 0, []],
    ]);
    expect(targets[0].completed).toBe(26);
    expect(await stats(admin)).toMatchObject({ activities: 27 });
    for (const path of [`${T}/targets/workflow/${busy.id}/activities`, `${T}/targets/agent/${busy.id}/activities?limit=101`, `${T}/targets/agent/${busy.id}/activities?offset=-1`]) {
      await expectStatus(admin, "GET", path, undefined, 422);
    }
    const second = await admin.get<{ items: Activity[]; total: number }>(`${T}/targets/agent/${busy.id}/activities?limit=25&offset=25`);
    expect(second.items).toHaveLength(1);

    const page = await trainingPage(pageAs, ws);
    const list = page.getByRole("tabpanel").locator("aside");
    await expect(list.getByRole("button")).toHaveCount(3);
    await expect(list.getByRole("button").first()).toContainText(busy.name);
    await expect(list.getByRole("button").first()).toHaveAttribute("aria-pressed", "true");
    await expect(list.getByRole("button").first()).toContainText("26 activities");
    await expect(list.getByRole("button").first()).toContainText("1 approved");
    await expect(list.getByRole("button").first()).toContainText("1 to review");
    const activities = page.getByRole("tabpanel").locator("section").getByRole("listitem");
    await expect(activities).toHaveCount(25);
    await expect(page.getByText("1–25 of 26")).toBeVisible();
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByText("26–26 of 26")).toBeVisible();
    await expect(activities).toHaveCount(1);
    await page.getByRole("button", { name: "Previous" }).click();
    await expect(activities).toHaveCount(25);

    const crew = list.getByRole("button", { name: new RegExp(team.name) });
    await expect(crew).toContainText(`Front office ${tag}`);
    await expect(crew).toContainText("team");
    await crew.click();
    await expect(crew).toHaveAttribute("aria-pressed", "true");
    await expect(activities).toHaveCount(1);
    await expect(activities.first()).toContainText(`team answer ${tag}`);
    await list.getByRole("button", { name: new RegExp(quiet.name) }).click();
    await expect(page.getByText("No conversations with this agent yet.")).toBeVisible();

    const find = page.getByLabel("Find an agent or team");
    await find.fill("front office");
    await expect(list.getByRole("button")).toHaveCount(1);
    await expect(list.getByRole("button")).toContainText(team.name);
    await find.fill(`quiet ${tag}`.toUpperCase());
    await expect(list.getByRole("button")).toHaveCount(1);
    await find.fill("nobody by this name");
    await expect(list.getByText("Nothing matches.")).toBeVisible();

    // Refresh picks up what happened since the page opened.
    await runAgent(admin, quiet.id, `#reply now quiet talks ${tag}`);
    await activitiesOf(admin, "agent", quiet.id, 1);
    await find.fill("");
    await expect(stat(page, "Activities analysed")).toContainText("of 27 agent and team activities");
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(stat(page, "Activities analysed")).toContainText("of 28 agent and team activities");
    await expect(list.getByRole("button", { name: new RegExp(quiet.name) })).toContainText("1 activity");
  });
});
