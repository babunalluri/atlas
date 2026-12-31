/**
 * Organizations, as the platform admin runs them: the list and its counters, making,
 * renaming, turning off and on, opening an organization's workspace; its people (one
 * by one and in bulk); copying wings, teams, flows and models from another organization;
 * its own sign-in (OIDC and SAML, through stand-in identity providers that never leave
 * this machine); embedding its workspace in its own app; its wallet, feature switches
 * and sign-up domains. An organization's identity provider never signs in a platform
 * admin or another organization's people. Every test makes organizations of its own.
 */
import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";

import { PASSWORD } from "../../support/accounts";
import type { Api } from "../../support/api";
import { publishedAgent, publishedFlow, publishedTeam, unique, wing } from "../../support/build";
import { API_URL, WEB_URL } from "../../support/env";
import { at, expect, expectRendered, pathOf, test } from "../../support/fixtures";
import { orgIssuer, orgOidcProvider, postSaml, samlIdp, samlProvider, samlResponse, standInProvider, type SamlAccount } from "../../support/idp";

type Org = { id: string; name: string; slug: string; is_active: boolean; members: number; signup_enabled: boolean };
type Made = { org: Org; owner: { email: string }; ownerApi: Api; tag: string; domain: string };
type Session = { access_token: string; user: { id: string; email: string; org_role: string | null; platform_admin: boolean } };

const AUTH = { "x-atlas-auth": "1" };
const DIDNT_COMPLETE = "Sign-in with that provider didn't complete. Try again.";
const NO_SSO = "That organization doesn't offer single sign-on.";

async function expectDetail(api: Api, method: string, path: string, data: unknown, status: number, detail?: string) {
  const response = await api.raw(method, path, { data });
  const text = await response.text();
  expect(response.status(), `${method} ${path}: ${text}`).toBe(status);
  if (detail !== undefined) expect((JSON.parse(text) as { detail: unknown }).detail).toBe(detail);
}

/** A new organization with an owner (an admin with the seeded password), at a domain of its own. */
async function newOrg(platform: Api, apiAs: (who: { email: string }) => Promise<Api>, label = "Org"): Promise<Made> {
  const tag = unique("o").slice(-8).replace(/-/g, "");
  const domain = `org-${tag}.example.com`;
  const owner = { email: `owner@${domain}` };
  const org = await platform.post<Org>("/admin/platform/organizations", { name: `${label} ${tag}`, owner_email: owner.email, owner_name: `Owner ${tag}`, owner_password: PASSWORD }, 201);
  return { org, owner, ownerApi: await apiAs(owner), tag, domain };
}

function freshIp(): string {
  return `198.51.100.${Math.floor(Math.random() * 250) + 1}`;
}

/** The sign-in dialog's single sign-on: the organization's short name, then Continue. */
async function singleSignOn(page: Page, slug: string): Promise<void> {
  await page.setExtraHTTPHeaders({ "x-forwarded-for": freshIp() });
  await page.goto(`${at("")}?signin=1`);
  await page.getByRole("button", { name: "Single sign-on" }).click();
  await page.getByLabel("Organization").fill(slug);
  await page.getByRole("button", { name: "Continue" }).click();
}

/** Who this browser is signed in as (its refresh cookie), or null. */
async function whoIsSignedIn(page: Page): Promise<Session["user"] | null> {
  const response = await page.request.post(`${API_URL}/auth/refresh`, { headers: AUTH });
  return response.ok() ? ((await response.json()) as Session).user : null;
}

async function expectSignedInAs(page: Page, email: string): Promise<Session["user"]> {
  // Back on the app (not the IdP's hand-off page on the API), past the sign-in page.
  await expect.poll(() => new URL(page.url()).origin === new URL(WEB_URL).origin && pathOf(page) !== at(""), { timeout: 20_000 }).toBe(true);
  const user = await whoIsSignedIn(page);
  expect(user?.email).toBe(email);
  return user!;
}

async function expectRefused(page: Page): Promise<void> {
  await expect(page.getByText(DIDNT_COMPLETE)).toBeVisible({ timeout: 20_000 });
  expect(pathOf(page)).toBe(at(""));
  expect(await whoIsSignedIn(page)).toBeNull();
}

async function freshPage(browser: { newContext: () => Promise<BrowserContext> }): Promise<Page> {
  return (await browser.newContext()).newPage();
}

async function oidcSettings(platform: Api, orgId: string, realm: string, extra: Record<string, unknown> = {}) {
  return platform.put(`/admin/platform/organizations/${orgId}/oidc`, { enabled: true, issuer: orgIssuer(realm), client_id: `client-${realm}`, ...extra });
}

async function samlSettings(platform: Api, request: APIRequestContext, orgId: string, extra: Record<string, unknown> = {}) {
  const idp = await samlIdp(request);
  return platform.put(`/admin/platform/organizations/${orgId}/saml`, {
    enabled: true,
    idp_entity_id: idp.entity_id,
    idp_sso_url: idp.sso_url,
    idp_slo_url: idp.slo_url,
    idp_cert_pem: idp.certificate,
    want_assertions_signed: true,
    want_response_signed: false,
    ...extra,
  });
}

function tab(page: Page, name: string) {
  return page.getByRole("tablist", { name: "Organization" }).getByRole("tab", { name, exact: true });
}

function panel(page: Page) {
  return page.getByRole("tabpanel");
}

