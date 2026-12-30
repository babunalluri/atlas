/** Agents: building them, output schemas, tool-call limits, test runs, the AI generator, categories, versions, runs, tools and approvals. */
import type { Page } from "@playwright/test";

import type { Api } from "../../support/api";
import { answerOf, echoTool, openRun, parseEvents, publishedAgent, publishedTeam, unique, type Made, type RunEvent } from "../../support/build";
import { at, expect, expectAlwaysNotFound, expectRendered, holdSearchUntilDeleted, pathOf, test } from "../../support/fixtures";

type Version = {
  id: string;
  version: number;
  status: string;
  instructions: string;
  model_id: string;
  temperature: number;
  memory_mode: string;
  settings: {
    goal: string;
    expected_output: string;
    tool_call_limit: number;
    output_schema: Record<string, unknown> | null;
    learning: boolean;
  };
};
type Agent = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  category: string | null;
  published_version_id: string | null;
  tools: { tool_definition_id: string | null; tool_key: string | null }[];
  guardrails: Record<string, boolean>;
  draft: Version | null;
  published: Version | null;
};
type VersionSummary = { id: string; version: number; status: string; is_live: boolean };
type TestResult = {
  version: number;
  status: "completed" | "paused";
  content: string;
  tool_calls: { name: string; arguments: string; error: boolean }[];
};
type Approval = { id: string; tool_name: string; status: string; redacted_arguments: Record<string, unknown>; session_id: string | null };

const AGENT_PATH = /\/admin\/agents\/([0-9a-f-]{36})$/;
const SCHEMA = { type: "object", properties: { answer: { type: "string" }, score: { type: "integer" } }, required: ["answer", "score"] };

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function openedAgentId(page: Page, not?: string): Promise<string> {
  await expect
    .poll(() => {
      const found = AGENT_PATH.exec(pathOf(page));
      return found && found[1] !== not ? found[1] : null;
    }, { timeout: 20_000 })
    .not.toBeNull();
  await expectRendered(page);
  return AGENT_PATH.exec(pathOf(page))![1];
}

async function makeAgent(api: Api, body: Record<string, unknown> = {}): Promise<Made> {
  const slug = unique("agent");
  return api.post<Made>("/admin/agents", { slug, name: `Agent ${slug.slice(-6)}`, instructions: "You help people with their questions.", ...body }, 201);
}

async function publish(api: Api, id: string): Promise<Agent> {
  return api.post<Agent>(`/admin/agents/${id}/publish`, undefined, 200);
}

async function runAgent(api: Api, agentId: string, message: string, sessionId: string = crypto.randomUUID()) {
  const response = await api.raw("POST", "/v1/agents/tenant-agent/runs", {
    multipart: { message, session_id: sessionId, agent_config_id: agentId, stream: "true", background: "true", preview: "false" },
  });
  const body = await response.text();
  return { status: response.status(), events: response.ok() ? parseEvents(body) : [], sessionId, body };
}

/** An HTTP tool that changes things (POST), so it always waits for a person's approval. */
async function postTool(api: Api): Promise<Made & { fn: string }> {
  const slug = unique("post");
  const made = await api.post<Made>(
    "/admin/tools",
    {
      name: `Poster ${slug.slice(-6)}`,
      slug,
      kind: "http",
      config: {
        base_url: "https://api.e2e.example",
        method: "POST",
        path: "/api/echo",
        request_schema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      },
    },
    201,
  );
  return { ...made, fn: slug.replace(/-/g, "_") };
}

