/** Flows: building them step by step, versions, who may run them, runs, approvals inside a flow, and stopping. */
import type { Page } from "@playwright/test";

import type { Api } from "../../support/api";
import {
  answerOf,
  echoTool,
  openRun,
  parseEvents,
  publishedAgent,
  publishedTeam,
  runFlow,
  unique,
  userIds,
  wing,
  type Made,
  type RunEvent,
} from "../../support/build";
import { at, expect, expectRendered, holdSearchUntilDeleted, pathOf, test } from "../../support/fixtures";

type Step = {
  name: string;
  target_type: string;
  target_config_id: string | null;
  target_name: string;
  agents: { config_id: string; name: string }[];
  tool_function: string | null;
  tool_arguments: Record<string, unknown> | null;
  condition_expression: string | null;
};
type Version = { id: string; version: number; status: string; mode: string; steps: Step[] };
type Flow = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  published_version_id: string | null;
  public_access: boolean;
  draft: Version | null;
  published: Version | null;
};
type VersionSummary = { id: string; version: number; status: string; mode: string; step_count: number; is_live: boolean };
type Approval = {
  id: string;
  tool_name: string;
  status: string;
  redacted_arguments: Record<string, unknown>;
  session_id: string | null;
  run_id: string | null;
};

const FLOW_PATH = /\/admin\/workflows\/([0-9a-f-]{36})$/;

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The id in the flow editor's address, once the browser is there. */
async function openedFlowId(page: Page, not?: string): Promise<string> {
  await expect
    .poll(() => {
      const found = FLOW_PATH.exec(pathOf(page));
      return found && found[1] !== not ? found[1] : null;
    }, { timeout: 20_000 })
    .not.toBeNull();
  await expectRendered(page);
  return FLOW_PATH.exec(pathOf(page))![1];
}

type StepIn = Record<string, unknown>;

async function makeFlow(api: Api, steps: StepIn[], body: Record<string, unknown> = {}): Promise<Made> {
  const slug = unique("flow");
  return api.post<Made>("/admin/workflows", { slug, name: `Flow ${slug.slice(-6)}`, mode: "sequential", steps, ...body }, 201);
}

async function publish(api: Api, id: string): Promise<Flow> {
  return api.post<Flow>(`/admin/workflows/${id}/publish`, undefined, 200);
}

async function publishedFlowOf(api: Api, steps: StepIn[], body: Record<string, unknown> = {}): Promise<Made> {
  const made = await makeFlow(api, steps, body);
  await publish(api, made.id);
  return made;
}

const agentStep = (agent: Made, name = "Ask the agent"): StepIn => ({ name, target_type: "agent", target_config_id: agent.id });
const teamStep = (team: Made, name = "Ask the team"): StepIn => ({ name, target_type: "team", target_config_id: team.id });

/** Give the flow to the seeded member (only them). */
async function flowForMember(admin: Api, flow: Made): Promise<string> {
  const [memberId] = await userIds(admin, "member");
  await admin.put(`/admin/workflows/${flow.id}/assignments`, { user_ids: [memberId] });
  return memberId;
}

async function openFlowChat(page: Page, flow: Made) {
  await page.goto(at(`/t/acme/workflows/${flow.slug}`));
  await expectRendered(page);
  const box = page.getByPlaceholder(`Message ${flow.name}…`);
  await expect(box).toBeEnabled({ timeout: 20_000 });
  return box;
}

const stepNames = (events: RunEvent[], event: string) =>
  events.filter((e) => e.event === event && typeof e.step_name === "string").map((e) => e.step_name as string);

function stepOutput(events: RunEvent[], step: string): string {
  const done = events.find((e) => e.event === "StepCompleted" && e.step_name === step);
  return typeof done?.content === "string" ? done.content : JSON.stringify(done?.content ?? null);
}

