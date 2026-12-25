/** Onboarding: a new organization creates its workspace, then the setup guide. */
import type { Page } from "@playwright/test";

import type { Api } from "../../support/api";
import { at, expect, expectRendered, pathOf, test } from "../../support/fixtures";

type Status = { provisioned: boolean; can_create: boolean; org_id: string | null; tenant_slug: string | null; tenant_name: string | null };
type Step = { key: string; done: boolean; count: number; locked: boolean; items: { id: string; name: string; status: string }[] };
type Progress = { steps: Step[]; done: number; total: number };

const TITLES: Record<string, string> = {
  wings: "Wing",
  flows: "Teams & Flows",
  agents: "Agent",
  tools: "Tool",
  llms: "LLMs",
  people: "People & Access",
  integrations: "Integrations",
};

/** A new organization's admin, signed in, with a workspace created through the API. */
async function freshWorkspace(standins: { newPerson: (o: { platformAdmin?: boolean }) => Promise<{ email: string; tag: string }> }, apiAs: (who: { email: string }) => Promise<Api>) {
  const person = await standins.newPerson({ platformAdmin: true });
  const api = await apiAs(person);
  const name = `Fresh Works ${person.tag}`;
  const slug = `fresh-works-${person.tag}`;
  await api.post("/admin/onboarding/workspace", { name, slug }, 201);
  return { person, api, name, slug };
}

function stepButton(page: Page, key: string) {
  return page.getByRole("complementary", { name: "Setup steps" }).getByRole("button", { name: new RegExp(`^\\d*\\s*${TITLES[key].replace("&", "\\&")}`) });
}

test.describe("before the workspace exists", () => {
  test("[ONBOARD-001] a new organization's admin is sent to create the workspace, and creating it provisions it", async ({ pageAs, apiAs, standins }) => {
    const person = await standins.newPerson({ platformAdmin: true });
    const api = await apiAs(person);
    const before = await api.get<Status>("/admin/onboarding/status");
    expect(before).toMatchObject({ provisioned: false, can_create: true, org_id: person.org_id, tenant_slug: null });

    const page = await pageAs(person);
    // The home page asks them to finish setting up…
    await page.goto(at(""));
    await expect(page.getByRole("heading", { name: "Finish setting up your workspace." })).toBeVisible();
    await expectRendered(page);
    // …and the workspace and admin pages send them to the create form.
    await page.goto(at("/chat"));
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at("/admin/onboarding"));
    await page.goto(at("/admin/teams"));
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at("/admin/onboarding"));
    await expect(page.getByRole("heading", { name: "Create your workspace" })).toBeVisible();
    await expect(page.getByText(`Organization: ${person.org_id}`)).toBeVisible();
    await expectRendered(page);

    const create = page.getByRole("button", { name: "Create workspace" });
    await expect(create).toBeDisabled();
    const name = `Fresh Co ${person.tag}`;
    await page.getByLabel("Workspace name").fill(name);
    // The slug follows the name.
    await expect(page.getByLabel("URL slug")).toHaveValue(`fresh-co-${person.tag}`);
    await create.click();
    // A new workspace opens on the setup guide.
    await expect(page.getByText(`Set up ${name} to start building.`)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Wing Creation" })).toBeVisible();

    const after = await api.get<Status>("/admin/onboarding/status");
    expect(after).toMatchObject({ provisioned: true, tenant_slug: `fresh-co-${person.tag}`, tenant_name: name, org_id: person.org_id });
    const workspace = await api.get<{ slug: string }>("/admin/workspace");
    expect(workspace.slug).toBe(`fresh-co-${person.tag}`);
    // One workspace per organization.
    await api.refused("POST", "/admin/onboarding/workspace", 409, { name: "Again", slug: `again-${person.tag}` });

    // Signed in again, the home page no longer asks.
    await page.goto(at("/admin/teams"));
    await expectRendered(page);
    expect(pathOf(page)).toBe(at("/admin/teams"));
  });

  test("[ONBOARD-001] the workspace is checked: slug shape, a slug already taken, and the organization comes from the sign-in", async ({ apiAs, standins }) => {
    const person = await standins.newPerson({ platformAdmin: true });
    const api = await apiAs(person);
    await api.refused("POST", "/admin/onboarding/workspace", 422, { name: "Bad", slug: "Bad Slug" });
    await api.refused("POST", "/admin/onboarding/workspace", 422, { name: "", slug: `ok-${person.tag}` });
    await api.refused("POST", "/admin/onboarding/workspace", 409, { name: "Taken", slug: "acme" });
    // A body naming another organization changes nothing: the token's organization is used.
    const created = await api.post<{ auth_org_id: string; slug: string }>(
      "/admin/onboarding/workspace",
      { name: "Mine", slug: `mine-${person.tag}`, auth_org_id: "org_demo_acme", org_id: "org_demo_acme" },
      201,
    );
    expect(created.auth_org_id).toBe(person.org_id);
  });

  test("[ONBOARD-001] someone who isn't an organization admin is asked to find one, and can't create it", async ({ pageAs, apiAs, anonApi, standins }) => {
    const person = await standins.newPerson();
    const api = await apiAs(person);
    expect(await api.get<Status>("/admin/onboarding/status")).toMatchObject({ provisioned: false, can_create: false });
    await api.refused("POST", "/admin/onboarding/workspace", 403, { name: "Nope", slug: `nope-${person.tag}` });
    await anonApi.refused("POST", "/admin/onboarding/workspace", 401, { name: "Nope", slug: `anon-${person.tag}` });

    // The admin app sends them to their workspace, which says what to do (it used to
    // send them back to the admin app, round and round).
    const page = await pageAs(person);
    await page.goto(at("/admin/onboarding"));
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at("/chat"));
    await expect(page.getByText("Your organization doesn't have an Atlas workspace yet. Ask an organization admin")).toBeVisible();
    await page.waitForTimeout(1_000);
    expect(pathOf(page)).toBe(at("/chat"));
    await expect(page.getByRole("button", { name: "Create workspace" })).toHaveCount(0);
  });
});

