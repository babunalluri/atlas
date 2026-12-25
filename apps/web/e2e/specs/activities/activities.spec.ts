/** Activities: every conversation and run, with its channel, status and tokens; filters, the transcript, logs, export, stop and rename. */
import type { Page } from "@playwright/test";

import { Api } from "../../support/api";
import { echoTool, openRun, publishedAgent, publishedFlow, publishedTeam, runFlow, runTeam, unique, userIds, wing, type Made } from "../../support/build";
import { at, expect, expectRendered, pathOf, test } from "../../support/fixtures";

type Item = {
  id: string;
  session_id: string;
  name: string;
  first_message: string | null;
  channel: string;
  status: string | null;
  user_id: string;
  user_label: string;
  target_type: string;
  target_id: string | null;
  target_name: string | null;
  run_count: number;
  total_tokens: number;
  duration_ms: number;
};
type Tokens = { input_tokens: number; output_tokens: number; total_tokens: number; cache_read_tokens: number; cache_write_tokens: number; reasoning_tokens: number };
type Step = { name: string; kind: string; status: string; tool_name: string | null; arguments: string | null; result: string | null; error: string | null };
type Run = { id: string; run_id: string | null; name: string; status: string; message: string; reply: string | null; error: string | null; model_id: string | null; tokens: Tokens; steps: Step[] };
type Detail = Item & { tokens: Tokens; runs: Run[]; runs_shown: number; feedback: { rating: number; comment: string | null; user_label: string }[]; pending_approvals: number };
type Page_ = { items: Item[]; total: number; page: number; page_size: number; counts: Record<string, number> };
type Choices = { users: { id: string; label: string }[]; targets: { type: string; id: string; name: string }[]; wings: { id: string; name: string }[]; channels: string[] };

const ACTIVITY_PATH = /\/admin\/activities\/([0-9a-f-]{36})$/;

async function runAgent(api: Api, agentId: string, message: string, sessionId: string = crypto.randomUUID()) {
  const response = await api.raw("POST", "/v1/agents/tenant-agent/runs", {
    multipart: { message, session_id: sessionId, agent_config_id: agentId, stream: "true", background: "true", preview: "false" },
  });
  expect(response.status(), await response.text()).toBe(200);
  return sessionId;
}

/** The activities whose name or first message has this text. */
async function find(admin: Api, q: string, extra = ""): Promise<Page_> {
  return admin.get<Page_>(`/admin/activities?q=${encodeURIComponent(q)}${extra}`);
}

async function one(admin: Api, q: string): Promise<Item> {
  let found: Item | undefined;
  await expect.poll(async () => {
    found = (await find(admin, q)).items[0];
    return Boolean(found);
  }).toBe(true);
  return found!;
}

async function detail(admin: Api, id: string): Promise<Detail> {
  return admin.get<Detail>(`/admin/activities/${id}`);
}

/** A published agent with an HTTP tool. */
async function agentWithTool(admin: Api, tool: { id: string }): Promise<Made> {
  const slug = unique("agent");
  const made = await admin.post<Made>("/admin/agents", { slug, name: `Tool agent ${slug.slice(-6)}`, instructions: "Use your tool.", tools: [{ tool_definition_id: tool.id }] }, 201);
  await admin.post(`/admin/agents/${made.id}/publish`, undefined, 200);
  return made;
}

/** A team the seeded member can run (through a wing they're in). */
async function teamForMember(admin: Api, team: Made): Promise<Made> {
  const [memberId] = await userIds(admin, "member");
  return wing(admin, { status: "active", members: [{ target_type: "team", config_id: team.id }], users: [memberId] });
}

async function searchFor(page: Page, q: string): Promise<void> {
  await page.getByLabel("Search activities").fill(q);
}