test.describe("the organizations list", () => {
  test("[ORGS-001] make, rename, turn off and on, and open organizations; what the API checks", async ({ pageAs, apiAs, browser }) => {
    const platform = await apiAs("platformAdmin");
    const tag = unique("n").slice(-8).replace(/-/g, "");
    const page = await pageAs("platformAdmin");
    await page.goto(at("/admin/organizations"));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "Organizations", level: 1 })).toBeVisible();
    const counts = page.getByLabel("Organization counts");
    await expect(counts.getByRole("term")).toHaveText(["Total organizations", "Active", "Inactive", "Total members"]);
    const summary = await platform.get<{ total: number; active: number; inactive: number; members: number }>("/admin/platform/organizations/summary");
    expect(summary.total).toBe(summary.active + summary.inactive);
    expect(summary.total).toBeGreaterThan(1);

    // A new organization with its owner, from the dialog.
    const ownerEmail = `owner@made-${tag}.example.com`;
    await page.getByRole("button", { name: "New organization" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "New organization" })).toBeVisible();
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(dialog.getByText("Enter a name.")).toBeVisible();
    await dialog.getByLabel("Name", { exact: true }).fill(`Made ${tag}`);
    await expect(dialog.getByLabel("Owner password")).toHaveCount(0);
    await dialog.getByLabel("Owner email").fill(ownerEmail);
    await dialog.getByLabel("Owner name").fill(`Made Owner ${tag}`);
    await dialog.getByLabel("Owner password").fill("short");
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(dialog.getByText("An owner needs a password of at least 8 characters.")).toBeVisible();
    await dialog.getByLabel("Owner password").fill(PASSWORD);
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("status")).toHaveText(`Made ${tag} created`);
    const slug = `made-${tag}`;
    const list = page.getByRole("list", { name: "Organizations" });
    await page.getByLabel("Search organizations").fill(slug);
    await expect(list.getByRole("listitem")).toHaveCount(1);
    const row = list.getByRole("listitem").first();
    await expect(row).toContainText(`/${slug}`);
    await expect(row).toContainText("Active");
    const made = (await platform.get<Org[]>("/admin/platform/organizations")).find((org) => org.slug === slug)!;
    expect(made).toMatchObject({ name: `Made ${tag}`, is_active: true, members: 1, signup_enabled: false });
    expect(await platform.get(`/admin/platform/organizations/${made.id}`)).toMatchObject({ id: made.id, slug });
    // The owner signs in and runs it.
    const owner = await apiAs({ email: ownerEmail });
    expect((await owner.get<{ email: string; role: string }[]>("/admin/users")).map((person) => [person.email, person.role])).toEqual([[ownerEmail, "tenant_admin"]]);
    await page.getByLabel("Search organizations").fill("nothing-like-this-anywhere");
    await expect(page.getByText("No organizations match.")).toBeVisible();
    await page.getByLabel("Search organizations").fill(`made ${tag}`.toUpperCase());
    await expect(list.getByRole("listitem")).toHaveCount(1);

    // Rename: the address stays.
    await page.getByRole("button", { name: `Rename Made ${tag}` }).click();
    const rename = page.getByRole("dialog");
    await expect(rename.getByText(`The web address (/${slug}) stays the same.`)).toBeVisible();
    await rename.getByLabel("Name").fill("");
    await rename.getByRole("button", { name: "Save" }).click();
    await expect(rename.getByText("Enter a name.")).toBeVisible();
    await rename.getByLabel("Name").fill(`Renamed ${tag}`);
    await rename.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status")).toHaveText(`Renamed to Renamed ${tag}`);
    await page.getByLabel("Search organizations").fill(slug);
    await expect(row).toContainText(`Renamed ${tag}`);
    await expect(row).toContainText(`/${slug}`);

    // Turned off: nobody in it gets in, a session already open included.
    await page.getByRole("button", { name: `Make Renamed ${tag} inactive` }).click();
    await expect(page.getByRole("status")).toHaveText(`Renamed ${tag} is now inactive`);
    await expect(row).toContainText("Inactive");
    await expect(page.getByRole("button", { name: `Open Renamed ${tag} workspace` })).toBeDisabled();
    await owner.refused("GET", "/admin/users", 403);
    // Signing in again is refused like a wrong password; the open session says why it stopped.
    const again = await page.request.post(`${API_URL}/e2e/sign-in`, { data: { email: ownerEmail, password: PASSWORD } });
    expect(again.status()).toBe(401);
    expect(((await (await owner.raw("GET", "/admin/users")).json()) as { detail: string }).detail).toBe("This organization is inactive");
    // Its page says so.
    await page.getByRole("link", { name: `Manage Renamed ${tag}` }).click();
    await expect(page.getByRole("heading", { name: `Renamed ${tag}`, level: 1 })).toBeVisible();
    await expect(page.getByText("This organization is inactive: nobody in it can sign in, and its members, wings and wallet can't be changed until it is made active again.")).toBeVisible();
    await expect(page.getByText("Inactive", { exact: true })).toBeVisible();
    // Tabs keep their place in the address.
    await tab(page, "OIDC SSO").click();
    await expect.poll(() => new URL(page.url()).searchParams.get("tab")).toBe("oidc");
    await page.reload();
    await expectRendered(page);
    await expect(tab(page, "OIDC SSO")).toHaveAttribute("aria-selected", "true");
    await tab(page, "Members").click();
    await expect.poll(() => new URL(page.url()).searchParams.get("tab")).toBeNull();
    // The back link (the sidebar has one too).
    await page.locator('a[aria-label="Organizations"]').click();
    await expect(page.getByRole("heading", { name: "Organizations", level: 1 })).toBeVisible();
    await page.getByLabel("Search organizations").fill(slug);
    await page.getByRole("button", { name: `Make Renamed ${tag} active` }).click();
    await expect(page.getByRole("status")).toHaveText(`Renamed ${tag} is now active`);
    const back = await apiAs({ email: ownerEmail });
    expect((await back.get<unknown[]>("/admin/users")).length).toBe(1);

    // Open its workspace: the platform admin works in it.
    await page.getByRole("button", { name: `Open Renamed ${tag} workspace` }).click();
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at("/admin/teams"));
    expect((await page.context().cookies()).some((cookie) => cookie.value === made.id)).toBe(true);

    // What the API checks.
    await expectDetail(platform, "POST", "/admin/platform/organizations", { name: `Made ${tag}` }, 409, "An organization with this slug already exists");
    await expectDetail(platform, "POST", "/admin/platform/organizations", { name: "Has owner", slug: `has-owner-${tag}`, owner_email: `x@${tag}.example.com` }, 400, "An owner needs a password");
    await expectDetail(platform, "POST", "/admin/platform/organizations", { name: "Bad", slug: "Not A Slug!" }, 400, "Slug must be 2-64 chars of lowercase letters, digits, and hyphens");
    await expectDetail(platform, "POST", "/admin/platform/organizations", { name: "Taken owner", slug: `taken-${tag}`, owner_email: ownerEmail, owner_password: PASSWORD }, 409, "This email is already in use.");
    await expectDetail(platform, "POST", "/admin/platform/organizations", { name: "" }, 422);
    await expectDetail(platform, "GET", "/admin/platform/organizations/00000000-0000-0000-0000-000000000000", undefined, 404, "Organization not found");
    await expectDetail(platform, "PATCH", "/admin/platform/organizations/00000000-0000-0000-0000-000000000000", { name: "x" }, 404, "Organization not found");
    await expectDetail(platform, "GET", "/admin/platform/organizations/not-a-uuid", undefined, 422);
    // An organization without an owner yet; one made through the tenants route.
    const bare = await platform.post<Org>("/admin/platform/organizations", { name: `Bare ${tag}` }, 201);
    expect(bare).toMatchObject({ slug: `bare-${tag}`, members: 0 });
    const tenantOwner = `tenant-owner@tenant-${tag}.example.com`;
    const tenant = await platform.post<{ id: string; slug: string; owner_email: string }>(
      "/admin/platform/tenants",
      { name: `Tenant ${tag}`, slug: `tenant-${tag}`, auth_org_id: `org_tenant_${tag}`, owner_email: tenantOwner, owner_password: PASSWORD },
      201,
    );
    expect(tenant).toMatchObject({ slug: `tenant-${tag}`, owner_email: tenantOwner });
    await expectDetail(platform, "POST", "/admin/platform/tenants", { name: "Again", slug: `tenant-${tag}`, auth_org_id: `org_other_${tag}`, owner_email: `o@x-${tag}.example.com`, owner_password: PASSWORD }, 409, "A tenant with this slug or organization already exists");
    expect((await platform.patch<{ name: string }>(`/admin/platform/tenants/${tenant.id}`, { name: `Tenant renamed ${tag}` })).name).toBe(`Tenant renamed ${tag}`);
    await expectDetail(platform, "PATCH", "/admin/platform/tenants/00000000-0000-0000-0000-000000000000", { name: "x" }, 404, "Tenant not found");
    expect((await platform.get<{ id: string }[]>("/admin/platform/tenants")).some((row) => row.id === tenant.id)).toBe(true);
    await expectDetail(platform, "POST", `/admin/platform/tenants/${bare.id}/enter`, undefined, 200);
    // Only platform admins.
    for (const who of ["tenantAdmin", "member"] as const) {
      const api = await apiAs(who);
      await api.refused("GET", "/admin/platform/organizations", 403);
      await api.refused("POST", "/admin/platform/organizations", 403, { name: "Mine" });
      await api.refused("PATCH", `/admin/platform/organizations/${made.id}`, 403, { is_active: false });
    }
    const signedOut = await freshPage(browser);
    expect((await signedOut.request.get(`${API_URL}/admin/platform/organizations`)).status()).toBe(401);
  });
});