test.describe("building agents", () => {
  test("[AGENTS-001] create an agent in the editor: details, model, behaviour, tools, guardrails; save and publish", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tool = await echoTool(admin);
    const tag = unique("a").slice(-8);
    const name = `Refund helper ${tag}`;
    const llm = await admin.post<{ model_id: string; nickname: string }>(
      "/admin/llms",
      { nickname: `Agent model ${tag}`, provider: "openai", model_name: "gpt-4.1", api_key: "sk-e2e-standin" },
      201,
    );

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/agents"));
    await expectRendered(page);
    await page.getByRole("link", { name: "Create", exact: true }).click();
    const id = await openedAgentId(page);
    await expect(page.getByRole("heading", { name: "Untitled agent" })).toBeVisible();

    // The form says what's wrong before anything is saved.
    const save = page.getByRole("button", { name: "Save", exact: true });
    await page.locator("#name").fill("R");
    await page.locator("#slug").fill("Not A Slug");
    await page.locator("#instructions").fill("Too short");
    await save.click();
    await expect(page.getByText("Name must be at least 2 characters")).toBeVisible();
    await expect(page.getByText("Slug must be lowercase letters, numbers, and hyphens")).toBeVisible();
    await expect(page.getByText("Instructions need more detail for a reliable agent")).toBeVisible();
    await page.locator("#agent-tool-limit").fill("0");
    await save.click();
    await expect(page.getByText("Tool call limit must be between 1 and 50")).toBeVisible();

    await page.locator("#name").fill(name);
    await page.locator("#slug").fill(`refund-helper-${tag}`);
    await page.locator("#description").fill("Answers refund questions.");
    await page.locator("#category").fill(`Support ${tag}`);
    await page.locator("#model").click();
    await page.locator("#model").fill(llm.nickname);
    await page.getByRole("option", { name: new RegExp(`^${escaped(llm.nickname)} ·`) }).click();
    await page.locator("#memory").selectOption("persistent");
    await page.locator("#instructions").fill("Look up the order, then explain the refund rules.");
    await page.locator("#agent-goal").fill("Settle refund questions.");
    await page.locator("#agent-expected-output").fill("A short, kind answer.");
    await page.locator("#agent-tool-limit").fill("7");
    await page.getByRole("switch", { name: /^Learning\b/ }).click();
    await page.getByLabel("PII detection").check();

    // A JSON answer needs a schema that is an object.
    await page.locator("#agent-output-format").selectOption("json");
    const schema = page.locator("#agent-output-schema");
    await expect(schema).toHaveValue(/"answer"/);
    await schema.fill("{ not json");
    await expect(page.getByText("The output schema is not valid JSON.")).toBeVisible();
    await schema.fill('{"type": "string"}');
    await expect(page.getByText('The output schema needs "type": "object" at the top.')).toBeVisible();
    await schema.fill(JSON.stringify(SCHEMA));

    // Tools: add one of the workspace's, then take it off and put it back.
    await page.getByPlaceholder("Search tools…").fill(tool.name);
    await page.getByRole("button", { name: new RegExp(`^${escaped(tool.name)}\\s*\\+ Add$`) }).click();
    await expect(page.getByText("1 selected", { exact: true })).toBeVisible();
    const attached = page.locator("li").filter({ hasText: tool.name });
    await attached.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(page.getByText("No tools yet — add tools below.")).toBeVisible();
    await page.getByRole("button", { name: new RegExp(`^${escaped(tool.name)}\\s*\\+ Add$`) }).click();

    await save.click();
    await expect(page.getByText("Draft saved", { exact: true })).toBeVisible();
    let saved = await admin.get<Agent>(`/admin/agents/${id}`);
    expect(saved).toMatchObject({
      name,
      slug: `refund-helper-${tag}`,
      description: "Answers refund questions.",
      category: `Support ${tag}`,
      published_version_id: null,
    });
    expect(saved.tools.map((t) => t.tool_definition_id)).toEqual([tool.id]);
    expect(saved.guardrails).toMatchObject({ pii_detection: true, prompt_injection: false });
    expect(saved.draft).toMatchObject({
      model_id: llm.model_id,
      memory_mode: "persistent_user",
      instructions: "Look up the order, then explain the refund rules.",
      settings: {
        goal: "Settle refund questions.",
        expected_output: "A short, kind answer.",
        tool_call_limit: 7,
        output_schema: SCHEMA,
        learning: true,
      },
    });

    await page.getByRole("button", { name: "Publish", exact: true }).click();
    await expect(page.getByText(/^Published v\d+$/)).toBeVisible();
    saved = await admin.get<Agent>(`/admin/agents/${id}`);
    expect(saved.published_version_id).toBeTruthy();
    await expect(page.getByText(`Published v${saved.published!.version}`, { exact: true })).toBeVisible();
    expect(saved.published!.settings.tool_call_limit).toBe(7);
  });

  test("[AGENTS-001] the API checks what it's given; builders build agents; support and members can't", async ({ apiAs }) => {
    const builder = await apiAs("builder");
    const made = await makeAgent(builder);
    await builder.patch(`/admin/agents/${made.id}`, { name: `${made.name} renamed`, instructions: "Built by a builder for the e2e tests." });
    const live = await publish(builder, made.id);
    expect(live).toMatchObject({ name: `${made.name} renamed` });
    expect(live.published!.instructions).toBe("Built by a builder for the e2e tests.");
    await builder.refused("POST", `/admin/agents/${made.id}/publish`, 400);

    await builder.refused("POST", "/admin/agents", 400, { slug: "Bad Slug", name: "x" });
    await builder.refused("POST", "/admin/agents", 409, { slug: made.slug, name: "Same slug" });
    await builder.refused("POST", "/admin/agents", 422, { slug: unique("agent"), name: "x", settings: { tool_call_limit: 99 } });
    await builder.refused("POST", "/admin/agents", 422, { slug: unique("agent"), name: "x", settings: { output_schema: { type: "string" } } });
    await builder.refused("POST", "/admin/agents", 422, { slug: unique("agent"), name: "x", tools: [{}] });
    await builder.refused("PATCH", `/admin/agents/${made.id}`, 422, { temperature: 5 });

    for (const role of ["supportL1", "member"] as const) {
      const other = await apiAs(role);
      await other.refused("GET", "/admin/agents/catalog", 403);
      await other.refused("GET", "/admin/agents", 403);
      await other.refused("GET", "/admin/agents/categories", 403);
      await other.refused("POST", "/admin/agents", 403, { slug: unique("agent"), name: "x" });
      await other.refused("PATCH", `/admin/agents/${made.id}`, 403, { name: "nope" });
      await other.refused("POST", `/admin/agents/${made.id}/publish`, 403);
      await other.refused("POST", `/admin/agents/${made.id}/test`, 403, { input: "hi" });
      await other.refused("DELETE", `/admin/agents/${made.id}`, 403);
    }
    const globex = await apiAs("otherOrgAdmin");
    await globex.refused("GET", `/admin/agents/${made.id}`, 404);
    await globex.refused("PATCH", `/admin/agents/${made.id}`, 404, { name: "taken" });
    await globex.refused("POST", `/admin/agents/${made.id}/test`, 404, { input: "hi" });
    await globex.refused("DELETE", `/admin/agents/${made.id}`, 404);
    // Nor can it attach our tools to its own agents.
    const tool = await echoTool(builder);
    await globex.refused("POST", "/admin/agents", 400, { slug: unique("agent"), name: "Theirs", tools: [{ tool_definition_id: tool.id }] });
  });
});