test.describe("what's recorded", () => {
  test("[ACTIVITIES-001] every run is an activity: who, where from, which agent, team or flow, status and tokens", async ({ pageAs, apiAs, request }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const tag = unique("rec").slice(-8);
    const agent = await publishedAgent(admin, "Recorded Agent");
    const team = await publishedTeam(admin, agent.id, "Recorded Team");
    const flow = await publishedFlow(admin, agent.id, "Recorded Flow");
    const teamWing = await teamForMember(admin, team);

    // Chat: two turns in one conversation are one activity.
    const chat = await runAgent(admin, agent.id, `#reply first turn ${tag}`);
    await runAgent(admin, agent.id, `#reply second turn ${tag}`, chat);
    // A member's team run, a flow run.
    expect((await runTeam(member, team.id, `#reply team turn ${tag}`)).status).toBe(200);
    expect((await runFlow(admin, flow.id, `#reply flow turn ${tag}`)).status).toBe(200);
    // Through an API key, and through a Wing dashboard's API.
    const key = await admin.post<{ key: string; id: string }>("/admin/api-keys", { kind: "personal", description: unique("activity key"), role: "tenant_admin" }, 201);
    const byKey = new Api(request, key.key);
    await runAgent(byKey, agent.id, `#reply key turn ${tag}`);
    const wingSlug = (await admin.get<{ slug: string }>(`/admin/wings/${teamWing.id}`)).slug;
    await byKey.post(`/v1/wings/${wingSlug}/teams/${team.slug}/runs`, { message: `#reply wing turn ${tag}` }, 200);
    // A run whose model can't be reached fails.
    const away = await admin.post<{ model_id: string }>("/admin/llms", { nickname: `Unreachable ${tag}`, provider: "anthropic", model_name: "claude-e2e", api_key: `sk-ant-${tag}` }, 201);
    const failing = await admin.post<Made>("/admin/agents", { slug: unique("failing"), name: `Failing ${tag}`, instructions: "Hi", model_id: away.model_id }, 201);
    await admin.post(`/admin/agents/${failing.id}/publish`, undefined, 200);
    await runAgent(admin, failing.id, `#reply failed turn ${tag}`);
    // A run waiting for a person's approval needs input.
    const poster = await admin.post<Made>("/admin/tools", { name: `Poster ${tag}`, slug: `poster-${tag}`, kind: "http", config: { base_url: "https://api.e2e.example", method: "POST", path: "/api/echo", request_schema: { type: "object", properties: { q: { type: "string" } } } } }, 201);
    const asking = await agentWithTool(admin, poster);
    await runAgent(admin, asking.id, `#tool poster_${tag.replace(/-/g, "_")} {"q": "approve me ${tag}"}`);
    await admin.raw("DELETE", `/admin/api-keys/${key.id}`);

    await expect.poll(async () => (await find(admin, tag)).total).toBe(7);
    const listed = await find(admin, tag);
    expect(listed.counts).toEqual({ running: 0, needs_input: 1, completed: 5, failed: 1, stopped: 0, total: 7 });
    const byMessage = (text: string) => listed.items.find((item) => item.first_message?.includes(text))!;
    // Named after its first message.
    expect(byMessage("first turn")).toMatchObject({ channel: "chat", status: "completed", run_count: 2, user_label: "Acme Admin", target_type: "agent", target_id: agent.id, target_name: agent.name, name: `#reply first turn ${tag}`, session_id: chat });
    expect(byMessage("first turn").total_tokens).toBeGreaterThan(0);
    expect(byMessage("first turn").duration_ms).toBeGreaterThan(0);
    expect(byMessage("team turn")).toMatchObject({ channel: "chat", status: "completed", user_label: "Acme Member", target_type: "team", target_name: team.name });
    expect(byMessage("flow turn")).toMatchObject({ channel: "chat", target_type: "workflow", target_name: flow.name });
    expect(byMessage("key turn")).toMatchObject({ channel: "api", status: "completed", target_type: "agent" });
    expect(byMessage("wing turn")).toMatchObject({ channel: "wing", status: "completed", target_type: "team", target_name: team.name });
    expect(byMessage("failed turn")).toMatchObject({ status: "failed", target_name: `Failing ${tag}` });
    expect((await detail(admin, byMessage("failed turn").id)).runs[0]).toMatchObject({ status: "error", error: "Connection error." });
    expect(byMessage("approve me")).toMatchObject({ status: "needs_input" });
    expect((await detail(admin, byMessage("approve me").id)).pending_approvals).toBe(1);

    // The list page shows the same.
    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/activities"));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "Activities", exact: true })).toBeVisible();
    await searchFor(page, tag);
    await expect(page.getByText("Showing 1–7 of 7")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Total\s*7$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Completed\s*5$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Needs input\s*1$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Running\s*0$/ })).toBeVisible();
    const row = (text: string) => page.getByRole("listitem").filter({ hasText: text });
    await expect(row(`#reply first turn ${tag}`)).toContainText("2 runs");
    await expect(row(`#reply first turn ${tag}`)).toContainText("Live chats");
    await expect(row(`#reply first turn ${tag}`)).toContainText(agent.name);
    await expect(row(`#reply first turn ${tag}`)).toContainText("Acme Admin");
    await expect(row(`#reply team turn ${tag}`)).toContainText("Acme Member");
    await expect(row(`#reply flow turn ${tag}`)).toContainText("Flow");
    await expect(row(`#reply key turn ${tag}`)).toContainText("API");
    await expect(row(`#reply wing turn ${tag}`)).toContainText("Wing dashboards");
    await expect(row(`#reply failed turn ${tag}`)).toContainText("Failed");
    await expect(row(`approve me ${tag}`)).toContainText("Needs input");
    // The waiting approval shows on the activity.
    await row(`approve me ${tag}`).getByRole("link").first().click();
    await expect.poll(() => pathOf(page)).toMatch(ACTIVITY_PATH);
    await expectRendered(page);
    await expect(page.getByText("1 approval waiting")).toBeVisible();
  });
});

