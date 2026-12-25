/**
 * Storages: workspace databases of tables and JSON records. Admins and builders shape
 * them (schemaless or schemafull tables, fields, indexes), browse and edit records and
 * query them in the Storages language; agents and teams with the Storage switch use
 * them through tools (the scripted model calls them with `#tool`), and Python tools
 * through `self.storage`, also when called directly through a wing's API. Every test
 * has a workspace of its own, so caps and counts are exact.
 */
import type { Page } from "@playwright/test";

import { Api } from "../../support/api";
import { addPerson, answerOf, publishedAgent, publishedTeam, runAgent, unique, wing, workspaceOfOne } from "../../support/build";
import { at, expect, expectRendered, test } from "../../support/fixtures";

type Table = { id: string; name: string; schema_mode: string; fields: { name: string; type: string; default?: unknown }[]; indexes: { name: string; fields: string[]; unique: boolean }[]; record_count: number; used_bytes: number };
type Storage = { id: string; name: string; display_name: string; description: string; schema_mode: string; quota_mb: number; active: boolean; used_bytes: number; table_count: number; record_count: number; created_by: string };
type Detail = Storage & { tables: Table[]; used_by: { id: string; name: string; kind: string; write: boolean }[] };
type Row = { id: string; key: string; data: Record<string, unknown>; size_bytes: number; created_by: string; updated_by: string };
type Result = { statement: number; kind: string; result: unknown[]; count: number; truncated: boolean };
type ModelBody = { last_user?: string; system?: string; tools?: string[] };

const S = "/admin/storages";
const NOWHERE = "00000000-0000-4000-8000-000000000000";

async function newStorage(api: Api, name: string, extra: Record<string, unknown> = {}): Promise<Detail> {
  return api.post<Detail>(S, { name, ...extra }, 201);
}

async function query(api: Api, storageId: string, text: string, params: Record<string, unknown> = {}): Promise<Result[]> {
  return (await api.post<{ results: Result[] }>(`${S}/${storageId}/query`, { query: text, params }, 200)).results;
}

async function refusedQuery(api: Api, storageId: string, text: string, detail: string | RegExp, params: Record<string, unknown> = {}) {
  const response = await api.raw("POST", `${S}/${storageId}/query`, { data: { query: text, params } });
  const body = (await response.json()) as { detail: unknown };
  expect(response.status(), `${text}: ${JSON.stringify(body)}`).toBe(422);
  if (typeof detail === "string") expect(body.detail).toBe(detail);
  else expect(String(body.detail)).toMatch(detail);
}

async function expectDetail(api: Api, method: string, path: string, data: unknown, status: number, detail?: string) {
  const response = await api.raw(method, path, { data });
  const text = await response.text();
  expect(response.status(), `${method} ${path}: ${text}`).toBe(status);
  if (detail !== undefined) expect((JSON.parse(text) as { detail: unknown }).detail).toBe(detail);
}

function storageName(prefix: string): string {
  return `${prefix}_${unique("s").slice(-6).replace(/-/g, "")}`;
}

/** The model calls of a run whose newest message has this text. */
async function modelCalls(standins: { outbox(service?: string): Promise<{ note: string; body: unknown }[]> }, text: string): Promise<ModelBody[]> {
  return (await standins.outbox("model"))
    .filter((entry) => entry.note !== "embeddings")
    .map((entry) => (entry.body ?? {}) as ModelBody)
    .filter((body) => body.last_user?.includes(text));
}

/** Turn on an agent's Storage switch and publish. */
async function withStorage(admin: Api, agentId: string, settings: Record<string, unknown>) {
  await admin.patch(`/admin/agents/${agentId}`, { settings: { storage: true, ...settings } });
  await admin.post(`/admin/agents/${agentId}/publish`, undefined, 200);
}

/** What an agent's storage tool answered, through the scripted model. */
async function toolSays(api: Api, agentId: string, tool: string, args: Record<string, unknown>): Promise<string> {
  const run = await runAgent(api, agentId, `#tool ${tool} ${JSON.stringify(args)}`);
  expect(run.status, run.body).toBe(200);
  return answerOf(run.events);
}

function tab(page: Page, name: string) {
  return page.getByRole("tab", { name, exact: true });
}

function records(page: Page) {
  return page.getByRole("list", { name: "Records" }).getByRole("listitem");
}

