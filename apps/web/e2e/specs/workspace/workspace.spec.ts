/**
 * The workspace, as a member sees it: the wings, teams and flows assigned to them,
 * chatting with a team or flow (answers rendered as safe markdown, images as links),
 * the conversations of this visit and feedback on answers, asking for help, their
 * settings (language, secrets and variables; schedules, impressions, memory and apps
 * have specs of their own), their own traces, and another organization's workspace
 * URL moving them to their own. Devices and passwords are in AUTH.
 */
import type { Page } from "@playwright/test";

import type { Api } from "../../support/api";
import { addPerson, publishedAgent, publishedFlow, publishedTeam, unique, wing, workspaceOfOne, type Made, type WingMember } from "../../support/build";
import { at, expect, expectRendered, pathOf, test } from "../../support/fixtures";

type Session = { id: string; title: string; status: string };

/** A workspace with two teams and two flows given to a member through a wing, and one team kept from them. */
async function setUp(standins: Parameters<typeof workspaceOfOne>[0], apiAs: Parameters<typeof workspaceOfOne>[1]) {
  const ws = await workspaceOfOne(standins, apiAs);
  const tag = unique("w").slice(-6);
  const agent = await publishedAgent(ws.api, `Helper ${tag}`);
  const desk = await publishedTeam(ws.api, agent.id, `Desk ${tag}`);
  const research = await publishedTeam(ws.api, agent.id, `Research ${tag}`);
  const intake = await publishedFlow(ws.api, agent.id, `Intake ${tag}`);
  const refunds = await publishedFlow(ws.api, agent.id, `Refunds ${tag}`);
  const hidden = await publishedTeam(ws.api, agent.id, `Hidden ${tag}`);
  const mia = await addPerson(ws.api, apiAs, "end_user", "Mia");
  const given = await wing(ws.api, {
    name: `Sales ${tag}`,
    designation: `Sales desk ${tag}`,
    members: [
      ...[desk, research].map((t): WingMember => ({ target_type: "team", config_id: t.id })),
      ...[intake, refunds].map((f): WingMember => ({ target_type: "workflow", config_id: f.id })),
    ],
    users: [mia.id],
  });
  await wing(ws.api, { name: `Off ${tag}`, status: "inactive", members: [{ target_type: "team", config_id: hidden.id }], users: [mia.id] });
  return { ws, tag, agent, desk, research, intake, refunds, hidden, mia, given };
}

async function openChat(page: Page, slug: string, kind: "teams" | "workflows", target: Made) {
  await page.goto(at(`/t/${slug}/${kind}/${target.slug}`));
  await expectRendered(page);
  const box = page.getByPlaceholder(`Message ${target.name}…`);
  await expect(box).toBeEnabled({ timeout: 20_000 });
  return box;
}