test.describe("finding activities", () => {
  test("[ACTIVITIES-002] filter by channel, person, agent/team/flow, wing, status and date; search; pages", async ({ pageAs, apiAs, request }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const tag = unique("flt").slice(-8);
    const agent = await publishedAgent(admin, "Filtered Agent");
    const team = await publishedTeam(admin, agent.id, "Filtered Team");
    const teamWing = await teamForMember(admin, team);
    await runAgent(admin, agent.id, `#reply admin chat ${tag}`);
    expect((await runTeam(member, team.id, `#reply member team ${tag}`)).status).toBe(200);
    const key = await admin.post<{ key: string; id: string }>("/admin/api-keys", { kind: "personal", description: unique("filter key"), role: "tenant_admin" }, 201);
    await runAgent(new Api(request, key.key), agent.id, `#reply over the api ${tag}`);
    await admin.raw("DELETE", `/admin/api-keys/${key.id}`);
    await expect.poll(async () => (await find(admin, tag)).total).toBe(3);
    const [memberId] = await userIds(admin, "member");

    // The filter bar's choices.
    const choices = await admin.get<Choices>("/admin/activities/filters");
    expect(choices.users).toEqual(expect.arrayContaining([{ id: memberId, label: "Acme Member" }]));
    expect(choices.targets).toEqual(expect.arrayContaining([{ type: "agent", id: agent.id, name: agent.name }, { type: "team", id: team.id, name: team.name }]));
    expect(choices.wings.map((w) => w.id)).toContain(teamWing.id);
    expect(choices.channels).toEqual(["chat", "widget", "api", "wing", "email", "slack", "whatsapp", "telegram", "scheduled"]);

    // Each filter through the API.
    const names = async (extra: string) => (await find(admin, tag, extra)).items.map((i) => i.first_message).sort();
    expect(await names("&channel=api")).toEqual([`#reply over the api ${tag}`]);
    expect(await names("&channel=chat")).toEqual([`#reply admin chat ${tag}`, `#reply member team ${tag}`]);
    expect(await names(`&user_id=${memberId}`)).toEqual([`#reply member team ${tag}`]);
    expect(await names("&target_type=team")).toEqual([`#reply member team ${tag}`]);
    expect(await names(`&target_id=${agent.id}`)).toEqual([`#reply admin chat ${tag}`, `#reply over the api ${tag}`]);
    expect(await names(`&wing_id=${teamWing.id}`)).toEqual([`#reply member team ${tag}`]);
    expect(await names("&status=completed")).toHaveLength(3);
    expect(await names("&status=failed")).toEqual([]);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    expect(await names(`&start=${encodeURIComponent(tomorrow)}`)).toEqual([]);
    expect(await names(`&end=${encodeURIComponent(yesterday)}`)).toEqual([]);
    expect(await names(`&start=${encodeURIComponent(yesterday)}&end=${encodeURIComponent(tomorrow)}`)).toHaveLength(3);
    // Search is by name or first message, any case.
    expect((await find(admin, `MEMBER TEAM ${tag.toUpperCase()}`)).total).toBe(1);
    // Pages.
    const second = await find(admin, tag, "&page=2&page_size=1");
    expect(second).toMatchObject({ total: 3, page: 2, page_size: 1 });
    expect(second.items).toHaveLength(1);
    expect((await find(admin, tag, "&page=4&page_size=1")).items).toEqual([]);
    for (const bad of ["channel=fax", "status=sleeping", "target_type=robot", "page=0", "page_size=101", "target_id=not-a-uuid", "start=yesterday"]) {
      await admin.refused("GET", `/admin/activities?${bad}`, 422);
    }

    // The same filters on the page.
    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/activities"));
    await expectRendered(page);
    await expect(page.getByRole("button", { name: "Clear filters" })).toHaveCount(0);
    await searchFor(page, tag);
    await expect(page.getByText("Showing 1–3 of 3")).toBeVisible();
    const list = page.locator("section ul");
    await page.getByRole("tab", { name: "API", exact: true }).click();
    await expect(page.getByRole("tab", { name: "API", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("Showing 1–1 of 1")).toBeVisible();
    await expect(list).toContainText(`over the api ${tag}`);
    await page.getByRole("tab", { name: "All", exact: true }).click();
    await expect(page.getByText("Showing 1–3 of 3")).toBeVisible();
    await page.getByLabel("Filter by user").selectOption({ label: "Acme Member" });
    await expect(page.getByText("Showing 1–1 of 1")).toBeVisible();
    await expect(list).toContainText(`member team ${tag}`);
    await page.getByLabel("Filter by user").selectOption("");
    await page.getByLabel("Filter by agent, team or flow").selectOption({ label: agent.name });
    await expect(page.getByText("Showing 1–2 of 2")).toBeVisible();
    await page.getByLabel("Filter by agent, team or flow").selectOption("");
    await page.getByLabel("Filter by wing").selectOption({ label: (await admin.get<{ name: string }>(`/admin/wings/${teamWing.id}`)).name });
    await expect(page.getByText("Showing 1–1 of 1")).toBeVisible();
    await page.getByLabel("Filter by wing").selectOption("");
    await page.getByLabel("Filter by status").selectOption("failed");
    await expect(page.getByText("No activities match these filters.")).toBeVisible();
    await expect(page.getByText("No activities match", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: /^Completed\s*\d+$/ }).click();
    await expect(page.getByLabel("Filter by status")).toHaveValue("completed");
    await expect(page.getByText("Showing 1–3 of 3")).toBeVisible();
    await page.getByLabel("Start date").fill(new Date(Date.now() + 86_400_000).toISOString().slice(0, 10));
    await expect(page.getByText("No activities match these filters.")).toBeVisible();
    await page.getByLabel("Start date").fill("");
    await expect(page.getByText("Showing 1–3 of 3")).toBeVisible();
    await page.getByRole("button", { name: "Clear filters" }).click();
    await expect(page.getByLabel("Search activities")).toHaveValue("");
    await expect(page.getByLabel("Filter by status")).toHaveValue("");
    await expect(page.getByRole("button", { name: "Clear filters" })).toHaveCount(0);

    // The pager moves through pages of 25.
    const many = unique("many").slice(-8);
    for (let start = 0; start < 26; start += 6) {
      await Promise.all(Array.from({ length: Math.min(6, 26 - start) }, (_, i) => runAgent(admin, agent.id, `#reply page item ${start + i} ${many}`)));
    }
    await expect.poll(async () => (await find(admin, many)).total).toBe(26);
    await searchFor(page, many);
    await expect(page.getByText("Showing 1–25 of 26")).toBeVisible();
    await expect(page.getByText("1 / 2", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Previous" })).toBeDisabled();
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByText("Showing 26–26 of 26")).toBeVisible();
    await expect(page.getByText("2 / 2", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Next" })).toBeDisabled();
    await page.getByRole("button", { name: "Previous" }).click();
    await expect(page.getByText("Showing 1–25 of 26")).toBeVisible();
    // Refresh picks up what happened since.
    await runAgent(admin, agent.id, `#reply page item 26 ${many}`);
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByText("Showing 1–25 of 27")).toBeVisible();
  });
});

test.describe("one activity", () => {
  test("[ACTIVITIES-003] open an activity: transcript, execution details, tokens, logs and feedback", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const tag = unique("open").slice(-8);
    const tool = await echoTool(admin, `Lookup ${tag}`);
    const agent = await agentWithTool(admin, tool);
    const session = await runAgent(admin, agent.id, `#tool ${tool.fn} {"q": "order ${tag}"}`);
    await runAgent(admin, agent.id, `#reply thanks for checking ${tag}`, session);
    const item = await one(admin, `#tool ${tool.fn}`);
    await expect.poll(async () => (await detail(admin, item.id)).run_count).toBe(2);

    const shown = await detail(admin, item.id);
    expect(shown).toMatchObject({ status: "completed", runs_shown: 2, feedback: [], pending_approvals: 0, target_name: agent.name });
    expect(shown.tokens.total_tokens).toBe(shown.tokens.input_tokens + shown.tokens.output_tokens);
    expect(shown.tokens.total_tokens).toBe(shown.total_tokens);
    const [first, second] = shown.runs;
    expect(first).toMatchObject({ name: "Agent run", status: "completed", message: `#tool ${tool.fn} {"q": "order ${tag}"}`, model_id: "openai:gpt-4.1-mini" });
    expect(first.reply).toContain(`Tool ${tool.fn} said:`);
    expect(first.reply).toContain(`order ${tag}`);
    const toolSteps = first.steps.filter((step) => step.tool_name);
    expect(toolSteps.map((step) => [step.name, step.tool_name])).toEqual([["ToolCallStarted", tool.fn], ["ToolCallCompleted", tool.fn]]);
    expect(JSON.parse(toolSteps[0].arguments!)).toEqual({ q: `order ${tag}` });
    expect(toolSteps[1].result).toContain(`order ${tag}`);
    expect(second).toMatchObject({ status: "completed", reply: `thanks for checking ${tag}` });
    const logs = await admin.get<{ text: string }>(`/admin/activities/${item.id}/logs`);
    expect(logs.text).toContain(`[${first.run_id}] run`);
    expect(logs.text).toContain(`ToolCallCompleted completed ${tool.fn}`);
    expect(logs.text).toContain(`[${second.run_id}]`);

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/activities"));
    await expectRendered(page);
    await searchFor(page, `#tool ${tool.fn}`);
    await expect(page.getByText("Showing 1–1 of 1")).toBeVisible();
    await page.getByRole("link", { name: `View ${item.name}` }).click();
    await expect.poll(() => pathOf(page)).toBe(at(`/admin/activities/${item.id}`));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: item.name })).toBeVisible();
    await expect(page.getByText("Completed").first()).toBeVisible();
    await expect(page.getByText("Live chats").first()).toBeVisible();
    await expect(page.getByText(`Agent: ${agent.name}`)).toBeVisible();
    await expect(page.locator("dl").first()).toContainText("Total tokens");
    await expect(page.locator("dl").first()).toContainText(String(shown.tokens.total_tokens));
    await expect(page.getByRole("tab", { name: "Transcript (2)" })).toHaveAttribute("aria-selected", "true");
    const transcript = page.getByRole("region", { name: "Transcript" });
    await expect(transcript).toContainText(`thanks for checking ${tag}`);
    await transcript.getByRole("button", { name: "Show execution details · 2 tool calls" }).click();
    await expect(transcript).toContainText("Agent run");
    await expect(transcript).toContainText("openai:gpt-4.1-mini");
    await expect(transcript).toContainText(first.run_id!);
    await expect(transcript).toContainText(`{"q": "order ${tag}"}`);
    await transcript.getByRole("button", { name: "Hide execution details · 2 tool calls" }).click();

    await page.getByRole("button", { name: "Terminal logs" }).click();
    const logDialog = page.getByRole("dialog", { name: "Terminal logs" });
    await expect(logDialog.getByLabel("Log text")).toContainText(`ToolCallCompleted completed ${tool.fn}`);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await logDialog.getByRole("button", { name: "Copy" }).click();
    await expect(page.getByRole("status")).toHaveText("Copied.");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(logs.text);
    await logDialog.getByRole("button", { name: "Close" }).click();

    // Feedback is given by the person who had the conversation, one rating per run.
    await page.getByRole("tab", { name: "Feedback (0)" }).click();
    await expect(page.getByText("No feedback yet.")).toBeVisible();
    await member.refused("POST", `/api/sessions/${session}/feedback`, 404, { rating: 1 });
    await admin.refused("POST", `/api/sessions/${session}/feedback`, 422, { rating: 0 });
    const unknown = await admin.raw("POST", `/api/sessions/${session}/feedback`, { data: { rating: 1, run_id: "no-such-run" } });
    expect(await unknown.json()).toEqual({ detail: "Run not found" });
    await admin.post(`/api/sessions/${session}/feedback`, { rating: 1, comment: "Found it", run_id: first.run_id }, 200);
    await admin.post(`/api/sessions/${session}/feedback`, { rating: -1, comment: "  Too short  " }, 200);
    await admin.post(`/api/sessions/${session}/feedback`, { rating: -1, comment: `Too short ${tag}` }, 200);
    const rated = await detail(admin, item.id);
    expect(rated.feedback).toHaveLength(2);
    expect(rated.feedback).toEqual(expect.arrayContaining([
      expect.objectContaining({ rating: 1, comment: "Found it", user_label: "Acme Admin" }),
      expect.objectContaining({ rating: -1, comment: `Too short ${tag}` }),
    ]));
    await page.reload();
    await expectRendered(page);
    await page.getByRole("tab", { name: "Feedback (2)" }).click();
    const feedback = page.getByRole("region", { name: "Feedback" });
    await expect(feedback).toContainText("1 helpful · 1 not helpful");
    await expect(feedback).toContainText("Found it");
    await expect(feedback).toContainText(`Too short ${tag}`);
    await page.getByRole("tab", { name: "Support tickets" }).click();
    await expect(page.getByRole("tab", { name: "Support tickets" })).toHaveAttribute("aria-selected", "true");
    await page.getByRole("link", { name: "Back to activities" }).click();
    await expect.poll(() => pathOf(page)).toBe(at("/admin/activities"));
  });

  test("[ACTIVITIES-004] export an activity as JSON: messages, tools, tokens", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("exp").slice(-8);
    const tool = await echoTool(admin, `Export ${tag}`);
    const agent = await agentWithTool(admin, tool);
    const session = await runAgent(admin, agent.id, `#tool ${tool.fn} {"q": "export ${tag}"}`);
    await runAgent(admin, agent.id, `#reply exported ${tag}`, session);
    const item = await one(admin, `#tool ${tool.fn}`);
    await expect.poll(async () => (await detail(admin, item.id)).run_count).toBe(2);
    const shown = await detail(admin, item.id);

    type Message = { role: string; content: string | null; status?: string; run_id?: string; model_id?: string; tokens?: Tokens; tools?: Step[] };
    const exported = await admin.get<{ activity_id: string; messages: Message[]; total_count: number; artifacts: unknown[] }>(`/admin/activities/${item.id}/export`);
    expect(exported).toMatchObject({ activity_id: item.id, total_count: 4, artifacts: [] });
    expect(exported.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(exported.messages[0].content).toBe(`#tool ${tool.fn} {"q": "export ${tag}"}`);
    expect(exported.messages[1]).toMatchObject({ status: "completed", run_id: shown.runs[0].run_id, model_id: "openai:gpt-4.1-mini", tokens: shown.runs[0].tokens });
    expect(exported.messages[1].tools!.map((t) => t.tool_name)).toEqual([tool.fn, tool.fn]);
    expect(exported.messages[3]).toMatchObject({ content: `exported ${tag}`, tools: [] });

    const page = await pageAs("tenantAdmin");
    await page.goto(at(`/admin/activities/${item.id}`));
    await expectRendered(page);
    await page.getByRole("button", { name: "Response JSON" }).click();
    const dialog = page.getByRole("dialog", { name: "Response JSON" });
    const json = dialog.getByLabel("Activity JSON");
    // Parsed, the tree starts folded below the top level.
    await expect(json).toContainText(`"activity_id": "${item.id}"`);
    await expect(json).toContainText("[ 4 items ]");
    await expect(json).toContainText('"total_count": 4');
    await dialog.getByRole("button", { name: "Raw" }).click();
    await expect(json.locator("pre")).toHaveText(JSON.stringify(exported, null, 2));
    await dialog.getByRole("button", { name: "Parsed" }).click();
    await expect(json.locator("pre")).toHaveCount(0);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await dialog.getByRole("button", { name: "Copy JSON" }).click();
    await expect(page.getByRole("status")).toHaveText("Copied.");
    expect(JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))).toEqual(exported);
  });
});