test.describe("storages and tables", () => {
  test("[STORAGES-001] create a storage on the page, add tables, define fields and indexes", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("s").slice(-6).replace(/-/g, "");
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/storages"));
    await expectRendered(page);
    await expect(page.getByText("No storages yet. Create one to give agents and tools a place to keep records.")).toBeVisible();

    // Create: the name follows the display name until it's edited; checked before sending.
    await page.getByRole("link", { name: "Create storage" }).click();
    await expect(page).toHaveURL(/\/admin\/storages\/new$/);
    await expectRendered(page);
    await page.getByRole("button", { name: "Create storage" }).click();
    await expect(page.getByRole("alert")).toHaveText("Give the storage a display name");
    await page.locator("#st-display").fill(`9 Customer CRM ${tag}!`);
    await expect(page.locator("#st-name")).toHaveValue(`customer-crm-${tag}`);
    await page.locator("#st-name").fill("X");
    await expect(page.locator("#st-name")).toHaveValue("x");
    await page.getByRole("button", { name: "Create storage" }).click();
    await expect(page.getByRole("alert")).toHaveText("Use 2–63 lowercase letters, numbers, - or _, starting with a letter");
    await page.locator("#st-name").fill(`crm_${tag}`);
    await page.locator("#st-quota").fill("0");
    await page.getByRole("button", { name: "Create storage" }).click();
    // The browser holds the form back: the quota is 1–10,240.
    expect(await page.locator("#st-quota").evaluate((input: HTMLInputElement) => input.validity.rangeUnderflow)).toBe(true);
    await expect(page).toHaveURL(/\/admin\/storages\/new$/);
    await page.locator("#st-quota").fill("5");
    await page.locator("#st-description").fill("Leads the sales agents keep.");
    await expect(page.getByText("Tables appear on first write and take any fields.")).toBeVisible();
    await page.locator("#st-mode").selectOption("schemafull");
    await expect(page.getByText("Tables and their fields must be defined before records are written.")).toBeVisible();
    await page.locator("#st-mode").selectOption("schemaless");
    await page.getByRole("button", { name: "Create storage" }).click();
    await expect(page).toHaveURL(/\/admin\/storages\/[0-9a-f-]{36}$/);
    await expectRendered(page);
    const storageId = page.url().split("/").pop()!;
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(`9 Customer CRM ${tag}!`);
    await expect(page.getByText(`Agents and tools use it as crm_${tag} · Leads the sales agents keep.`)).toBeVisible();
    await expect(page.getByText("0 B of 5 MB")).toBeVisible();
    await expect(page.getByText("No tables yet. Create one, or write a record and its table appears.")).toBeVisible();
    await expect(page.getByText(/No agent or team picks this storage by name/)).toBeVisible();

    // Tables: checked names, no two alike.
    await page.locator("#st-table-name").fill("2leads");
    await page.getByRole("button", { name: "Create table" }).click();
    await expect(page.getByRole("alert")).toHaveText("Use letters, numbers or _, starting with a letter or _");
    await page.locator("#st-table-name").fill("leads");
    await page.getByRole("button", { name: "Create table" }).click();
    const tables = page.getByRole("list", { name: "Tables" });
    await expect(tables).toContainText("leadsschemaless");
    await expect(tables).toContainText("0 records · 0 B · 0 fields");
    await page.locator("#st-table-name").fill("leads");
    await page.getByRole("button", { name: "Create table" }).click();
    await expect(page.getByRole("alert")).toHaveText(/There is already a table leads\.$/);
    await page.locator("#st-table-name").fill("accounts");
    await page.locator("#st-table-mode").selectOption("schemafull");
    await page.getByRole("button", { name: "Create table" }).click();
    await expect(tables.getByRole("listitem")).toHaveCount(2);
    await expect(page.locator("p.th-label", { hasText: /^Tables$/ }).locator("..")).toContainText("2");

    // A table's schema: fields with types and defaults, indexes.
    await tables.getByRole("link", { name: "Open" }).last().click();
    await expect(page).toHaveURL(new RegExp(`/admin/storages/${storageId}/tables/leads$`));
    await expectRendered(page);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("leads");
    await tab(page, "Schema").click();
    await expect(page.getByText("No fields defined. Records can have any fields; defined ones are checked.")).toBeVisible();
    await page.locator("#st-field-name").fill("id");
    await page.getByRole("button", { name: "Define field" }).click();
    await expect(page.getByRole("alert")).toHaveText("id is the record id");
    await page.locator("#st-field-name").fill("address..city");
    await page.getByRole("button", { name: "Define field" }).click();
    await expect(page.getByRole("alert")).toHaveText("Use letters, numbers or _, with dots for nested fields (address.city)");
    await page.locator("#st-field-name").fill("email");
    await page.getByLabel("Optional").uncheck();
    await expect(page.getByText("Type string", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Define field" }).click();
    await expect(page.getByRole("status")).toHaveText("Field email defined");
    await page.locator("#st-field-name").fill("score");
    await page.locator("#st-field-type").selectOption("int");
    await page.getByLabel("Optional").check();
    await page.locator("#st-field-default").fill('"high"');
    await page.getByRole("button", { name: "Define field" }).click();
    await expect(page.getByRole("alert")).toHaveText(/The default for score doesn't match its type option<int>\.$/);
    await page.locator("#st-field-default").fill("10");
    await page.getByRole("button", { name: "Define field" }).click();
    await expect(page.getByRole("status")).toHaveText("Field score defined");
    await page.locator("#st-field-name").fill("tags");
    await page.locator("#st-field-type").selectOption("string");
    await page.getByLabel("A list of these").check();
    await expect(page.getByText("Type option<array<string>>", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Define field" }).click();
    const fields = page.getByRole("list", { name: "Fields" });
    await expect(fields.getByRole("listitem")).toHaveCount(3);
    await expect(fields).toContainText("score option<int> · default 10");
    await page.getByRole("button", { name: "Create index" }).click();
    await expect(page.getByRole("alert")).toHaveText("Name the index and list its fields");
    await page.locator("#st-index-name").fill("by_email");
    await page.locator("#st-index-fields").fill("email");
    await page.getByLabel("Unique").check();
    await page.getByRole("button", { name: "Create index" }).click();
    await expect(page.getByRole("status")).toHaveText("Index by_email created");
    await expect(page.getByRole("list", { name: "Indexes" })).toContainText("by_email on email unique");
    await expect(page.locator("pre").first()).toHaveText(
      [
        "DEFINE TABLE leads SCHEMALESS;",
        "DEFINE FIELD email ON leads TYPE string;",
        "DEFINE FIELD score ON leads TYPE option<int> DEFAULT 10;",
        "DEFINE FIELD tags ON leads TYPE option<array<string>>;",
        "DEFINE INDEX by_email ON leads FIELDS email UNIQUE;",
      ].join("\n"),
    );
    // A field an index uses stays until the index goes.
    await page.getByRole("button", { name: "Remove field email" }).click();
    await expect(page.getByRole("alert")).toHaveText(/The index by_email uses email; remove the index first\.$/);
    await page.getByRole("button", { name: "Remove index by_email" }).click();
    await expect(page.getByText("No indexes. Every field can be searched already; a unique index stops two records sharing a value.")).toBeVisible();
    await page.getByRole("button", { name: "Remove field tags" }).click();
    await expect(fields.getByRole("listitem")).toHaveCount(2);
    // Schemafull from now on.
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await page.locator("#st-schema-mode").selectOption("schemafull");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("status")).toHaveText("Saved");
    await expect(page.getByRole("heading", { level: 1 }).locator("..")).toContainText("schemafull");

    const table = await admin.get<Table>(`${S}/${storageId}/tables/leads`);
    expect(table).toMatchObject({ name: "leads", schema_mode: "schemafull", indexes: [], fields: [{ name: "email", type: "string" }, { name: "score", type: "option<int>", default: 10 }] });
  });

  test("[STORAGES-001] the API checks names, types, fields and indexes; builders may, members may not; only this workspace's", async ({ apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const bea = await addPerson(admin, apiAs, "builder", "Bea");
    const sam = await addPerson(admin, apiAs, "end_user", "Sam");
    const name = storageName("shop");

    for (const bad of ["a", "1shop", "Shop", "shop!", "x".repeat(64)]) {
      await expectDetail(admin, "POST", S, { name: bad }, 422, bad.length > 63 ? undefined : "The name is 2–63 lowercase letters, numbers, - or _, starting with a letter (agents use it to find the storage).");
    }
    await expectDetail(admin, "POST", S, { name, quota_mb: 0 }, 422);
    await expectDetail(admin, "POST", S, { name, quota_mb: 10241 }, 422);
    await expectDetail(admin, "POST", S, { name, schema_mode: "strict" }, 422);
    const made = await newStorage(bea.api, name, { display_name: "  ", description: "  Orders and returns  " });
    expect(made).toMatchObject({ name, display_name: name, description: "Orders and returns", schema_mode: "schemaless", quota_mb: 100, active: true, used_bytes: 0, table_count: 0, record_count: 0, created_by: bea.name, tables: [], used_by: [] });
    await expectDetail(admin, "POST", S, { name: ` ${name} ` }, 409, `There is already a storage named ${name}.`);
    for (const path of [S, `${S}/dropdown`, `${S}/${made.id}`]) await expectDetail(sam.api, "GET", path, undefined, 403);
    await expectDetail(sam.api, "POST", `${S}/${made.id}/query`, { query: "INFO FOR DB" }, 403);

    // Tables and their names.
    await expectDetail(admin, "POST", `${S}/${made.id}/tables`, { name: "9lives" }, 422, "Table names are 1–63 letters, numbers or _, starting with a letter or _.");
    const orders = await admin.post<Table>(`${S}/${made.id}/tables`, { name: "orders" }, 201);
    expect(orders).toMatchObject({ name: "orders", schema_mode: "schemaless", fields: [], indexes: [], record_count: 0 });
    await expectDetail(admin, "POST", `${S}/${made.id}/tables`, { name: "orders" }, 409, "There is already a table orders.");
    expect(await admin.get<Table[]>(`${S}/${made.id}/tables`)).toEqual([orders]);
    await expectDetail(admin, "GET", `${S}/${made.id}/tables/missing`, undefined, 404, "Table not found");
    await expectDetail(admin, "GET", `${S}/${made.id}/tables/bad%20name`, undefined, 404, "Table not found");
    await expectDetail(admin, "PATCH", `${S}/${made.id}/tables/orders`, { schema_mode: "loose" }, 422);

    // Fields.
    const field = (body: Record<string, unknown>) => admin.raw("POST", `${S}/${made.id}/tables/orders/fields`, { data: body });
    for (const [body, detail] of [
      [{ name: "id", type: "string" }, /^id is the record id; it can't be defined as a field\.$/],
      [{ name: "a..b" }, /^Field names are letters, numbers or _, joined with dots \(address\.city\)\.$/],
      [{ name: "total", type: "money" }, /money/],
      [{ name: "total", type: "int", has_default: true, default: "ten" }, /^The default for total doesn't match its type int\.$/],
    ] as const) {
      const response = await field(body);
      expect(response.status(), JSON.stringify(body)).toBe(422);
      expect(((await response.json()) as { detail: string }).detail).toMatch(detail);
    }
    const typed = await admin.post<Table>(`${S}/${made.id}/tables/orders/fields`, { name: "address.city", type: "option<string>", has_default: true, default: "Pune" }, 200);
    expect(typed.fields).toEqual([{ name: "address.city", type: "option<string>", default: "Pune" }]);
    await admin.post(`${S}/${made.id}/tables/orders/fields`, { name: "address.city", type: "string" }, 200);
    expect((await admin.get<Table>(`${S}/${made.id}/tables/orders`)).fields).toEqual([{ name: "address.city", type: "string" }]);
    await expectDetail(admin, "DELETE", `${S}/${made.id}/tables/orders/fields/nothing`, undefined, 422, "orders has no field nothing.");

    // Indexes.
    await expectDetail(admin, "POST", `${S}/${made.id}/tables/orders/indexes`, { name: "by-city", fields: ["address.city"] }, 422, "Index names are letters, numbers or _.");
    await expectDetail(admin, "POST", `${S}/${made.id}/tables/orders/indexes`, { name: "by_city", fields: [] }, 422);
    await expectDetail(admin, "POST", `${S}/${made.id}/tables/orders/indexes`, { name: "by_city", fields: ["a", "b", "c", "d", "e", "f"] }, 422);
    await expectDetail(admin, "POST", `${S}/${made.id}/tables/orders/indexes`, { name: "by_city", fields: ["address.city", "address.city"] }, 422, "An index covers 1–5 different fields.");
    expect((await admin.post<Table>(`${S}/${made.id}/tables/orders/indexes`, { name: "by_city", fields: ["address.city"] }, 200)).indexes).toEqual([{ name: "by_city", fields: ["address.city"], unique: false }]);
    await expectDetail(admin, "POST", `${S}/${made.id}/tables/orders/indexes`, { name: "by_city", fields: ["status"] }, 422, "orders already has an index by_city.");
    await expectDetail(admin, "DELETE", `${S}/${made.id}/tables/orders/indexes/nothing`, undefined, 422, "orders has no index nothing.");
    // A unique index can't be made while records share the value.
    await query(admin, made.id, "INSERT INTO orders [{status: 'open', address: {city: 'Goa'}}, {status: 'open', address: {city: 'Goa'}}]");
    await expectDetail(admin, "POST", `${S}/${made.id}/tables/orders/indexes`, { name: "one_status", fields: ["status"], unique: true }, 422, "Some records share the same status, so one_status can't be unique yet.");

    // Listing and finding.
    const other = await newStorage(admin, storageName("archive"), { display_name: "Old archive", description: "Closed years" });
    expect((await admin.get<Storage[]>(S)).map((item) => item.name)).toEqual([other.name, name].sort());
    expect((await admin.get<Storage[]>(`${S}?q=CLOSED`)).map((item) => item.id)).toEqual([other.id]);
    expect((await admin.get<Storage[]>(`${S}?q=old%20arch`)).map((item) => item.id)).toEqual([other.id]);
    expect(await admin.get(`${S}/dropdown`)).toEqual([
      { id: other.id, name: other.name, display_name: "Old archive", description: "Closed years", active: true },
      { id: made.id, name, display_name: name, description: "Orders and returns", active: true },
    ].sort((a, b) => a.name.localeCompare(b.name)));
    expect((await admin.get<Storage[]>(S)).find((item) => item.id === made.id)).toMatchObject({ table_count: 1, record_count: 2 });

    // Another workspace's storages are not found.
    const acme = await apiAs({ email: "admin@acme.example.com" });
    for (const [method, path, data] of [
      ["GET", `${S}/${made.id}`, undefined],
      ["PATCH", `${S}/${made.id}`, { display_name: "Mine" }],
      ["DELETE", `${S}/${made.id}`, undefined],
      ["POST", `${S}/${made.id}/query`, { query: "SELECT * FROM orders" }],
      ["GET", `${S}/${made.id}/tables`, undefined],
      ["GET", `${S}/${made.id}/tables/orders/records`, undefined],
      ["POST", `${S}/${made.id}/tables/orders/records`, { data: { planted: true } }],
    ] as const) {
      await expectDetail(acme, method, path, data, 404, "Storage not found");
    }
    expect((await acme.get<Storage[]>(`${S}?q=${name}`)).length).toBe(0);
    await expectDetail(admin, "GET", `${S}/${NOWHERE}`, undefined, 404, "Storage not found");
  });
});

test.describe("records and queries", () => {
  test("[STORAGES-002] add, edit, read and delete records on the page; the table's schema is enforced; page through", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const storage = await newStorage(admin, storageName("crm"));
    await query(admin, storage.id, "DEFINE TABLE leads SCHEMAFULL; DEFINE FIELD name ON leads TYPE string; DEFINE FIELD score ON leads TYPE option<int> DEFAULT 0; DEFINE FIELD email ON leads TYPE option<string>; DEFINE INDEX by_email ON leads FIELDS email UNIQUE");
    const label = (await admin.post<Row>(`${S}/${storage.id}/tables/leads/records`, { id: "seed", data: { name: "Seed" } }, 201)).created_by;
    await admin.delete(`${S}/${storage.id}/tables/leads/records/seed`, 204);

    const page = await pageAs(ws.person);
    await page.goto(at(`/admin/storages/${storage.id}/tables/leads`));
    await expectRendered(page);
    await expect(page.getByText("No records yet.")).toBeVisible();
    await expect(page.getByText("No records", { exact: true })).toBeVisible();

    // New: JSON is checked here first, then against the table.
    await page.getByRole("button", { name: "New record" }).click();
    const editor = page.getByRole("region", { name: "Record editor" });
    await editor.locator("#st-record-id").fill("lead_1");
    await editor.locator("#st-record-json").fill("{name: 'Asha'");
    await editor.getByRole("button", { name: "Save record" }).click();
    await expect(page.getByRole("alert")).toContainText("Not valid JSON:");
    await editor.locator("#st-record-json").fill('["Asha"]');
    await editor.getByRole("button", { name: "Save record" }).click();
    await expect(page.getByRole("alert")).toHaveText('A record is a JSON object, like {"name": "Asha"}');
    await editor.locator("#st-record-json").fill('{"name": "Asha", "phone": "123"}');
    await editor.getByRole("button", { name: "Save record" }).click();
    await expect(page.getByRole("alert")).toHaveText(/leads is schemafull and has no field phone \(define it first\)\.$/);
    await editor.locator("#st-record-json").fill('{"score": 5}');
    await editor.getByRole("button", { name: "Save record" }).click();
    await expect(page.getByRole("alert")).toHaveText(/leads\.name is required \(text\)\.$/);
    await editor.locator("#st-record-json").fill('{"name": "Asha", "score": "high"}');
    await editor.getByRole("button", { name: "Save record" }).click();
    await expect(page.getByRole("alert")).toHaveText(/leads\.score must be a whole number \(or left out\)\.$/);
    await editor.locator("#st-record-json").fill('{"name": "Asha", "email": "asha@e2e.example"}');
    await editor.getByRole("button", { name: "Save record" }).click();
    await expect(editor).toBeHidden();
    await expect(records(page)).toHaveCount(1);
    await expect(records(page).first()).toContainText("leads:lead_1");
    await expect(records(page).first()).toContainText('{"name":"Asha","email":"asha@e2e.example","score":0}');
    await expect(records(page).first()).toContainText(`by ${label}`);
    // The same id, or the same email, is refused.
    await page.getByRole("button", { name: "New record" }).click();
    await editor.locator("#st-record-id").fill("leads:lead_1");
    await editor.locator("#st-record-json").fill('{"name": "Again"}');
    await editor.getByRole("button", { name: "Save record" }).click();
    await expect(page.getByRole("alert")).toHaveText(/leads:lead_1 already exists\.$/);
    await editor.locator("#st-record-id").fill("lead_2");
    await editor.locator("#st-record-json").fill('{"name": "Ravi", "email": "asha@e2e.example"}');
    await editor.getByRole("button", { name: "Save record" }).click();
    await expect(page.getByRole("alert")).toHaveText(/leads:lead_1 already has .*asha@e2e\.example.* \(unique index by_email\)\.$/);
    await editor.locator("#st-record-json").fill('{"name": "Ravi"}');
    await editor.getByRole("button", { name: "Save record" }).click();
    await expect(records(page)).toHaveCount(2);

    // Edit replaces the record.
    await page.getByRole("button", { name: "Edit leads:lead_2" }).click();
    await expect(editor.getByRole("heading")).toHaveText("Edit leads:lead_2");
    await expect(editor.locator("#st-record-id")).toHaveCount(0);
    await editor.locator("#st-record-json").fill('{"name": "Ravi K", "score": 7}');
    await editor.getByRole("button", { name: "Save record" }).click();
    await expect(records(page).filter({ hasText: "leads:lead_2" })).toContainText('{"name":"Ravi K","score":7}');
    await page.getByRole("button", { name: "Edit leads:lead_2" }).click();
    await editor.getByRole("button", { name: "Cancel" }).click();
    await expect(editor).toBeHidden();
    // Delete, confirmed.
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe("Delete leads:lead_2?");
      void dialog.dismiss();
    });
    await page.getByRole("button", { name: "Delete leads:lead_2" }).click();
    await expect(records(page)).toHaveCount(2);
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Delete leads:lead_2" }).click();
    await expect(records(page)).toHaveCount(1);

    // Many records: 25 a page.
    await query(admin, storage.id, `INSERT INTO leads ${JSON.stringify(Array.from({ length: 30 }, (_, index) => ({ name: `Lead ${index}` })))}`);
    await page.reload();
    await expect(page.getByText("1–25 of 31")).toBeVisible();
    await expect(records(page)).toHaveCount(25);
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByText("26–31 of 31")).toBeVisible();
    await expect(page.getByRole("button", { name: "Next" })).toBeDisabled();
    await page.getByRole("button", { name: "Previous" }).click();
    await expect(page.getByText("1–25 of 31")).toBeVisible();
    await expect(page.getByText(/^31 records · /)).toBeVisible();
  });

  test("[STORAGES-002] records through the API: ids, replace and merge, sizes, depth and the quota", async ({ apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const storage = await newStorage(admin, storageName("notes"), { quota_mb: 1 });
    const R = `${S}/${storage.id}/tables/notes/records`;
    await admin.post(`${S}/${storage.id}/tables`, { name: "notes" }, 201);

    const made = await admin.post<Row>(R, { id: " notes:n_1 ", data: { title: "First", tags: ["a"], meta: { pinned: true, colour: "red" } } }, 201);
    expect(made).toMatchObject({ id: "notes:n_1", key: "n_1", data: { title: "First", tags: ["a"], meta: { pinned: true, colour: "red" } } });
    expect(made.size_bytes).toBeGreaterThan(96);
    const generated = await admin.post<Row>(R, { data: { title: "No id given" } }, 201);
    expect(generated.key).toMatch(/^[0-9a-f]{20}$/);
    await expectDetail(admin, "POST", R, { id: "n_1", data: {} }, 409, "notes:n_1 already exists.");
    await expectDetail(admin, "POST", R, { id: "bad id!", data: {} }, 422, "Record ids are 1–128 letters, numbers, - or _.");
    await expectDetail(admin, "POST", R, { data: { big: "x".repeat(1024 * 1024) } }, 422, "A record is at most 1 MB.");
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let level = 0; level < 33; level += 1) deep = { deeper: deep };
    await expectDetail(admin, "POST", R, { data: deep }, 422, "Records nest at most 32 levels deep.");
    await expectDetail(admin, "POST", R, { data: [1, 2] }, 422);

    // Replace (the default) and merge (null removes a field, objects merge).
    expect((await admin.put<Row>(`${R}/n_1`, { data: { title: "Merged", meta: { colour: null, size: "L" }, tags: null }, mode: "merge" })).data).toEqual({ title: "Merged", meta: { pinned: true, size: "L" } });
    expect((await admin.put<Row>(`${R}/n_1`, { data: { title: "Replaced" } })).data).toEqual({ title: "Replaced" });
    expect((await admin.get<Row>(`${R}/n_1`)).data).toEqual({ title: "Replaced" });
    await expectDetail(admin, "GET", `${R}/missing`, undefined, 404, "Record not found");
    await expectDetail(admin, "GET", `${R}/bad%20key`, undefined, 404, "Record not found");
    await expectDetail(admin, "PUT", `${R}/missing`, { data: {} }, 404, "Record not found");
    await expectDetail(admin, "DELETE", `${R}/missing`, undefined, 404, "Record not found");
    await expectDetail(admin, "GET", `${S}/${storage.id}/tables/nothing/records`, undefined, 404, "Table not found");
    for (const page of ["?limit=0", "?limit=201", "?offset=-1"]) await expectDetail(admin, "GET", `${R}${page}`, undefined, 422);
    const listed = await admin.get<{ items: Row[]; total: number }>(`${R}?limit=1&offset=1`);
    expect(listed.total).toBe(2);
    expect(listed.items).toHaveLength(1);
    await admin.delete(`${R}/${generated.key}`, 204);

    // The quota: about 1 MB here; space is given back when records go.
    const half = "y".repeat(500 * 1024);
    await admin.post(R, { id: "half_1", data: { body: half } }, 201);
    const full = await admin.raw("POST", R, { data: { id: "half_2", data: { body: half + half } } });
    expect(full.status()).toBe(422);
    expect(((await full.json()) as { detail: string }).detail).toMatch(/A record is at most 1 MB\.|is full/);
    await admin.post(R, { id: "half_2", data: { body: half.slice(0, 400 * 1024) } }, 201);
    await expectDetail(admin, "POST", R, { id: "half_3", data: { body: half.slice(0, 200 * 1024) } }, 422, `${storage.name} is full (1 MB). Free some space or ask an admin for a bigger quota.`);
    const used = (await admin.get<Detail>(`${S}/${storage.id}`)).used_bytes;
    expect(used).toBeGreaterThan(900 * 1024);
    await expectDetail(admin, "PATCH", `${S}/${storage.id}`, { quota_mb: 1 }, 200);
    await admin.patch(`${S}/${storage.id}`, { quota_mb: 2 });
    await admin.post(R, { id: "half_3", data: { body: half.slice(0, 200 * 1024) } }, 201);
    await admin.delete(`${R}/half_1`, 204);
    expect((await admin.get<Detail>(`${S}/${storage.id}`)).used_bytes).toBeLessThan(used);
  });

  test("[STORAGES-002] query with the storage language on the page and through the API", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const storage = await newStorage(admin, storageName("sales"));
    const id = storage.id;

    // Writing: CREATE, INSERT, UPSERT, UPDATE (SET, +=, -=, MERGE, CONTENT), DELETE.
    const created = await query(admin, id, "CREATE leads:asha SET name = 'Asha', score = 80, tags = ['vip'], city = \"Pune\"");
    expect(created).toEqual([expect.objectContaining({ statement: 1, kind: "create", count: 1, truncated: false, result: [{ id: "leads:asha", name: "Asha", score: 80, tags: ["vip"], city: "Pune" }] })]);
    const several = await query(admin, id, "INSERT INTO leads [{name: 'Ravi', score: 40, city: 'Goa'}, {name: 'Meena', score: 65, city: 'Pune', tags: []}]; CREATE leads CONTENT {name: 'Lin', score: 95, city: 'Delhi'}; UPSERT leads:zoe SET name = 'Zoe', score = 10");
    expect(several.map((item) => [item.kind, item.count])).toEqual([["insert", 2], ["create", 1], ["upsert", 1]]);
    await query(admin, id, "UPDATE leads:asha SET score += 5, tags += 'hot', visits += 1; UPDATE leads:zoe SET score -= 3; UPDATE leads:asha MERGE {notes: {first: 'called'}}");
    expect((await query(admin, id, "SELECT * FROM leads:asha"))[0].result).toEqual([{ id: "leads:asha", name: "Asha", score: 85, tags: ["vip", "hot"], city: "Pune", visits: 1, notes: { first: "called" } }]);
    await query(admin, id, "UPDATE leads:zoe CONTENT {name: 'Zoe', score: 7}; UPSERT leads:zoe MERGE {city: 'Goa'}");
    expect((await query(admin, id, "SELECT VALUE city FROM leads:zoe"))[0].result).toEqual(["Goa"]);

    // Reading: fields and aliases, conditions, order, limits, count and value.
    const select = async (text: string, params: Record<string, unknown> = {}) => (await query(admin, id, text, params))[0].result;
    expect(await select("SELECT name FROM leads WHERE score > $min ORDER BY score DESC", { min: 50 })).toEqual([{ name: "Lin" }, { name: "Asha" }, { name: "Meena" }]);
    expect(await select("SELECT name AS who, city FROM leads WHERE city = 'Pune' AND score >= 80")).toEqual([{ who: "Asha", city: "Pune" }]);
    expect(await select("SELECT VALUE name FROM leads WHERE name ~ 'EE' OR city IN ['Delhi'] ORDER BY name")).toEqual(["Lin", "Meena"]);
    expect(await select("SELECT VALUE name FROM leads WHERE tags CONTAINS 'hot'")).toEqual(["Asha"]);
    expect(await select("SELECT VALUE name FROM leads WHERE tags IS NOT NONE AND NOT (score < 70) ORDER BY name")).toEqual(["Asha"]);
    expect(await select("SELECT VALUE name FROM leads ORDER BY score ASC LIMIT 2 START AT 1")).toEqual(["Ravi", "Meena"]);
    expect(await select("SELECT count() AS total FROM leads WHERE city != 'Goa' GROUP ALL")).toEqual([{ total: 3 }]);
    expect(await select("select value name from leads where score <= 7")).toEqual(["Zoe"]);
    const stamped = (await query(admin, id, "CREATE events SET at = time::now(), ref = rand::uuid()"))[0].result[0] as { at: string; ref: string };
    expect(Number.isNaN(Date.parse(stamped.at))).toBe(false);
    expect(stamped.ref).toMatch(/^[0-9a-f-]{36}$/);
    const info = (await query(admin, id, "INFO FOR DB; INFO FOR TABLE leads")).map((item) => item.kind);
    expect(info).toEqual(["info", "info"]);

    // Deleting, by id and by condition.
    expect((await query(admin, id, "DELETE leads:zoe; DELETE FROM leads WHERE score < 50"))).toEqual([
      expect.objectContaining({ kind: "delete", count: 1 }),
      expect.objectContaining({ kind: "delete", count: 1 }),
    ]);
    expect(await select("SELECT count() FROM leads GROUP ALL")).toEqual([{ count: 3 }]);

    // What's refused, in words.
    await refusedQuery(admin, id, "   ", "The query is empty.");
    await refusedQuery(admin, id, "SELEC * FROM leads", /^Expected .* but found .*\(at 1\)\.$/);
    await refusedQuery(admin, id, "SELECT * FROM leads WHERE score > $min", "The parameter $min has no value.");
    await refusedQuery(admin, id, "CREATE leads SET at = time::later()", "Unknown function time::later() (time::now() and rand::uuid() work).");
    await refusedQuery(admin, id, "UPSERT leads SET name = 'x'", "UPSERT needs a record id, like UPSERT orders:ord_42 SET ….");
    await refusedQuery(admin, id, "SELECT * FROM leads; CREATE leads:asha SET name = 'Again'", "Statement 2 (create): leads:asha already exists.");
    await refusedQuery(admin, id, Array.from({ length: 51 }, () => "INFO FOR DB").join("; "), "At most 50 statements at a time.");
    await refusedQuery(admin, id, `INSERT INTO leads ${JSON.stringify(Array.from({ length: 1001 }, () => ({})))}`, "Insert at most 1,000 records at a time.");
    await refusedQuery(admin, id, "SELECT * FROM leads WHERE name ~ 5", "~ compares with text.");
    await refusedQuery(admin, id, "SELECT * FROM leads WHERE name IN 'x'", "IN needs a list, like ['a', 'b'].");
    await refusedQuery(admin, id, "SELECT count(), name FROM leads", "count() can't be mixed with other fields.");
    await refusedQuery(admin, id, "INSERT INTO leads 'text'", "INSERT takes a record {...} or a list of records [{...}, ...].");
    await refusedQuery(admin, id, "CREATE leads SET name = 'x' /* never closed", "A /* comment is never closed.");
    await refusedQuery(admin, id, "SELECT * FROM leads WHERE name = 'open", "A string is never closed.");
    await expectDetail(admin, "POST", `${S}/${id}/query`, { query: "x".repeat(50_001) }, 422);
    await expectDetail(admin, "POST", `${S}/${id}/query`, { query: "" }, 422);
    // A schemafull storage needs its tables defined first.
    const strict = await newStorage(admin, storageName("strict"), { schema_mode: "schemafull" });
    await refusedQuery(admin, strict.id, "CREATE orders SET total = 1", "There is no table orders. This storage is schemafull: define the table first.");
    await query(admin, strict.id, "DEFINE TABLE orders; DEFINE FIELD total ON orders TYPE number");
    expect((await query(admin, strict.id, "CREATE orders SET total = 1.5"))[0].count).toBe(1);
    await query(admin, strict.id, "REMOVE FIELD total ON orders; REMOVE TABLE orders");
    expect((await admin.get<Detail>(`${S}/${strict.id}`)).tables).toEqual([]);

    // The page's Query tab.
    const page = await pageAs(ws.person);
    await page.goto(at(`/admin/storages/${id}`));
    await expectRendered(page);
    await tab(page, "Query").click();
    await page.getByRole("button", { name: "Run query" }).click();
    await expect(page.getByRole("alert")).toHaveText("Write a query to run");
    await page.locator("#st-query").fill("SELECT VALUE name FROM leads WHERE score > $min ORDER BY name");
    await page.locator("#st-params").fill("{min: 1}");
    await page.getByRole("button", { name: "Run query" }).click();
    await expect(page.getByRole("alert")).toContainText("Not valid JSON:");
    await page.locator("#st-params").fill("[1]");
    await page.getByRole("button", { name: "Run query" }).click();
    await expect(page.getByRole("alert")).toHaveText('Parameters is a JSON object, like {"name": "Asha"}');
    await page.locator("#st-params").fill('{"min": 70}');
    await page.locator("#st-query").press("Control+Enter");
    const results = page.getByRole("list", { name: "Query results" });
    await expect(results.getByRole("listitem")).toHaveCount(1);
    await expect(results).toContainText("select2 rows");
    await expect(results.locator("pre")).toHaveText(JSON.stringify(["Asha", "Lin"], null, 2));
    // A write refreshes the counts above.
    await page.locator("#st-query").fill("CREATE leads SET name = 'Page'; SELECT count() FROM leads GROUP ALL");
    await page.getByRole("button", { name: "Run query" }).click();
    await expect(results.getByRole("listitem")).toHaveCount(2);
    await expect(results.getByRole("listitem").last().locator("pre")).toContainText('"count": 4');
    // The storage's own count: four leads and the one event.
    await expect(page.locator("p.th-label", { hasText: /^Records$/ }).locator("..")).toContainText("5");
    await page.locator("#st-query").fill("SELECT * FROM leads; DELETE leads WHERE");
    await page.getByRole("button", { name: "Run query" }).click();
    await expect(page.getByRole("alert")).toContainText("Expected");
    await expect(results).toBeHidden();
    await page.getByText("Examples", { exact: true }).click();
    await page.getByRole("button", { name: "INFO FOR DB" }).click();
    await expect(page.locator("#st-query")).toHaveValue("INFO FOR DB");
    // A table's own Query tab starts with a SELECT of it.
    await page.goto(at(`/admin/storages/${id}/tables/leads`));
    await expectRendered(page);
    await tab(page, "Query").click();
    await expect(page.locator("#st-query")).toHaveValue("SELECT * FROM leads LIMIT 20");
  });
});

test.describe("limits", () => {
  test("[STORAGES-003] at most 50 storages a workspace, 200 tables a storage, 100 fields and 20 indexes a table; quotas and settings", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("c").slice(-5).replace(/-/g, "");
    const first = await newStorage(admin, `s0_${tag}`);
    for (let index = 1; index < 50; index += 1) await newStorage(admin, `s${index}_${tag}`);
    await expectDetail(admin, "POST", S, { name: `s50_${tag}` }, 422, "A workspace has at most 50 storages.");
    await admin.delete(`${S}/${first.id}`, 204);
    await newStorage(admin, `again_${tag}`);
    await expectDetail(admin, "POST", S, { name: `s51_${tag}` }, 422, "A workspace has at most 50 storages.");

    // Tables, fields and indexes.
    const roomy = (await admin.get<Storage[]>(`${S}?q=again_${tag}`))[0];
    for (let start = 0; start < 200; start += 50) {
      await query(admin, roomy.id, Array.from({ length: 50 }, (_, index) => `DEFINE TABLE t${start + index}`).join("; "));
    }
    await expectDetail(admin, "POST", `${S}/${roomy.id}/tables`, { name: "one_more" }, 422, "A storage holds at most 200 tables.");
    await refusedQuery(admin, roomy.id, "CREATE fresh SET a = 1", "A storage holds at most 200 tables.");
    for (let start = 0; start < 100; start += 50) {
      await query(admin, roomy.id, Array.from({ length: 50 }, (_, index) => `DEFINE FIELD f${start + index} ON t0 TYPE any`).join("; "));
    }
    await refusedQuery(admin, roomy.id, "DEFINE FIELD f100 ON t0", "A table has at most 100 fields.");
    await query(admin, roomy.id, Array.from({ length: 20 }, (_, index) => `DEFINE INDEX i${index} ON t0 FIELDS f${index}`).join("; "));
    await refusedQuery(admin, roomy.id, "DEFINE INDEX i20 ON t0 FIELDS f20", "A table has at most 20 indexes.");

    // Settings: name stays, quota can't go below what's stored, off hides it from agents.
    for (const key of ["big_1", "big_2"]) await admin.post(`${S}/${roomy.id}/tables/t1/records`, { id: key, data: { body: "z".repeat(700 * 1024) } }, 201);
    const page = await pageAs(ws.person);
    await page.goto(at(`/admin/storages/${roomy.id}`));
    await expectRendered(page);
    await tab(page, "Settings").click();
    await expect(page.getByRole("tabpanel").getByText(`again_${tag}`, { exact: true })).toBeVisible();
    await page.locator("#st-edit-display").fill("");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("alert")).toHaveText("Give the storage a display name");
    await page.locator("#st-edit-display").fill("Roomy store");
    await page.locator("#st-edit-description").fill("Everything at once");
    await page.locator("#st-edit-quota").fill("1");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("alert")).toHaveText(/The quota can't be below what's already stored \(about 2 MB\)\.$/);
    await page.locator("#st-edit-quota").fill("3");
    await page.locator("#st-edit-mode").selectOption("schemafull");
    await page.getByRole("switch", { name: "Active" }).click();
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status")).toHaveText("Saved");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Roomy store");
    await expect(page.getByText("This storage is off: agents and Python tools can't see it. You can still browse and query it here.")).toBeVisible();
    expect(await admin.get<Detail>(`${S}/${roomy.id}`)).toMatchObject({ display_name: "Roomy store", description: "Everything at once", quota_mb: 3, schema_mode: "schemafull", active: false, table_count: 200 });
    await page.goto(at("/admin/storages"));
    await page.getByLabel("Search storages").fill("roomy");
    const row = page.locator("section.table-shell li").filter({ hasText: "Roomy store" });
    await expect(row).toContainText("Off");
    await expect(row).toContainText("Schemafull");
    await expect(page.getByText("1 storage", { exact: true })).toBeVisible();
    await page.getByLabel("Search storages").fill("nothing-like-it");
    await expect(page.getByText("No storages match.")).toBeVisible();
  });
});

