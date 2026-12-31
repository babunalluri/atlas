/**
 * Users: the people of a workspace and its service accounts. Admins create people
 * (with a password, or an emailed invitation), add many at once, edit their role,
 * department and designation, turn them off and remove them (what is kept only for
 * them goes too). Sign-in links (invitation or password reset) go out through the
 * stand-in email; an admin sets a password for someone else, never for themselves.
 * Departments, the wings a person holds, what is kept about them, service accounts
 * with their keys, and the admin's write-only vault of a person's values. Every test
 * has a workspace of its own, so counts are exact; nothing reaches another workspace.
 */
import type { APIRequestContext, Page } from "@playwright/test";

import { PASSWORD } from "../../support/accounts";
import { Api, type Standins } from "../../support/api";
import { addPerson, echoTool, publishedAgent, publishedFlow, publishedTeam, unique, wing, workspaceOfOne } from "../../support/build";
import { API_URL } from "../../support/env";
import { at, expect, expectRendered, pathOf, test } from "../../support/fixtures";

type User = {
  id: string;
  user_id: string;
  display_name: string;
  email: string | null;
  phone: string | null;
  role: string;
  is_active: boolean;
  department_id: string | null;
  department_name: string | null;
  designation: string;
  status: "active" | "pending" | "disabled";
  last_login_at: string | null;
  sign_in_url: string | null;
  wing_ids: string[];
};
type Link = { url: string; expires_at: string; emailed: boolean };
type Bulk = { created: number; failed: number; results: { row: number; email: string; ok: boolean; detail: string; sign_in_url: string | null }[] };
type Summary = { total: number; admins: number; regular: number; recent: number; departments: number; service_accounts: number };
type Department = { id: string; name: string };
type WingAccess = { id: string; name: string; status: string; teams: string[]; flows: string[]; tools: string[]; assigned: boolean };
type Kept = Record<string, number | null | string>;
type Account = { id: string; name: string; handle: string; role: string; department_id: string | null; purpose: string; is_active: boolean; keys: number; active_keys: number; wing_ids: string[] };
type VaultEntry = { name: string; kind: string; updated_at: string };

const OWN_SIGN_IN = "Change your own password or email from your account settings, where your current password is asked for";
const NOWHERE = "00000000-0000-0000-0000-000000000000";
const LINK = /https?:\/\/\S+#token=[\w-]+/;

async function expectDetail(api: Api, method: string, path: string, data: unknown, status: number, detail?: string | RegExp) {
  const response = await api.raw(method, path, { data });
  const text = await response.text();
  expect(response.status(), `${method} ${path}: ${text}`).toBe(status);
  if (typeof detail === "string") expect((JSON.parse(text) as { detail: unknown }).detail).toBe(detail);
  if (detail instanceof RegExp) expect(String((JSON.parse(text) as { detail: unknown }).detail)).toMatch(detail);
}

/** Whether this email and password sign in (the real password check). */
async function signsIn(request: APIRequestContext, email: string, password = PASSWORD): Promise<number> {
  return (await request.post(`${API_URL}/e2e/sign-in`, { data: { email, password } })).status();
}

/** The newest email to this address with this subject, and the link in it. */
async function mailTo(standins: Standins, email: string, subject: string, after = 0): Promise<{ text: string; link: string; count: number }> {
  const matching = async () =>
    (await standins.outbox("resend")).filter((entry) => {
      const body = JSON.stringify(entry.body);
      return body.includes(email) && body.includes(subject);
    });
  await expect.poll(async () => (await matching()).length).toBeGreaterThan(after);
  const all = await matching();
  const text = (all[all.length - 1].body as { text: string }).text;
  const link = LINK.exec(text)?.[0];
  expect(link, text).toBeTruthy();
  return { text, link: link!, count: all.length };
}

async function mailCount(standins: Standins, email: string, subject: string): Promise<number> {
  return (await standins.outbox("resend")).filter((entry) => {
    const body = JSON.stringify(entry.body);
    return body.includes(email) && body.includes(subject);
  }).length;
}

/** Open a sign-in link signed out and choose a password. */
async function useLink(page: Page, link: string, title: string, password = PASSWORD) {
  await page.goto(link);
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await page.getByLabel("New password").fill(password);
  await page.getByLabel("Confirm password").fill(password);
  await page.getByRole("button", { name: "Set password" }).click();
  await expect.poll(() => pathOf(page), { timeout: 20_000 }).not.toBe(at("/reset-password"));
}

/** The person page's own Save (its Secrets & Variables section has one too). */
async function saveUser(page: Page) {
  await page.locator("header").getByRole("button", { name: "Save", exact: true }).click();
}

function rows(page: Page) {
  return page.getByRole("list", { name: "Users" }).getByRole("listitem");
}

function rowOf(page: Page, text: string) {
  return rows(page).filter({ hasText: text });
}

async function invited(admin: Api, tag: string, name = "Ivy") {
  const email = `${name.toLowerCase()}-${tag}@e2e.example`;
  const made = await admin.post<User>("/admin/users", { email, display_name: `${name} ${tag}`, role: "end_user" }, 201);
  return { ...made, email, name: `${name} ${tag}` };
}