test.describe("changing an activity", () => {
  test("[ACTIVITIES-005] stop a running activity; rename an activity from the list and from its page", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("stop").slice(-8);
    const agent = await publishedAgent(admin, "Slow Agent");
    const slow = await openRun(admin, "agent", agent.id, `#slow 30 #reply slow answer ${tag}`);
    await slow.until((events) => events.some((e) => e.event === "RunContent"));
    const item = await one(admin, `slow answer ${tag}`);
    expect(item.status).toBe("running");
    expect((await find(admin, tag, "&status=running")).total).toBe(1);

    const page = await pageAs("tenantAdmin");
    await page.goto(at(`/admin/activities/${item.id}`));
    await expectRendered(page);
    await expect(page.getByText("In progress").first()).toBeVisible();
    await expect(page.getByText("Working…")).toBeVisible();
    // Cancelling the confirm leaves it running.
    page.once("dialog", (d) => void d.dismiss());
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    expect((await detail(admin, item.id)).status).toBe("running");
    const asked = new Promise<string>((resolve) =>
      page.once("dialog", (d) => {
        resolve(d.message());
        void d.accept();
      }),
    );
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    expect(await asked).toBe("This will terminate the running activity.");
    await expect(page.getByRole("status")).toHaveText("Stopped.");
    await expect(page.getByText("Stopped").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
    await slow.rest();
    const stopped = await detail(admin, item.id);
    expect(stopped.status).toBe("stopped");
    expect(stopped.runs[0].status).toBe("cancelled");
    const again = await admin.raw("POST", `/admin/activities/${item.id}/stop`);
    expect(again.status()).toBe(409);
    expect(await again.json()).toEqual({ detail: "Nothing is running in this activity" });
    await admin.refused("POST", `/admin/activities/${crypto.randomUUID()}/stop`, 404);

    // Renaming from the list.
    await page.goto(at("/admin/activities"));
    await expectRendered(page);
    await searchFor(page, `slow answer ${tag}`);
    await expect(page.getByText("Showing 1–1 of 1")).toBeVisible();
    page.once("dialog", (d) => {
      expect(d.type()).toBe("prompt");
      expect(d.defaultValue()).toBe(item.name);
      void d.accept(`  Slow   one ${tag} `);
    });
    await page.getByRole("button", { name: `Rename ${item.name}` }).click();
    await expect(page.getByRole("button", { name: `Rename Slow one ${tag}` })).toBeVisible();
    const renamed = await detail(admin, item.id);
    expect(renamed).toMatchObject({ name: `Slow one ${tag}`, first_message: `#slow 30 #reply slow answer ${tag}` });
    // The new name is searchable; the first message still is too.
    expect((await find(admin, `Slow one ${tag}`)).total).toBe(1);
    expect((await find(admin, `slow answer ${tag}`)).total).toBe(1);

    // And from its page.
    await page.getByRole("link", { name: `View Slow one ${tag}` }).click();
    await expect.poll(() => pathOf(page)).toBe(at(`/admin/activities/${item.id}`));
    await expectRendered(page);
    page.once("dialog", (d) => void d.accept(`Renamed again ${tag}`));
    await page.getByRole("button", { name: "Edit name" }).click();
    await expect(page.getByRole("heading", { name: `Renamed again ${tag}` })).toBeVisible();
    // The person's next message doesn't take the name back.
    await runAgent(admin, agent.id, `#reply one more turn ${tag}`, slow.sessionId);
    await expect.poll(async () => (await detail(admin, item.id)).run_count).toBe(2);
    expect((await detail(admin, item.id)).name).toBe(`Renamed again ${tag}`);
    // Cancelling or leaving it blank changes nothing.
    page.once("dialog", (d) => void d.dismiss());
    await page.getByRole("button", { name: "Edit name" }).click();
    page.once("dialog", (d) => void d.accept("   "));
    await page.getByRole("button", { name: "Edit name" }).click();
    expect((await detail(admin, item.id)).name).toBe(`Renamed again ${tag}`);
    await admin.refused("PATCH", `/admin/activities/${item.id}`, 422, { name: "   " });
    await admin.refused("PATCH", `/admin/activities/${item.id}`, 422, { name: "x".repeat(256) });
    await admin.refused("PATCH", `/admin/activities/${crypto.randomUUID()}`, 404, { name: "Nobody" });
  });
});