test.describe("building flows", () => {
  test("[FLOWS-001] create a flow in the editor: agent, team, parallel agents and tool steps; reorder, rename, conditions; save and publish", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const first = await publishedAgent(admin, "Reader");
    const second = await publishedAgent(admin, "Checker");
    const team = await publishedTeam(admin, first.id, "Desk");
    const tool = await echoTool(admin);
    const tag = unique("f").slice(-8);
    const name = `Intake ${tag}`;

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/workflows"));
    await expectRendered(page);
    await page.getByRole("link", { name: "Create", exact: true }).click();
    const id = await openedFlowId(page);
    await expect(page.getByRole("heading", { name: "Untitled flow" })).toBeVisible();
    await expect(page.getByText("No steps yet — add an agent, a team, parallel agents or a tool below.")).toBeVisible();

    // Nothing is saved until it has a name and a step.
    const save = page.getByRole("button", { name: "Save", exact: true });
    await page.locator("#workflow-name").fill("");
    await save.click();
    await expect(page.getByText("Name is required", { exact: true })).toBeVisible();
    await page.locator("#workflow-name").fill(name);
    await save.click();
    await expect(page.getByText("Add at least one step", { exact: true })).toBeVisible();
    await page.locator("#workflow-description").fill("Reads, checks and files a request.");
    await expect(page.locator("#workflow-mode")).toHaveValue("sequential");

    const add = (label: RegExp) => page.getByRole("button", { name: label }).click();
    await add(new RegExp(`^${escaped(first.name)}\\s*agent$`, "i"));
    await add(new RegExp(`^${escaped(team.name)}\\s*team$`, "i"));
    await add(/^Parallel agents\s*several agents at once$/);
    await add(new RegExp(`^${escaped(tool.name)}\\s*tool$`));
    await add(new RegExp(`^${escaped(second.name)}\\s*agent$`, "i"));
    await expect(page.getByText("5 steps", { exact: true })).toBeVisible();

    // Each step must be complete before saving.
    await save.click();
    await expect(page.getByText("Step 3 needs at least 2 agents", { exact: true })).toBeVisible();
    await page.locator("#workflow-step-2-add-agent").selectOption(first.id);
    await page.locator("#workflow-step-2-add-agent").selectOption(second.id);
    await expect(page.getByRole("button", { name: `Remove ${first.name} from step 3` })).toBeVisible();
    await save.click();
    await expect(page.getByText("Step 4 needs a function", { exact: true })).toBeVisible();
    await expect(page.locator("#workflow-step-3-function").locator("option", { hasText: tool.fn })).toHaveCount(1, { timeout: 20_000 });
    await page.locator("#workflow-step-3-function").selectOption(tool.fn);
    const args = page.locator("#workflow-step-3-arguments");
    await args.fill("[not json");
    await expect(page.getByText("Arguments must be a JSON object.")).toBeVisible();
    await save.click();
    await expect(page.getByText("Step 4 arguments must be a JSON object", { exact: true })).toBeVisible();
    await args.fill('{"q": "{{previous}}"}');
    await expect(page.getByText("Use {{input}} for the flow's input and {{previous}} for the previous step's output.")).toBeVisible();

    // A step with no name can't be saved either.
    const firstName = page.getByLabel("Step 1 name", { exact: true });
    await firstName.fill(" ");
    await expect(page.getByText("This step needs a name.")).toBeVisible();
    await save.click();
    await expect(page.getByText("Step 1 needs a name", { exact: true })).toBeVisible();
    await firstName.fill("Read it");

    // Reorder: move the team up and back down; the first can't go up, the last can't go down.
    await expect(page.getByRole("button", { name: "Move step 1 up" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Move step 5 down" })).toBeDisabled();
    await page.getByRole("button", { name: "Move step 2 up" }).click();
    await expect(page.getByLabel("Step 1 name", { exact: true })).toHaveValue(team.name);
    await expect(page.getByLabel("Step 2 name", { exact: true })).toHaveValue("Read it");
    await page.getByRole("button", { name: "Move step 1 down" }).click();
    await expect(page.getByLabel("Step 1 name", { exact: true })).toHaveValue("Read it");
    // Take the last one off, and give the team step a condition.
    await page.locator("ol > li").nth(4).getByRole("button", { name: "Remove", exact: true }).click();
    await expect(page.getByText("4 steps", { exact: true })).toBeVisible();
    await page.locator("#workflow-step-1-condition").fill("true");
    // A parallel agent can be taken off again (and put back).
    await page.getByRole("button", { name: `Remove ${second.name} from step 3` }).click();
    await page.locator("#workflow-step-2-add-agent").selectOption(second.id);

    await save.click();
    await expect(page.getByText("Draft saved", { exact: true })).toBeVisible();
    let saved = await admin.get<Flow>(`/admin/workflows/${id}`);
    expect(saved).toMatchObject({ name, description: "Reads, checks and files a request.", published_version_id: null });
    expect(saved.draft!.mode).toBe("sequential");
    expect(saved.draft!.steps.map((s) => [s.name, s.target_type])).toEqual([
      ["Read it", "agent"],
      [team.name, "team"],
      ["Parallel agents", "agents"],
      [tool.name, "tool"],
    ]);
    expect(saved.draft!.steps[1].condition_expression).toBe("true");
    expect(saved.draft!.steps[2].agents.map((a) => a.config_id)).toEqual([first.id, second.id]);
    expect(saved.draft!.steps[3]).toMatchObject({ tool_function: tool.fn, tool_arguments: { q: "{{previous}}" } });

    // Publish: the live version is what was on screen.
    await page.locator("#workflow-mode").selectOption("parallel");
    await page.getByRole("button", { name: "Publish", exact: true }).click();
    await expect(page.getByText(/^Published v\d+$/)).toBeVisible();
    saved = await admin.get<Flow>(`/admin/workflows/${id}`);
    expect(saved.published_version_id).toBeTruthy();
    await expect(page.getByText(`Published v${saved.published!.version}`, { exact: true })).toBeVisible();
    expect(saved.published!.mode).toBe("parallel");
    expect(saved.published!.steps).toHaveLength(4);
    await expect(page.getByText("published", { exact: true })).toBeVisible();

    // The list finds it by name, and says when nothing matches.
    await page.goto(at("/admin/workflows"));
    await expectRendered(page);
    await page.getByPlaceholder("Search flows…").fill(name);
    await expect(page.getByRole("link", { name: `Edit ${name}`, exact: true })).toBeVisible();
    await page.getByPlaceholder("Search flows…").fill(`nothing-${tag}`);
    await expect(page.getByText("No flows match this search.", { exact: true })).toBeVisible();
  });

  test("[FLOWS-001] the API checks steps; builders build flows; support and members can't", async ({ apiAs }) => {
    const builder = await apiAs("builder");
    const agent = await publishedAgent(builder);
    const tool = await echoTool(builder);
    const made = await makeFlow(builder, [agentStep(agent)]);
    await builder.patch(`/admin/workflows/${made.id}`, { name: `${made.name} renamed`, description: "Built by a builder." });
    const published = await publish(builder, made.id);
    expect(published).toMatchObject({ name: `${made.name} renamed`, description: "Built by a builder." });
    // Nothing new to publish.
    await builder.refused("POST", `/admin/workflows/${made.id}/publish`, 400);
    // Only admins open a flow to the public.
    await builder.refused("PATCH", `/admin/workflows/${made.id}`, 403, { public_access: true });

    await builder.refused("POST", "/admin/workflows", 422, { slug: "Bad Slug", name: "x" });
    await builder.refused("POST", "/admin/workflows", 409, { slug: made.slug, name: "Same slug" });
    const bad = (steps: StepIn[]) => ({ slug: unique("flow"), name: "Bad steps", steps });
    await builder.refused("POST", "/admin/workflows", 422, bad([{ name: "One", target_type: "agents", agent_config_ids: [agent.id] }]));
    await builder.refused("POST", "/admin/workflows", 422, bad([{ name: "No target", target_type: "agent" }]));
    await builder.refused("POST", "/admin/workflows", 422, bad([{ name: "No function", target_type: "tool", target_config_id: tool.id }]));
    await builder.refused("POST", "/admin/workflows", 400, bad([agentStep({ ...agent, id: crypto.randomUUID() })]));
    await builder.refused("PATCH", `/admin/workflows/${made.id}`, 422, { steps: [{ name: "", target_type: "agent", target_config_id: agent.id }] });

    for (const role of ["supportL1", "member"] as const) {
      const other = await apiAs(role);
      await other.refused("GET", "/admin/workflows/catalog", 403);
      await other.refused("GET", "/admin/workflows", 403);
      await other.refused("POST", "/admin/workflows", 403, { slug: unique("flow"), name: "x" });
      await other.refused("PATCH", `/admin/workflows/${made.id}`, 403, { name: "nope" });
      await other.refused("POST", `/admin/workflows/${made.id}/publish`, 403);
      await other.refused("DELETE", `/admin/workflows/${made.id}`, 403);
    }
    // Another organization can't see it, or build on our agents.
    const globex = await apiAs("otherOrgAdmin");
    await globex.refused("GET", `/admin/workflows/${made.id}`, 404);
    await globex.refused("PATCH", `/admin/workflows/${made.id}`, 404, { name: "taken" });
    await globex.refused("DELETE", `/admin/workflows/${made.id}`, 404);
    await globex.refused("POST", "/admin/workflows", 400, { slug: unique("flow"), name: "Theirs", steps: [agentStep(agent)] });

    // The catalog filters by name and status.
    const draftOnly = await makeFlow(builder, [agentStep(agent)]);
    type Page = { items: { id: string }[]; total: number };
    const byName = await builder.get<Page>(`/admin/workflows/catalog?q=${encodeURIComponent(made.slug)}`);
    expect(byName.items.map((i) => i.id)).toEqual([made.id]);
    const drafts = await builder.get<Page>(`/admin/workflows/catalog?q=${encodeURIComponent(draftOnly.slug)}&status=draft`);
    expect(drafts.items.map((i) => i.id)).toEqual([draftOnly.id]);
    const live = await builder.get<Page>(`/admin/workflows/catalog?q=${encodeURIComponent(draftOnly.slug)}&status=published`);
    expect(live.items).toHaveLength(0);
  });

  test("[FLOWS-002] clone a flow; see its versions, view one, restore one live, edit one as a draft", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const other = await publishedAgent(admin, "Second");
    const flow = await publishedFlowOf(admin, [agentStep(agent, "Version one step")]);
    await admin.patch(`/admin/workflows/${flow.id}`, { steps: [agentStep(other, "Version two step")] });
    await publish(admin, flow.id);
    const history = await admin.get<VersionSummary[]>(`/admin/workflows/${flow.id}/versions`);
    const live = history.find((v) => v.is_live)!;
    const older = history.find((v) => !v.is_live && v.status === "published" && v.version === live.version - 1)!;
    expect(older).toBeTruthy();
    expect(live).toMatchObject({ mode: "sequential", step_count: 1 });
    const olderDetail = await admin.get<Version>(`/admin/workflows/${flow.id}/versions/${older.id}`);
    expect(olderDetail.steps.map((s) => s.name)).toEqual(["Version one step"]);

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/workflows"));
    await expectRendered(page);
    await page.getByPlaceholder("Search flows…").fill(flow.slug);

    // Clone: a draft copy, opened at once.
    await page.getByRole("button", { name: `Clone ${flow.name}`, exact: true }).click();
    const copyId = await openedFlowId(page, flow.id);
    const copy = await admin.get<Flow>(`/admin/workflows/${copyId}`);
    expect(copy).toMatchObject({ name: `${flow.name} (copy)`, slug: `${flow.slug}-copy`, published_version_id: null });
    expect(copy.draft!.steps.map((s) => s.name)).toEqual(["Version two step"]);
    await expect(page.getByLabel("Step 1 name", { exact: true })).toHaveValue("Version two step");

    // Versions: view the older one, then make it live again.
    await page.goto(at("/admin/workflows"));
    await expectRendered(page);
    await page.getByPlaceholder("Search flows…").fill(flow.slug);
    await page.getByRole("button", { name: `Versions for ${flow.name}`, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: `Versions · ${flow.name}` })).toBeVisible();
    const olderRow = dialog.locator("li").filter({ has: page.getByText(`v${older.version}`, { exact: true }) });
    const liveRow = dialog.locator("li").filter({ has: page.getByText(`v${live.version}`, { exact: true }) });
    await expect(liveRow.getByRole("button", { name: "Restore live" })).toBeDisabled();
    await olderRow.getByRole("button", { name: "View" }).click();
    await expect(dialog.getByText(/^1\. Version one step/)).toBeVisible();

    page.once("dialog", (d) => void d.dismiss());
    await olderRow.getByRole("button", { name: "Restore live" }).click();
    expect((await admin.get<Flow>(`/admin/workflows/${flow.id}`)).published!.steps[0].name).toBe("Version two step");
    page.once("dialog", (d) => {
      expect(d.message()).toBe(`Make v${older.version} the live published version? Current live stays available in history.`);
      void d.accept();
    });
    await olderRow.getByRole("button", { name: "Restore live" }).click();
    await expect(olderRow.getByText("live", { exact: true })).toBeVisible();
    expect((await admin.get<Flow>(`/admin/workflows/${flow.id}`)).published!.steps[0].name).toBe("Version one step");

    // Edit the newer one as a draft: the editor opens with its steps; live doesn't change.
    page.once("dialog", (d) => {
      expect(d.message()).toBe(
        `Clone v${live.version} into a draft for editing? Live published version will not change until you publish.`,
      );
      void d.accept();
    });
    await liveRow.getByRole("button", { name: "Edit as draft" }).click();
    await openedFlowId(page);
    expect(pathOf(page)).toBe(at(`/admin/workflows/${flow.id}`));
    await expect(page.getByLabel("Step 1 name", { exact: true })).toHaveValue("Version two step");
    const after = await admin.get<Flow>(`/admin/workflows/${flow.id}`);
    expect(after.published!.steps[0].name).toBe("Version one step");
    expect(after.draft!.steps[0].name).toBe("Version two step");

    // Restoring through the API: as a draft, or live; another organization can do neither.
    const asDraft = await admin.post<Flow>(`/admin/workflows/${flow.id}/versions/${older.id}/restore`, { as_draft: true }, 200);
    expect(asDraft.draft!.steps[0].name).toBe("Version one step");
    await admin.refused("POST", `/admin/workflows/${flow.id}/versions/${crypto.randomUUID()}/restore`, 404, { as_draft: false });
    await admin.refused("GET", `/admin/workflows/${flow.id}/versions/${crypto.randomUUID()}`, 404);
    const globex = await apiAs("otherOrgAdmin");
    await globex.refused("GET", `/admin/workflows/${flow.id}/versions`, 404);
    await globex.refused("GET", `/admin/workflows/${flow.id}/versions/${older.id}`, 404);
    await globex.refused("POST", `/admin/workflows/${flow.id}/versions/${older.id}/restore`, 404, { as_draft: false });
    await globex.refused("POST", `/admin/workflows/${flow.id}/clone`, 404);
    const member = await apiAs("member");
    await member.refused("GET", `/admin/workflows/${flow.id}/versions`, 403);
    await member.refused("POST", `/admin/workflows/${flow.id}/clone`, 403);
  });

  test("[FLOWS-002] delete a flow from the editor and the list; one that has run can't be deleted", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const unused = await makeFlow(admin, [agentStep(agent)]);

    const page = await pageAs("tenantAdmin");
    await page.goto(at(`/admin/workflows/${unused.id}`));
    await expectRendered(page);
    page.once("dialog", (d) => void d.dismiss());
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await admin.get(`/admin/workflows/${unused.id}`);
    page.once("dialog", (d) => {
      expect(d.message()).toBe(`Delete “${unused.name}”? This cannot be undone.`);
      void d.accept();
    });
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at("/admin/workflows"));
    await admin.refused("GET", `/admin/workflows/${unused.id}`, 404);
    await admin.refused("DELETE", `/admin/workflows/${unused.id}`, 404);

    // From the list, the same.
    const listed = await makeFlow(admin, [agentStep(agent)]);
    await page.goto(at("/admin/workflows"));
    await expectRendered(page);
    // A search that was already on its way doesn't bring the deleted flow back.
    const hold = await holdSearchUntilDeleted(page, listed.slug, listed.id);
    await page.getByPlaceholder("Search flows…").fill(listed.slug);
    await hold.searched;
    page.once("dialog", (d) => {
      expect(d.message()).toBe(`Delete “${listed.name}”? This cannot be undone.`);
      void d.accept();
    });
    await page.getByRole("button", { name: `Delete ${listed.name}`, exact: true }).click();
    await hold.released;
    await page.waitForTimeout(300);
    await expect(page.getByRole("button", { name: `Delete ${listed.name}`, exact: true })).toHaveCount(0);
    await admin.refused("GET", `/admin/workflows/${listed.id}`, 404);

    // A flow with a conversation stays, and the list says why.
    const used = await publishedFlowOf(admin, [agentStep(agent)]);
    expect((await runFlow(admin, used.id, "#reply keep me")).status).toBe(200);
    await admin.refused("DELETE", `/admin/workflows/${used.id}`, 409);
    await page.getByPlaceholder("Search flows…").fill(used.slug);
    page.once("dialog", (d) => void d.accept());
    await page.getByRole("button", { name: `Delete ${used.name}`, exact: true }).click();
    await expect(page.getByText("Workflow is referenced by sessions or schedules and cannot be deleted")).toBeVisible();
    await expect(page.getByRole("button", { name: `Delete ${used.name}`, exact: true })).toBeVisible();
    await admin.get(`/admin/workflows/${used.id}`);
  });
});