test.describe("an organization's people and what it runs", () => {
  test("[ORGS-002] the Members tab adds, turns off, turns on and removes people, and uploads many from a CSV", async ({ pageAs, apiAs }) => {
    const platform = await apiAs("platformAdmin");
    const made = await newOrg(platform, apiAs, "People");
    const page = await pageAs("platformAdmin");
    await page.goto(at(`/admin/organizations/${made.org.id}`));
    await expectRendered(page);
    const members = panel(page).getByRole("list", { name: "Members" });
    await expect(members.getByRole("listitem")).toHaveCount(1);
    await expect(members.getByRole("listitem").first()).toContainText(made.owner.email);
    await expect(members.getByRole("listitem").first()).toContainText("Admin");

    // One person, invited.
    await panel(page).getByRole("button", { name: "Add user" }).click();
    let dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: `Add someone to ${made.org.name}` })).toBeVisible();
    await expect(dialog.getByText("They get an invitation to set their own password.")).toBeVisible();
    await dialog.getByRole("button", { name: "Add" }).click();
    await expect(dialog.getByText("Enter an email.")).toBeVisible();
    await dialog.getByLabel("Email").fill(`amy@${made.domain}`);
    await dialog.getByLabel("Name").fill(`Amy ${made.tag}`);
    await dialog.getByLabel("Role").selectOption({ label: "Builder" });
    await dialog.getByRole("button", { name: "Add" }).click();
    await expect(panel(page).getByRole("status")).toContainText(`Amy ${made.tag} added`);
    const amy = members.getByRole("listitem").filter({ hasText: `amy@${made.domain}` });
    await expect(amy).toContainText("Builder");
    await expect(amy).toContainText("pending");
    const listed = await made.ownerApi.get<{ email: string; role: string }[]>("/admin/users");
    expect(listed.find((person) => person.email === `amy@${made.domain}`)).toMatchObject({ role: "builder" });
    // Turned off and on, then removed.
    await panel(page).getByRole("button", { name: `Disable Amy ${made.tag}` }).click();
    await expect(panel(page).getByRole("status")).toHaveText(`Amy ${made.tag} disabled`);
    await panel(page).getByRole("button", { name: `Enable Amy ${made.tag}` }).click();
    await expect(panel(page).getByRole("status")).toHaveText(`Amy ${made.tag} enabled`);
    page.once("dialog", (confirm) => {
      expect(confirm.message()).toBe(`Remove Amy ${made.tag} from ${made.org.name}?`);
      void confirm.accept();
    });
    await panel(page).getByRole("button", { name: `Remove Amy ${made.tag}` }).click();
    await expect(panel(page).getByRole("status")).toHaveText(`Amy ${made.tag} removed`);
    await expect(amy).toHaveCount(0);

    // Many people from a CSV; each row stands alone.
    await panel(page).getByRole("button", { name: "Bulk upload" }).click();
    dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: `Bulk upload to ${made.org.name}` })).toBeVisible();
    await expect(dialog.getByRole("link", { name: "Template" })).toHaveAttribute("download", "atlas-people.csv");
    await expect(dialog.getByRole("button", { name: "Upload" })).toBeDisabled();
    await dialog.getByLabel("…or paste it").fill("username,department\nNobody,Sales\n");
    await dialog.getByRole("button", { name: "Upload" }).click();
    await expect(dialog.getByText("The header needs an email column.")).toBeVisible();
    await dialog.getByLabel("…or paste it").fill(
      [
        "username,email,department,designation,permissions,send_email",
        `Bo ${made.tag},bo@${made.domain},Sales,Lead,builder,false`,
        `Cy ${made.tag},cy@${made.domain},Support,,user,false`,
        `Owner again,${made.owner.email},,,user,false`,
      ].join("\n"),
    );
    await dialog.getByRole("button", { name: "Upload" }).click();
    await expect(dialog.getByText("2 added, 1 not added.")).toBeVisible();
    const results = dialog.getByRole("list", { name: "Upload results" });
    await expect(results.getByRole("listitem")).toHaveCount(3);
    await expect(results.getByRole("listitem").nth(2)).toContainText(`3. ${made.owner.email}`);
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(members.getByRole("listitem")).toHaveCount(3);
    await expect(members.getByRole("listitem").filter({ hasText: `bo@${made.domain}` })).toContainText("Builder");
    await expect(members.getByRole("listitem").filter({ hasText: `cy@${made.domain}` })).toContainText("Member");
    await panel(page).getByLabel("Search members").fill(`cy ${made.tag}`);
    await expect(members.getByRole("listitem")).toHaveCount(1);
    await panel(page).getByLabel("Search members").fill("nobody-like-this");
    await expect(panel(page).getByText("Nobody matches.")).toBeVisible();
    // The org's own admin sees the same people.
    expect((await made.ownerApi.get<{ email: string }[]>("/admin/users")).map((person) => person.email).sort()).toEqual([`bo@${made.domain}`, `cy@${made.domain}`, made.owner.email].sort());
  });

  test("[ORGS-003] copy wings, teams and flows, and models, from another organization: as drafts, without credentials or keys", async ({ pageAs, apiAs }) => {
    const platform = await apiAs("platformAdmin");
    const source = await newOrg(platform, apiAs, "Source");
    const destination = await newOrg(platform, apiAs, "Destination");
    // What the source runs: a wing with a team, a flow, and a model with its key.
    const agent = await publishedAgent(source.ownerApi, `Agent ${source.tag}`);
    const team = await publishedTeam(source.ownerApi, agent.id, `Desk ${source.tag}`);
    const flow = await publishedFlow(source.ownerApi, agent.id, `Flow ${source.tag}`);
    const desk = await wing(source.ownerApi, { name: `Wing ${source.tag}`, members: [{ target_type: "team", config_id: team.id }] });
    await source.ownerApi.post("/admin/llms", { nickname: `Model ${source.tag}`, provider: "openai", model_name: "gpt-4.1-mini", api_key: `sk-${source.tag}` }, 201);

    const page = await pageAs("platformAdmin");
    await page.goto(at(`/admin/organizations/${destination.org.id}?tab=wings`));
    await expectRendered(page);
    await expect(panel(page).getByText(`0 wings, 0 teams and 0 flows in ${destination.org.name}.`)).toBeVisible();
    await expect(panel(page).getByText("Copies arrive as drafts, with the agents, tools and knowledge they need. Credentials, model keys and documents stay behind, and nobody is given access yet.")).toBeVisible();
    const from = panel(page).getByLabel("From");
    await expect(from.locator("option", { hasText: destination.org.name })).toHaveCount(0);
    await from.selectOption({ label: source.org.name });
    const items = panel(page).getByRole("list", { name: "Importable items" });
    await expect(items.getByRole("listitem")).toHaveCount(3);
    await expect(items.getByRole("listitem").filter({ hasText: desk.name })).toContainText("wing");
    await expect(items.getByRole("listitem").filter({ hasText: team.name })).toContainText("published");
    await expect(items.getByRole("listitem").filter({ hasText: flow.name })).toContainText("flow");
    await expect(panel(page).getByRole("button", { name: "Import", exact: true })).toBeDisabled();
    await items.getByRole("listitem").filter({ hasText: desk.name }).getByRole("checkbox").check();
    await items.getByRole("listitem").filter({ hasText: flow.name }).getByRole("checkbox").check();
    await panel(page).getByRole("button", { name: "Import 2" }).click();
    await expect(panel(page).getByRole("status")).toContainText(/^Imported .*1 wing.* as drafts\./);
    await expect(panel(page).getByText(/1 wing, \d+ teams? and 1 flow in /)).toBeVisible();
    await expect(panel(page).getByRole("list", { name: "Wings" })).toContainText(desk.name);
    // In the destination: drafts nobody has access to.
    const wings = (await destination.ownerApi.get<{ items: { name: string; status: string }[] }>("/admin/wings")).items;
    expect(wings.map((row) => [row.name, row.status])).toEqual([[desk.name, "draft"]]);
    const flows = await destination.ownerApi.get<{ name: string; published_version_id: string | null }[]>("/admin/workflows");
    expect(flows.find((row) => row.name === flow.name)?.published_version_id ?? null).toBeNull();

    // Models: the settings, never the key.
    await tab(page, "LLMs").click();
    await expect(panel(page).getByText("The model settings are copied; API keys never leave their organization.")).toBeVisible();
    await panel(page).getByLabel("From").selectOption({ label: source.org.name });
    const importable = panel(page).getByRole("list", { name: "Importable models" });
    await importable.getByRole("listitem").filter({ hasText: `Model ${source.tag}` }).getByRole("checkbox").check();
    await panel(page).getByRole("button", { name: "Import", exact: true }).click();
    await expect(panel(page).getByRole("status")).toContainText(`Model ${source.tag}: add this organization's API key (keys are not copied)`);
    const models = panel(page).getByRole("list", { name: "Models", exact: true });
    await expect(models.getByRole("listitem").filter({ hasText: `Model ${source.tag}` })).toContainText("No key");
    await expect(models.getByRole("listitem").filter({ hasText: `Model ${source.tag}` })).toContainText("openai · gpt-4.1-mini");
    const sourceModels = await platform.get<{ nickname: string; has_key: boolean }[]>(`/admin/platform/organizations/${source.org.id}/llms`);
    expect(sourceModels.find((row) => row.nickname === `Model ${source.tag}`)?.has_key).toBe(true);
    // A second copy gets a name of its own.
    const modelId = (sourceModels as unknown as { id: string; nickname: string }[]).find((row) => row.nickname === `Model ${source.tag}`)!.id;
    await platform.post(`/admin/platform/organizations/${destination.org.id}/import-llms`, { source_id: source.org.id, llm_ids: [modelId] }, 200);
    const destinationModels = await platform.get<{ nickname: string }[]>(`/admin/platform/organizations/${destination.org.id}/llms`);
    expect(destinationModels.map((row) => row.nickname)).toEqual(expect.arrayContaining([`Model ${source.tag}`, `Model ${source.tag} (2)`]));

    // What the API checks.
    await expectDetail(platform, "POST", `/admin/platform/organizations/${destination.org.id}/import-llms`, { source_id: destination.org.id, llm_ids: [modelId] }, 400, "Pick another organization to import from");
    await expectDetail(platform, "POST", `/admin/platform/organizations/${destination.org.id}/import-llms`, { source_id: "00000000-0000-0000-0000-000000000000", llm_ids: [modelId] }, 404, "Organization not found");
    await expectDetail(platform, "POST", `/admin/platform/organizations/${destination.org.id}/import-llms`, { source_id: source.org.id, llm_ids: ["00000000-0000-0000-0000-000000000000"] }, 404, "No such models in that organization");
    await expectDetail(platform, "POST", "/admin/platform/tenants/import", { source_tenant_id: source.org.id, destination_tenant_id: source.org.id, team_ids: [team.id] }, 422);
    await expectDetail(platform, "POST", "/admin/platform/tenants/import", { source_tenant_id: source.org.id, destination_tenant_id: destination.org.id }, 422);
    await platform.patch(`/admin/platform/organizations/${source.org.id}`, { is_active: false });
    await expectDetail(platform, "GET", `/admin/platform/tenants/${source.org.id}/catalog`, undefined, 404, "Active tenant not found");
    await expectDetail(platform, "POST", "/admin/platform/tenants/import", { source_tenant_id: source.org.id, destination_tenant_id: destination.org.id, team_ids: [team.id] }, 404, "Active source tenant not found");
    // An inactive organization isn't offered as a source.
    await page.reload();
    await expectRendered(page);
    await expect(panel(page).getByLabel("From").locator("option", { hasText: source.org.name })).toHaveCount(0);
    await platform.patch(`/admin/platform/organizations/${source.org.id}`, { is_active: true });
  });
});