test.describe("the setup guide", () => {
  test("[ONBOARD-002] each step shows, with its done state from the workspace's real data", async ({ pageAs, apiAs, standins }) => {
    const { person, api, name } = await freshWorkspace(standins, apiAs);
    const page = await pageAs(person);
    await page.goto(at("/admin/onboarding"));
    await expect(page.getByText(`Set up ${name} to start building.`)).toBeVisible();
    await expectRendered(page);

    const progress = await api.get<Progress>("/admin/setup");
    expect(progress.steps.map((s) => s.key)).toEqual(Object.keys(TITLES));
    await expect(page.getByText(`${progress.done} of ${progress.total} done`)).toBeVisible();
    for (const step of progress.steps) {
      await expect(stepButton(page, step.key)).toBeVisible();
      expect(step.locked, step.key).toBe(false);
    }
    const wings = progress.steps.find((s) => s.key === "wings")!;
    expect(wings).toMatchObject({ done: false, count: 0 });
    // The guide opens on the first step not done yet.
    const firstOpen = progress.steps.find((s) => !s.done)!;
    await expect(stepButton(page, firstOpen.key)).toHaveAttribute("aria-current", "step");
    await stepButton(page, "wings").click();
    await expect(page.getByText("No wings yet.")).toBeVisible();

    // Make a wing: the guide counts it once refreshed.
    await api.post("/admin/wings", { slug: `front-desk-${person.tag}`, name: "Front Desk" }, 201);
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByText(`${progress.done + 1} of ${progress.total} done`)).toBeVisible();
    const list = page.getByRole("list", { name: "Wings in your workspace" });
    await expect(list.getByText("Front Desk")).toBeVisible();
    await expect(list.getByText("draft")).toBeVisible();
    const now = await api.get<Progress>("/admin/setup");
    expect(now.steps.find((s) => s.key === "wings")).toMatchObject({ done: true, count: 1 });

    // Step by step, and the address keeps the step.
    await expect(page.getByText("Step 1 of 7")).toBeVisible();
    await page.getByRole("button", { name: "Next step" }).click();
    await expect(page.getByRole("heading", { name: "Teams and Flows", exact: true })).toBeVisible();
    await expect(page.getByText("Step 2 of 7")).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get("step")).toBe("flows");
    await page.getByRole("button", { name: "Previous step" }).click();
    await expect(page.getByRole("heading", { name: "Wing Creation" })).toBeVisible();
    await stepButton(page, "integrations").click();
    await expect(page.getByRole("link", { name: "Finish" })).toBeVisible();
    await stepButton(page, "people").click();
    await expect(page.getByText("Only you so far.")).toBeVisible();

    // A link to a step opens on it.
    await page.goto(`${at("/admin/onboarding")}?step=llms`);
    await expect(page.getByRole("heading", { name: "LLMs", exact: true })).toBeVisible();
    await expect(stepButton(page, "llms")).toHaveAttribute("aria-current", "step");
  });

  test("[ONBOARD-003] leaving the guide to create something offers 'Back to setup', which returns to the step", async ({ pageAs, apiAs, standins }) => {
    const { person, api } = await freshWorkspace(standins, apiAs);
    const created = await api.post<{ id: string }>("/admin/wings", { slug: `back-${person.tag}`, name: "Back Office" }, 201);
    const page = await pageAs(person);

    await page.goto(`${at("/admin/onboarding")}?step=wings`);
    await page.getByRole("button", { name: "Create Wing" }).click();
    await expect.poll(() => pathOf(page)).toBe(at("/admin/wings"));
    await expectRendered(page);
    const back = page.getByRole("link", { name: "← Back to setup" });
    await expect(back).toBeVisible();
    // It stays while they move around the admin app.
    await page.getByRole("navigation").getByRole("link", { name: "Agents" }).first().click();
    await expect.poll(() => pathOf(page)).toBe(at("/admin/agents"));
    await expectRendered(page);
    await expect(back).toBeVisible();
    await back.click();
    await expect.poll(() => pathOf(page)).toBe(at("/admin/onboarding"));
    expect(new URL(page.url()).searchParams.get("step")).toBe("wings");
    await expect(stepButton(page, "wings")).toHaveAttribute("aria-current", "step");
    // Back on the guide, the offer is spent.
    await page.goto(at("/admin/wings"));
    await expectRendered(page);
    await expect(page.getByRole("link", { name: "← Back to setup" })).toHaveCount(0);

    // Opening an item from a step works the same way.
    await page.goto(`${at("/admin/onboarding")}?step=wings`);
    await page.getByRole("list", { name: "Wings in your workspace" }).getByRole("button", { name: "Open" }).click();
    await expect.poll(() => pathOf(page)).toBe(at(`/admin/wings/${created.id}`));
    await expectRendered(page);
    await expect(page.getByRole("link", { name: "← Back to setup" })).toBeVisible();
    // It can be put away without going back.
    await page.getByRole("button", { name: "Hide the link back to setup" }).click();
    await expect(page.getByRole("link", { name: "← Back to setup" })).toHaveCount(0);
    await page.reload();
    await expectRendered(page);
    await expect(page.getByRole("link", { name: "← Back to setup" })).toHaveCount(0);

    // Another step, another place.
    await page.goto(`${at("/admin/onboarding")}?step=llms`);
    await page.getByRole("button", { name: "Add LLM" }).click();
    await expect.poll(() => pathOf(page)).toBe(at("/admin/llms"));
    await expectRendered(page);
    await page.getByRole("link", { name: "← Back to setup" }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("step")).toBe("llms");
    await expect(page.getByRole("heading", { name: "LLMs", exact: true })).toBeVisible();
  });
});