test.describe("who may run a flow", () => {
  test("[FLOWS-003] give a flow to workspace people only; they run it and open its chat, others can't", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const flow = await publishedFlowOf(admin, [agentStep(agent)]);
    const draft = await makeFlow(admin, [agentStep(agent)]);
    const member = await apiAs("member");
    const member2 = await apiAs("member2");

    // Nobody has it yet.
    expect(await admin.get(`/admin/workflows/${flow.id}/assignments`)).toEqual({ workflow_id: flow.id, user_ids: [] });
    const refused = await runFlow(member, flow.id, "hi");
    expect(refused.status).toBe(403);
    expect(refused.body).toContain("Workflow is not assigned to this user");
    await member.refused("GET", `/api/workflows/${flow.slug}/surface`, 404);

    const memberId = await flowForMember(admin, flow);
    expect(await admin.get(`/admin/workflows/${flow.id}/assignments`)).toEqual({ workflow_id: flow.id, user_ids: [memberId] });
    const available = await member.get<unknown>("/api/workflows/available");
    expect(JSON.stringify(available)).toContain(flow.slug);
    expect(JSON.stringify(available)).not.toContain(draft.slug);
    const surface = await member.get<{ workflow: { id: string; slug: string; name: string } }>(`/api/workflows/${flow.slug}/surface`);
    expect(surface.workflow).toMatchObject({ id: flow.id, slug: flow.slug, name: flow.name });
    expect(answerOf((await runFlow(member, flow.id, "#reply given and running")).events)).toBe("given and running");

    // Someone else still can't, and a draft flow has no chat page for anyone.
    expect((await runFlow(member2, flow.id, "hi")).status).toBe(403);
    await member2.refused("GET", `/api/workflows/${flow.slug}/surface`, 404);
    await admin.refused("GET", `/api/workflows/${draft.slug}/surface`, 404);

    // The chat page says the same.
    const page = await pageAs("member");
    const box = await openFlowChat(page, flow);
    await box.fill("#reply from the flow page");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("from the flow page", { exact: true })).toBeVisible({ timeout: 30_000 });
    const page2 = await pageAs("member2");
    await page2.goto(at(`/t/acme/workflows/${flow.slug}`));
    await expect(page2.getByText("This page does not exist.")).toBeVisible({ timeout: 20_000 });

    // Only this workspace's people, and only admins may give it.
    const globex = await apiAs("otherOrgAdmin");
    const [globexAdmin] = await userIds(globex, "otherOrgAdmin");
    await admin.refused("PUT", `/admin/workflows/${flow.id}/assignments`, 422, { user_ids: [globexAdmin] });
    await admin.refused("PUT", `/admin/workflows/${flow.id}/assignments`, 422, { user_ids: [`nobody-${unique("u")}`] });
    await admin.refused("PUT", `/admin/workflows/${crypto.randomUUID()}/assignments`, 404, { user_ids: [] });
    const builder = await apiAs("builder");
    await builder.refused("GET", `/admin/workflows/${flow.id}/assignments`, 403);
    await builder.refused("PUT", `/admin/workflows/${flow.id}/assignments`, 403, { user_ids: [] });
    await member.refused("PUT", `/admin/workflows/${flow.id}/assignments`, 403, { user_ids: [memberId] });
    await globex.refused("GET", `/admin/workflows/${flow.id}/assignments`, 404);
    await globex.refused("PUT", `/admin/workflows/${flow.id}/assignments`, 404, { user_ids: [] });
    expect((await runFlow(globex, flow.id, "hi")).status).toBe(404);

    // Taking it away takes effect at once.
    await admin.put(`/admin/workflows/${flow.id}/assignments`, { user_ids: [] });
    expect((await runFlow(member, flow.id, "hi")).status).toBe(403);
    await member.refused("GET", `/api/workflows/${flow.slug}/surface`, 404);
  });
});