test.describe("an organization's own sign-in", () => {
  test("[ORGS-004] OIDC: set up and check discovery on the tab, turn on, and people sign in through the organization's IdP", async ({ pageAs, apiAs, browser }) => {
    const platform = await apiAs("platformAdmin");
    const made = await newOrg(platform, apiAs, "Oidc");
    const realm = `realm-${made.tag}`;
    const page = await pageAs("platformAdmin");
    await page.goto(at(`/admin/organizations/${made.org.id}?tab=oidc`));
    await expectRendered(page);
    await expect(panel(page)).toContainText(`${API_URL}/auth/org/${made.org.slug}/oidc/callback`);
    await expect(panel(page)).toContainText(`${API_URL}/auth/org/${made.org.slug}/oidc/start`);
    await expect(panel(page).getByRole("button", { name: "Remove OIDC" })).toHaveCount(0);
    await expect(panel(page).locator("#oidc-scopes")).toHaveValue("openid email profile");
    // Check discovery: the right issuer, one naming another issuer, one with none, an http address.
    const check = panel(page).getByRole("button", { name: "Check discovery" });
    await expect(check).toBeDisabled();
    for (const [issuer, outcome] of [
      [orgIssuer("wrong-issuer"), "Discovery failed: Discovery names a different issuer"],
      [orgIssuer("missing"), "Discovery failed: Discovery answered 404"],
      ["http://sso.e2e.example/plain", "Discovery failed: Use an https:// address"],
      [orgIssuer(realm), "Discovery works: 5 endpoints found"],
    ] as const) {
      await panel(page).locator("#oidc-issuer").fill(issuer);
      await check.click();
      await expect(panel(page).getByText(outcome)).toBeVisible();
    }
    expect(await platform.post(`/admin/platform/organizations/${made.org.id}/oidc/check`, { issuer: `${orgIssuer(realm)}/` }, 200)).toMatchObject({ ok: true, issuer: orgIssuer(realm), error: null });
    // Save it, on, with a secret.
    await panel(page).locator("#oidc-client").fill(`client-${realm}`);
    await panel(page).locator("#oidc-secret").fill("a-client-secret");
    await panel(page).getByRole("switch", { name: "Enabled" }).click();
    await panel(page).getByRole("switch", { name: "Keep the provider's tokens" }).click();
    await panel(page).getByRole("button", { name: "Save" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("OIDC settings saved");
    await expect(panel(page).getByText("Saved — type to replace")).toBeVisible();
    const saved = await platform.get<Record<string, unknown>>(`/admin/platform/organizations/${made.org.id}/oidc`);
    expect(saved).toMatchObject({ configured: true, enabled: true, issuer: orgIssuer(realm), client_id: `client-${realm}`, has_client_secret: true, keep_tokens: true, subject_claim: "email" });
    expect(JSON.stringify(saved)).not.toContain("a-client-secret");
    expect(await (await page.request.get(`${API_URL}/auth/sso/options?org=${made.org.slug.toUpperCase()}`)).json()).toEqual({ oidc: true, saml: false });

    // The owner signs in through the org's IdP from the sign-in dialog.
    const visitor = await freshPage(browser);
    const seen: string[] = [];
    await orgOidcProvider(visitor.context(), { email: made.owner.email, email_verified: true, name: "Owner" }, { seen });
    await singleSignOn(visitor, made.org.slug);
    const owner = await expectSignedInAs(visitor, made.owner.email);
    const asked = new URL(seen[0]);
    expect(`${asked.origin}${asked.pathname}`).toBe(`${orgIssuer(realm)}/authorize`);
    expect(asked.searchParams.get("client_id")).toBe(`client-${realm}`);
    expect(asked.searchParams.get("redirect_uri")).toBe(`${API_URL}/auth/org/${made.org.slug}/oidc/callback`);
    expect(asked.searchParams.get("code_challenge_method")).toBe("S256");
    expect(asked.searchParams.get("scope")).toBe("openid email profile");
    // Their provider tokens are kept in their own vault, for their Python tools.
    const vault = await made.ownerApi.get<{ name: string }[]>(`/admin/vault/users/${owner.id}`);
    expect(vault.map((entry) => entry.name)).toEqual(expect.arrayContaining(["idp_access_token"]));

    // Refused: someone without an account, an unverified email, cancelling at the IdP.
    for (const [account, options] of [
      [{ email: `stranger@${made.domain}`, email_verified: true }, {}],
      [{ email: made.owner.email, email_verified: false }, {}],
      [null, { deny: true }],
    ] as const) {
      const other = await freshPage(browser);
      await orgOidcProvider(other.context(), account, options);
      await singleSignOn(other, made.org.slug);
      await expectRefused(other);
    }
    // New people at the org's domain may join, when it says so.
    await panel(page).getByRole("switch", { name: "Let new people join" }).click();
    await panel(page).locator("#oidc-domains").fill(made.domain);
    await panel(page).locator("#oidc-role").selectOption({ label: "Builder" });
    await panel(page).getByRole("button", { name: "Save" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("OIDC settings saved");
    const joiner = await freshPage(browser);
    await orgOidcProvider(joiner.context(), { email: `newbie@${made.domain}`, email_verified: true, name: `Newbie ${made.tag}` });
    await singleSignOn(joiner, made.org.slug);
    await expectSignedInAs(joiner, `newbie@${made.domain}`);
    expect((await made.ownerApi.get<{ email: string; role: string }[]>("/admin/users")).find((person) => person.email === `newbie@${made.domain}`)).toMatchObject({ role: "builder" });
    // Only its domains.
    const outsider = await freshPage(browser);
    await orgOidcProvider(outsider.context(), { email: `someone@elsewhere-${made.tag}.example.com`, email_verified: true });
    await singleSignOn(outsider, made.org.slug);
    await expectRefused(outsider);

    // What the API checks.
    const base = { enabled: true, issuer: orgIssuer(realm), client_id: `client-${realm}` };
    for (const [body, detail] of [
      [{ ...base, issuer: "http://sso.e2e.example/x" }, "Use an https:// address"],
      [{ ...base, scopes: "email profile" }, "Scopes must include openid"],
      [{ ...base, endpoints: { userinfo: "https://x.example.com" } }, "Unknown endpoint: userinfo"],
      [{ ...base, extra_params: { redirect_uri: "https://evil.example.com" } }, "redirect_uri is set by Atlas and can't be forwarded"],
      [{ ...base, allow_signup: true, signup_domains: [] }, "Add the email domains that may sign up"],
      [{ ...base, allow_signup: true, signup_domains: ["gmail.com"] }, "gmail.com is a public mail domain: anyone could join. Use your own domain."],
    ] as const) {
      await expectDetail(platform, "PUT", `/admin/platform/organizations/${made.org.id}/oidc`, body, 400, detail);
    }
    // Turned off: not offered, and the start address is gone.
    await platform.put(`/admin/platform/organizations/${made.org.id}/oidc`, { ...base, enabled: false });
    const off = await freshPage(browser);
    await singleSignOn(off, made.org.slug);
    await expect(off.getByText(NO_SSO)).toBeVisible();
    expect((await off.request.get(`${API_URL}/auth/org/${made.org.slug}/oidc/start`, { maxRedirects: 0 })).status()).toBe(404);
    // The secret, then the whole setup, removed from the tab.
    await page.reload();
    await expectRendered(page);
    await panel(page).getByRole("button", { name: "Remove secret" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("OIDC settings saved");
    expect((await platform.get<{ has_client_secret: boolean }>(`/admin/platform/organizations/${made.org.id}/oidc`)).has_client_secret).toBe(false);
    await panel(page).getByRole("button", { name: "Remove OIDC" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("OIDC removed");
    expect((await platform.get<{ configured: boolean }>(`/admin/platform/organizations/${made.org.id}/oidc`)).configured).toBe(false);
    await expectDetail(platform, "DELETE", `/admin/platform/organizations/${made.org.id}/oidc`, undefined, 204);
  });

  test("[ORGS-005] SAML: metadata, set up on the tab, test sign-in while off, then people sign in; what a response must be", async ({ pageAs, apiAs, browser, request }) => {
    const platform = await apiAs("platformAdmin");
    const made = await newOrg(platform, apiAs, "Saml");
    const idp = await samlIdp(request);
    const base = `${API_URL}/auth/saml/${made.org.slug}`;
    const metadata = await request.get(`${base}/metadata`);
    expect(metadata.headers()["content-type"]).toContain("application/samlmetadata+xml");
    const xml = await metadata.text();
    expect(xml).toContain(`entityID="${base}/metadata"`);
    expect(xml).toContain(`Location="${base}/acs"`);
    expect(xml).toContain('WantAssertionsSigned="true"');

    const page = await pageAs("platformAdmin");
    await page.goto(at(`/admin/organizations/${made.org.id}?tab=saml`));
    await expectRendered(page);
    for (const value of [`${base}/metadata`, `${base}/acs`, `${base}/sls`, `${base}/login`]) await expect(panel(page)).toContainText(value);
    await panel(page).locator("#saml-entity").fill(idp.entity_id);
    await panel(page).locator("#saml-sso").fill(idp.sso_url);
    await panel(page).locator("#saml-slo").fill(idp.slo_url);
    await panel(page).locator("#saml-cert").fill("not a certificate at all");
    await panel(page).getByRole("button", { name: "Save" }).click();
    await expect(panel(page).getByText("400: That is not a PEM X.509 certificate")).toBeVisible();
    await panel(page).locator("#saml-cert").fill(idp.certificate);
    await panel(page).getByRole("button", { name: "Save" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("SAML settings saved");
    // Saved but off: not offered at sign-in; the test sign-in still works and signs nobody in.
    expect(await (await request.get(`${API_URL}/auth/sso/options?org=${made.org.slug}`)).json()).toEqual({ oidc: false, saml: false });
    await samlProvider(page.context(), { email: made.owner.email, first_name: "Owner" });
    const [testPage] = await Promise.all([page.context().waitForEvent("page"), panel(page).getByRole("link", { name: "Test sign-in" }).click()]);
    await expect(testPage.getByRole("heading", { name: "SAML test passed" })).toBeVisible({ timeout: 20_000 });
    await expect(testPage.getByText(`The IdP signed in ${made.owner.email}; Atlas accepted the response.`)).toBeVisible();
    await expect(testPage.getByText("Nobody was signed in.")).toBeVisible();
    await testPage.close();
    const tester = await freshPage(browser);
    await samlProvider(tester.context(), { email: made.owner.email }, { wrong_key: true });
    await tester.goto(`${base}/login?test=true`);
    await expect(tester.getByRole("heading", { name: "SAML test failed" })).toBeVisible({ timeout: 20_000 });
    await expect(tester.getByText(/Signature check failed/)).toBeVisible();

    // On: the owner signs in from the sign-in dialog, straight to the IdP.
    await panel(page).getByRole("switch", { name: "Enabled" }).click();
    await panel(page).getByRole("button", { name: "Save" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("SAML settings saved");
    const visitor = await freshPage(browser);
    const seen: string[] = [];
    await samlProvider(visitor.context(), { email: made.owner.email, first_name: "Owner", last_name: made.tag }, { seen });
    await singleSignOn(visitor, made.org.slug);
    await expectSignedInAs(visitor, made.owner.email);
    expect(seen[0].startsWith(`${idp.sso_url}?SAMLRequest=`)).toBe(true);
    // Single logout ends this sign-in.
    await visitor.goto(`${base}/sls`);
    await expect.poll(() => pathOf(visitor)).toBe(at(""));
    expect(await whoIsSignedIn(visitor)).toBeNull();

    // What a response must be: signed by the IdP's key, untouched, in time, from the IdP.
    for (const options of [{ signing: "none" as const }, { wrong_key: true }, { tamper_email: `boss@${made.domain}` }, { expired: true }, { issuer: "https://someone-else.e2e.example/saml" }]) {
      const other = await freshPage(browser);
      await samlProvider(other.context(), { email: made.owner.email }, options);
      await singleSignOn(other, made.org.slug);
      await expectRefused(other);
    }
    // A response for another browser's request (login CSRF) is refused.
    const thief = await freshPage(browser);
    const stolen: string[] = [];
    await samlProvider(thief.context(), { email: made.owner.email }, { seen: stolen });
    await thief.route(`${base}/acs`, (route) => route.abort());
    await singleSignOn(thief, made.org.slug);
    await expect.poll(() => stolen.length).toBe(1);
    const victim = await freshPage(browser);
    const answer = await samlResponse(request, { login_url: stolen[0], account: { email: made.owner.email } });
    await postSaml(victim, answer.acs_url, answer.saml_response, answer.relay_state);
    await expectRefused(victim);

    // Sign-ins started at the IdP: refused unless the org allows them; never twice with one response.
    const account: SamlAccount = { email: made.owner.email };
    const unsolicited = await freshPage(browser);
    const first = await samlResponse(request, { slug: made.org.slug, account });
    await postSaml(unsolicited, first.acs_url, first.saml_response);
    await expectRefused(unsolicited);
    await samlSettings(platform, request, made.org.id, { allow_idp_initiated: true });
    const allowed = await freshPage(browser);
    const second = await samlResponse(request, { slug: made.org.slug, account });
    await postSaml(allowed, second.acs_url, second.saml_response);
    await expectSignedInAs(allowed, made.owner.email);
    const replay = await freshPage(browser);
    await postSaml(replay, second.acs_url, second.saml_response);
    await expectRefused(replay);

    // Both OIDC and SAML on: the dialog asks which.
    await oidcSettings(platform, made.org.id, `realm-${made.tag}`);
    const both = await freshPage(browser);
    await samlProvider(both.context(), { email: made.owner.email });
    await singleSignOn(both, made.org.slug);
    await expect(both.getByRole("button", { name: "Continue with OpenID Connect" })).toBeVisible();
    await both.getByRole("button", { name: "Continue with SAML" }).click();
    await expectSignedInAs(both, made.owner.email);

    // What the API checks.
    const good = { enabled: true, idp_entity_id: idp.entity_id, idp_sso_url: idp.sso_url, idp_cert_pem: idp.certificate };
    for (const [body, detail] of [
      [{ ...good, want_assertions_signed: false, want_response_signed: false }, "Require a signed assertion, a signed response, or both"],
      [{ ...good, idp_sso_url: "http://sso.e2e.example/saml/sso" }, "Use an https:// address"],
      [{ ...good, idp_cert_pem: "x".repeat(40) }, "That is not a PEM X.509 certificate"],
    ] as const) {
      await expectDetail(platform, "PUT", `/admin/platform/organizations/${made.org.id}/saml`, body, 400, detail);
    }
    // A signed response instead of a signed assertion, when that's what the org asks for.
    await samlSettings(platform, request, made.org.id, { want_assertions_signed: false, want_response_signed: true });
    const responseSigned = await freshPage(browser);
    await samlProvider(responseSigned.context(), { email: made.owner.email }, { signing: "response" });
    await responseSigned.goto(`${base}/login?return_to=%2F`);
    await expectSignedInAs(responseSigned, made.owner.email);
    // Removed from the tab.
    await page.reload();
    await expectRendered(page);
    await panel(page).getByRole("button", { name: "Remove SAML" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("SAML removed");
    expect((await request.get(`${base}/login`, { maxRedirects: 0 })).status()).toBe(404);
  });

  test("[ORGS-006] embedding: allowed origins, sign-in with the app's token through its verify URL, or with an OIDC ID token", async ({ pageAs, apiAs, standins, request }) => {
    const platform = await apiAs("platformAdmin");
    const made = await newOrg(platform, apiAs, "Embed");
    const verifyHost = `verify-${made.tag}.e2e.example`;
    await standins.fixtures({ site_hosts: { [verifyHost]: { "/api/me": { body: JSON.stringify({ user: { email: made.owner.email.toUpperCase() } }), content_type: "application/json" }, "/denied": { status: 401, body: "{}", content_type: "application/json" }, "/broken": { status: 500, body: "oops" } } } });
    const page = await pageAs("platformAdmin");
    await page.goto(at(`/admin/organizations/${made.org.id}?tab=embed`));
    await expectRendered(page);
    await expect(panel(page)).toContainText(`/en/embed/workspace/${made.org.slug}`);
    const origins = panel(page).locator("#embed-origins");
    await origins.fill("https://*.example.com");
    await panel(page).getByRole("button", { name: "Save" }).click();
    await expect(panel(page).getByText("400: https://*.example.com is not an origin (like https://app.example.com)")).toBeVisible();
    await origins.fill("http://app.example.com");
    await panel(page).getByRole("button", { name: "Save" }).click();
    await expect(panel(page).getByText("400: http://app.example.com must use https (http only on localhost)")).toBeVisible();
    await origins.fill("https://app.example.com/\nhttp://localhost:4000");
    await panel(page).getByRole("switch", { name: "Sign in with the app's token" }).click();
    await panel(page).getByRole("button", { name: "Save" }).click();
    await expect(panel(page).getByText("400: Token sign-in needs a verify URL")).toBeVisible();
    await panel(page).locator("#embed-verify").fill(`https://${verifyHost}/api/me`);
    await panel(page).locator("#embed-field").fill("user.email");
    await panel(page).locator("#embed-headers").fill("X-Api-Key: app-secret-key");
    await panel(page).getByRole("button", { name: "Save" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("Embed settings saved");
    await expect(panel(page).getByText("Saved: X-Api-Key — type to replace")).toBeVisible();
    const saved = await platform.get<Record<string, unknown>>(`/admin/platform/organizations/${made.org.id}/embed`);
    expect(saved).toMatchObject({ configured: true, allowed_origins: ["https://app.example.com", "http://localhost:4000"], token_signin: true, verify_method: "GET", lowercase_user_id: true, header_names: ["X-Api-Key"], id_token_signin: false });
    expect(JSON.stringify(saved)).not.toContain("app-secret-key");
    expect(await (await request.get(`${API_URL}/auth/embed/${made.org.slug}/config`)).json()).toEqual({ org: made.org.slug, name: made.org.name, allowed_origins: ["https://app.example.com", "http://localhost:4000"], token_signin: true, id_token_signin: false });

    // The app's token: Atlas asks the verify URL who it is.
    const signIn = (data: Record<string, unknown>, headers: Record<string, string> = AUTH) => request.post(`${API_URL}/auth/embed/${made.org.slug}/sign-in`, { data, headers });
    const ok = await signIn({ token: "app-session-token" });
    expect(ok.status(), await ok.text()).toBe(200);
    const session = (await ok.json()) as Session & { org: string };
    expect(session.user.email).toBe(made.owner.email);
    expect(session.org).toBe(made.org.slug);
    expect((await request.get(`${API_URL}/admin/users`, { headers: { Authorization: `Bearer ${session.access_token}` } })).status()).toBe(200);
    const asked = (await standins.outbox("site")).filter((entry) => JSON.stringify(entry).includes(verifyHost));
    expect(asked.length).toBeGreaterThan(0);
    expect((await signIn({ token: "x" }, {})).status()).toBeGreaterThanOrEqual(400);
    // Not signed in at the app, the app broken, or someone who isn't one of its people.
    await platform.put(`/admin/platform/organizations/${made.org.id}/embed`, { allowed_origins: ["https://app.example.com"], token_signin: true, verify_url: `https://${verifyHost}/denied` });
    await expectDetailOf(signIn({ token: "t" }), 403, "No access");
    await platform.put(`/admin/platform/organizations/${made.org.id}/embed`, { allowed_origins: ["https://app.example.com"], token_signin: true, verify_url: `https://${verifyHost}/broken` });
    await expectDetailOf(signIn({ token: "t" }), 502, "Sign-in could not be checked");
    await standins.fixtures({ site_hosts: { [`stranger-${verifyHost}`]: { "/api/me": { body: JSON.stringify({ email: "member@acme.example.com" }), content_type: "application/json" } } } });
    await platform.put(`/admin/platform/organizations/${made.org.id}/embed`, { allowed_origins: ["https://app.example.com"], token_signin: true, verify_url: `https://stranger-${verifyHost}/api/me`, user_id_field: "email" });
    await expectDetailOf(signIn({ token: "t" }), 403, "No access");
    // Without the token switch, token sign-in isn't there; id tokens need OIDC.
    await expectDetailOf(signIn({ token: "t", kind: "id_token" }), 404, "Not found");
    await expectDetail(platform, "PUT", `/admin/platform/organizations/${made.org.id}/embed`, { allowed_origins: ["https://app.example.com"], id_token_signin: true }, 400, "Set up OIDC SSO first");

    // An OIDC ID token from the org's IdP, at most ten minutes old.
    const realm = `embed-${made.tag}`;
    await oidcSettings(platform, made.org.id, realm);
    await platform.put(`/admin/platform/organizations/${made.org.id}/embed`, { allowed_origins: ["https://app.example.com"], token_signin: false, id_token_signin: true });
    const idToken = async (account: Record<string, unknown>, tokenRealm = realm) =>
      ((await (await request.post(`${API_URL}/e2e/idp/org-id-token`, { data: { realm: tokenRealm, client_id: `client-${realm}`, account } })).json()) as { id_token: string }).id_token;
    const viaIdToken = await signIn({ kind: "id_token", token: await idToken({ email: made.owner.email, email_verified: true }) });
    expect(viaIdToken.status(), await viaIdToken.text()).toBe(200);
    expect(((await viaIdToken.json()) as Session).user.email).toBe(made.owner.email);
    expect((await signIn({ kind: "id_token", token: await idToken({ email: made.owner.email, email_verified: true, iat: Math.floor(Date.now() / 1000) - 900 }) })).status()).toBeGreaterThanOrEqual(400);
    expect((await signIn({ kind: "id_token", token: await idToken({ email: made.owner.email, email_verified: true }, "another-realm") })).status()).toBeGreaterThanOrEqual(400);
    expect((await signIn({ kind: "id_token", token: await idToken({ email: "member@acme.example.com", email_verified: true }) })).status()).toBe(403);
    await expectDetailOf(signIn({ kind: "token", token: "t" }), 404, "Not found");
    // OIDC off: id token sign-in is off too.
    await platform.put(`/admin/platform/organizations/${made.org.id}/oidc`, { enabled: false, issuer: orgIssuer(realm), client_id: `client-${realm}` });
    await expectDetailOf(signIn({ kind: "id_token", token: await idToken({ email: made.owner.email, email_verified: true }) }), 404, "Not found");

    // Removing embedding ends embedded sessions at once.
    await page.reload();
    await expectRendered(page);
    await panel(page).getByRole("button", { name: "Remove embedding" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("Embedding removed; embedded sessions ended");
    expect((await request.get(`${API_URL}/admin/users`, { headers: { Authorization: `Bearer ${session.access_token}` } })).status()).toBe(401);
    expect((await request.get(`${API_URL}/auth/embed/${made.org.slug}/config`)).status()).toBe(404);
  });
});

async function expectDetailOf(pending: Promise<import("@playwright/test").APIResponse>, status: number, detail: string): Promise<void> {
  const response = await pending;
  const text = await response.text();
  expect(response.status(), text).toBe(status);
  expect((JSON.parse(text) as { detail: unknown }).detail).toBe(detail);
}

test.describe("an organization's wallet, switches and sign-up", () => {
  test("[ORGS-007] grant credits, switch features off and on, and let people at its domains join; one organization per domain", async ({ pageAs, apiAs, browser }) => {
    const platform = await apiAs("platformAdmin");
    const made = await newOrg(platform, apiAs, "Wallet");
    const page = await pageAs("platformAdmin");
    await page.goto(at(`/admin/organizations/${made.org.id}?tab=wallet`));
    await expectRendered(page);
    const before = await platform.get<{ available_credits?: number; balance?: number; [key: string]: unknown }>(`/admin/platform/billing/tenants/${made.org.id}/wallet`);
    const credits = (wallet: Record<string, unknown>) => Number(wallet.available_credits ?? wallet.availableCredits ?? wallet.balance ?? 0);
    await panel(page).getByRole("button", { name: "10,000" }).click();
    await expect(panel(page).getByLabel("Credits to add")).toHaveValue("10000");
    await panel(page).getByLabel(/^Note/).fill(`Welcome ${made.tag}`);
    await panel(page).getByRole("button", { name: "Grant free credits" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("Granted 10,000 credits");
    const after = await platform.get<Record<string, unknown>>(`/admin/platform/billing/tenants/${made.org.id}/wallet`);
    expect(credits(after) - credits(before)).toBe(10_000);

    // Features: off, and the organization loses them at once; on again.
    await tab(page, "Features").click();
    const features = panel(page).getByRole("list", { name: "Features" });
    await expect(features.getByRole("switch")).toHaveCount(4);
    expect(await made.ownerApi.get("/admin/storages")).toBeTruthy();
    await features.getByRole("switch", { name: "Storages" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("Storages turned off");
    await expectDetail(made.ownerApi, "GET", "/admin/storages", undefined, 403, "Storages is turned off for this organization");
    await features.getByRole("switch", { name: "Memory" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("Memory turned off");
    await expectDetail(made.ownerApi, "GET", "/api/me/memory", undefined, 403, "Memory is turned off for this organization");
    expect(await platform.get<{ key: string; on: boolean }[]>(`/admin/platform/organizations/${made.org.id}/features`)).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: "storages", on: false }), expect.objectContaining({ key: "memory", on: false }), expect.objectContaining({ key: "integrations", on: true })]),
    );
    await features.getByRole("switch", { name: "Storages" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("Storages turned on");
    expect(await made.ownerApi.get("/admin/storages")).toBeTruthy();
    await expectDetail(platform, "PUT", `/admin/platform/organizations/${made.org.id}/features`, { features: { teleport: true } }, 400, "Unknown features: teleport");
    // Another organization is untouched.
    expect(await (await apiAs("tenantAdmin")).get("/admin/storages")).toBeTruthy();

    // Sign-up: people at its domains join by signing in with Google.
    await tab(page, "User Signup").click();
    await panel(page).getByRole("switch", { name: "Allow sign-up" }).click();
    await panel(page).locator("#signup-domains").fill("gmail.com");
    await panel(page).getByRole("button", { name: "Save" }).click();
    await expect(panel(page).getByText("400: gmail.com is a public mail domain: anyone could join. Use your own domain.")).toBeVisible();
    await panel(page).locator("#signup-domains").fill(`@${made.domain.toUpperCase()}`);
    await panel(page).locator("#signup-role").selectOption({ label: "Builder" });
    await panel(page).getByRole("button", { name: "Save" }).click();
    await expect(panel(page).getByRole("status")).toHaveText("Sign-up settings saved");
    expect(await platform.get(`/admin/platform/organizations/${made.org.id}/signup`)).toEqual({ enabled: true, domains: [made.domain], role: "builder" });
    expect((await platform.get<Org>(`/admin/platform/organizations/${made.org.id}`)).signup_enabled).toBe(true);
    const joiner = await freshPage(browser);
    await standInProvider(joiner.context(), { email: `joiner@${made.domain}`, name: `Joiner ${made.tag}` });
    await joiner.setExtraHTTPHeaders({ "x-forwarded-for": freshIp() });
    await joiner.goto(`${at("")}?signin=1`);
    await joiner.getByRole("button", { name: "Continue with Google" }).click();
    await expectSignedInAs(joiner, `joiner@${made.domain}`);
    expect((await made.ownerApi.get<{ email: string; role: string }[]>("/admin/users")).find((person) => person.email === `joiner@${made.domain}`)).toMatchObject({ role: "builder" });
    // One organization per domain.
    const other = await newOrg(platform, apiAs, "Other");
    await expectDetail(platform, "PUT", `/admin/platform/organizations/${other.org.id}/signup`, { enabled: true, domains: [made.domain], role: "end_user" }, 409, `${made.domain} already signs up to ${made.org.name}`);
    for (const [body, detail] of [
      [{ enabled: true, domains: [], role: "end_user" }, "Add the email domains that may sign up"],
      [{ enabled: true, domains: ["not a domain"], role: "end_user" }, "not a domain is not an email domain"],
      [{ enabled: true, domains: Array.from({ length: 21 }, (_, i) => `d${i}-${other.tag}.example.com`), role: "end_user" }, "Up to 20 domains"],
    ] as const) {
      await expectDetail(platform, "PUT", `/admin/platform/organizations/${other.org.id}/signup`, body, 400, detail);
    }
    await expectDetail(platform, "PUT", `/admin/platform/organizations/${other.org.id}/signup`, { enabled: true, domains: [made.domain], role: "tenant_admin" }, 422);
    // Sign-up off: the domain is free again, and newcomers are turned away.
    await platform.put(`/admin/platform/organizations/${made.org.id}/signup`, { enabled: false, domains: [made.domain], role: "builder" });
    const late = await freshPage(browser);
    await standInProvider(late.context(), { email: `late@${made.domain}` });
    await late.setExtraHTTPHeaders({ "x-forwarded-for": freshIp() });
    await late.goto(`${at("")}?signin=1`);
    await late.getByRole("button", { name: "Continue with Google" }).click();
    await expect(late.getByText("That account isn't set up in Atlas")).toBeVisible({ timeout: 20_000 });
    await platform.put(`/admin/platform/organizations/${other.org.id}/signup`, { enabled: true, domains: [made.domain], role: "end_user" });
  });

  test("[ORGS-008] an organization's IdP never signs in a platform admin, another organization's people, someone turned off, or anyone while the organization is off", async ({ apiAs, browser, request }) => {
    const platform = await apiAs("platformAdmin");
    const made = await newOrg(platform, apiAs, "Guarded");
    const neighbour = await newOrg(platform, apiAs, "Neighbour");
    await oidcSettings(platform, made.org.id, `guard-${made.tag}`);
    await samlSettings(platform, request, made.org.id);
    const tryOidc = async (email: string) => {
      const page = await freshPage(browser);
      await orgOidcProvider(page.context(), { email, email_verified: true });
      await page.setExtraHTTPHeaders({ "x-forwarded-for": freshIp() });
      await page.goto(`${API_URL}/auth/org/${made.org.slug}/oidc/start`);
      return page;
    };
    const trySaml = async (email: string) => {
      const page = await freshPage(browser);
      await samlProvider(page.context(), { email });
      await page.setExtraHTTPHeaders({ "x-forwarded-for": freshIp() });
      await page.goto(`${API_URL}/auth/saml/${made.org.slug}/login`);
      return page;
    };
    // The platform admin, another organization's admin and member: never, by either route.
    for (const email of ["platform@atlas.example.com", neighbour.owner.email, "member@acme.example.com"]) {
      await expectRefused(await tryOidc(email));
      await expectRefused(await trySaml(email));
    }
    // Its own people get in; once turned off, not even through an identity already linked.
    await expectSignedInAs(await tryOidc(made.owner.email), made.owner.email);
    const second = `second@${made.domain}`;
    const added = await made.ownerApi.post<{ id: string }>("/admin/users", { email: second, display_name: "Second", role: "end_user", password: PASSWORD, password_confirm: PASSWORD }, 201);
    await expectSignedInAs(await tryOidc(second), second);
    await made.ownerApi.patch(`/admin/users/${added.id}`, { is_active: false });
    await expectRefused(await tryOidc(second));
    await expectRefused(await trySaml(second));
    await made.ownerApi.patch(`/admin/users/${added.id}`, { is_active: true });
    await expectSignedInAs(await trySaml(second), second);
    // The organization off: no sign-in, nothing offered.
    await platform.patch(`/admin/platform/organizations/${made.org.id}`, { is_active: false });
    expect(await (await request.get(`${API_URL}/auth/sso/options?org=${made.org.slug}`)).json()).toEqual({ oidc: false, saml: false });
    expect((await request.get(`${API_URL}/auth/org/${made.org.slug}/oidc/start`, { maxRedirects: 0 })).status()).toBe(404);
    expect((await request.get(`${API_URL}/auth/saml/${made.org.slug}/login`, { maxRedirects: 0 })).status()).toBe(404);
    expect((await request.get(`${API_URL}/auth/saml/${made.org.slug}/metadata`)).status()).toBe(404);
    await platform.patch(`/admin/platform/organizations/${made.org.id}`, { is_active: true });
    // Unknown organizations offer nothing.
    expect(await (await request.get(`${API_URL}/auth/sso/options?org=no-such-org-${made.tag}`)).json()).toEqual({ oidc: false, saml: false });
  });
});