test.describe("who sees activities", () => {
  test("[ACTIVITIES-006] only admins read activities; builders, support and members can't; another organization sees none of them", async ({ apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("who").slice(-8);
    const agent = await publishedAgent(admin, "Private Agent");
    await runAgent(admin, agent.id, `#reply private ${tag}`);
    const item = await one(admin, tag);

    const platform = await apiAs("platformAdmin");
    expect((await platform.get<Detail>(`/admin/activities/${item.id}`)).id).toBe(item.id);

    const routes = [
      ["GET", "/admin/activities", undefined],
      ["GET", "/admin/activities/filters", undefined],
      ["GET", `/admin/activities/${item.id}`, undefined],
      ["GET", `/admin/activities/${item.id}/logs`, undefined],
      ["GET", `/admin/activities/${item.id}/export`, undefined],
      ["PATCH", `/admin/activities/${item.id}`, { name: "Taken" }],
      ["POST", `/admin/activities/${item.id}/stop`, undefined],
    ] as const;
    for (const who of ["builder", "supportL1", "supportL2", "member"] as const) {
      const api = await apiAs(who);
      for (const [method, path, body] of routes) await api.refused(method, path, 403, body);
    }
    const other = await apiAs("otherOrgAdmin");
    for (const [method, path, body] of routes.slice(2)) await other.refused(method, path, 404, body);
    expect((await other.get<Page_>(`/admin/activities?q=${tag}`)).total).toBe(0);
    expect((await other.get<Choices>("/admin/activities/filters")).targets.map((t) => t.id)).not.toContain(agent.id);
    expect((await detail(admin, item.id)).name).toBe(`#reply private ${tag}`);
  });
});