test.describe("who gets the guide", () => {
  test("[ONBOARD-004] admins and builders see the setup guide; builders can't do People or Integrations", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const asAdmin = await admin.get<Progress>("/admin/setup");
    expect(asAdmin.steps.every((s) => !s.locked)).toBe(true);

    const builder = await apiAs("builder");
    const asBuilder = await builder.get<Progress>("/admin/setup");
    const locked = asBuilder.steps.filter((s) => s.locked).map((s) => s.key);
    expect(locked.sort()).toEqual(["integrations", "people"]);
    for (const step of asBuilder.steps.filter((s) => s.locked)) {
      expect(step, step.key).toMatchObject({ count: 0, items: [] });
    }

    const page = await pageAs("builder");
    await page.goto(at("/admin/wings"));
    await expectRendered(page);
    await page.getByRole("navigation").getByRole("link", { name: "Setup guide" }).first().click();
    await expect.poll(() => pathOf(page)).toBe(at("/admin/onboarding"));
    await expect(stepButton(page, "wings")).toBeVisible();
    await stepButton(page, "people").click();
    await expect(page.getByText("An admin of your organization does this step.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Add User" })).toHaveCount(0);

    const adminPage = await pageAs("tenantAdmin");
    await adminPage.goto(`${at("/admin/onboarding")}?step=people`);
    await expect(adminPage.getByRole("button", { name: "Add User" })).toBeVisible();
  });

  for (const role of ["supportL1", "supportL2", "member"] as const) {
    test(`[ONBOARD-004] ${role} doesn't get the setup guide`, async ({ pageAs, apiAs }) => {
      const api = await apiAs(role);
      await api.refused("GET", "/admin/setup", 403);
      const page = await pageAs(role);
      await page.goto(at("/admin/onboarding"));
      await expect.poll(() => pathOf(page), { timeout: 20_000 }).not.toBe(at("/admin/onboarding"));
      await expect(page.getByRole("link", { name: "Setup guide" })).toHaveCount(0);
      await expect(page.getByText("to start building.")).toHaveCount(0);
    });
  }
});
