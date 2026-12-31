/** Teams: building them, templates, the AI helpers, versions, access, runs, approvals and cancelling. */
import type { Page } from "@playwright/test";

import type { Api } from "../../support/api";
import {
  answerOf,
  parseEvents,
  publishedAgent,
  publishedTeam,
  runTeam,
  unique,
  userIds,
  wing,
  type Made,
  type RunEvent,
} from "../../support/build";
import { API_URL } from "../../support/env";
import { at, expect, expectRendered, holdSearchUntilDeleted, pathOf, test } from "../../support/fixtures";

type Member = { agent_config_id: string; position: number; name: string };
type Version = {
  id: string;
  version: number;
  status: string;
  instructions: string;
  mode: string;
  model_id: string;
  members: Member[];
  settings: Record<string, unknown>;
};
type Team = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  published_version_id: string | null;
  draft: Version | null;
  published: Version | null;
};
type VersionSummary = { id: string; version: number; status: string; is_live: boolean };
type Template = { id: string; name: string };
type Approval = {
  id: string;
  tool_name: string;
  status: string;
  redacted_arguments: Record<string, unknown>;
  session_id: string | null;
  run_id: string | null;
  continuation_error: string | null;
};

const TEAM_PATH = /\/admin\/teams\/([0-9a-f-]{36})$/;

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The id in the team editor's address, once the browser is there. */
async function openedTeamId(page: Page, not?: string): Promise<string> {
  await expect
    .poll(() => {
      const found = TEAM_PATH.exec(pathOf(page));
      return found && found[1] !== not ? found[1] : null;
    }, { timeout: 20_000 })
    .not.toBeNull();
  await expectRendered(page);
  return TEAM_PATH.exec(pathOf(page))![1];
}

async function draftTeam(api: Api, body: Record<string, unknown> = {}): Promise<Made> {
  const slug = unique("team");
  return api.post<Made>("/admin/teams", { slug, name: `Team ${slug.slice(-6)}`, ...body }, 201);
}

async function publish(api: Api, id: string): Promise<Team> {
  return api.post<Team>(`/admin/teams/${id}/publish`, undefined, 200);
}

/** A team the member holds through an active wing. */
async function teamForMember(admin: Api, team: Made): Promise<void> {
  const [memberId] = await userIds(admin, "member");
  await wing(admin, { status: "active", members: [{ target_type: "team", config_id: team.id }], users: [memberId] });
}

async function openTeamChat(page: Page, team: Made) {
  await page.goto(at(`/t/acme/teams/${team.slug}`));
  await expectRendered(page);
  const box = page.getByPlaceholder(`Message ${team.name}…`);
  await expect(box).toBeEnabled({ timeout: 20_000 });
  return box;
}