test.describe("creating people", () => {
  test("[USERS-001] create a person on the page: checks, a password now, or an emailed invitation they accept", async ({ page, pageAs, apiAs, standins, request }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("u").slice(-6);
    const admin = await pageAs(ws.person);
    await admin.goto(at("/admin/users/new"));
    await expectRendered(admin);
    await expect(admin.getByRole("heading", { name: "New user" })).toBeVisible();
    await expect(admin.getByText("Departments are shared with wings. Add them on a wing's profile.")).toBeVisible();
    const create = admin.getByRole("button", { name: "Create", exact: true });

    // What the form checks before anything is sent.
    await create.click();
    await expect(admin.getByRole("alert")).toHaveText("Display name is required");
    await admin.locator("#display-name").fill(`Pat ${tag}`);
    await create.click();
    await expect(admin.getByRole("alert")).toHaveText("Email is required");
    await admin.locator("#email").fill(ws.person.email.toUpperCase());
    await create.click();
    await expect(admin.getByRole("alert")).toHaveText("This email is already in use.");
    // Someone in another workspace: the server says so.
    await admin.locator("#email").fill("member@acme.example.com");
    await admin.getByRole("radio", { name: /^Set password now/ }).check();
    await create.click();
    await expect(admin.getByRole("alert")).toHaveText("Enter a password, or send an invitation instead");
    await admin.locator("#user-password").fill("short");
    await admin.locator("#user-password-confirm").fill("short");
    await create.click();
    await expect(admin.getByRole("alert")).toHaveText("Password must be at least 8 characters");
    await admin.locator("#user-password").fill(PASSWORD);
    await admin.locator("#user-password-confirm").fill(`${PASSWORD}x`);
    await create.click();
    await expect(admin.getByRole("alert")).toHaveText("Passwords do not match");
    await admin.locator("#user-password-confirm").fill(PASSWORD);
    await create.click();
    await expect(admin.getByRole("alert")).toContainText("This email is already in use.");

    // With a password: ready at once.
    const patEmail = `pat-${tag}@e2e.example`;
    await admin.locator("#email").fill(patEmail);
    await admin.locator("#designation").fill("Analyst");
    await admin.locator("#role").selectOption({ label: "Builder" });
    await create.click();
    await expect.poll(() => pathOf(admin)).toMatch(new RegExp(`^${at("/admin/users/")}[0-9a-f-]{36}$`));
    await expectRendered(admin);
    await expect(admin.getByRole("heading", { name: `Pat ${tag}` })).toBeVisible();
    await expect(admin.getByText("active", { exact: true })).toBeVisible();
    await expect(admin.getByText(`${patEmail} · Analyst`)).toBeVisible();
    await expect(admin.getByLabel("Sign-in link")).toHaveCount(0);
    expect(await signsIn(request, patEmail)).toBe(200);
    const pat = (await ws.api.get<User[]>("/admin/users")).find((user) => user.email === patEmail)!;
    expect(pat).toMatchObject({ display_name: `Pat ${tag}`, role: "builder", designation: "Analyst", status: "active", is_active: true });
    expect(await mailCount(standins, patEmail, "You're invited to Atlas")).toBe(0);

    // With an invitation: pending until they choose a password from the email.
    await admin.goto(at("/admin/users/new"));
    await expectRendered(admin);
    const ivyEmail = `ivy-${tag}@e2e.example`;
    await admin.locator("#display-name").fill(`Ivy ${tag}`);
    await admin.locator("#email").fill(ivyEmail);
    await create.click();
    await expect.poll(() => pathOf(admin)).toMatch(new RegExp(`^${at("/admin/users/")}[0-9a-f-]{36}$`));
    await expect(admin.getByText("pending", { exact: true })).toBeVisible();
    await expect(admin.getByText("Share this one-time link with them so they can set a password:")).toBeVisible();
    const shown = await admin.getByLabel("Sign-in link").inputValue();
    expect(shown).toMatch(/\/reset-password\?invite=1#token=/);
    await expect(admin.getByRole("button", { name: "Resend invitation" })).toBeVisible();
    // The link is kept for this tab only: a reload doesn't show it again.
    await admin.reload();
    await expectRendered(admin);
    await expect(admin.getByLabel("Sign-in link")).toHaveCount(0);
    const mail = await mailTo(standins, ivyEmail, "You're invited to Atlas");
    expect(mail.link).toBe(shown);
    expect(mail.text).toContain("the link works once, for 7 days");
    expect(await signsIn(request, ivyEmail)).toBe(401);
    await useLink(page, mail.link, "Set up your account");
    expect(await signsIn(request, ivyEmail)).toBe(200);
    const ivy = (await ws.api.get<User[]>("/admin/users")).find((user) => user.email === ivyEmail)!;
    expect(ivy.status).toBe("active");
    expect(ivy.last_login_at).not.toBeNull();

    // Only admins add people.
    const builder = await addPerson(ws.api, apiAs, "builder", "Bo");
    await builder.api.refused("POST", "/admin/users", 403, { email: `x-${tag}@e2e.example`, display_name: "X", role: "end_user" });
    await expectDetail(ws.api, "POST", "/admin/users", { email: `pat-${tag}@E2E.example`, display_name: "Again", role: "end_user" }, 409, "This email is already in use.");
  });

  test("[USERS-001] add many people at once: each row stands alone, departments are made, wings by name or slug", async ({ apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("b").slice(-6);
    const sales = await wing(ws.api, { name: `Sales desk ${tag}` });
    const support = await wing(ws.api, { name: `Support desk ${tag}` });
    const email = (n: string) => `${n}-${tag}@e2e.example`;
    const result = await ws.api.post<Bulk>(
      "/admin/users/bulk",
      {
        rows: [
          { email: ` ${email("ann").toUpperCase()} `, display_name: "Ann Lee", department: "Sales", designation: "Rep", role: "builder", wings: [`sales desk ${tag}`, support.slug] },
          { email: "not-an-email", role: "user" },
          { email: email("ann"), display_name: "Ann again" },
          { email: email("bob"), role: "chief" },
          { email: email("cat"), wings: ["no such wing"] },
          { email: email("dan"), department: " sales ", role: "support_l1", send_email: false },
          { email: ws.person.email },
          { email: email("eve"), role: "admin", wings: [sales.id] },
        ],
      },
      200,
    );
    expect(result.created).toBe(3);
    expect(result.failed).toBe(5);
    expect(result.results.map((row) => [row.row, row.ok, row.detail])).toEqual([
      [1, true, "Invitation emailed"],
      [2, false, "Not a valid email"],
      [3, false, "Repeated"],
      [4, false, "Unknown role (use admin, builder, user, support_l1 or support_l2)"],
      [5, false, "No wing named no such wing"],
      [6, true, "Created; no email sent"],
      [7, false, "This email is already in use."],
      [8, true, "Invitation emailed"],
    ]);
    expect(result.results[0].email).toBe(email("ann"));
    expect(result.results[0].sign_in_url).toMatch(/\/reset-password\?invite=1#token=/);
    expect(result.results[5].sign_in_url).toBeNull();

    const users = await ws.api.get<User[]>("/admin/users");
    const ann = users.find((user) => user.email === email("ann"))!;
    const dan = users.find((user) => user.email === email("dan"))!;
    const eve = users.find((user) => user.email === email("eve"))!;
    expect(ann).toMatchObject({ display_name: "Ann Lee", role: "builder", designation: "Rep", department_name: "Sales", status: "pending" });
    expect(ann.wing_ids.sort()).toEqual([sales.id, support.id].sort());
    // One department, whatever the spelling; a name from the email when none is given.
    expect(dan).toMatchObject({ display_name: `dan-${tag}`, role: "support_l1", department_id: ann.department_id });
    expect(eve).toMatchObject({ role: "tenant_admin", wing_ids: [sales.id] });
    expect(users.some((user) => [email("bob"), email("cat")].includes(user.email ?? ""))).toBe(false);
    expect((await ws.api.get<Department[]>("/admin/departments")).map((row) => row.name)).toEqual(["Sales"]);
    // Invitations went to those who asked for one.
    expect((await mailTo(standins, email("ann"), "You're invited to Atlas")).link).toBe(result.results[0].sign_in_url);
    await mailTo(standins, email("eve"), "You're invited to Atlas");
    expect(await mailCount(standins, email("dan"), "You're invited to Atlas")).toBe(0);
    expect(await ws.api.get<Summary>("/admin/users/summary")).toMatchObject({ total: 4, admins: 2, regular: 2, departments: 1, service_accounts: 0 });

    // At most 200 rows, at least one; admins only.
    const many = Array.from({ length: 201 }, (_, i) => ({ email: `many${i}-${tag}@e2e.example` }));
    await ws.api.refused("POST", "/admin/users/bulk", 422, { rows: many });
    await ws.api.refused("POST", "/admin/users/bulk", 422, { rows: [] });
    const builder = await addPerson(ws.api, apiAs, "builder", "Bo");
    await builder.api.refused("POST", "/admin/users/bulk", 403, { rows: [{ email: email("fay") }] });
  });
});

test.describe("the users list", () => {
  test("[USERS-001] [USERS-005] counters, search, type, department, role and status filters, sorting and pages", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("l").slice(-6);
    const rowsIn = Array.from({ length: 26 }, (_, i) => ({
      email: `p${String(i).padStart(2, "0")}-${tag}@e2e.example`,
      display_name: `Person ${String(i).padStart(2, "0")} ${tag}`,
      department: i < 10 ? "Sales" : i < 15 ? "Support" : "",
      role: i < 3 ? "builder" : "user",
      send_email: false,
    }));
    expect((await ws.api.post<Bulk>("/admin/users/bulk", { rows: rowsIn }, 200)).created).toBe(26);
    const sam = await addPerson(ws.api, apiAs, "end_user", "Sam");
    await ws.api.patch(`/admin/users/${sam.membershipId}`, { is_active: false });
    await ws.api.post("/admin/service-accounts", { name: `Robot ${tag}`, role: "builder", purpose: "Nightly sync" }, 201);

    const page = await pageAs(ws.person);
    await page.goto(at("/admin/users"));
    await expectRendered(page);
    const counts = page.getByRole("definition");
    const summary = await ws.api.get<Summary>("/admin/users/summary");
    expect(summary).toMatchObject({ total: 28, admins: 1, regular: 27, recent: 28, departments: 2, service_accounts: 1 });
    await expect(counts).toHaveText(["28", "1", "27", "28", "2", "1"]);
    await expect(page.getByText("Showing 1–25 of 29")).toBeVisible();
    await expect(rows(page)).toHaveCount(25);
    await expect(rowOf(page, `Admin ${ws.person.email.split("@")[0].slice(6)}`)).toContainText("(you)");
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByText("Showing 26–29 of 29")).toBeVisible();
    await expect(page.getByText("2 / 2")).toBeVisible();
    await expect(page.getByRole("button", { name: "Next" })).toBeDisabled();

    // Filters start again at the first page.
    await page.getByLabel("Type").selectOption("service");
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText(`Robot ${tag}`);
    await expect(rows(page).first()).toContainText("svc-robot-");
    await expect(rows(page).first()).toContainText("0 active keys · Nightly sync");
    await page.getByLabel("Type").selectOption("people");
    await expect(page.getByText("Showing 1–25 of 28")).toBeVisible();
    await page.getByLabel("Department").selectOption({ label: "Sales" });
    await expect(page.getByText("Showing 1–10 of 10")).toBeVisible();
    await page.getByLabel("Department").selectOption({ label: "No department" });
    await expect(page.getByText("Showing 1–13 of 13")).toBeVisible();
    await page.getByLabel("Department").selectOption("all");
    await page.getByLabel("Role").selectOption({ label: "Builder" });
    await expect(rows(page)).toHaveCount(3);
    await page.getByLabel("Role").selectOption("all");
    await page.getByLabel("Status").selectOption("disabled");
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText(sam.name);
    await expect(rows(page).first()).toContainText("disabled");
    await page.getByLabel("Status").selectOption("pending");
    await expect(page.getByText("Showing 1–25 of 26")).toBeVisible();
    await page.getByLabel("Status").selectOption("active");
    await expect(rows(page)).toHaveCount(1);
    await page.getByLabel("Status").selectOption("all");
    await page.getByLabel("Search users").fill(`p07-${tag}`);
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText(`Person 07 ${tag}`);
    await page.getByLabel("Search users").fill("nobody at all");
    await expect(page.getByText("No users match these filters.")).toBeVisible();
    await expect(page.getByText("No users match", { exact: true })).toBeVisible();
    await page.getByLabel("Search users").fill(tag);

    // Sorting: by name, then by email the other way.
    await expect(rows(page).first()).toContainText(`Person 00 ${tag}`);
    await page.getByRole("button", { name: "Sort by name" }).click();
    await expect(page.getByRole("button", { name: "Sort by name" })).toHaveText("Name ↓");
    await expect(rows(page).first()).toContainText(`Person 25 ${tag}`);
    await page.getByRole("button", { name: "Sort by email" }).click();
    await expect(rows(page).first()).toContainText(`p00-${tag}`);
    await page.getByRole("button", { name: "Sort by email" }).click();
    await expect(rows(page).first()).toContainText(`p25-${tag}`);

    // A row opens the person's page; a service account's opens its own.
    await rowOf(page, `Person 25 ${tag}`).getByRole("link").click();
    await expect(page.getByRole("heading", { name: `Person 25 ${tag}` })).toBeVisible();
    await expectRendered(page);
  });
});

test.describe("editing people", () => {
  test("[USERS-002] edit role, department and designation; quick edit; turn off and on; remove, and what was kept for them goes", async ({ pageAs, apiAs, standins, request }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("e").slice(-6);
    const ops = await ws.api.post<Department>("/admin/departments", { name: `Ops ${tag}` }, 201);
    const sam = await addPerson(ws.api, apiAs, "end_user", "Sam");
    const other = await addPerson(ws.api, apiAs, "tenant_admin", "Ola");
    const page = await pageAs(ws.person);

    // The person's page.
    await page.goto(at(`/admin/users/${sam.membershipId}`));
    await expectRendered(page);
    await expect(page.locator("#user-id")).toHaveValue(sam.id);
    await page.locator("#role").selectOption({ label: "Support · L1" });
    await expect(page.getByText("Works support tickets; sees a ticket's activity only")).toBeVisible();
    await page.locator("#department").selectOption({ label: `Ops ${tag}` });
    await page.locator("#designation").fill("Shift lead");
    await page.locator("#phone").fill("+1 555 0100");
    await saveUser(page);
    await expect(page.getByRole("status")).toHaveText("Saved");
    expect(await ws.api.get<User>(`/admin/users/${sam.membershipId}`)).toMatchObject({
      role: "support_l1",
      department_id: ops.id,
      department_name: `Ops ${tag}`,
      designation: "Shift lead",
      phone: "+1 555 0100",
    });
    await page.reload();
    await expectRendered(page);
    await expect(page.getByText(`${sam.email} · Shift lead · Ops ${tag}`)).toBeVisible();
    await expect(page.getByText("Support L1", { exact: true })).toBeVisible();

    // Quick edit from the list.
    await page.goto(at("/admin/users"));
    await expectRendered(page);
    await page.getByRole("button", { name: `Edit ${sam.name}` }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Edit user" })).toBeVisible();
    await dialog.locator("#edit-display-name").fill("");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByText("Display name is required")).toBeVisible();
    await dialog.locator("#edit-display-name").fill(sam.name);
    await dialog.locator("#edit-designation").fill("Night lead");
    await dialog.locator("#edit-role").selectOption({ label: "Member" });
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status")).toHaveText(`Saved ${sam.name}`);
    await expect(rowOf(page, sam.name)).toContainText("Night lead");
    await expect(rowOf(page, sam.name)).toContainText("Member");
    await expect(rowOf(page, sam.name)).toContainText(`Ops ${tag}`);

    // Turn off and on: off, they can't sign in.
    await page.getByRole("button", { name: `Disable ${sam.name}` }).click();
    await expect(page.getByRole("status")).toHaveText(`${sam.name} is disabled`);
    await expect(rowOf(page, sam.name)).toContainText("disabled");
    expect(await signsIn(request, sam.email)).toBe(401);
    await sam.api.refused("GET", "/api/me/vault", 401);
    await page.getByRole("button", { name: `Enable ${sam.name}` }).click();
    await expect(page.getByRole("status")).toHaveText(`${sam.name} can sign in again`);
    expect(await signsIn(request, sam.email)).toBe(200);

    // Nobody turns off or removes themselves; admins can't be removed.
    const me = rowOf(page, "(you)");
    await expect(me.getByRole("button", { name: /^Disable/ })).toHaveCount(0);
    await expect(me.getByRole("button", { name: /^Remove/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: `Remove ${other.name}` })).toHaveCount(0);
    const mine = (await ws.api.get<User[]>("/admin/users")).find((user) => user.email === ws.person.email)!;
    await expectDetail(ws.api, "PATCH", `/admin/users/${mine.id}`, { role: "builder" }, 403, "You can't change your own role");
    await expectDetail(ws.api, "PATCH", `/admin/users/${mine.id}`, { is_active: false }, 403, "You can't disable yourself");
    await expectDetail(ws.api, "DELETE", `/admin/users/${mine.id}`, undefined, 403, "You can't remove yourself");
    await expectDetail(ws.api, "DELETE", `/admin/users/${other.membershipId}`, undefined, 403, "Admin users cannot be deleted");
    await expectDetail(ws.api, "PATCH", `/admin/users/${sam.membershipId}`, { department_id: NOWHERE }, 422, "Department not found");
    await expectDetail(ws.api, "PATCH", `/admin/users/${sam.membershipId}`, { email: other.email }, 409, "This email is already in use.");
    await expectDetail(ws.api, "GET", `/admin/users/${NOWHERE}`, undefined, 404, "User not found");
    await expectDetail(ws.api, "PATCH", `/admin/users/${NOWHERE}`, { designation: "x" }, 404, "User not found");
    await expectDetail(ws.api, "DELETE", `/admin/users/${NOWHERE}`, undefined, 404, "User not found");
    // Turning Sam off ended his sessions; signed in again, he still isn't an admin.
    const samAgain = await apiAs({ email: sam.email });
    await samAgain.refused("GET", `/admin/users/${sam.membershipId}`, 403);
    await samAgain.refused("PATCH", `/admin/users/${sam.membershipId}`, 403, { role: "tenant_admin" });

    // Remove from their page: what was kept for them goes, their sign-in too.
    await ws.api.put(`/admin/vault/users/${sam.id}/crm_key`, { value: "kept-for-sam", kind: "secret" });
    await page.goto(at(`/admin/users/${sam.membershipId}`));
    await expectRendered(page);
    await expect(page.getByLabel("Kept about them", { exact: true })).toContainText("Personal secrets1 item");
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    const confirm = page.getByRole("dialog");
    await expect(confirm).toContainText(`Remove ${sam.name} (${sam.email}) from this workspace?`);
    await expect(confirm).toContainText("personal memory, impressions, connected apps, personal secrets, personal schedules and personal API keys. Their activities stay.");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toHaveCount(0);
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
    await expect.poll(() => pathOf(page)).toBe(at("/admin/users"));
    await expectRendered(page);
    await expect(rowOf(page, sam.name)).toHaveCount(0);
    await expectDetail(ws.api, "GET", `/admin/users/${sam.membershipId}`, undefined, 404, "User not found");
    await expectDetail(ws.api, "GET", `/admin/vault/users/${sam.id}`, undefined, 404, "User is not a member of this organization");
    expect(await signsIn(request, sam.email)).toBe(401);

    // Remove from the list.
    const kim = await addPerson(ws.api, apiAs, "end_user", "Kim");
    await page.reload();
    await expectRendered(page);
    await page.getByRole("button", { name: `Remove ${kim.name}` }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
    await expect(page.getByRole("status")).toHaveText(`${kim.name} was removed from this workspace`);
    await expect(rowOf(page, kim.name)).toHaveCount(0);
    await expect(page.getByRole("definition").first()).toHaveText("2");
    // Their email is free again.
    await ws.api.post("/admin/users", { email: kim.email, display_name: "Kim again", role: "end_user", password: PASSWORD, password_confirm: PASSWORD }, 201);
  });
});

test.describe("sign-in links", () => {
  test("[USERS-003] resend an invitation, send a password reset, or a link that fits; each new link cancels the last", async ({ page, pageAs, apiAs, standins, request }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("i").slice(-6);
    const ivy = await invited(ws.api, tag);
    const first = await mailTo(standins, ivy.email, "You're invited to Atlas");
    expect(first.link).toBe(ivy.sign_in_url);
    const sam = await addPerson(ws.api, apiAs, "end_user", "Sam");
    const admin = await pageAs(ws.person);

    // Resend the invitation from the list: a new link, emailed; the first one stops working.
    await admin.goto(at("/admin/users"));
    await expectRendered(admin);
    await expect(rowOf(admin, ivy.name)).toContainText("pending");
    await admin.getByRole("button", { name: `Resend invitation to ${ivy.name}` }).click();
    await expect(admin.getByRole("status")).toContainText(`We emailed ${ivy.name} a new invitation. You can also share it yourself:`);
    const resent = await admin.getByLabel("Sign-in link").inputValue();
    expect(resent).toMatch(/invite=1#token=/);
    expect((await mailTo(standins, ivy.email, "You're invited to Atlas", first.count)).link).toBe(resent);
    await admin.getByRole("button", { name: "Close" }).click();
    await expect(admin.getByLabel("Sign-in link")).toHaveCount(0);
    await page.goto(first.link);
    await expect(page.getByText("This link has expired or was already used. Ask for a new one.")).toBeVisible();
    await useLink(page, resent, "Set up your account");
    expect(await signsIn(request, ivy.email)).toBe(200);
    // A used link works once.
    await page.goto(resent);
    await expect(page.getByText("This link has expired or was already used. Ask for a new one.")).toBeVisible();

    // A password reset from the person's page.
    await admin.goto(at(`/admin/users/${sam.membershipId}`));
    await expectRendered(admin);
    await admin.getByRole("button", { name: "Send password reset" }).click();
    await expect(admin.getByText("We emailed them a one-time sign-in link. You can also share it yourself:")).toBeVisible();
    const reset = await admin.getByLabel("Sign-in link").inputValue();
    expect(reset).toMatch(/reset=1#token=/);
    const mail = await mailTo(standins, sam.email, "Reset your Atlas password");
    expect(mail.link).toBe(reset);
    expect(mail.text).toContain("the link works once, for 30 minutes");
    await useLink(page, reset, "Reset your password", "Sam-new-pass-2026");
    expect(await signsIn(request, sam.email)).toBe(401);
    expect(await signsIn(request, sam.email, "Sam-new-pass-2026")).toBe(200);

    // The fitting kind, and the wrong kind refused.
    const iris = await invited(ws.api, tag, "Iris");
    const fits = await ws.api.post<Link>(`/admin/users/${iris.id}/sign-in-link`, undefined, 200);
    expect(fits).toMatchObject({ emailed: true });
    expect(fits.url).toMatch(/invite=1#token=/);
    expect((await ws.api.post<Link>(`/admin/users/${sam.membershipId}/sign-in-link`, undefined, 200)).url).toMatch(/reset=1#token=/);
    await expectDetail(ws.api, "POST", `/admin/users/${iris.id}/password-reset`, undefined, 409, "They haven't signed in yet; resend the invitation instead");
    await expectDetail(ws.api, "POST", `/admin/users/${sam.membershipId}/invite`, undefined, 409, "They have already signed in; send a password reset instead");
    await ws.api.patch(`/admin/users/${iris.id}`, { is_active: false });
    for (const path of ["sign-in-link", "invite", "password-reset"]) {
      await expectDetail(ws.api, "POST", `/admin/users/${iris.id}/${path}`, undefined, 409, "Turn this user on first");
    }
    // Turned off: no link button on the list.
    await admin.goto(at("/admin/users"));
    await expectRendered(admin);
    await expect(admin.getByRole("button", { name: `Resend invitation to ${iris.name}` })).toHaveCount(0);
    // Never for yourself, never for someone who isn't here, admins only.
    const kim = await addPerson(ws.api, apiAs, "end_user", "Kim");
    const mine = (await ws.api.get<User[]>("/admin/users")).find((user) => user.email === ws.person.email)!;
    for (const path of ["sign-in-link", "invite", "password-reset"]) {
      await expectDetail(ws.api, "POST", `/admin/users/${mine.id}/${path}`, undefined, 403, OWN_SIGN_IN);
      await expectDetail(ws.api, "POST", `/admin/users/${NOWHERE}/${path}`, undefined, 404, "User not found");
      await kim.api.refused("POST", `/admin/users/${ivy.id}/${path}`, 403);
    }
    await expect(rowOf(admin, "(you)").getByRole("button", { name: /^(Send password reset|Resend invitation)/ })).toHaveCount(0);
  });
});

test.describe("passwords set by an admin", () => {
  test("[USERS-004] set someone's password on their page or through the API; never your own sign-in from the admin screens", async ({ pageAs, apiAs, standins, request }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("w").slice(-6);
    const sam = await addPerson(ws.api, apiAs, "end_user", "Sam");
    const page = await pageAs(ws.person);

    // On the person's page.
    await page.goto(at(`/admin/users/${sam.membershipId}`));
    await expectRendered(page);
    await expect(page.getByText("Password is optional. Leave blank to keep the current password.")).toBeVisible();
    await page.locator("#user-password").fill("Page-pass-2026");
    await page.locator("#user-password-confirm").fill("Page-pass-2027");
    await saveUser(page);
    await expect(page.getByRole("alert")).toHaveText("Passwords do not match");
    await page.locator("#user-password-confirm").fill("Page-pass-2026");
    await saveUser(page);
    await expect(page.getByRole("status")).toHaveText("Saved");
    await expect(page.locator("#user-password")).toHaveValue("");
    expect(await signsIn(request, sam.email)).toBe(401);
    expect(await signsIn(request, sam.email, "Page-pass-2026")).toBe(200);

    // Through the API.
    await expectDetail(ws.api, "POST", `/admin/users/${sam.membershipId}/password`, { password: "short", password_confirm: "short" }, 422);
    await ws.api.post(`/admin/users/${sam.membershipId}/password`, { password: "Api-pass-2026", password_confirm: "Api-pass-2026" }, 204);
    expect(await signsIn(request, sam.email, "Page-pass-2026")).toBe(401);
    expect(await signsIn(request, sam.email, "Api-pass-2026")).toBe(200);
    // Someone invited who never signed in: a password makes them active.
    const ivy = await invited(ws.api, tag);
    await ws.api.post(`/admin/users/${ivy.id}/password`, { password: PASSWORD, password_confirm: PASSWORD }, 204);
    expect((await ws.api.get<User>(`/admin/users/${ivy.id}`)).status).toBe("active");
    expect(await signsIn(request, ivy.email)).toBe(200);
    await expectDetail(ws.api, "POST", `/admin/users/${NOWHERE}/password`, { password: PASSWORD, password_confirm: PASSWORD }, 404, "User not found");
    // A new password ends Sam's sessions: his old token is refused; Ivy isn't an admin.
    await sam.api.refused("GET", "/api/me/vault", 401);
    await (await apiAs({ email: ivy.email })).refused("POST", `/admin/users/${sam.membershipId}/password`, 403, { password: PASSWORD, password_confirm: PASSWORD });

    // Your own sign-in: only from your account settings, where the current password is asked.
    const mine = (await ws.api.get<User[]>("/admin/users")).find((user) => user.email === ws.person.email)!;
    await expectDetail(ws.api, "POST", `/admin/users/${mine.id}/password`, { password: "Mine-pass-2026", password_confirm: "Mine-pass-2026" }, 403, OWN_SIGN_IN);
    await expectDetail(ws.api, "PATCH", `/admin/users/${mine.id}`, { password: "Mine-pass-2026", password_confirm: "Mine-pass-2026" }, 403, OWN_SIGN_IN);
    await expectDetail(ws.api, "PATCH", `/admin/users/${mine.id}`, { email: `new-${tag}@e2e.example` }, 403, OWN_SIGN_IN);
    expect(await signsIn(request, ws.person.email)).toBe(200);
    // Your own name and designation are fine.
    expect((await ws.api.patch<User>(`/admin/users/${mine.id}`, { designation: "Owner" })).designation).toBe("Owner");
    await page.goto(at(`/admin/users/${mine.id}`));
    await expectRendered(page);
    await expect(page.locator("#role")).toBeDisabled();
    await expect(page.locator("#active")).toBeDisabled();
    await expect(page.getByText("You can't change your own role.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Remove", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Send password reset" })).toHaveCount(0);
  });
});

test.describe("departments", () => {
  test("[USERS-005] create departments (builders too), one per name; admins delete them and their people keep going without one", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("d").slice(-6);
    const builder = await addPerson(ws.api, apiAs, "builder", "Bo");
    const sam = await addPerson(ws.api, apiAs, "end_user", "Sam");
    const finance = await ws.api.post<Department>("/admin/departments", { name: `  Finance ${tag} ` }, 201);
    expect(finance.name).toBe(`Finance ${tag}`);
    expect((await builder.api.post<Department>("/admin/departments", { name: `finance ${tag.toUpperCase()}` }, 201)).id).toBe(finance.id);
    const legal = await builder.api.post<Department>("/admin/departments", { name: `Legal ${tag}` }, 201);
    await expectDetail(ws.api, "POST", "/admin/departments", { name: "   " }, 400, "Department name is required");
    expect((await builder.api.get<Department[]>("/admin/departments")).map((row) => row.name).sort()).toEqual([`Finance ${tag}`, `Legal ${tag}`]);
    await sam.api.refused("GET", "/admin/departments", 403);
    await sam.api.refused("POST", "/admin/departments", 403, { name: "Mine" });
    await ws.api.patch(`/admin/users/${sam.membershipId}`, { department_id: legal.id });

    // They show on the list's filter and the person's form.
    const page = await pageAs(ws.person);
    await page.goto(at(`/admin/users/${sam.membershipId}`));
    await expectRendered(page);
    await expect(page.locator("#department")).toHaveValue(legal.id);
    await expect(page.locator("#department option")).toHaveText(["No department", `Finance ${tag}`, `Legal ${tag}`]);
    await page.goto(at("/admin/users"));
    await expectRendered(page);
    await page.getByLabel("Department").selectOption({ label: `Legal ${tag}` });
    await expect(rows(page)).toHaveCount(1);
    await expect(page.getByRole("definition").nth(4)).toHaveText("1");

    // Deleting: admins only; the people in it have no department after.
    await builder.api.refused("DELETE", `/admin/departments/${legal.id}`, 403);
    await ws.api.delete(`/admin/departments/${legal.id}`, 204);
    expect(await ws.api.get<User>(`/admin/users/${sam.membershipId}`)).toMatchObject({ department_id: null, department_name: null });
    expect((await ws.api.get<Department[]>("/admin/departments")).map((row) => row.id)).toEqual([finance.id]);
    await expectDetail(ws.api, "DELETE", `/admin/departments/${legal.id}`, undefined, 404, "Department not found");
    await expectDetail(ws.api, "PATCH", `/admin/users/${sam.membershipId}`, { department_id: legal.id }, 422, "Department not found");
    await expectDetail(ws.api, "POST", "/admin/users", { email: `x-${tag}@e2e.example`, display_name: "X", role: "end_user", department_id: legal.id }, 422, "Department not found");
    await page.reload();
    await expectRendered(page);
    await page.getByLabel("Department").selectOption({ label: "No department" });
    await expect(rowOf(page, sam.name)).toHaveCount(1);
    await expect(page.getByLabel("Department").locator("option")).toHaveText(["All departments", "No department", `Finance ${tag}`]);
  });
});

test.describe("wings and what is kept", () => {
  test("[USERS-006] the wings a person holds and what each gives; counts of what is kept only for them", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("g").slice(-6);
    const agent = await publishedAgent(ws.api, `Agent ${tag}`);
    const team = await publishedTeam(ws.api, agent.id, `Team ${tag}`);
    const flow = await publishedFlow(ws.api, agent.id, `Flow ${tag}`);
    const tool = await echoTool(ws.api, `Echo ${tag}`);
    const front = await wing(ws.api, {
      name: `Front desk ${tag}`,
      designation: "Receptionist",
      members: [
        { target_type: "team", config_id: team.id },
        { target_type: "workflow", config_id: flow.id },
        { target_type: "tool", config_id: tool.id },
      ],
    });
    const back = await wing(ws.api, { name: `Back office ${tag}`, status: "draft" });
    const sam = await addPerson(ws.api, apiAs, "end_user", "Sam");
    const page = await pageAs(ws.person);

    await page.goto(at(`/admin/users/${sam.membershipId}`));
    await expectRendered(page);
    const table = page.getByRole("region", { name: "Assign wings" });
    const wings = table.getByRole("list", { name: "Wings" }).getByRole("listitem");
    await expect(table.getByText("0 assigned")).toBeVisible();
    await expect(wings.filter({ hasText: front.name })).toContainText("Receptionist · 1 team · 1 flow · 1 tool");
    await expect(wings.filter({ hasText: back.name })).toContainText("Nothing in it yet");
    await expect(wings.filter({ hasText: back.name })).toContainText("draft");
    await table.getByRole("button", { name: `Show what ${front.name} gives` }).click();
    const gives = wings.filter({ hasText: front.name });
    await expect(gives.getByRole("definition")).toHaveText([team.name, flow.name, tool.name]);
    await table.getByRole("button", { name: `Hide what ${front.name} gives` }).click();
    await table.getByRole("switch", { name: `Access to ${front.name}` }).check();
    await expect(table.getByText("1 assigned")).toBeVisible();
    await table.getByLabel("Show wings").selectOption("assigned");
    await expect(wings).toHaveCount(1);
    await table.getByLabel("Show wings").selectOption("available");
    await expect(wings).toHaveCount(1);
    await expect(wings.first()).toContainText(back.name);
    await table.getByLabel("Show wings").selectOption("all");
    await table.getByLabel("Search wings").fill("receptionist");
    await expect(wings).toHaveCount(1);
    await table.getByLabel("Search wings").fill("nothing like it");
    await expect(table.getByText("No wings match.")).toBeVisible();
    await table.getByLabel("Search wings").fill("");
    await saveUser(page);
    await expect(page.getByRole("status")).toHaveText("Saved");
    const access = await ws.api.get<WingAccess[]>(`/admin/users/${sam.membershipId}/wings`);
    expect(access.map((row) => [row.name, row.status, row.assigned, row.teams, row.flows, row.tools]).sort()).toEqual(
      [
        [front.name, "active", true, [team.name], [flow.name], [tool.name]],
        [back.name, "draft", false, [], [], []],
      ].sort(),
    );
    expect((await ws.api.get<User>(`/admin/users/${sam.membershipId}`)).wing_ids).toEqual([front.id]);
    // The wing gives them its team.
    expect((await sam.api.get<{ id: string }[]>("/api/wings/available")).map((row) => row.id)).toEqual([front.id]);
    await page.reload();
    await expectRendered(page);
    await expect(table.getByRole("switch", { name: `Access to ${front.name}` })).toBeChecked();
    await table.getByRole("button", { name: "Unassign all" }).click();
    await expect(table.getByText("0 assigned")).toBeVisible();
    await saveUser(page);
    await expect(page.getByRole("status")).toHaveText("Saved");
    expect((await ws.api.get<User>(`/admin/users/${sam.membershipId}`)).wing_ids).toEqual([]);

    // What is kept only for them: counts, never the contents.
    const empty = await ws.api.get<Kept>(`/admin/users/${sam.membershipId}/kept`);
    expect(empty).toMatchObject({ memory_facts: 0, memory_waiting: 0, impressions: 0, impression_facts: 0, connected_apps: 0, personal_secrets: 0, personal_schedules: 0, api_keys: 0, last_learned_at: null });
    await ws.api.patch(`/admin/users/${sam.membershipId}`, { wing_ids: [front.id] });
    await ws.api.put(`/admin/vault/users/${sam.id}/crm_key`, { value: "kept-1", kind: "secret" });
    await ws.api.put(`/admin/vault/users/${sam.id}/region`, { value: "eu", kind: "variable" });
    await sam.api.post("/api/me/schedules", { name: unique("mine"), target_type: "team", target_id: team.id, timing: { kind: "daily", time: "09:00" }, timezone: "UTC", message: "hi" }, 201);
    const kept = await ws.api.get<Kept>(`/admin/users/${sam.membershipId}/kept`);
    expect(kept).toMatchObject({ personal_secrets: 2, personal_schedules: 1, memory_facts: 0 });
    expect(JSON.stringify(kept)).not.toContain("kept-1");
    await page.reload();
    await expectRendered(page);
    const section = page.getByLabel("Kept about them", { exact: true });
    await expect(page.getByRole("heading", { name: "What is kept about them" })).toBeVisible();
    await expect(section.getByRole("term")).toHaveText([
      "Personal memory",
      "Waiting to be shared",
      "Impressions",
      "Agent memories",
      "Connected apps",
      "Personal secrets",
      "Personal schedules",
      "Personal API keys",
    ]);
    await expect(section.getByRole("definition")).toHaveText([
      "0 facts",
      "0 facts",
      "0 agents or teams, 0 notes",
      kept.agent_memories === null ? "Unavailable" : `${kept.agent_memories} memories`,
      "0 accounts",
      "2 items",
      "1 schedule",
      "0 keys",
    ]);
    await expectDetail(ws.api, "GET", `/admin/users/${NOWHERE}/kept`, undefined, 404, "User not found");
    await expectDetail(ws.api, "GET", `/admin/users/${NOWHERE}/wings`, undefined, 404, "User not found");
    await sam.api.refused("GET", `/admin/users/${sam.membershipId}/kept`, 403);
    await sam.api.refused("GET", `/admin/users/${sam.membershipId}/wings`, 403);

    // Linking an account by email: already linked, nothing changes.
    const synced = await ws.api.post<User>(`/admin/users/${sam.membershipId}/sync-identity`, undefined, 200);
    expect(synced).toMatchObject({ user_id: sam.id, status: "active" });
    await expectDetail(ws.api, "POST", `/admin/users/${NOWHERE}/sync-identity`, undefined, 404, "User not found");
    await sam.api.refused("POST", `/admin/users/${sam.membershipId}/sync-identity`, 403);
  });
});

test.describe("service accounts", () => {
  test("[USERS-007] create a service account from Create user, give it keys and wings, turn it off, delete it", async ({ request, pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("s").slice(-6);
    const ops = await ws.api.post<Department>("/admin/departments", { name: `Ops ${tag}` }, 201);
    const desk = await wing(ws.api, { name: `Desk ${tag}` });
    const yard = await wing(ws.api, { name: `Yard ${tag}` });
    const page = await pageAs(ws.person);

    await page.goto(at("/admin/users/new"));
    await expectRendered(page);
    await page.getByRole("radio", { name: /^Service account/ }).check();
    await expect(page.locator("#display-name")).toHaveCount(0);
    const create = page.getByRole("button", { name: "Create service account" });
    await create.click();
    await expect(page.getByRole("alert")).toHaveText("Name is required");
    await page.locator("#sa-name").fill(`Billing Sync ${tag}`);
    await expect(page.getByText(`svc-billing-sync-${tag}`)).toBeVisible();
    await page.locator("#sa-role").selectOption({ label: "Builder" });
    await expect(page.getByText("Also builds wings, teams, flows, agents and tools. Its keys can't have more.")).toBeVisible();
    await page.locator("#sa-department").selectOption({ label: `Ops ${tag}` });
    await page.locator("#sa-purpose").fill("Pushes invoices every night");
    const picker = page.getByRole("region", { name: "Assign wings" });
    await picker.getByRole("button", { name: "Select all" }).click();
    await expect(picker.getByRole("checkbox", { checked: true })).toHaveCount(2);
    await picker.getByRole("button", { name: "Clear all" }).click();
    await expect(picker.getByRole("checkbox", { checked: true })).toHaveCount(0);
    await picker.getByRole("checkbox", { name: desk.name }).check();
    await create.click();
    await expect.poll(() => pathOf(page)).toMatch(new RegExp(`^${at("/admin/service-accounts/")}[0-9a-f-]{36}$`));
    await expectRendered(page);
    expect(new URL(page.url()).searchParams.get("created")).toBe("1");
    const id = pathOf(page).split("/").pop()!;
    await expect(page.getByRole("status")).toHaveText("Service account created. Make a key so it can call the API.");
    await expect(page.getByRole("heading", { name: `Billing Sync ${tag}` })).toBeVisible();
    await expect(page.getByText(`Service account · svc-billing-sync-${tag} · Ops ${tag}`)).toBeVisible();
    await expect(page.getByText("Never used")).toBeVisible();
    await expect(page.getByText("No keys yet.")).toBeVisible();
    const made = await ws.api.get<Account>(`/admin/service-accounts/${id}`);
    expect(made).toMatchObject({ name: `Billing Sync ${tag}`, handle: `svc-billing-sync-${tag}`, role: "builder", department_id: ops.id, purpose: "Pushes invoices every night", is_active: true, keys: 0, wing_ids: [desk.id] });

    // A key: it acts as the account, and shows on its page.
    const key = await ws.api.post<{ key: string; id: string }>("/admin/api-keys", { kind: "service_account", service_account_id: id, description: `nightly ${tag}`, role: "builder" }, 201);
    const robot = new Api(request, key.key);
    await robot.get("/admin/agents");
    expect((await ws.api.get<{ description: string }[]>(`/admin/service-accounts/${id}/keys`)).map((row) => row.description)).toEqual([`nightly ${tag}`]);
    await page.goto(at(`/admin/service-accounts/${id}`));
    await expectRendered(page);
    await expect(page.getByRole("status")).toHaveCount(0);
    const keys = page.getByRole("list", { name: "Keys" }).getByRole("listitem");
    await expect(keys).toHaveCount(1);
    await expect(keys.first()).toContainText(`nightly ${tag}`);
    await expect(keys.first()).toContainText("Never expires");
    await expect(page.getByText(/^Last used /)).toBeVisible();

    // Edit: name, wings, and off (its keys stop at once).
    const table = page.getByRole("region", { name: "Assign wings" });
    await table.getByRole("switch", { name: `Access to ${yard.name}` }).check();
    await page.locator("#sa-name").fill("  ");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("alert")).toHaveText("Name is required");
    await page.locator("#sa-name").fill(`Invoice Sync ${tag}`);
    await page.locator("#sa-status").selectOption("disabled");
    await expect(page.getByText("Disabled stops every key of this account at once.")).toBeVisible();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("status")).toHaveText("Saved");
    const saved = await ws.api.get<Account>(`/admin/service-accounts/${id}`);
    expect(saved).toMatchObject({ name: `Invoice Sync ${tag}`, handle: `svc-invoice-sync-${tag}`, is_active: false });
    expect(saved.wing_ids.sort()).toEqual([desk.id, yard.id].sort());
    expect((await ws.api.get<WingAccess[]>(`/admin/service-accounts/${id}/wings`)).filter((row) => row.assigned).map((row) => row.name).sort()).toEqual([desk.name, yard.name].sort());
    expect((await robot.raw("GET", "/admin/agents")).status()).toBe(401);
    await ws.api.patch(`/admin/service-accounts/${id}`, { is_active: true });
    await robot.get("/admin/agents");
    expect((await ws.api.get<Summary>("/admin/users/summary")).service_accounts).toBe(1);

    // On the users list.
    await page.goto(at("/admin/users?type=service"));
    await expectRendered(page);
    await expect(page.getByLabel("Type")).toHaveValue("service");
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText("1 active key · Pushes invoices every night");
    await rows(page).first().getByRole("link").click();
    await expect(page.getByRole("heading", { name: `Invoice Sync ${tag}` })).toBeVisible();

    // What the API checks.
    await expectDetail(ws.api, "POST", "/admin/service-accounts", { name: "" }, 422);
    await expectDetail(ws.api, "POST", "/admin/service-accounts", { name: "Bad", department_id: NOWHERE }, 422);
    await expectDetail(ws.api, "PATCH", `/admin/service-accounts/${id}`, { name: "   " }, 422, "Name is required");
    await expectDetail(ws.api, "PATCH", `/admin/service-accounts/${id}`, { department_id: NOWHERE }, 422, "Department not found");
    await expectDetail(ws.api, "PATCH", `/admin/service-accounts/${id}`, { wing_ids: [NOWHERE] }, 422, "Wing not found");
    for (const path of ["", "/keys", "/wings"]) await expectDetail(ws.api, "GET", `/admin/service-accounts/${NOWHERE}${path}`, undefined, 404, "Service account not found");
    await expectDetail(ws.api, "PATCH", `/admin/service-accounts/${NOWHERE}`, { name: "x" }, 404, "Service account not found");
    await expectDetail(ws.api, "DELETE", `/admin/service-accounts/${NOWHERE}`, undefined, 404, "Service account not found");
    const builder = await addPerson(ws.api, apiAs, "builder", "Bo");
    await builder.api.refused("GET", `/admin/service-accounts/${id}`, 403);
    await builder.api.refused("POST", "/admin/service-accounts", 403, { name: "Mine" });

    // Delete: its key goes with it.
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(`Delete Invoice Sync ${tag}? Its key stops working and is deleted, and its wing access goes. Its activities stay.`);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect.poll(() => new URL(page.url()).pathname + new URL(page.url()).search).toBe(`${at("/admin/users")}?type=service`);
    await expectRendered(page);
    await expect(page.getByText("No users match these filters.")).toBeVisible();
    await expectDetail(ws.api, "GET", `/admin/service-accounts/${id}`, undefined, 404, "Service account not found");
    expect((await robot.raw("GET", "/admin/agents")).status()).toBe(401);
    // Its page is gone.
    await page.goto(at(`/admin/service-accounts/${id}`));
    await expect(page.getByText("This page does not exist.")).toBeVisible();
  });
});

test.describe("a person's values", () => {
  test("[USERS-008] an admin sets and deletes a person's secrets and variables; values are never shown back", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const tag = unique("v").slice(-6);
    const sam = await addPerson(ws.api, apiAs, "end_user", "Sam");
    const ivy = await invited(ws.api, tag);
    const value = `sk-live-${tag}-do-not-show`;
    const page = await pageAs(ws.person);

    await page.goto(at(`/admin/users/${sam.membershipId}`));
    await expectRendered(page);
    const vault = page.locator("section").filter({ has: page.getByRole("heading", { name: "Secrets & Variables" }) });
    await expect(vault.getByText("No secrets yet.")).toBeVisible();
    const save = vault.getByRole("button", { name: "Save" });
    await vault.getByLabel("Name").fill("9crm");
    await vault.getByLabel("Value").fill(value);
    await save.click();
    await expect(vault.getByText("Name must match ^[a-zA-Z][a-zA-Z0-9_]{0,63}$")).toBeVisible();
    await vault.getByLabel("Name").fill("crm_key");
    await vault.getByLabel("Value").fill("   ");
    await save.click();
    await expect(vault.getByText("Value is required")).toBeVisible();
    await vault.getByLabel("Value").fill(value);
    await save.click();
    const entries = vault.getByRole("listitem");
    await expect(entries).toHaveCount(1);
    await expect(entries.first()).toContainText("crm_key");
    await expect(entries.first()).toContainText("value hidden");
    await expect(vault.getByLabel("Value")).toHaveValue("");
    await expect(page.getByText(value)).toHaveCount(0);
    // Variables apart.
    await vault.getByRole("button", { name: "Variables" }).click();
    await expect(vault.getByText("No variables yet.")).toBeVisible();
    await vault.getByLabel("Name").fill("region");
    await vault.getByLabel("Value").fill("eu-west");
    await save.click();
    await expect(entries).toHaveCount(1);
    await expect(entries.first()).toContainText("region");
    await page.reload();
    await expectRendered(page);
    await expect(entries).toHaveCount(1);
    await expect(entries.first()).toContainText("crm_key");
    expect(await page.content()).not.toContain(value);

    // The API: names, kinds and times only.
    const listed = await ws.api.get<VaultEntry[]>(`/admin/vault/users/${sam.id}`);
    expect(listed.map((row) => [row.name, row.kind]).sort()).toEqual([["crm_key", "secret"], ["region", "variable"]]);
    expect(JSON.stringify(listed)).not.toContain(value);
    expect(Object.keys(listed[0]).sort()).toEqual(["kind", "name", "updated_at"]);
    // Setting it again replaces it.
    const again = await ws.api.put<VaultEntry>(`/admin/vault/users/${sam.id}/crm_key`, { value: "rotated", kind: "secret" });
    expect(again.updated_at > listed.find((row) => row.name === "crm_key")!.updated_at).toBe(true);
    // The person sees the names in their own settings, never the values either.
    const own = await sam.api.get<VaultEntry[]>("/api/me/vault");
    expect(own.map((row) => row.name).sort()).toEqual(["crm_key", "region"]);
    expect(JSON.stringify(own)).not.toContain("rotated");

    // Delete, with a confirmation.
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe("Delete “crm_key”?");
      void dialog.accept();
    });
    await vault.getByRole("button", { name: "Delete crm_key" }).click();
    await expect(vault.getByText("No secrets yet.")).toBeVisible();
    expect((await ws.api.get<VaultEntry[]>(`/admin/vault/users/${sam.id}`)).map((row) => row.name)).toEqual(["region"]);
    page.once("dialog", (dialog) => void dialog.dismiss());
    await vault.getByRole("button", { name: "Variables" }).click();
    await vault.getByRole("button", { name: "Delete region" }).click();
    await expect(entries).toHaveCount(1);

    // Whose values an admin may set: this workspace's people, by sign-in id.
    const targets = await ws.api.get<{ user_id: string; display_name: string; email: string }[]>("/admin/vault/users");
    expect(targets.map((row) => row.email).sort()).toEqual([ivy.email, sam.email, ws.person.email].sort());
    expect(targets.find((row) => row.email === sam.email)).toEqual({ user_id: sam.id, display_name: sam.name, email: sam.email });
    await expectDetail(ws.api, "PUT", `/admin/vault/users/${sam.id}/9bad`, { value: "x", kind: "secret" }, 400, "Name must match ^[a-zA-Z][a-zA-Z0-9_]{0,63}$");
    await expectDetail(ws.api, "DELETE", `/admin/vault/users/${sam.id}/crm_key`, undefined, 404, "Vault entry not found");
    for (const [method, path] of [["GET", ""], ["PUT", "/k"], ["DELETE", "/k"]] as const) {
      await expectDetail(ws.api, method, `/admin/vault/users/someone-else${path}`, method === "PUT" ? { value: "x", kind: "secret" } : undefined, 404, "User is not a member of this organization");
    }
    await sam.api.refused("GET", "/admin/vault/users", 403);
    await sam.api.refused("PUT", `/admin/vault/users/${sam.id}/k`, 403, { value: "x", kind: "secret" });
  });
});

test.describe("other workspaces", () => {
  test("[USERS-009] an admin reaches nothing of another workspace's people, departments, accounts or values", async ({ pageAs, apiAs, standins }) => {
    const mine = await workspaceOfOne(standins, apiAs);
    const theirs = await workspaceOfOne(standins, apiAs);
    const tag = unique("x").slice(-6);
    const sam = await addPerson(theirs.api, apiAs, "end_user", "Sam");
    const ivy = await invited(theirs.api, tag);
    const dept = await theirs.api.post<Department>("/admin/departments", { name: `Theirs ${tag}` }, 201);
    const account = await theirs.api.post<Account>("/admin/service-accounts", { name: `Their robot ${tag}` }, 201);
    const theirWing = await wing(theirs.api, { name: `Their wing ${tag}` });
    await theirs.api.put(`/admin/vault/users/${sam.id}/crm_key`, { value: "theirs", kind: "secret" });
    const me = mine.api;

    const notFound = "User not found";
    for (const [method, path, data] of [
      ["GET", `/admin/users/${sam.membershipId}`, undefined],
      ["PATCH", `/admin/users/${sam.membershipId}`, { role: "tenant_admin" }],
      ["DELETE", `/admin/users/${sam.membershipId}`, undefined],
      ["GET", `/admin/users/${sam.membershipId}/kept`, undefined],
      ["GET", `/admin/users/${sam.membershipId}/wings`, undefined],
      ["POST", `/admin/users/${sam.membershipId}/password`, { password: "Taken-over-2026", password_confirm: "Taken-over-2026" }],
      ["POST", `/admin/users/${sam.membershipId}/password-reset`, undefined],
      ["POST", `/admin/users/${ivy.id}/invite`, undefined],
      ["POST", `/admin/users/${sam.membershipId}/sign-in-link`, undefined],
      ["POST", `/admin/users/${sam.membershipId}/sync-identity`, undefined],
    ] as const) {
      await expectDetail(me, method, path, data, 404, notFound);
    }
    for (const [method, path, data] of [
      ["GET", "", undefined],
      ["PUT", "/crm_key", { value: "mine now", kind: "secret" }],
      ["DELETE", "/crm_key", undefined],
    ] as const) {
      await expectDetail(me, method, `/admin/vault/users/${sam.id}${path}`, data, 404, "User is not a member of this organization");
    }
    for (const [method, path, data] of [
      ["GET", "", undefined],
      ["GET", "/keys", undefined],
      ["GET", "/wings", undefined],
      ["PATCH", "", { is_active: false }],
      ["DELETE", "", undefined],
    ] as const) {
      await expectDetail(me, method, `/admin/service-accounts/${account.id}${path}`, data, 404, "Service account not found");
    }
    await expectDetail(me, "DELETE", `/admin/departments/${dept.id}`, undefined, 404, "Department not found");
    const own = await addPerson(me, apiAs, "end_user", "Kim");
    await expectDetail(me, "PATCH", `/admin/users/${own.membershipId}`, { department_id: dept.id }, 422, "Department not found");
    await expectDetail(me, "POST", "/admin/service-accounts", { name: "Borrow", department_id: dept.id }, 422);
    await expectDetail(me, "PATCH", `/admin/users/${own.membershipId}`, { wing_ids: [theirWing.id] }, 404);
    const bulk = await me.post<Bulk>("/admin/users/bulk", { rows: [{ email: `z-${tag}@e2e.example`, wings: [theirWing.id] }, { email: sam.email }] }, 200);
    expect(bulk.results.map((row) => row.detail)).toEqual([`No wing named ${theirWing.id}`, "This email is already in use."]);
    // Lists show only their own.
    expect((await me.get<User[]>("/admin/users")).map((row) => row.email).sort()).toEqual([mine.person.email, own.email].sort());
    expect(await me.get<Department[]>("/admin/departments")).toEqual([]);
    expect(await me.get<Account[]>("/admin/service-accounts")).toEqual([]);
    expect((await me.get<{ email: string }[]>("/admin/vault/users")).map((row) => row.email).sort()).toEqual([mine.person.email, own.email].sort());

    // Nothing changed for them.
    expect(await theirs.api.get<User>(`/admin/users/${sam.membershipId}`)).toMatchObject({ role: "end_user", is_active: true });
    expect((await theirs.api.get<VaultEntry[]>(`/admin/vault/users/${sam.id}`)).map((row) => row.name)).toEqual(["crm_key"]);
    expect((await theirs.api.get<Account>(`/admin/service-accounts/${account.id}`)).is_active).toBe(true);
    expect(await standins.outbox("resend").then((all) => all.filter((entry) => JSON.stringify(entry.body).includes(sam.email)).length)).toBe(0);

    // Their pages show as missing.
    const page = await pageAs(mine.person);
    await page.goto(at(`/admin/users/${sam.membershipId}`));
    await expect(page.getByText("This page does not exist.")).toBeVisible();
    await page.goto(at(`/admin/service-accounts/${account.id}`));
    await expect(page.getByText("This page does not exist.")).toBeVisible();
  });
});