test.describe("how agents answer", () => {
  test("[AGENTS-002] with an output schema the agent answers in JSON that fits it", async ({ apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const made = await makeAgent(admin, { settings: { output_schema: SCHEMA } });
    const tested = await admin.post<TestResult>(`/admin/agents/${made.id}/test`, { input: "How did it go?" }, 200);
    expect(JSON.parse(tested.content)).toEqual({ answer: "e2e", score: 1 });

    await publish(admin, made.id);
    const run = await runAgent(admin, made.id, "How did it go?");
    expect(run.status, run.body).toBe(200);
    const done = run.events.find((e) => e.event === "RunCompleted");
    expect(done?.content).toEqual({ answer: "e2e", score: 1 });

    // Without one, it answers in plain text.
    const plain = await makeAgent(admin);
    expect((await admin.post<TestResult>(`/admin/agents/${plain.id}/test`, { input: "How did it go?" }, 200)).content).toBe(
      "E2E model reply: How did it go?",
    );
  });

  test("[AGENTS-003] the tool-call limit stops tool calls after the limit", async ({ apiAs, standins }) => {
    const admin = await apiAs("tenantAdmin");
    const tool = await echoTool(admin);
    for (const limit of [1, 2]) {
      const made = await makeAgent(admin, { tools: [{ tool_definition_id: tool.id }], settings: { tool_call_limit: limit } });
      const tag = unique("limit");
      // The model asks for the tool three times; only `limit` calls run.
      await standins.queueModel([
        { when: tag, tool: tool.fn, arguments: { q: "one" } },
        { when: tag, tool: tool.fn, arguments: { q: "two" } },
        { when: tag, tool: tool.fn, arguments: { q: "three" } },
        { when: tag, text: `finished ${tag}` },
      ]);
      const tested = await admin.post<TestResult>(`/admin/agents/${made.id}/test`, { input: `look it up ${tag}` }, 200);
      expect(tested.tool_calls.map((c) => JSON.parse(c.arguments).q)).toEqual(["one", "two", "three"].slice(0, limit));
      expect(tested.content).toBe(`finished ${tag}`);
    }
  });

  test("[AGENTS-004] test an agent from the builder: the saved draft or the live version", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const made = await makeAgent(admin);

    const page = await pageAs("tenantAdmin");
    await page.goto(at(`/admin/agents/${made.id}`));
    await expectRendered(page);
    await page.getByRole("button", { name: "Test", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText(`Test ${made.name}`)).toBeVisible();
    // Nothing is live yet.
    await expect(dialog.getByRole("option", { name: "Published version" })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Run test" })).toBeDisabled();
    await dialog.locator("#agent-test-input").fill("#reply tested from the builder");
    await dialog.getByRole("button", { name: "Run test" }).click();
    await expect(dialog.getByText("Completed", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByText("tested from the builder", { exact: true })).toBeVisible();
    await expect(dialog.getByText("No tools were called.")).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).first().click();

    // Unsaved changes aren't part of the test, and it says so.
    await page.locator("#agent-goal").fill("Something new");
    await page.getByRole("button", { name: "Test", exact: true }).click();
    await expect(page.getByText("You have unsaved changes. The test uses the last saved draft.")).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).first().click();

    // The live version can be tested once there is one, from the list too.
    await publish(admin, made.id);
    await admin.patch(`/admin/agents/${made.id}`, { instructions: "A draft that is newer than the live one." });
    expect((await admin.post<TestResult>(`/admin/agents/${made.id}/test`, { input: "hi", version: "published" }, 200)).version).toBe(1);
    expect((await admin.post<TestResult>(`/admin/agents/${made.id}/test`, { input: "hi", version: "draft" }, 200)).version).toBe(2);
    await page.goto(at("/admin/agents"));
    await expectRendered(page);
    await page.getByPlaceholder("Search agents…").fill(made.slug);
    await page.getByRole("button", { name: `Test ${made.name}`, exact: true }).click();
    const listDialog = page.getByRole("dialog");
    await listDialog.getByLabel("Version to test").selectOption("published");
    await listDialog.locator("#agent-test-input").fill("#reply live version answers");
    await listDialog.getByRole("button", { name: "Run test" }).click();
    await expect(listDialog.getByText("live version answers", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(listDialog.getByText("v1", { exact: true })).toBeVisible();
    await admin.refused("POST", `/admin/agents/${made.id}/test`, 422, { input: "" });
  });

  test("[AGENTS-005] the AI generator drafts an agent (scripted model); unknown tools are dropped", async ({ pageAs, apiAs, standins }) => {
    const admin = await apiAs("tenantAdmin");
    const tool = await echoTool(admin);
    const tag = unique("gen").slice(-8);
    await standins.queueModel([
      {
        when: tag,
        text: JSON.stringify({
          name: `Invoice chaser ${tag}`,
          description: "Reminds customers about unpaid invoices.",
          category: `Finance ${tag}`,
          instructions: "Find the unpaid invoice, then write a polite reminder.",
          goal: "Get invoices paid.",
          expected_output: "A reminder email.",
          tool_ids: [tool.id, "00000000-0000-0000-0000-000000000000"],
        }),
      },
    ]);

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/agents"));
    await expectRendered(page);
    await page.getByRole("button", { name: "Generate with AI" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("#agent-generate-prompt").fill(`Chase unpaid invoices for ${tag} customers.`);
    await dialog.getByRole("button", { name: "Generate", exact: true }).click();
    await expect(dialog.locator("#generated-name")).toHaveValue(`Invoice chaser ${tag}`, { timeout: 20_000 });
    await expect(dialog.getByText("1 tool will be attached. You can change them after it is created.")).toBeVisible();
    await dialog.locator("#generated-name").fill(`Invoice reminder ${tag}`);
    await dialog.getByRole("button", { name: "Create agent" }).click();
    const id = await openedAgentId(page);
    const made = await admin.get<Agent>(`/admin/agents/${id}`);
    expect(made).toMatchObject({ name: `Invoice reminder ${tag}`, category: `Finance ${tag}`, published_version_id: null });
    expect(made.tools.map((t) => t.tool_definition_id)).toEqual([tool.id]);
    expect(made.draft).toMatchObject({
      instructions: "Find the unpaid invoice, then write a polite reminder.",
      settings: { goal: "Get invoices paid.", expected_output: "A reminder email." },
    });

    await admin.refused("POST", "/admin/agent-assist/generate", 422, { prompt: "short" });
    await (await apiAs("member")).refused("POST", "/admin/agent-assist/generate", 403, { prompt: "A long enough description of an agent." });
  });
});

test.describe("finding and keeping agents", () => {
  test("[AGENTS-006] filter the list by category, or by none; search the catalog", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("c").slice(-8);
    const filed = await makeAgent(admin, { category: `Sales ${tag}`, name: `Filed ${tag}` });
    const loose = await makeAgent(admin, { name: `Loose ${tag}` });
    await publish(admin, filed.id);

    expect(await admin.get<string[]>("/admin/agents/categories")).toContain(`Sales ${tag}`);
    type Catalog = { items: { id: string }[]; total: number };
    const ids = async (query: string) => (await admin.get<Catalog>(`/admin/agents/catalog?${query}`)).items.map((i) => i.id);
    expect(await ids(`q=${tag}`)).toEqual(expect.arrayContaining([filed.id, loose.id]));
    expect(await ids(`q=${tag}&category=${encodeURIComponent(`Sales ${tag}`)}`)).toEqual([filed.id]);
    expect(await ids(`q=${tag}&category=`)).toEqual([loose.id]);
    expect(await ids(`q=${tag}&status=published`)).toEqual([filed.id]);
    expect(await ids(`q=${tag}&status=draft`)).toEqual([loose.id]);

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/agents"));
    await expectRendered(page);
    await page.getByPlaceholder("Search agents…").fill(tag);
    const row = (agent: Made) => page.getByRole("link", { name: `Edit ${agent.name}`, exact: true });
    await expect(row(filed)).toBeVisible();
    await expect(row(loose)).toBeVisible();
    const filter = page.getByLabel("Filter by category");
    await filter.selectOption(`Sales ${tag}`);
    await expect(row(loose)).toHaveCount(0);
    await expect(row(filed)).toBeVisible();
    await filter.selectOption("");
    await expect(row(filed)).toHaveCount(0);
    await expect(row(loose)).toBeVisible();
    await page.getByPlaceholder("Search agents…").fill(`nothing-${tag}`);
    await expect(page.getByText("No agents match this search.", { exact: true })).toBeVisible();
  });

  test("[AGENTS-007] clone an agent; see its versions, view one, restore one live, edit one as a draft", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const made = await makeAgent(admin, { instructions: "Version one instructions for the agent." });
    await publish(admin, made.id);
    await admin.patch(`/admin/agents/${made.id}`, { instructions: "Version two instructions for the agent." });
    await publish(admin, made.id);
    const history = await admin.get<VersionSummary[]>(`/admin/agents/${made.id}/versions`);
    const live = history.find((v) => v.is_live)!;
    const older = history.find((v) => !v.is_live && v.status === "published" && v.version === live.version - 1)!;
    expect(older).toBeTruthy();
    expect((await admin.get<Version>(`/admin/agents/${made.id}/versions/${older.id}`)).instructions).toBe("Version one instructions for the agent.");

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/agents"));
    await expectRendered(page);
    await page.getByPlaceholder("Search agents…").fill(made.slug);
    await page.getByRole("button", { name: `Clone ${made.name}`, exact: true }).click();
    const copyId = await openedAgentId(page, made.id);
    const copy = await admin.get<Agent>(`/admin/agents/${copyId}`);
    expect(copy).toMatchObject({ name: `${made.name} (copy)`, slug: `${made.slug}-copy`, published_version_id: null });
    expect(copy.draft!.instructions).toBe("Version two instructions for the agent.");

    await page.goto(at("/admin/agents"));
    await expectRendered(page);
    await page.getByPlaceholder("Search agents…").fill(made.slug);
    await page.getByRole("button", { name: `Versions for ${made.name}`, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: `Versions · ${made.name}` })).toBeVisible();
    const olderRow = dialog.locator("li").filter({ has: page.getByText(`v${older.version}`, { exact: true }) });
    const liveRow = dialog.locator("li").filter({ has: page.getByText(`v${live.version}`, { exact: true }) });
    await expect(liveRow.getByRole("button", { name: "Restore live" })).toBeDisabled();
    await olderRow.getByRole("button", { name: "View" }).click();
    await expect(dialog.getByText("Version one instructions for the agent.")).toBeVisible();
    page.once("dialog", (d) => void d.dismiss());
    await olderRow.getByRole("button", { name: "Restore live" }).click();
    expect((await admin.get<Agent>(`/admin/agents/${made.id}`)).published!.instructions).toBe("Version two instructions for the agent.");
    page.once("dialog", (d) => {
      expect(d.message()).toBe(`Make v${older.version} the live published version? Current live stays available in history.`);
      void d.accept();
    });
    await olderRow.getByRole("button", { name: "Restore live" }).click();
    await expect(olderRow.getByText("live", { exact: true })).toBeVisible();
    expect((await admin.get<Agent>(`/admin/agents/${made.id}`)).published!.instructions).toBe("Version one instructions for the agent.");

    page.once("dialog", (d) => void d.accept());
    await liveRow.getByRole("button", { name: "Edit as draft" }).click();
    await openedAgentId(page);
    expect(pathOf(page)).toBe(at(`/admin/agents/${made.id}`));
    await expect(page.locator("#instructions")).toHaveValue("Version two instructions for the agent.");
    const after = await admin.get<Agent>(`/admin/agents/${made.id}`);
    expect(after.published!.instructions).toBe("Version one instructions for the agent.");
    expect(after.draft!.instructions).toBe("Version two instructions for the agent.");

    const globex = await apiAs("otherOrgAdmin");
    await globex.refused("GET", `/admin/agents/${made.id}/versions`, 404);
    await globex.refused("GET", `/admin/agents/${made.id}/versions/${older.id}`, 404);
    await globex.refused("POST", `/admin/agents/${made.id}/versions/${older.id}/restore`, 404, { as_draft: false });
    await globex.refused("POST", `/admin/agents/${made.id}/clone`, 404);
    await admin.refused("GET", `/admin/agents/${made.id}/versions/${crypto.randomUUID()}`, 404);
  });

  test("[AGENTS-007] delete an agent from the editor and the list; one a team uses stays", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const unused = await makeAgent(admin);
    const page = await pageAs("tenantAdmin");
    await page.goto(at(`/admin/agents/${unused.id}`));
    await expectRendered(page);
    page.once("dialog", (d) => void d.dismiss());
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await admin.get(`/admin/agents/${unused.id}`);
    page.once("dialog", (d) => {
      expect(d.message()).toBe(`Delete “${unused.name}”? This cannot be undone.`);
      void d.accept();
    });
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at("/admin/agents"));
    await admin.refused("GET", `/admin/agents/${unused.id}`, 404);

    const listed = await makeAgent(admin);
    await page.goto(at("/admin/agents"));
    await expectRendered(page);
    // A search that was already on its way doesn't bring the deleted agent back.
    const hold = await holdSearchUntilDeleted(page, listed.slug, listed.id);
    await page.getByPlaceholder("Search agents…").fill(listed.slug);
    await hold.searched;
    page.once("dialog", (d) => void d.accept());
    await page.getByRole("button", { name: `Delete ${listed.name}`, exact: true }).click();
    await hold.released;
    await page.waitForTimeout(300);
    await expect(page.getByRole("button", { name: `Delete ${listed.name}`, exact: true })).toHaveCount(0);
    await admin.refused("GET", `/admin/agents/${listed.id}`, 404);

    const used = await publishedAgent(admin, "In a team");
    await publishedTeam(admin, used.id);
    await admin.refused("DELETE", `/admin/agents/${used.id}`, 409);
    await page.getByPlaceholder("Search agents…").fill(used.slug);
    page.once("dialog", (d) => void d.accept());
    await page.getByRole("button", { name: `Delete ${used.name}`, exact: true }).click();
    await expect(page.getByText("Agent is used by a team — remove it from teams first")).toBeVisible();
    await admin.get(`/admin/agents/${used.id}`);
  });
});