test.describe("building teams", () => {
  test("[TEAMS-001] create a team, set its members, instructions, model and settings, and publish it", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const first = await publishedAgent(admin, "Researcher");
    const second = await publishedAgent(admin, "Writer");
    const tag = unique("t").slice(-8);
    const name = `Desk ${tag}`;
    // A model of this workspace's own (the platform's models need a credential here).
    const llm = await admin.post<{ model_id: string; nickname: string }>(
      "/admin/llms",
      { nickname: `Team model ${tag}`, provider: "openai", model_name: "gpt-4.1", api_key: "sk-e2e-standin" },
      201,
    );

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/teams"));
    await expectRendered(page);
    await page.getByRole("link", { name: "Create", exact: true }).click();
    const id = await openedTeamId(page);
    await expect(page.getByRole("heading", { name: "Untitled team" })).toBeVisible();

    await page.locator("#team-name").fill(name);
    await page.locator("#team-slug").fill(`desk-${tag}`);
    await page.locator("#team-description").fill("Answers research questions.");
    await page.locator("#team-mode").selectOption("route");
    await page.locator("#team-model").click();
    await page.locator("#team-model").fill(llm.nickname);
    await page.getByRole("option", { name: new RegExp(`^${escaped(llm.nickname)} ·`) }).click();
    await page.locator("#team-instructions").fill("Send each question to the right specialist.");
    await page.locator("#team-expected-output").fill("A short answer with sources.");
    await page.locator("#team-success-criteria").fill("The question is answered.");
    // Approval is only offered once planning is on.
    await expect(page.getByRole("switch", { name: /^Plan needs approval\b/ })).toBeDisabled();
    await page.getByRole("switch", { name: /^Planning\b/ }).click();
    await page.getByRole("switch", { name: /^Plan needs approval\b/ }).click();
    await page.getByRole("switch", { name: /^Hidden\b/ }).click();
    for (const agent of [first, second]) {
      await page.getByRole("button", { name: new RegExp(`^${escaped(agent.name)}\\s*\\+ Add$`) }).click();
    }
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Draft saved", { exact: true })).toBeVisible();

    let saved = await admin.get<Team>(`/admin/teams/${id}`);
    expect(saved).toMatchObject({ name, slug: `desk-${tag}`, description: "Answers research questions.", published_version_id: null });
    expect(saved.draft).toMatchObject({
      mode: "route",
      model_id: llm.model_id,
      instructions: "Send each question to the right specialist.",
      settings: {
        expected_output: "A short answer with sources.",
        success_criteria: "The question is answered.",
        planning: true,
        requires_approval: true,
        hidden: true,
      },
    });
    expect(saved.draft!.members.map((m) => m.agent_config_id)).toEqual([first.id, second.id]);

    // Take one member off, then publish: the live version is what was on screen.
    const rows = page.locator("li").filter({ hasText: second.name });
    await rows.getByRole("button", { name: "Remove" }).click();
    await page.getByRole("button", { name: "Publish", exact: true }).click();
    await expect(page.getByText(/^Published v\d+$/)).toBeVisible();
    saved = await admin.get<Team>(`/admin/teams/${id}`);
    expect(saved.published_version_id).toBeTruthy();
    await expect(page.getByText(`Published v${saved.published!.version}`, { exact: true })).toBeVisible();
    expect(saved.published!.members.map((m) => m.agent_config_id)).toEqual([first.id]);
    expect(saved.published!.instructions).toBe("Send each question to the right specialist.");

    // A bad slug isn't saved.
    await page.locator("#team-slug").fill("Not A Slug");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Slug must be lowercase letters, numbers, and hyphens")).toBeVisible();
    expect((await admin.get<Team>(`/admin/teams/${id}`)).slug).toBe(`desk-${tag}`);
  });

  test("[TEAMS-001] builders build teams; support and members can't, and can't see the admin list", async ({ apiAs }) => {
    const builder = await apiAs("builder");
    const agent = await publishedAgent(builder);
    const made = await draftTeam(builder, { member_config_ids: [agent.id] });
    await builder.patch(`/admin/teams/${made.id}`, { instructions: "Built by a builder." });
    await publish(builder, made.id);
    await builder.refused("POST", "/admin/teams", 400, { slug: "Bad Slug", name: "x" });
    await builder.refused("POST", "/admin/teams", 409, { slug: made.slug, name: "Same slug" });
    await builder.refused("PATCH", `/admin/teams/${made.id}`, 422, { slug: "Bad Slug" });
    for (const role of ["supportL1", "member"] as const) {
      const other = await apiAs(role);
      await other.refused("GET", "/admin/teams/catalog", 403);
      await other.refused("POST", "/admin/teams", 403, { slug: unique("team"), name: "x" });
      await other.refused("PATCH", `/admin/teams/${made.id}`, 403, { name: "nope" });
      await other.refused("POST", `/admin/teams/${made.id}/publish`, 403);
    }
    // Another organization can't see it at all.
    const globex = await apiAs("otherOrgAdmin");
    await globex.refused("GET", `/admin/teams/${made.id}`, 404);
    await globex.refused("PATCH", `/admin/teams/${made.id}`, 404, { name: "taken" });
  });

  test("[TEAMS-002] a lite team answers directly, without member agents", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const made = await draftTeam(admin, { mode: "lite", instructions: "Answer directly." });
    const team = await publish(admin, made.id);
    expect(team.published).toMatchObject({ mode: "lite", members: [] });

    const run = await runTeam(admin, made.id, "#reply lite team says hello");
    expect(run.status, run.body).toBe(200);
    expect(answerOf(run.events)).toBe("lite team says hello");
    expect(run.events.find((e) => e.run_id)).toBeTruthy();

    // The editor says members don't apply, and a lite team keeps none.
    const page = await pageAs("tenantAdmin");
    await page.goto(at(`/admin/teams/${made.id}`));
    await expectRendered(page);
    await expect(page.getByText("Lite teams don't use member agents.")).toBeVisible();
    await expect(page.getByText("Model", { exact: true }).first()).toBeVisible();
  });

  test("[TEAMS-003] save a team as a template, start a team from it, and delete the template", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const source = await publishedTeam(admin, agent.id, "Template Source");
    const tag = unique("tpl").slice(-8);

    const page = await pageAs("tenantAdmin");
    // From the editor: the name asked for is the template's name.
    await page.goto(at(`/admin/teams/${source.id}`));
    await expectRendered(page);
    page.once("dialog", (d) => void d.accept(`Editor template ${tag}`));
    await page.getByRole("button", { name: "Save as template" }).click();
    await expect(page.getByText(`Saved as template “Editor template ${tag}”`)).toBeVisible();

    // From the list: the same, from the row.
    await page.goto(at("/admin/teams"));
    await expectRendered(page);
    await page.getByPlaceholder("Search teams…").fill(source.name);
    page.once("dialog", (d) => void d.accept(`List template ${tag}`));
    await page.getByRole("button", { name: `Save ${source.name} as a template` }).click();
    await expect(page.getByText(`Saved “List template ${tag}” as a template.`)).toBeVisible();
    // Cancelling the name saves nothing.
    page.once("dialog", (d) => void d.dismiss());
    await page.getByRole("button", { name: `Save ${source.name} as a template` }).click();
    const templates = await admin.get<Template[]>("/admin/team-templates");
    expect(templates.filter((t) => t.name.endsWith(tag)).map((t) => t.name).sort()).toEqual([
      `Editor template ${tag}`,
      `List template ${tag}`,
    ]);

    // Use one: a new draft team with the template's members.
    await page.getByRole("button", { name: "Templates", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Start from a template")).toBeVisible();
    const row = dialog.locator("li").filter({ hasText: `Editor template ${tag}` });
    await row.getByRole("button", { name: "Use", exact: true }).click();
    await row.getByLabel("New team name").fill(`From template ${tag}`);
    await row.getByLabel("New team slug").fill(`from-template-${tag}`);
    await row.getByRole("button", { name: "Create team" }).click();
    const madeId = await openedTeamId(page);
    const made = await admin.get<Team>(`/admin/teams/${madeId}`);
    expect(made).toMatchObject({ name: `From template ${tag}`, slug: `from-template-${tag}`, published_version_id: null });
    expect(made.draft!.members.map((m) => m.agent_config_id)).toEqual([agent.id]);

    // Delete one, after confirming; the team made from it stays.
    await page.goto(at("/admin/teams"));
    await expectRendered(page);
    await page.getByRole("button", { name: "Templates", exact: true }).click();
    page.once("dialog", (d) => {
      expect(d.message()).toBe(`Delete the template “Editor template ${tag}”? Teams made from it stay.`);
      void d.accept();
    });
    await page.getByRole("button", { name: `Delete Editor template ${tag}` }).click();
    await expect(page.getByRole("button", { name: `Delete Editor template ${tag}` })).toHaveCount(0);
    const left = await admin.get<Template[]>("/admin/team-templates");
    expect(left.map((t) => t.name)).not.toContain(`Editor template ${tag}`);
    expect(left.map((t) => t.name)).toContain(`List template ${tag}`);
    await admin.get(`/admin/teams/${madeId}`);

    // Members can't use or see templates; other organizations can't use ours.
    const member = await apiAs("member");
    await member.refused("GET", "/admin/team-templates", 403);
    const listTemplate = left.find((t) => t.name === `List template ${tag}`)!;
    const globex = await apiAs("otherOrgAdmin");
    await globex.refused("POST", `/admin/team-templates/${listTemplate.id}/use`, 404, { slug: unique("team"), name: "taken" });
    await admin.delete(`/admin/team-templates/${listTemplate.id}`, 204);
  });

  test("[TEAMS-004] the AI generator drafts a team, and rephrase rewrites a field (scripted model)", async ({ pageAs, apiAs, standins }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin, "Billing Agent");
    const tag = unique("gen").slice(-8);
    await standins.queueModel([
      {
        when: tag,
        text: JSON.stringify({
          name: `Billing desk ${tag}`,
          description: "Answers billing questions.",
          mode: "coordinate",
          instructions: "Look up the invoice, then answer.",
          expected_output: "The invoice status.",
          success_criteria: "The customer knows what they owe.",
          member_agent_ids: [agent.id, "00000000-0000-0000-0000-000000000000"],
          tool_ids: [],
          suggestive_actions: [{ label: "Check an invoice", prompt: "Where is my invoice?" }],
        }),
      },
    ]);

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/teams"));
    await expectRendered(page);
    await page.getByRole("button", { name: "AI generator" }).click();
    await page.locator("#generate-prompt").fill(`Answer billing questions for ${tag} customers.`);
    await page.getByRole("button", { name: "Generate", exact: true }).click();
    await expect(page.locator("#generated-name")).toHaveValue(`Billing desk ${tag}`, { timeout: 20_000 });
    // Ids the workspace doesn't have are dropped before anything is shown.
    await expect(page.getByText("1 agents")).toBeVisible();
    await page.locator("#generated-name").fill(`Billing team ${tag}`);
    await page.getByRole("button", { name: "Create team" }).click();
    const id = await openedTeamId(page);
    const made = await admin.get<Team>(`/admin/teams/${id}`);
    expect(made).toMatchObject({ name: `Billing team ${tag}`, published_version_id: null });
    expect(made.draft).toMatchObject({
      instructions: "Look up the invoice, then answer.",
      settings: { expected_output: "The invoice status.", success_criteria: "The customer knows what they owe." },
    });
    expect(made.draft!.members.map((m) => m.agent_config_id)).toEqual([agent.id]);

    // Rephrase the instructions; Undo puts the old text back.
    await standins.queueModel([{ when: `rephrase ${tag}`, text: JSON.stringify({ text: `Clearer instructions ${tag}.` }) }]);
    const instructions = page.locator("#team-instructions");
    await instructions.fill(`Please rephrase ${tag} these words`);
    const field = page.locator("div").filter({ has: page.locator("#team-instructions") }).last();
    await field.getByRole("button", { name: "Rephrase with AI" }).click();
    await expect(instructions).toHaveValue(`Clearer instructions ${tag}.`, { timeout: 20_000 });
    await field.getByRole("button", { name: "Undo" }).click();
    await expect(instructions).toHaveValue(`Please rephrase ${tag} these words`);

    // Too short a description is refused, and members can't use the helpers.
    await admin.refused("POST", "/admin/team-assist/generate", 422, { prompt: "short" });
    const member = await apiAs("member");
    await member.refused("POST", "/admin/team-assist/generate", 403, { prompt: "Answer billing questions please." });
    await member.refused("POST", "/admin/team-assist/rephrase", 403, { text: "x", kind: "instructions", subject: "team" });
  });

  test("[TEAMS-005] convert a team into a new agent; the team stays", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const team = await publishedTeam(admin, agent.id, "Convertible");
    await admin.patch(`/admin/teams/${team.id}`, {
      instructions: "Handle refunds.",
      settings: { expected_output: "A refund decision.", success_criteria: "The refund is right." },
    });

    const page = await pageAs("tenantAdmin");
    await page.goto(at(`/admin/teams/${team.id}`));
    await expectRendered(page);
    page.once("dialog", (d) => void d.dismiss());
    await page.getByRole("button", { name: "Convert to agent" }).click();
    expect(pathOf(page)).toBe(at(`/admin/teams/${team.id}`));

    page.once("dialog", (d) => {
      expect(d.message()).toBe("Create a new agent with this team's instructions, model and tools? The team stays as it is.");
      void d.accept();
    });
    await page.getByRole("button", { name: "Convert to agent" }).click();
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toMatch(new RegExp(`^${at("/admin/agents/")}[0-9a-f-]{36}$`));
    const agentId = pathOf(page).split("/").pop()!;
    const made = await admin.get<{ name: string; published_version_id: string | null; draft: { instructions: string } | null }>(
      `/admin/agents/${agentId}`,
    );
    expect(made.published_version_id).toBeNull();
    expect(made.draft!.instructions).toContain("Handle refunds.");
    expect(made.draft!.instructions).toContain("## Expected output");
    expect(made.draft!.instructions).toContain("A refund decision.");
    expect(made.draft!.instructions).toContain("## Success criteria");
    await admin.get(`/admin/teams/${team.id}`);

    const member = await apiAs("member");
    await member.refused("POST", `/admin/teams/${team.id}/convert-to-agent`, 403, {});
  });

  test("[TEAMS-006] clone a team; see its versions, view one, restore one live, edit one as a draft", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const team = await publishedTeam(admin, agent.id, "Versioned");
    await admin.patch(`/admin/teams/${team.id}`, { instructions: "Version one words." });
    await publish(admin, team.id);
    await admin.patch(`/admin/teams/${team.id}`, { instructions: "Version two words." });
    await publish(admin, team.id);
    const history = await admin.get<VersionSummary[]>(`/admin/teams/${team.id}/versions`);
    const live = history.find((v) => v.is_live)!;
    const older = history.find((v) => !v.is_live && v.status === "published" && v.version === live.version - 1)!;
    expect(older).toBeTruthy();

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/teams"));
    await expectRendered(page);
    await page.getByPlaceholder("Search teams…").fill(team.name);

    // Clone: a draft copy, opened at once.
    await page.getByRole("button", { name: `Clone ${team.name}`, exact: true }).click();
    const copyId = await openedTeamId(page, team.id);
    const copy = await admin.get<Team>(`/admin/teams/${copyId}`);
    expect(copy).toMatchObject({ name: `${team.name} (copy)`, slug: `${team.slug}-copy`, published_version_id: null });
    expect(copy.draft!.instructions).toBe("Version two words.");

    // Versions: view the older one, then make it live again.
    await page.goto(at("/admin/teams"));
    await expectRendered(page);
    await page.getByPlaceholder("Search teams…").fill(team.slug);
    await page.getByRole("button", { name: `Versions for ${team.name}`, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: `Versions · ${team.name}` })).toBeVisible();
    const olderRow = dialog.locator("li").filter({ has: page.getByText(`v${older.version}`, { exact: true }) });
    const liveRow = dialog.locator("li").filter({ has: page.getByText(`v${live.version}`, { exact: true }) });
    await expect(liveRow.getByRole("button", { name: "Restore live" })).toBeDisabled();
    await olderRow.getByRole("button", { name: "View" }).click();
    await expect(dialog.getByText("Version one words.")).toBeVisible();

    page.once("dialog", (d) => void d.dismiss());
    await olderRow.getByRole("button", { name: "Restore live" }).click();
    expect((await admin.get<Team>(`/admin/teams/${team.id}`)).published!.instructions).toBe("Version two words.");
    page.once("dialog", (d) => {
      expect(d.message()).toBe(`Make v${older.version} the live published version? Current live stays available in history.`);
      void d.accept();
    });
    await olderRow.getByRole("button", { name: "Restore live" }).click();
    await expect(olderRow.getByText("live", { exact: true })).toBeVisible();
    expect((await admin.get<Team>(`/admin/teams/${team.id}`)).published!.instructions).toBe("Version one words.");

    // Edit the newer one as a draft: the editor opens with its text; live doesn't change.
    page.once("dialog", (d) => void d.accept());
    await liveRow.getByRole("button", { name: "Edit as draft" }).click();
    await openedTeamId(page);
    expect(pathOf(page)).toBe(at(`/admin/teams/${team.id}`));
    await expect(page.locator("#team-instructions")).toHaveValue("Version two words.");
    const after = await admin.get<Team>(`/admin/teams/${team.id}`);
    expect(after.published!.instructions).toBe("Version one words.");
    expect(after.draft!.instructions).toBe("Version two words.");

    // Another organization can't read or restore its versions.
    const globex = await apiAs("otherOrgAdmin");
    await globex.refused("GET", `/admin/teams/${team.id}/versions`, 404);
    await globex.refused("POST", `/admin/teams/${team.id}/versions/${older.id}/restore`, 404, { as_draft: false });
  });

  test("[TEAMS-010] delete a team; a team a flow uses, or that has run, can't be deleted", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const unused = await draftTeam(admin, { member_config_ids: [agent.id] });

    const page = await pageAs("tenantAdmin");
    await page.goto(at(`/admin/teams/${unused.id}`));
    await expectRendered(page);
    page.once("dialog", (d) => void d.dismiss());
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await admin.get(`/admin/teams/${unused.id}`);
    page.once("dialog", (d) => {
      expect(d.message()).toBe(`Delete “${unused.name}”? This cannot be undone.`);
      void d.accept();
    });
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at("/admin/teams"));
    await admin.refused("GET", `/admin/teams/${unused.id}`, 404);

    // From the list, the same.
    const listed = await draftTeam(admin);
    await page.goto(at("/admin/teams"));
    await expectRendered(page);
    // A search that was already on its way doesn't bring the deleted team back.
    const hold = await holdSearchUntilDeleted(page, listed.slug, listed.id);
    await page.getByPlaceholder("Search teams…").fill(listed.slug);
    await hold.searched;
    page.once("dialog", (d) => void d.accept());
    await page.getByRole("button", { name: `Delete ${listed.name}` }).click();
    await hold.released;
    await page.waitForTimeout(300);
    await expect(page.getByRole("button", { name: `Delete ${listed.name}` })).toHaveCount(0);
    await admin.refused("GET", `/admin/teams/${listed.id}`, 404);

    // A flow uses this one.
    const used = await publishedTeam(admin, agent.id, "In a flow");
    await admin.post(
      "/admin/workflows",
      { slug: unique("flow"), name: "Uses a team", mode: "sequential", steps: [{ name: "Team step", target_type: "team", target_config_id: used.id }] },
      201,
    );
    const inFlow = await admin.raw("DELETE", `/admin/teams/${used.id}`);
    expect(inFlow.status()).toBe(409);
    expect(await inFlow.text()).toContain("Team is used by a flow");

    // This one has run: its conversations keep it.
    const ran = await publishedTeam(admin, agent.id, "Has run");
    expect((await runTeam(admin, ran.id, "#reply ran once")).status).toBe(200);
    const afterRun = await admin.raw("DELETE", `/admin/teams/${ran.id}`);
    expect(afterRun.status()).toBe(409);
    expect(await afterRun.text()).toContain("referenced by sessions");

    // Only builders and admins delete, and only their own organization's.
    const member = await apiAs("member");
    await member.refused("DELETE", `/admin/teams/${used.id}`, 403);
    const globex = await apiAs("otherOrgAdmin");
    await globex.refused("DELETE", `/admin/teams/${used.id}`, 404);
  });

  test("[TEAMS-012] search the team catalog, filter by status and page through it", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("pg").slice(-8);
    const made: Made[] = [];
    for (let i = 0; i < 27; i += 1) {
      made.push(await admin.post<Made>("/admin/teams", { slug: unique("team"), name: `Paged ${tag} ${String(i).padStart(2, "0")}` }, 201));
    }
    await publish(admin, made[0].id);
    await publish(admin, made[1].id);

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/teams"));
    await expectRendered(page);
    await page.getByPlaceholder("Search teams…").fill(tag);
    await expect(page.getByText("Showing 1–25 of 27 teams")).toBeVisible();
    await expect(page.getByText("1 / 2", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Previous" })).toBeDisabled();
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByText("Showing 26–27 of 27 teams")).toBeVisible();
    await expect(page.getByRole("button", { name: "Next" })).toBeDisabled();
    await page.getByRole("button", { name: "Previous" }).click();
    await expect(page.getByText("Showing 1–25 of 27 teams")).toBeVisible();

    await page.getByRole("button", { name: "Published", exact: true }).click();
    await expect(page.getByText("Showing 1–2 of 2 teams")).toBeVisible();
    await page.getByRole("button", { name: "Draft", exact: true }).click();
    await expect(page.getByText("Showing 1–25 of 25 teams")).toBeVisible();
    await page.getByRole("button", { name: "All", exact: true }).click();
    await page.getByPlaceholder("Search teams…").fill(`${tag} 26`);
    await expect(page.getByText("Showing 1–1 of 1 teams")).toBeVisible();
    await page.getByPlaceholder("Search teams…").fill(`${tag} nothing`);
    await expect(page.getByText("No teams match", { exact: true })).toBeVisible();

    const api = await admin.get<{ items: { id: string }[]; total: number }>(`/admin/teams/catalog?q=${tag}&status=published&page=1&page_size=10`);
    expect(api.total).toBe(2);
    expect(api.items.map((i) => i.id).sort()).toEqual([made[0].id, made[1].id].sort());
    const second = await admin.get<{ items: unknown[]; total: number; page: number }>(`/admin/teams/catalog?q=${tag}&page=3&page_size=10`);
    expect(second).toMatchObject({ total: 27, page: 3 });
    expect(second.items).toHaveLength(7);
    // Other organizations don't see these.
    const globex = await apiAs("otherOrgAdmin");
    expect((await globex.get<{ total: number }>(`/admin/teams/catalog?q=${tag}`)).total).toBe(0);
  });
});