test.describe("agents and tools", () => {
  test("[STORAGES-004] an agent with the Storage switch reads and, when allowed, writes; all storages or the chosen ones", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("a").slice(-6).replace(/-/g, "");
    const crm = await newStorage(admin, `crm_${tag}`, { description: "Leads" });
    const vault = await newStorage(admin, `vault_${tag}`);
    const off = await newStorage(admin, `off_${tag}`);
    await admin.patch(`${S}/${off.id}`, { active: false });
    await query(admin, crm.id, "CREATE leads:asha SET name = 'Asha', score = 80");
    await query(admin, vault.id, "CREATE secrets:one SET code = 'hidden'");
    const agent = await publishedAgent(admin, `Clerk ${tag}`);

    // The switch on the agent's page: off by default; only the chosen storage, read only.
    const page = await pageAs(ws.person);
    await page.goto(at(`/admin/agents/${agent.id}`));
    await expectRendered(page);
    const section = page.locator("section").filter({ has: page.getByRole("heading", { name: "Storage", exact: true }) });
    await expect(section).toContainText("Off");
    await section.getByRole("switch", { name: /Use storages/ }).check();
    await expect(section).toContainText("Read only");
    await section.getByLabel("Which storages").selectOption("selected");
    await expect(section.getByText("Choose at least one storage, or it can't reach any.")).toBeVisible();
    const choices = section.getByRole("list", { name: "Storages to choose" });
    await expect(choices.getByRole("button")).toHaveCount(3);
    await choices.getByRole("button").filter({ hasText: `crm_${tag}` }).click();
    await expect(section.getByRole("list", { name: "Chosen storages" })).toContainText(`crm_${tag}`);
    await choices.getByRole("button").filter({ hasText: `off_${tag}` }).click();
    await expect(section.getByRole("list", { name: "Chosen storages" })).toContainText("turned off");
    await section.getByRole("button", { name: `Remove off_${tag}` }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(async () => (await admin.get<{ draft: { settings: Record<string, unknown> } | null }>(`/admin/agents/${agent.id}`)).draft?.settings).toMatchObject({ storage: true, storage_scope: "selected", storage_ids: [crm.id], storage_write: false });
    await admin.post(`/admin/agents/${agent.id}/publish`, undefined, 200);
    expect((await admin.get<Detail>(`${S}/${crm.id}`)).used_by).toEqual([{ id: agent.id, name: agent.name, kind: "agent", write: false }]);
    expect((await admin.get<Detail>(`${S}/${vault.id}`)).used_by).toEqual([]);

    // Read only: two tools, a line in its context, and refusals in words.
    const listed = await toolSays(admin, agent.id, "list_storages", {});
    expect(listed).toContain(`crm_${tag}`);
    expect(listed).toContain('"access": "read only"');
    expect(listed).not.toContain(`vault_${tag}`);
    const [call] = (await modelCalls(standins, "#tool list_storages")).filter((body) => body.system?.includes(`crm_${tag}`));
    expect(call.tools).toEqual(expect.arrayContaining(["list_storages", "query_storage"]));
    expect(call.tools).not.toContain("save_record");
    expect(call.system).toContain(`You can read records in these storages: crm_${tag}. Use list_storages to see their tables and query_storage to look things up.`);
    expect(await toolSays(admin, agent.id, "query_storage", { storage: `crm_${tag}`, query: "SELECT VALUE name FROM leads WHERE score > $min", params: { min: 50 } })).toContain('["Asha"]');
    expect(await toolSays(admin, agent.id, "query_storage", { storage: `crm_${tag}`, query: "UPDATE leads:asha SET score = 1" })).toContain(`Storage problem: crm_${tag} is read-only here.`);
    expect(await toolSays(admin, agent.id, "query_storage", { storage: `vault_${tag}`, query: "SELECT * FROM secrets" })).toContain(`No storage named 'vault_${tag}' is available here. Storages you can use: crm_${tag}.`);

    // Read and write, every active storage.
    await withStorage(admin, agent.id, { storage_scope: "all", storage_write: true });
    expect(await toolSays(admin, agent.id, "save_record", { storage: `crm_${tag}`, table: "leads", record: { name: "Ravi", score: 40 }, id: "ravi" })).toContain('"id": "leads:ravi"');
    const [writeCall] = (await modelCalls(standins, `"id":"ravi"`)).filter((body) => body.last_user?.includes(`crm_${tag}`));
    expect(writeCall.tools).toEqual(expect.arrayContaining(["list_storages", "query_storage", "save_record", "delete_record"]));
    expect(await toolSays(admin, agent.id, "save_record", { storage: `crm_${tag}`, table: "leads", record: { score: 45 }, id: "leads:ravi" })).toContain('"score": 45');
    expect((await query(admin, crm.id, "SELECT * FROM leads:ravi"))[0].result).toEqual([{ id: "leads:ravi", name: "Ravi", score: 45 }]);
    const ravi = await admin.get<Row>(`${S}/${crm.id}/tables/leads/records/ravi`);
    expect(ravi.created_by).toMatch(new RegExp(`^${agent.name} \\(agent\\) for `));
    expect(await toolSays(admin, agent.id, "query_storage", { storage: `vault_${tag}`, query: "SELECT VALUE code FROM secrets" })).toContain('["hidden"]');
    expect(await toolSays(admin, agent.id, "query_storage", { storage: `off_${tag}`, query: "SELECT * FROM x" })).toContain(`No storage named 'off_${tag}' is available here.`);
    // Careful with bulk changes, and never the schema.
    expect(await toolSays(admin, agent.id, "query_storage", { storage: `crm_${tag}`, query: "DELETE leads" })).toContain("Storage problem: Say which records: add a WHERE condition or a record id (table:id).");
    expect(await toolSays(admin, agent.id, "query_storage", { storage: `crm_${tag}`, query: "DEFINE TABLE more" })).toContain("Storage problem: Only workspace admins can define or remove tables, fields and indexes.");
    expect(await toolSays(admin, agent.id, "delete_record", { storage: `crm_${tag}`, table: "leads", id: "ravi" })).toContain('"deleted": true');
    // Every storage counts as used by an agent set to use them all.
    expect((await admin.get<Detail>(`${S}/${crm.id}`)).used_by).toEqual([{ id: agent.id, name: agent.name, kind: "agent", write: true }]);

    // Teams have the same switch; only this workspace's storages, at most ten.
    const team = await publishedTeam(admin, agent.id, `Desk ${tag}`);
    await admin.patch(`/admin/teams/${team.id}`, { settings: { storage: true, storage_scope: "selected", storage_ids: [vault.id], storage_write: true } });
    expect((await admin.get<Detail>(`${S}/${vault.id}`)).used_by).toEqual([
      { id: agent.id, name: agent.name, kind: "agent", write: true },
      { id: team.id, name: team.name, kind: "team", write: true },
    ]);
    const acme = await apiAs({ email: "admin@acme.example.com" });
    const theirs = await newStorage(acme, storageName("acme"));
    await expectDetail(admin, "PATCH", `/admin/agents/${agent.id}`, { settings: { storage: true, storage_scope: "selected", storage_ids: [theirs.id] } }, 422, "Storage not found");
    await expectDetail(admin, "PATCH", `/admin/teams/${team.id}`, { settings: { storage: true, storage_scope: "selected", storage_ids: [theirs.id] } }, 422, "Storage not found");
    await expectDetail(admin, "PATCH", `/admin/agents/${agent.id}`, { settings: { storage: true, storage_scope: "selected", storage_ids: Array.from({ length: 11 }, () => crm.id) } }, 422);
    await acme.delete(`${S}/${theirs.id}`, 204);
  });

  test("[STORAGES-005] a Python tool reaches storage through self.storage when called straight through a wing's API, no agent", async ({ apiAs, standins, request }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("t").slice(-6).replace(/-/g, "");
    const crm = await newStorage(admin, `crm_${tag}`);
    await newStorage(admin, `other_${tag}`);
    const source = [
      "from agno.tools import Toolkit",
      "",
      "",
      "class Leads(Toolkit):",
      "    def remember(self, name: str, store: str) -> dict:",
      '        """Save a lead."""',
      '        return self.storage.save(store, "leads", {"name": name})',
      "",
      "    def names(self, store: str) -> list:",
      '        """List the leads."""',
      '        return self.storage.query(store, "SELECT VALUE name FROM leads ORDER BY name")',
      "",
      "    def stores(self) -> list:",
      '        """What it can see."""',
      '        return [item["storage"] for item in self.storage.list()]',
      "",
    ].join("\n");
    const slug = unique("leads");
    const tool = await admin.post<{ id: string; slug: string }>(
      "/admin/tools",
      { name: `Leads ${tag}`, slug, kind: "tenant_python", config: { source_code: source, settings: { storage_access: { access: "write", scope: "selected", storage_ids: [crm.id] } } } },
      201,
    );
    await admin.post(`/admin/tools/${tool.id}/publish`, undefined, 200);
    const held = await wing(admin, { members: [{ target_type: "tool", config_id: tool.id }] });
    const heldSlug = (await admin.get<{ slug: string }>(`/admin/wings/${held.id}`)).slug;
    const key = new Api(request, (await admin.post<{ key: string }>("/admin/api-keys", { kind: "personal", description: `leads ${tag}`, role: "tenant_admin" }, 201)).key);
    const call = (fn: string, args: Record<string, unknown>) => key.post<{ ok: boolean; result: unknown }>(`/v1/wings/${heldSlug}/tools/${tool.slug}/call`, { function: fn, arguments: args }, 200);

    expect((await call("remember", { name: "Asha", store: `crm_${tag}` })).result).toEqual(expect.objectContaining({ name: "Asha", id: expect.stringMatching(/^leads:/) }));
    expect((await call("names", { store: `crm_${tag}` })).result).toEqual(["Asha"]);
    expect((await call("stores", {})).result).toEqual([`crm_${tag}`]);
    const written = (await admin.get<{ items: Row[] }>(`${S}/${crm.id}/tables/leads/records`)).items[0];
    expect(written.created_by).toMatch(new RegExp(`^Leads ${tag} \\(tool\\) for `));
    // Outside its chosen storages, or once a storage is off, it can't reach it.
    const outside = await key.raw("POST", `/v1/wings/${heldSlug}/tools/${tool.slug}/call`, { data: { function: "names", arguments: { store: `other_${tag}` } } });
    expect(outside.status()).toBe(502);
    expect((await outside.json()).detail).toBe(`The tool failed: StorageError: No storage named 'other_${tag}' is available here. Storages you can use: crm_${tag}.`);
    await admin.patch(`${S}/${crm.id}`, { active: false });
    const switchedOff = await key.raw("POST", `/v1/wings/${heldSlug}/tools/${tool.slug}/call`, { data: { function: "names", arguments: { store: `crm_${tag}` } } });
    expect(switchedOff.status()).toBe(502);
    expect((await switchedOff.json()).detail).toBe(`The tool failed: StorageError: No storage named 'crm_${tag}' is available here. Storages you can use: none.`);
  });
});