test.describe("running agents", () => {
  test("[AGENTS-008] admins run an agent through the API; the conversation stays its owner's; there's no public agent page", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);

    const run = await runAgent(admin, agent.id, "#reply agent at work");
    expect(run.status, run.body).toBe(200);
    expect(run.events[0].run_id).toBeTruthy();
    expect(answerOf(run.events)).toBe("agent at work");
    const again = await runAgent(admin, agent.id, "#reply second turn", run.sessionId);
    expect(answerOf(again.events)).toBe("second turn");
    const session = await admin.get<{ status: string; history: unknown }>(`/api/sessions/${run.sessionId}`);
    expect(session.status).toBe("completed");
    expect(JSON.stringify(session.history)).toContain("second turn");

    // Someone else can't write into it; members run agents only from a wing dashboard.
    const builder = await apiAs("builder");
    expect((await runAgent(builder, agent.id, "hi", run.sessionId)).status).toBe(403);
    const member = await runAgent(await apiAs("member"), agent.id, "hi");
    expect(member.status).toBe(403);
    expect(member.body).toContain("wing dashboard");
    expect((await runAgent(await apiAs("otherOrgAdmin"), agent.id, "hi")).status).toBe(404);
    // A draft-only agent has nothing to run.
    const draft = await makeAgent(admin);
    const unpublished = await runAgent(admin, draft.id, "hi");
    expect(unpublished.status, unpublished.body).toBe(400);

    // Agents have no chat page or embed of their own.
    const page = await pageAs("tenantAdmin");
    for (const path of [`/t/acme/chat/${agent.slug}`, `/embed/acme/agent/${agent.slug}`]) {
      await page.goto(at(path));
      await expectAlwaysNotFound(page);
    }
  });

  test("[AGENTS-008] stop an agent's run, or reconnect to it; only its owner can", async ({ apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);

    const slow = await openRun(admin, "agent", agent.id, "#slow 20 #reply a slow agent answer");
    const seen = await slow.until((events) => events.some((e) => e.event === "RunContent" && typeof e.content === "string" && e.content !== ""));
    const runId = seen[0].run_id!;
    const control = (api: Api, action: "cancel" | "resume", id = runId) =>
      api.raw("POST", `/v1/agents/tenant-agent/runs/${id}/${action}`, { multipart: { session_id: slow.sessionId, agent_config_id: agent.id } });
    expect((await control(await apiAs("builder"), "cancel")).status()).toBe(404);
    const cancelled = await control(admin, "cancel");
    expect(cancelled.status()).toBe(200);
    expect((await slow.rest()).map((e) => e.event)).toContain("RunCancelled");

    const steady = await openRun(admin, "agent", agent.id, "#slow 3 #reply worth reconnecting for");
    const early = await steady.until((events) => events.some((e) => e.event === "RunContent" && typeof e.content === "string" && e.content !== ""));
    await steady.drop();
    const resumed = await admin.raw("POST", `/v1/agents/tenant-agent/runs/${early[0].run_id}/resume`, {
      multipart: { session_id: steady.sessionId, agent_config_id: agent.id },
    });
    expect(resumed.status()).toBe(200);
    const rest: RunEvent[] = parseEvents(await resumed.text());
    expect(rest.filter((e) => typeof e.content === "string" && /^event: /.test(e.content))).toEqual([]);
    expect(rest.find((e) => e.event === "RunCompleted" && e.run_id === early[0].run_id)?.content).toBe("worth reconnecting for");
  });

  test("[AGENTS-009] an agent calls a workspace tool and uses what it returns", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tool = await echoTool(admin);
    const made = await makeAgent(admin, { tools: [{ tool_definition_id: tool.id }] });
    await publish(admin, made.id);

    const run = await runAgent(admin, made.id, `#tool ${tool.fn} {"q":"order 42"}`);
    expect(run.status, run.body).toBe(200);
    const answer = answerOf(run.events);
    expect(answer).toContain(`Tool ${tool.fn} said:`);
    expect(answer).toContain('"q":"order 42"');

    // The test run in the builder lists the call.
    const page = await pageAs("tenantAdmin");
    await page.goto(at(`/admin/agents/${made.id}`));
    await expectRendered(page);
    await page.getByRole("button", { name: "Test", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("#agent-test-input").fill(`#tool ${tool.fn} {"q":"from the dialog"}`);
    await dialog.getByRole("button", { name: "Run test" }).click();
    await expect(dialog.getByText("Tool calls (1)")).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByText(tool.fn, { exact: true })).toBeVisible();
    await expect(dialog.getByText(/"q": "from the dialog"/)).toBeVisible();
  });

  test("[AGENTS-010] a tool that needs approval pauses the run until someone decides", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tool = await postTool(admin);
    const made = await makeAgent(admin, { tools: [{ tool_definition_id: tool.id }] });
    await publish(admin, made.id);
    const tag = unique("ok").slice(-8);

    // The builder's test run stops at the approval and says so.
    const tested = await admin.post<TestResult>(`/admin/agents/${made.id}/test`, { input: `#tool ${tool.fn} {"q":"test ${tag}"}` }, 200);
    expect(tested.status).toBe("paused");

    const run = await runAgent(admin, made.id, `#tool ${tool.fn} {"q":"approve ${tag}"}`);
    expect(run.events.map((e) => e.event)).toContain("RunPaused");
    let approval: Approval | undefined;
    await expect
      .poll(async () => {
        approval = (await admin.get<Approval[]>("/admin/approvals")).find((a) => JSON.stringify(a.redacted_arguments).includes(`approve ${tag}`));
        return Boolean(approval);
      }, { timeout: 20_000 })
      .toBe(true);
    expect(approval).toMatchObject({ tool_name: tool.fn, status: "pending", session_id: run.sessionId });
    expect((await admin.get<{ status: string }>(`/api/sessions/${run.sessionId}`)).status).toBe("paused");

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/approvals"));
    await expectRendered(page);
    const item = page.locator("li").filter({ hasText: `approve ${tag}` });
    await item.getByRole("button", { name: "Approve" }).click();
    await expect(item.getByText("approved", { exact: true })).toBeVisible({ timeout: 30_000 });
    const session = await admin.get<{ status: string; history: unknown }>(`/api/sessions/${run.sessionId}`);
    expect(session.status).toBe("completed");
    expect(JSON.stringify(session.history)).toContain(`Tool ${tool.fn} said`);
    // Approved means the call really ran.
    expect(JSON.stringify(session.history)).not.toContain("rejected by the user");
    await admin.refused("POST", `/admin/approvals/${approval!.id}/resolve`, 409, { approved: true });
  });
});