test.describe("running teams", () => {
  test("[TEAMS-007] a member runs a team in the workspace chat and sees the answer stream in", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const team = await publishedTeam(admin, agent.id, "Chat Team");
    await teamForMember(admin, team);

    const page = await pageAs("member");
    const box = await openTeamChat(page, team);
    await box.fill("#reply Hello from the chat team.");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("Hello from the chat team.", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();

    // The server keeps the conversation; a new one starts empty.
    const sessions = await (await apiAs("member")).get<{ id: string; title: string; status: string }[]>(
      `/api/sessions?target_type=team&target_id=${team.id}`,
    );
    expect(sessions).toHaveLength(1);
    expect(sessions[0].status).toBe("completed");
    await page.getByRole("button", { name: "+ New" }).click();
    await expect(page.getByText("Hello from the chat team.", { exact: true })).toHaveCount(0);
    await expect(page.getByPlaceholder(`Message ${team.name}…`)).toBeEnabled();
  });

  test("[TEAMS-007] the run API streams events and keeps the session to its owner", async ({ apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const team = await publishedTeam(admin, agent.id, "API Team");
    await teamForMember(admin, team);
    const member = await apiAs("member");

    const run = await runTeam(member, team.id, "#reply streamed answer");
    expect(run.status, run.body).toBe(200);
    expect(run.events[0].run_id).toBeTruthy();
    expect(answerOf(run.events)).toBe("streamed answer");
    // The same conversation continues.
    const again = await runTeam(member, team.id, "#reply second turn", run.sessionId);
    expect(answerOf(again.events)).toBe("second turn");

    // Someone else can't write into it, or pin it to another team.
    const member2 = await apiAs("member2");
    const theirs = await runTeam(member2, team.id, "hi", run.sessionId);
    expect(theirs.status).toBe(403);
    const other = await publishedTeam(admin, agent.id, "Other Team");
    const pinned = await runTeam(admin, other.id, "hi", (await runTeam(admin, team.id, "#reply mine")).sessionId);
    expect(pinned.status).toBe(400);
    // A team from another organization isn't found.
    const globex = await apiAs("otherOrgAdmin");
    expect((await runTeam(globex, team.id, "hi")).status).toBe(404);
  });

  test("[TEAMS-008] a plan that needs approval pauses the run; approving lets it finish", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const made = await draftTeam(admin, { member_config_ids: [agent.id], settings: { planning: true, requires_approval: true } });
    const team = await publish(admin, made.id);
    await teamForMember(admin, team);
    const tag = unique("plan").slice(-8);

    const page = await pageAs("member");
    const box = await openTeamChat(page, team);
    await box.fill(`#tool submit_plan {"plan":"1. approve ${tag}"}`);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText("This run is paused until a tenant admin approves a tool action.")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("paused", { exact: true }).first()).toBeVisible();
    // Nothing more can be sent until it's decided.
    await box.fill("anything else?");
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();

    // Members can't approve their own run.
    const member = await apiAs("member");
    await member.refused("GET", "/admin/approvals", 403);

    // Only pending approvals are listed, so note this one's id now.
    const pending = await admin.get<Approval[]>("/admin/approvals");
    const approval = pending.find((a) => JSON.stringify(a.redacted_arguments).includes(tag))!;
    expect(approval).toMatchObject({ tool_name: "submit_plan", status: "pending" });

    const adminPage = await pageAs("tenantAdmin");
    await adminPage.goto(at("/admin/approvals"));
    await expectRendered(adminPage);
    const item = adminPage.locator("li").filter({ hasText: `approve ${tag}` });
    await expect(item).toBeVisible({ timeout: 20_000 });
    await item.getByRole("button", { name: "Approve" }).click();
    await expect(item.getByText("approved", { exact: true })).toBeVisible({ timeout: 30_000 });

    expect((await admin.get<Approval[]>("/admin/approvals")).map((a) => a.id)).not.toContain(approval.id);
    const session = await member.get<{ status: string; history: unknown }>(`/api/sessions/${approval.session_id}`);
    expect(session.status).toBe("completed");
    expect(JSON.stringify(session.history)).toContain("Tool submit_plan said");
    // It can't be decided twice.
    await admin.refused("POST", `/admin/approvals/${approval.id}/resolve`, 409, { approved: false, reason: "too late" });

    // After a reload the member's chat takes messages again.
    await page.reload();
    await expectRendered(page);
    await expect(page.getByPlaceholder(`Message ${team.name}…`)).toBeVisible();
  });

  test("[TEAMS-008] rejecting a plan needs a reason, and the run stops there", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const made = await draftTeam(admin, { member_config_ids: [agent.id], settings: { planning: true, requires_approval: true } });
    await publish(admin, made.id);
    await teamForMember(admin, made);
    const member = await apiAs("member");
    const tag = unique("plan").slice(-8);

    const run = await runTeam(member, made.id, `#tool submit_plan {"plan":"1. reject ${tag}"}`);
    expect(run.status, run.body).toBe(200);
    const paused = run.events.find((e) => e.event === "RunPaused");
    expect(paused, JSON.stringify(run.events.map((e) => e.event))).toBeTruthy();

    const approval = (await admin.get<Approval[]>("/admin/approvals")).find((a) => JSON.stringify(a.redacted_arguments).includes(tag))!;
    expect(approval).toMatchObject({ tool_name: "submit_plan", status: "pending" });

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/approvals"));
    await expectRendered(page);
    const item = page.locator("li").filter({ hasText: `reject ${tag}` });
    await expect(item.getByRole("button", { name: "Reject" })).toBeDisabled();
    await item.getByRole("textbox").fill(`Not now ${tag}`);
    await item.getByRole("button", { name: "Reject" }).click();
    await expect(item.getByText("rejected", { exact: true })).toBeVisible({ timeout: 30_000 });

    await expect(item.getByText("Provider continuation failed")).toHaveCount(0);
    const session = await member.get<{ status: string }>(`/api/sessions/${approval.session_id}`);
    expect(session.status).toBe("completed");
    await admin.refused("POST", `/admin/approvals/${approval.id}/resolve`, 409, { approved: true });
    // A rejection without a reason is refused by the API too.
    const again = await runTeam(member, made.id, `#tool submit_plan {"plan":"1. again ${tag}"}`);
    expect(again.status).toBe(200);
    const pending = (await admin.get<Approval[]>("/admin/approvals")).find((a) => JSON.stringify(a.redacted_arguments).includes(`again ${tag}`))!;
    await admin.refused("POST", `/admin/approvals/${pending.id}/resolve`, 422, { approved: false, reason: " " });
    await admin.post(`/admin/approvals/${pending.id}/resolve`, { approved: false, reason: "cleanup" }, 200);
  });

  test("[TEAMS-009] stop a running team from the chat", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const team = await publishedTeam(admin, agent.id, "Slow Team");
    await teamForMember(admin, team);

    const page = await pageAs("member");
    const box = await openTeamChat(page, team);
    await box.fill("#slow 20 #reply this answer takes a long while to arrive");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const stop = page.getByRole("button", { name: "Stop", exact: true });
    await expect(stop).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("streaming", { exact: true })).toBeVisible();
    // Once the answer is arriving the chat knows the run, so Stop reaches the server too.
    await expect(page.getByText(/^this answer\b/)).toBeVisible({ timeout: 20_000 });
    const cancels: number[] = [];
    page.on("response", (r) => {
      if (/\/v1\/teams\/tenant-team\/runs\/[^/]+\/cancel$/.test(new URL(r.url()).pathname)) cancels.push(r.status());
    });
    await stop.click();
    await expect.poll(() => cancels, { timeout: 20_000 }).toEqual([200]);
    await expect(page.getByText("cancelled", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeVisible();
    await expect(page.getByText("this answer takes a long while to arrive", { exact: true })).toHaveCount(0);
  });

  test("[TEAMS-009] cancel a run through the API; only its owner can", async ({ apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const team = await publishedTeam(admin, agent.id, "Cancel Team");
    await teamForMember(admin, team);
    const member = await apiAs("member");
    const sessionId = crypto.randomUUID();

    const form = new FormData();
    for (const [key, value] of Object.entries({
      message: "#slow 20 #reply a slow answer",
      session_id: sessionId,
      team_config_id: team.id,
      stream: "true",
      background: "true",
      preview: "false",
    })) {
      form.set(key, value);
    }
    const response = await fetch(`${API_URL}/v1/teams/tenant-team/runs`, { method: "POST", headers: member.headers(), body: form });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let events: RunEvent[] = [];
    while (!events.some((e) => e.run_id)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      events = parseEvents(text);
    }
    const runId = events.find((e) => e.run_id)!.run_id!;

    const cancelAs = (api: Api) =>
      api.raw("POST", `/v1/teams/tenant-team/runs/${runId}/cancel`, { multipart: { session_id: sessionId, team_config_id: team.id } });
    expect((await cancelAs(await apiAs("member2"))).status()).toBe(404);
    const cancelled = await cancelAs(member);
    expect(cancelled.status()).toBe(200);
    expect(await cancelled.json()).toMatchObject({ ok: true, run_id: runId, status: "cancelled" });

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    events = parseEvents(text);
    expect(events.map((e) => e.event)).toContain("RunCancelled");
    expect(answerOf(events)).not.toBe("a slow answer");
  });

  test("[TEAMS-011] assign teams to a person; they run only those, and hidden ones stay off their list", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const agent = await publishedAgent(admin);
    const given = await publishedTeam(admin, agent.id, "Given Team");
    const hidden = await draftTeam(admin, { member_config_ids: [agent.id], settings: { hidden: true } });
    await publish(admin, hidden.id);
    const notGiven = await publishedTeam(admin, agent.id, "Not Given");
    const draft = await draftTeam(admin, { member_config_ids: [agent.id] });
    const people = await admin.get<{ id: string; email: string | null }[] | { items: { id: string; email: string | null }[] }>(
      "/admin/users?page_size=200",
    );
    const membership = (Array.isArray(people) ? people : people.items).find((p) => p.email === "teams.member@acme.example.com")!;
    expect(membership).toBeTruthy();
    const person = await apiAs("teamsMember");

    try {
      // Nothing assigned: nothing runs.
      await admin.patch(`/admin/users/${membership.id}`, { team_ids: [] });
      const refused = await runTeam(person, given.id, "hi");
      expect(refused.status).toBe(403);
      expect(refused.body).toContain("Team is not assigned to this user");

      // Assign two; the list replaces whatever was there.
      await admin.patch(`/admin/users/${membership.id}`, { team_ids: [given.id, hidden.id] });
      const available = await person.get<{ id?: string; slug?: string }[] | { items: { id?: string; slug?: string }[] }>("/api/teams/available");
      const slugs = JSON.stringify(available);
      expect(slugs).toContain(given.slug);
      expect(slugs).not.toContain(hidden.slug);
      expect(slugs).not.toContain(notGiven.slug);
      expect(answerOf((await runTeam(person, given.id, "#reply assigned and running")).events)).toBe("assigned and running");
      expect((await runTeam(person, hidden.id, "#reply hidden still runs")).status).toBe(200);
      expect((await runTeam(person, notGiven.id, "hi")).status).toBe(403);

      // The workspace chat says the same.
      const page = await pageAs("teamsMember");
      const box = await openTeamChat(page, given);
      await box.fill("#reply from the page");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.getByText("from the page", { exact: true })).toBeVisible({ timeout: 30_000 });
      // A team they weren't given (and isn't public) has no page for them.
      await page.goto(at(`/t/acme/teams/${notGiven.slug}`));
      await expect(page.getByText("This page does not exist.")).toBeVisible({ timeout: 20_000 });

      // Only published teams of this organization can be given, and only by admins.
      const draftRefused = await admin.raw("PATCH", `/admin/users/${membership.id}`, { data: { team_ids: [draft.id] } });
      expect(draftRefused.status()).toBeGreaterThanOrEqual(400);
      const builder = await apiAs("builder");
      await builder.refused("PATCH", `/admin/users/${membership.id}`, 403, { team_ids: [notGiven.id] });
      const globex = await apiAs("otherOrgAdmin");
      await globex.refused("PATCH", `/admin/users/${membership.id}`, 404, { team_ids: [] });

      // Taking it away takes effect at once.
      await admin.patch(`/admin/users/${membership.id}`, { team_ids: [] });
      expect((await runTeam(person, given.id, "hi")).status).toBe(403);
    } finally {
      await admin.patch(`/admin/users/${membership.id}`, { team_ids: [] });
    }
  });
});