test.describe("deleting", () => {
  test("[STORAGES-006] delete a table and a storage, confirmed, with everything in them; agents lose them", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("d").slice(-6).replace(/-/g, "");
    const storage = await newStorage(admin, `bin_${tag}`, { display_name: `Bin ${tag}` });
    await query(admin, storage.id, "INSERT INTO old [{a: 1}, {a: 2}]; INSERT INTO keep {b: 1}; INSERT INTO gone {c: 1}");
    const agent = await publishedAgent(admin, `Sweeper ${tag}`);
    await withStorage(admin, agent.id, { storage_scope: "all" });

    const page = await pageAs(ws.person);
    await page.goto(at(`/admin/storages/${storage.id}`));
    await expectRendered(page);
    const tables = page.getByRole("list", { name: "Tables" });
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe("Delete table old and its 2 records?");
      void dialog.dismiss();
    });
    await page.getByRole("button", { name: "Delete table old" }).click();
    await expect(tables.getByRole("listitem")).toHaveCount(3);
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Delete table old" }).click();
    await expect(tables.getByRole("listitem")).toHaveCount(2);
    await expectDetail(admin, "GET", `${S}/${storage.id}/tables/old`, undefined, 404, "Table not found");
    // From the table's own page.
    await page.goto(at(`/admin/storages/${storage.id}/tables/gone`));
    await expectRendered(page);
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe("Delete table gone and its 1 record?");
      void dialog.accept();
    });
    await page.getByRole("button", { name: "Delete table" }).click();
    await expect(page).toHaveURL(new RegExp(`/admin/storages/${storage.id}$`));
    await expect(page.getByRole("list", { name: "Tables" }).getByRole("listitem")).toHaveCount(1);
    await expectDetail(admin, "DELETE", `${S}/${storage.id}/tables/gone`, undefined, 404, "Table not found");

    // The storage, from its page; then another from the list.
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe(`Delete Bin ${tag}? This will delete all tables and data within it (1 record).`);
      void dialog.accept();
    });
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(page).toHaveURL(/\/admin\/storages$/);
    await expectDetail(admin, "GET", `${S}/${storage.id}`, undefined, 404, "Storage not found");
    // With nothing left, the agent gets no storage tools and no storage line at all.
    expect(await toolSays(admin, agent.id, "query_storage", { storage: `bin_${tag}`, query: "SELECT * FROM keep" })).not.toContain('"b": 1');
    const [lost] = await modelCalls(standins, `bin_${tag}`);
    expect(lost.tools ?? []).not.toContain("query_storage");
    expect(lost.system ?? "").not.toContain("records in these storages");
    const second = await newStorage(admin, `second_${tag}`, { display_name: `Second ${tag}` });
    await query(admin, second.id, "INSERT INTO t [{a: 1}, {a: 2}, {a: 3}]");
    await page.reload();
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe(`Delete Second ${tag}? This deletes all its tables and data (3 records). Agents and tools using "second_${tag}" lose it.`);
      void dialog.accept();
    });
    await page.getByRole("button", { name: `Delete Second ${tag}` }).click();
    await expect(page.getByText("No storages yet. Create one to give agents and tools a place to keep records.")).toBeVisible();
    expect(await admin.get(S)).toEqual([]);
    // A fresh storage of the same name starts empty.
    const again = await newStorage(admin, `second_${tag}`);
    expect(again).toMatchObject({ table_count: 0, record_count: 0, used_bytes: 0 });
  });
});