test.describe("running flows", () => {
  test("[FLOWS-004] each step gets the one before's output: agent, team, tool, parallel agents", async ({ apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const first = await publishedAgent(admin, "First");
    const second = await publishedAgent(admin, "Second");
    const team = await publishedTeam(admin, first.id, "Desk");
    const tool = await echoTool(admin);
    const flow = await publishedFlowOf(admin, [
      agentStep(first, "Ask"),
      teamStep(team, "Desk step"),
      { name: "Echo it", target_type: "tool", target_config_id: tool.id, tool_function: tool.fn, tool_arguments: { q: "{{previous}}" } },
      { name: "Both", target_type: "agents", agent_config_ids: [first.id, second.id] },
    ]);
    await flowForMember(admin, flow);
    const member = await apiAs("member");

    const run = await runFlow(member, flow.id, "#reply first answer");
    expect(run.status, run.body).toBe(200);
    const flowRun = run.events[0].run_id;
    expect(flowRun).toBeTruthy();
    expect(stepNames(run.events, "StepStarted")).toEqual(["Ask", "Desk step", "Echo it", "Both · 1", "Both · 2"]);
    expect(stepOutput(run.events, "Ask")).toBe("first answer");
    expect(stepOutput(run.events, "Desk step")).toBe("E2E model reply: first answer");
    const echoed = JSON.parse(stepOutput(run.events, "Echo it")) as { status: number; body: string };
    expect(echoed.status).toBe(200);
    expect(JSON.parse(echoed.body)).toMatchObject({ path: "/api/echo", query: { q: "E2E model reply: first answer" } });
    for (const branch of ["Both · 1", "Both · 2"]) {
      expect(stepOutput(run.events, branch)).toMatch(/^E2E model reply: \{"status": 200/);
    }
    const finished = run.events.filter((e) => e.event === "RunCompleted" && e.run_id === flowRun);
    expect(finished).toHaveLength(1);
    expect(String(finished[0].content)).toContain("first answer");

    // The same conversation carries on; it stays its owner's.
    const again = await runFlow(member, flow.id, "#reply second turn", run.sessionId);
    expect(stepOutput(again.events, "Ask")).toBe("second turn");
    const session = await member.get<{ status: string; history: unknown }>(`/api/sessions/${run.sessionId}`);
    expect(JSON.stringify(session.history)).toContain("second turn");
    const theirs = await runFlow(await apiAs("member2"), flow.id, "hi", run.sessionId);
    expect(theirs.status).toBe(403);
    // A conversation is pinned to its flow.
    const elsewhere = await publishedFlowOf(admin, [agentStep(first)]);
    const mine = await runFlow(admin, flow.id, "#reply mine");
    expect((await runFlow(admin, elsewhere.id, "hi", mine.sessionId)).status).toBe(400);
  });

  test("[FLOWS-004] run a flow, or one of its team steps, from the workspace chat", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const team = await publishedTeam(admin, agent.id, "Desk");
    const flow = await publishedFlowOf(admin, [agentStep(agent, "Ask"), teamStep(team, "Desk step")]);
    const memberId = await flowForMember(admin, flow);

    // Given only the flow, the team inside it isn't theirs to chat with alone.
    const page = await pageAs("member");
    let box = await openFlowChat(page, flow);
    await expect(page.getByRole("button", { name: "Full flow", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Desk step", exact: true })).toHaveCount(0);
    // Given the team too, it is.
    await wing(admin, { members: [{ target_type: "team", config_id: team.id }], users: [memberId] });
    box = await openFlowChat(page, flow);
    await expect(page.getByRole("heading", { name: flow.name })).toBeVisible();
    await box.fill("#reply chained words");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    // Each step's answer shows as it streams in.
    await expect(page.getByText(/chained words\s*E2E model reply: chained words/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();

    // Talk to the team step on its own, then back to the whole flow.
    await page.getByRole("button", { name: "Desk step", exact: true }).click();
    await expect(page.getByPlaceholder(`Message ${team.name}…`)).toBeVisible();
    await expect(page.getByRole("heading", { name: team.name })).toBeVisible();
    await page.getByPlaceholder(`Message ${team.name}…`).fill("#reply just the desk");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("just the desk", { exact: true })).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "Full flow", exact: true }).click();
    await expect(page.getByPlaceholder(`Message ${flow.name}…`)).toBeVisible();
  });
});

test.describe("approvals inside a flow", () => {
  async function approvalFlow(admin: Api) {
    const agent = await publishedAgent(admin);
    const team = await admin.post<Made>(
      "/admin/teams",
      { slug: unique("team"), name: `Planner ${unique("p").slice(-6)}`, member_config_ids: [agent.id], settings: { planning: true, requires_approval: true } },
      201,
    );
    await admin.post(`/admin/teams/${team.id}/publish`, undefined, 200);
    const flow = await publishedFlowOf(admin, [teamStep(team, "Plan it"), agentStep(agent, "Then answer")]);
    await flowForMember(admin, flow);
    return flow;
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

  test("[FLOWS-005] a step that needs approval pauses the flow; approving runs the rest", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const flow = await approvalFlow(admin);
    const tag = unique("plan").slice(-8);

    const page = await pageAs("member");
    const box = await openFlowChat(page, flow);
    await box.fill(`#tool submit_plan {"plan":"1. approve ${tag}"}`);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("This run is paused until a tenant admin approves a tool action.")).toBeVisible({ timeout: 30_000 });
    await box.fill("anything else?");
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();

    const approval = await pendingFor(admin, tag);
    expect(approval).toMatchObject({ tool_name: "submit_plan", status: "pending" });
    const member = await apiAs("member");
    await member.refused("POST", `/admin/approvals/${approval.id}/resolve`, 403, { approved: true });

    const adminPage = await pageAs("tenantAdmin");
    await adminPage.goto(at("/admin/approvals"));
    await expectRendered(adminPage);
    const item = adminPage.locator("li").filter({ hasText: `approve ${tag}` });
    await expect(item).toBeVisible({ timeout: 20_000 });
    await item.getByRole("button", { name: "Approve" }).click();
    await expect(item.getByText("approved", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(item.getByText("Provider continuation failed")).toHaveCount(0);

    // The flow went on to its next step with the approved step's output.
    const session = await member.get<{ status: string; history: unknown }>(`/api/sessions/${approval.session_id}`);
    expect(session.status).toBe("completed");
    expect(JSON.stringify(session.history)).toContain("Tool submit_plan said");
    expect(JSON.stringify(session.history)).toContain("E2E model reply: Tool submit_plan said");
    await admin.refused("POST", `/admin/approvals/${approval.id}/resolve`, 409, { approved: false, reason: "too late" });
  });

  test("[FLOWS-005] rejecting a step needs a reason; the step is told why, and the flow goes on with that", async ({ apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const flow = await approvalFlow(admin);
    const member = await apiAs("member");
    const tag = unique("plan").slice(-8);

    const run = await runFlow(member, flow.id, `#tool submit_plan {"plan":"1. reject ${tag}"}`);
    expect(run.status, run.body).toBe(200);
    expect(run.events.map((e) => e.event)).toContain("RunPaused");
    expect(stepNames(run.events, "StepStarted")).toEqual(["Plan it"]);

    const approval = await pendingFor(admin, tag);
    await admin.refused("POST", `/admin/approvals/${approval.id}/resolve`, 422, { approved: false, reason: " " });
    const decided = await admin.post<{ status: string; continuation_error?: string | null }>(
      `/admin/approvals/${approval.id}/resolve`,
      { approved: false, reason: `Not now ${tag}` },
      200,
    );
    expect(decided.status).toBe("rejected");
    expect(decided.continuation_error ?? null).toBeNull();
    // The plan wasn't carried out: the step heard the reason instead, and handed that on.
    const session = await member.get<{ status: string; history: unknown }>(`/api/sessions/${approval.session_id}`);
    expect(session.status).toBe("completed");
    expect(JSON.stringify(session.history)).toContain(`E2E model reply: Tool submit_plan said: Not now ${tag}`);
    await admin.refused("POST", `/admin/approvals/${approval.id}/resolve`, 409, { approved: true });
  });
});

test.describe("stopping and reconnecting", () => {
  test("[FLOWS-006] Stop in the chat stops the flow on the server", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const flow = await publishedFlowOf(admin, [agentStep(agent, "Slow step"), agentStep(agent, "Next step")]);
    await flowForMember(admin, flow);

    const page = await pageAs("member");
    const box = await openFlowChat(page, flow);
    await box.fill("#slow 20 #reply this flow answer takes a long while");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const stop = page.getByRole("button", { name: "Stop", exact: true });
    await expect(stop).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("streaming", { exact: true })).toBeVisible();
    // Wait until the step's answer is arriving, so the chat has seen the step's run as well as the flow's.
    await expect(page.getByText(/^this flow\b/)).toBeVisible({ timeout: 20_000 });
    const cancels: number[] = [];
    page.on("response", (r) => {
      if (/\/v1\/workflows\/tenant-workflow\/runs\/[^/]+\/cancel$/.test(new URL(r.url()).pathname)) cancels.push(r.status());
    });
    await stop.click();
    // The server found the flow's run and stopped it (it used to be sent a step's run, and answer 404).
    await expect.poll(() => cancels, { timeout: 20_000 }).toEqual([200]);
    await expect(page.getByText("cancelled", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
  });

  test("[FLOWS-006] stop a flow through the API; only its owner can, and later steps never start", async ({ apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const flow = await publishedFlowOf(admin, [agentStep(agent, "Slow step"), agentStep(agent, "Next step")]);
    await flowForMember(admin, flow);
    const member = await apiAs("member");

    const run = await openRun(member, "workflow", flow.id, "#slow 20 #reply a slow flow answer");
    const started = await run.until((events) => events.some((e) => e.event === "RunContent" && e.step_name === "Slow step"));
    const flowRun = started[0].run_id!;
    const stepRun = started.find((e) => e.step_name === "Slow step" && e.run_id !== flowRun)!.run_id!;
    expect(stepRun).toBeTruthy();

    const cancelAs = (api: Api, runId: string) =>
      api.raw("POST", `/v1/workflows/tenant-workflow/runs/${runId}/cancel`, {
        multipart: { session_id: run.sessionId, workflow_config_id: flow.id },
      });
    expect((await cancelAs(await apiAs("member2"), flowRun)).status()).toBe(404);
    // A step's own run isn't the flow's: stopping goes by the flow's run.
    expect((await cancelAs(member, stepRun)).status()).toBe(404);
    const cancelled = await cancelAs(member, flowRun);
    expect(cancelled.status()).toBe(200);
    expect(await cancelled.json()).toMatchObject({ ok: true, run_id: flowRun, status: "cancelled" });

    const events = await run.rest();
    expect(events.map((e) => e.event)).toContain("RunCancelled");
    expect(stepNames(events, "StepStarted")).not.toContain("Next step");
    // Stopping it again finds nothing running.
    expect((await cancelAs(member, flowRun)).status()).toBe(404);
  });

  test("[FLOWS-006] reconnect to a flow that is still running and read it to the end", async ({ apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const flow = await publishedFlowOf(admin, [agentStep(agent, "Slow step"), agentStep(agent, "Next step")]);
    await flowForMember(admin, flow);
    const member = await apiAs("member");

    const run = await openRun(member, "workflow", flow.id, "#slow 3 #reply worth the wait");
    const seen = await run.until((events) => events.some((e) => e.event === "RunContent" && e.step_name === "Slow step"));
    const flowRun = seen[0].run_id!;
    await run.drop();

    const resumeAs = (api: Api) =>
      api.raw("POST", `/v1/workflows/tenant-workflow/runs/${flowRun}/resume`, {
        multipart: { session_id: run.sessionId, workflow_config_id: flow.id },
      });
    const theirs = await resumeAs(await apiAs("member2"));
    expect(theirs.status()).toBeGreaterThanOrEqual(400);
    expect(theirs.status()).toBeLessThan(500);
    // Catch up on what was missed, then follow it live to the end.
    const resumed = await resumeAs(member);
    expect(resumed.status()).toBe(200);
    const rest = parseEvents(await resumed.text());
    expect(rest[0].event).toBe("catch_up");
    // Live events arrive as events, not as raw text inside one.
    expect(rest.filter((e) => typeof e.content === "string" && /^event: /.test(e.content))).toEqual([]);
    expect(stepNames(rest, "StepStarted")).toEqual(["Slow step", "Next step"]);
    const done = rest.find((e) => e.event === "RunCompleted" && e.run_id === flowRun);
    expect(String(done?.content)).toBe("E2E model reply: worth the wait");
    await expect
      .poll(async () => (await member.get<{ status: string }>(`/api/sessions/${run.sessionId}`)).status, { timeout: 10_000 })
      .toBe("completed");
    // Once it's over, reconnecting replays it whole.
    const replay = parseEvents(await (await resumeAs(member)).text());
    expect(replay[0]).toMatchObject({ event: "replay", status: "COMPLETED" });
    expect(stepNames(replay, "StepStarted")).toEqual(["Slow step", "Next step"]);
  });
});