async function send(page: Page, box: ReturnType<Page["getByPlaceholder"]>, text: string) {
  await box.fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

async function sessionsOf(api: Api, kind: "team" | "workflow", target: Made): Promise<Session[]> {
  return api.get<Session[]>(`/api/sessions?target_type=${kind}&target_id=${target.id}`);
}

test.describe("the workspace", () => {
  test("[WORKSPACE-001] a member sees their active wings and the published teams and flows given to them, and filters and searches them", async ({ pageAs, standins, apiAs }) => {
    const { ws, tag, desk, research, intake, refunds, hidden, mia, given } = await setUp(standins, apiAs);
    const page = await pageAs({ email: mia.email });
    await page.goto(at(`/t/${ws.slug}/chat`));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "What would you like to work on?" })).toBeVisible();
    await expect(page.getByText(ws.name, { exact: true }).first()).toBeVisible();

    // Wings: only the active one.
    const wings = page.getByRole("region", { name: "Your wings" });
    await expect(wings.getByRole("link")).toHaveCount(1);
    await expect(wings.getByRole("link", { name: new RegExp(`Sales ${tag}`) })).toHaveAttribute("href", at(`/t/${ws.slug}/wings/${given.id}`));
    await expect(wings).toContainText(`Sales desk ${tag}`);
    await expect(page.getByText(`Off ${tag}`)).toHaveCount(0);

    // Teams and flows, each opening its chat; nothing of the inactive wing.
    const card = (made: Made) => page.getByRole("link").filter({ has: page.getByRole("heading", { name: made.name }) });
    for (const made of [desk, research, intake, refunds]) await expect(card(made)).toHaveCount(1);
    await expect(card(hidden)).toHaveCount(0);
    await expect(card(desk)).toHaveAttribute("href", at(`/t/${ws.slug}/teams/${desk.slug}`));
    await expect(card(intake)).toHaveAttribute("href", at(`/t/${ws.slug}/workflows/${intake.slug}`));
    await expect(card(desk)).toContainText("Chat with this coordinated team.");
    await expect(card(intake)).toContainText("Start this guided flow.");

    // With more than three, they can be filtered and searched.
    await page.getByRole("button", { name: "Flows", exact: true }).click();
    await expect(card(desk)).toHaveCount(0);
    await expect(card(intake)).toHaveCount(1);
    await page.getByRole("button", { name: "Teams", exact: true }).click();
    await expect(card(intake)).toHaveCount(0);
    await expect(card(research)).toHaveCount(1);
    await page.getByRole("button", { name: "All", exact: true }).click();
    const search = page.getByPlaceholder("Search flows and teams");
    await search.fill(`refunds ${tag}`.toUpperCase());
    await expect(card(refunds)).toHaveCount(1);
    await expect(card(desk)).toHaveCount(0);
    await search.fill(research.slug);
    await expect(card(research)).toHaveCount(1);
    await search.fill(`nothing-${tag}`);
    await expect(page.getByText(`No matches for “nothing-${tag}”. Try another filter or clear search.`)).toBeVisible();

    // The card opens the chat.
    await search.fill("");
    await card(desk).click();
    await expect.poll(() => pathOf(page)).toBe(at(`/t/${ws.slug}/teams/${desk.slug}`));
    await expect(page.getByPlaceholder(`Message ${desk.name}…`)).toBeEnabled({ timeout: 20_000 });

    // Someone given nothing is told whom to ask.
    const sam = await addPerson(ws.api, apiAs, "end_user", "Sam");
    const empty = await pageAs({ email: sam.email });
    await empty.goto(at(`/t/${ws.slug}/chat`));
    await expectRendered(empty);
    await expect(empty.getByText("Nothing assigned yet")).toBeVisible();
    await expect(empty.getByText("Ask your organization administrator to grant access to a published flow or team under Users.")).toBeVisible();
  });

  test("[WORKSPACE-002] chat with a team and a flow: the answer arrives, markdown is rendered safely and images are links", async ({ pageAs, standins, apiAs }) => {
    const { ws, tag, desk, intake, hidden, mia } = await setUp(standins, apiAs);
    const page = await pageAs({ email: mia.email });
    const box = await openChat(page, ws.slug, "teams", desk);
    await send(page, box, `#reply Here is **bold ${tag}**, a [guide](https://docs.e2e.example/guide), ![a chart](https://img.e2e.example/chart.png) and [a trap](javascript:alert(1)).`);
    const answer = page.locator("strong", { hasText: `bold ${tag}` });
    await expect(answer).toBeVisible({ timeout: 30_000 });
    const guide = page.getByRole("link", { name: "guide", exact: true });
    await expect(guide).toHaveAttribute("href", "https://docs.e2e.example/guide");
    await expect(guide).toHaveAttribute("target", "_blank");
    await expect(guide).toHaveAttribute("rel", /noopener/);
    // An image is never loaded into the page: it is a link to open.
    const image = page.getByRole("link", { name: "Image: a chart" });
    await expect(image).toHaveAttribute("href", "https://img.e2e.example/chart.png");
    await expect(page.locator("img[src*='img.e2e.example']")).toHaveCount(0);
    // A script link is shown as text, never as a link.
    await expect(page.getByText("a trap", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "a trap" })).toHaveCount(0);
    await expect.poll(async () => (await sessionsOf(mia.api, "team", desk)).map((session) => session.status)).toEqual(["completed"]);

    // A flow answers the same way.
    const flowBox = await openChat(page, ws.slug, "workflows", intake);
    await send(page, flowBox, `#reply Flow ${tag} answered.`);
    await expect(page.getByText(`Flow ${tag} answered.`, { exact: true })).toBeVisible({ timeout: 30_000 });

    // A team not given to her doesn't open a chat, and its runs are refused.
    await page.goto(at(`/t/${ws.slug}/teams/${hidden.slug}`));
    await expect(page.getByText("This page does not exist.")).toBeVisible();
    await expect(page.getByPlaceholder(`Message ${hidden.name}…`)).toHaveCount(0);
    const refused = await mia.api.raw("POST", "/v1/teams/tenant-team/runs", { multipart: { message: "#reply no", session_id: crypto.randomUUID(), team_config_id: hidden.id, stream: "true", background: "true", preview: "false" } });
    expect(refused.status()).toBe(403);
  });

  test("[WORKSPACE-003] conversations of this visit: start new ones, go back to one, remove one from the list; rate an answer", async ({ pageAs, standins, apiAs }) => {
    const { ws, tag, desk, mia } = await setUp(standins, apiAs);
    const page = await pageAs({ email: mia.email });
    const box = await openChat(page, ws.slug, "teams", desk);
    const sessions = page.getByRole("complementary").getByRole("list");

    // The first message names the conversation.
    const first = `First question ${tag}`;
    await send(page, box, `${first} #reply First answer ${tag}`);
    await expect(page.getByText(`First answer ${tag}`, { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(sessions.getByRole("button", { name: new RegExp(`^${first}`) })).toBeVisible();

    // Rate the answer; the rating is kept for the organization's admins.
    await page.getByRole("button", { name: "Helpful", exact: true }).click();
    await expect(page.getByRole("button", { name: "Helpful", exact: true })).toHaveAttribute("aria-pressed", "true");
    const [firstSession] = await sessionsOf(mia.api, "team", desk);
    let activityId = "";
    await expect
      .poll(async () => {
        const found = await ws.api.get<{ items: { id: string; session_id: string }[] }>(`/admin/activities?q=${encodeURIComponent(first)}`);
        activityId = found.items.find((item) => item.session_id === firstSession.id)?.id ?? "";
        return activityId;
      }, { timeout: 15_000 })
      .not.toBe("");
    const detail = await ws.api.get<{ feedback: { rating: number }[] }>(`/admin/activities/${activityId}`);
    expect(detail.feedback.map((f) => f.rating)).toEqual([1]);
    // Changing her mind replaces it.
    await page.getByRole("button", { name: "Not helpful" }).click();
    await expect(page.getByRole("button", { name: "Not helpful" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: "Helpful", exact: true })).toHaveAttribute("aria-pressed", "false");
    await expect.poll(async () => (await ws.api.get<{ feedback: { rating: number }[] }>(`/admin/activities/${activityId}`)).feedback.map((f) => f.rating)).toEqual([-1]);

    // A new conversation starts empty; the earlier one is still in the list.
    await page.getByRole("button", { name: "+ New" }).click();
    await expect(page.getByText(`First answer ${tag}`, { exact: true })).toHaveCount(0);
    const second = `Second question ${tag}`;
    await send(page, box, `${second} #reply Second answer ${tag}`);
    await expect(page.getByText(`Second answer ${tag}`, { exact: true })).toBeVisible({ timeout: 30_000 });
    expect(await sessionsOf(mia.api, "team", desk)).toHaveLength(2);

    // Going back to the first continues it on the server.
    await sessions.getByRole("button", { name: new RegExp(`^${first}`) }).click();
    await send(page, box, `#reply Continued ${tag}`);
    await expect(page.getByText(`Continued ${tag}`, { exact: true })).toBeVisible({ timeout: 30_000 });
    const history = await mia.api.get<{ history: unknown }>(`/api/sessions/${firstSession.id}`);
    expect(JSON.stringify(history.history)).toContain(`First answer ${tag}`);
    expect(JSON.stringify(history.history)).toContain(`Continued ${tag}`);
    expect(await sessionsOf(mia.api, "team", desk)).toHaveLength(2);

    // Removing one from the list.
    const row = sessions.locator("li").filter({ hasText: second });
    await row.hover();
    await row.getByRole("button", { name: new RegExp(`^Delete ${second}`) }).click();
    await expect(sessions.locator("li").filter({ hasText: second })).toHaveCount(0);

    // Through the API a person deletes their own conversation; nobody else can.
    const secondSession = (await sessionsOf(mia.api, "team", desk)).find((s) => s.id !== firstSession.id)!;
    const other = await addPerson(ws.api, apiAs, "end_user", "Ola");
    await other.api.refused("DELETE", `/api/sessions/${secondSession.id}`, 404);
    await (await apiAs("tenantAdmin")).refused("DELETE", `/api/sessions/${secondSession.id}`, 404);
    await mia.api.delete(`/api/sessions/${secondSession.id}`, 204);
    await mia.api.refused("GET", `/api/sessions/${secondSession.id}`, 404);
    expect((await sessionsOf(mia.api, "team", desk)).map((s) => s.id)).toEqual([firstSession.id]);
    await mia.api.refused("DELETE", `/api/sessions/${secondSession.id}`, 404);
  });

  test("[WORKSPACE-004] ask for help from a flow's conversation", async ({ pageAs, standins, apiAs }) => {
    const { ws, tag, intake, mia } = await setUp(standins, apiAs);
    const page = await pageAs({ email: mia.email });
    const box = await openChat(page, ws.slug, "workflows", intake);
    await send(page, box, `#reply Flow answer ${tag}`);
    await expect(page.getByText(`Flow answer ${tag}`, { exact: true })).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "Get help" }).click();
    const dialog = page.getByRole("dialog", { name: "Get help with this conversation" });
    await dialog.getByLabel("What went wrong?").fill(`The flow stopped early ${tag}`);
    await dialog.getByRole("button", { name: "Send to support" }).click();
    await expect(dialog.getByRole("list", { name: "Your tickets" })).toContainText("Waiting for support");
    const tickets = await ws.api.get<{ items: { number: number; description?: string; target_type?: string }[] }>(`/admin/support-tickets?q=${encodeURIComponent(`stopped early ${tag}`)}`);
    expect(tickets.items).toHaveLength(1);
  });

  test("[WORKSPACE-005] settings: the language, and the person's own secrets and variables, never shown again", async ({ pageAs, standins, apiAs }) => {
    const { ws, tag, mia } = await setUp(standins, apiAs);
    const page = await pageAs({ email: mia.email });
    await page.goto(at(`/t/${ws.slug}/settings`));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
    // Each section is tested in its own module (schedules, impressions, memory, integrations); here they are all on the page.
    for (const heading of ["Preferences", "Schedules", "What agents remember about you", "Facts in shared memory", "Connected apps", "Secrets & variables"]) await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    await expect(page.getByText("No secrets yet.")).toBeVisible();

    // A secret: saved, listed by name, never shown back.
    const name = `access_token_${tag.replace(/-/g, "_")}`;
    await page.locator("#vault-name").fill(name);
    await page.locator("#vault-value").fill(`secret-value-${tag}`);
    await expect(page.locator("#vault-value")).toHaveAttribute("type", "password");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    const row = page.locator("li").filter({ hasText: name });
    await expect(row).toContainText("Saved · value hidden");
    await expect(page.getByText(`secret-value-${tag}`)).toHaveCount(0);
    const vault = await mia.api.get<{ name: string; kind: string; value?: string | null }[]>("/api/me/vault");
    expect(vault.find((v) => v.name === name)).toMatchObject({ kind: "secret" });
    expect(JSON.stringify(vault)).not.toContain(`secret-value-${tag}`);
    // Replaced with a new value.
    await row.getByRole("button", { name: `Update ${name}` }).click();
    await page.locator(`#vault-update-${name}`).fill(`newer-value-${tag}`);
    await row.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.locator(`#vault-update-${name}`)).toHaveCount(0);
    // A variable lives on its own tab.
    await page.getByRole("button", { name: "Variables", exact: true }).click();
    await expect(page.getByText("No variables yet.")).toBeVisible();
    await page.locator("#vault-name").fill(`base_url_${tag.replace(/-/g, "_")}`);
    await expect(page.locator("#vault-value")).toHaveAttribute("type", "text");
    await page.locator("#vault-value").fill("https://api.e2e.example");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.locator("li").filter({ hasText: `base_url_${tag.replace(/-/g, "_")}` })).toBeVisible();
    // Deleted after asking.
    await page.getByRole("button", { name: "Secrets", exact: true }).click();
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe(`Delete “${name}”?`);
      void dialog.accept();
    });
    await row.getByRole("button", { name: `Delete ${name}` }).click();
    await expect(row).toHaveCount(0);
    expect((await mia.api.get<{ name: string }[]>("/api/me/vault")).map((v) => v.name)).toEqual([`base_url_${tag.replace(/-/g, "_")}`]);

    // The language: the page and the address change; the way back says so too.
    await page.getByLabel("Language").selectOption("fr");
    await expect.poll(() => pathOf(page)).toBe(`/fr/t/${ws.slug}/settings`);
    await expect(page.getByRole("link", { name: "← Retour à l'espace de travail" })).toBeVisible();
    await page.getByLabel("Langue").selectOption("en");
    await expect.poll(() => pathOf(page)).toBe(at(`/t/${ws.slug}/settings`));
    await page.getByRole("link", { name: "← Back to workspace" }).click();
    await expect.poll(() => pathOf(page)).toBe(at(`/t/${ws.slug}/chat`));
  });

  test("[WORKSPACE-006] my traces: the person's own runs, opened to their messages; nobody else's", async ({ pageAs, standins, apiAs }) => {
    const { ws, tag, desk, mia } = await setUp(standins, apiAs);
    const page = await pageAs({ email: mia.email });
    await page.goto(at(`/t/${ws.slug}/chat`));
    await expectRendered(page);
    await page.getByRole("button", { name: "Traces" }).click();
    const panel = page.getByRole("dialog", { name: "Your traces" });
    await expect(panel.getByText("No traces yet. Send a message on the desk to see runs here.")).toBeVisible();
    await panel.getByRole("button", { name: "Close traces" }).first().click();

    const box = await openChat(page, ws.slug, "teams", desk);
    const question = `Trace question ${tag}`;
    await send(page, box, `${question} #reply Trace answer ${tag}`);
    await expect(page.getByText(`Trace answer ${tag}`, { exact: true })).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "Traces" }).click();
    await expect(panel.getByText("Runs from your team and chat sessions. Only you can see these.")).toBeVisible();
    const run = panel.getByRole("button", { name: new RegExp(desk.name) });
    await expect(run).toHaveCount(1, { timeout: 20_000 });
    await run.click();
    await expect(panel.getByText(question, { exact: false }).first()).toBeVisible();
    await expect(panel.getByText(`Trace answer ${tag}`, { exact: true }).first()).toBeVisible();
    await panel.getByRole("button", { name: "All traces" }).click();
    await expect(run).toBeVisible();

    // Only hers: the admin who can see every activity has no traces of their own here.
    const mine = await mia.api.get<{ id: string }[]>("/api/me/traces");
    expect(mine).toHaveLength(1);
    expect(await ws.api.get<unknown[]>("/api/me/traces")).toEqual([]);
    await ws.api.refused("GET", `/api/me/traces/${mine[0].id}`, 403);
  });

  test("[WORKSPACE-007] another organization's workspace address moves the person to the same page in their own", async ({ pageAs, standins, apiAs }) => {
    const { ws, desk, mia } = await setUp(standins, apiAs);
    const page = await pageAs({ email: mia.email });
    await page.goto(at("/t/acme/chat"));
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at(`/t/${ws.slug}/chat`));
    await expectRendered(page);
    await expect(page.getByText("Acme", { exact: true })).toHaveCount(0);
    await page.goto(at(`/t/acme/teams/${desk.slug}?from=link`));
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at(`/t/${ws.slug}/teams/${desk.slug}`));
    expect(new URL(page.url()).search).toBe("?from=link");
    await expect(page.getByPlaceholder(`Message ${desk.name}…`)).toBeEnabled({ timeout: 20_000 });
    await page.goto(at("/t/acme/settings"));
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at(`/t/${ws.slug}/settings`));
  });
});
