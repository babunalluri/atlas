/**
 * Knowledge bases: document collections agents and teams look things up in. Files
 * are uploaded, single pages fetched and whole sites crawled from the stand-in test
 * site (each test serves a site of its own, robots.txt included), documents come from
 * the document store or GitHub (a stand-in), and passages are found by meaning or by
 * keywords. Every test has a workspace of its own, so counts and crawl limits are exact.
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { Page } from "@playwright/test";

import type { Api, Standins } from "../../support/api";
import { addPerson, publishedAgent, publishedTeam, runAgent, runTeam, unique, workspaceOfOne } from "../../support/build";
import { API_URL } from "../../support/env";
import { at, expect, expectRendered, RUN_DIR, test } from "../../support/fixtures";

type Base = {
  id: string;
  name: string;
  description: string;
  documents: number;
  ready: number;
  failed: number;
  processing: number;
  chunks: number;
  keyword_only_chunks: number;
  crawling: boolean;
};
type Crawl = {
  id: string;
  start_url: string;
  status: string;
  max_pages: number;
  pages_fetched: number;
  pages_indexed: number;
  pages_unchanged: number;
  pages_failed: number;
  pages_skipped: number;
  error: string | null;
  failures: { url: string; error: string }[];
};
type Detail = Base & { used_by: { id: string; name: string; kind: string }[]; crawls: Crawl[]; embeddings_available: boolean; accept: string; max_upload_bytes: number };
type Source = { id: string; kind: string; uri: string; status: string; metadata: Record<string, unknown> };
type Upload = { added: Source[]; duplicates: Source[]; failed: { filename: string; error: string }[] };
type Hit = { id: string; content: string; score: number; source_id: string; metadata: Record<string, unknown> };
type Workspace = Awaited<ReturnType<typeof workspaceOfOne>>;
type SitePage = { body?: string; body_base64?: string; content_type?: string; status?: number; headers?: Record<string, string> };

const K = "/admin/knowledge";
const NOWHERE = "00000000-0000-4000-8000-000000000000";
const FILES = path.resolve(__dirname, "../../fixtures/knowledge");
const UPLOADS = path.join(RUN_DIR, "uploads");

function fixture(name: string): string {
  return path.join(FILES, name);
}

/** A sample file from e2e/fixtures/knowledge, ready to upload. */
function sample(name: string) {
  return { name, mimeType: "application/octet-stream", buffer: readFileSync(fixture(name)) };
}

/** A file to upload, made in the test. */
function made(name: string, text: string | Buffer, mimeType = "text/plain") {
  return { name, mimeType, buffer: typeof text === "string" ? Buffer.from(text) : text };
}

/** Text formats Atlas reads, each with words of its own to search for. */
function textFiles(tag: string) {
  return [
    made(`loyalty-${tag}.rtf`, "{\\rtf1\\ansi Loyalty points double on the first Monday of each month.}", "application/rtf"),
    made(`products-${tag}.csv`, "product,price\nKettle,49\nToaster,35\n", "text/csv"),
    made(`faq-${tag}.json`, JSON.stringify({ faq: [{ q: "Do you ship abroad?", a: "Yes, to twelve countries." }] }), "application/json"),
    made(`returns-${tag}.md`, "# Returns\n\nRefunds take five working days after the parcel arrives.", "text/markdown"),
    made(`notes-${tag}.txt`, "Customer care answers the phone from eight until eight."),
    made(`care-${tag}.html`, "<html><head><title>Care guide</title></head><body><p>Descale the kettle every month.</p></body></html>", "text/html"),
  ];
}

async function newBase(admin: Api, name: string, description = "Documents the tests search through"): Promise<Base> {
  return admin.post<Base>(`${K}/bases`, { name, description }, 201);
}

async function upload(admin: Api, baseId: string, ...files: { name: string; mimeType: string; buffer: Buffer }[]): Promise<Upload> {
  const response = await uploadMany(admin, baseId, files);
  const text = await response.text();
  expect(response.status, text).toBe(201);
  return JSON.parse(text) as Upload;
}

/** Files under the repeated `files` field, as the page sends them. */
async function uploadMany(admin: Api, baseId: string, files: { name: string; mimeType: string; buffer: Buffer }[]) {
  const form = new FormData();
  for (const file of files) form.append("files", new Blob([new Uint8Array(file.buffer)], { type: file.mimeType }), file.name);
  return fetch(`${API_URL}${K}/bases/${baseId}/documents`, { method: "POST", headers: admin.headers(), body: form });
}

async function sources(admin: Api, baseId: string): Promise<Source[]> {
  return admin.get<Source[]>(`${K}/bases/${baseId}/sources`);
}

async function detail(admin: Api, baseId: string): Promise<Detail> {
  return admin.get<Detail>(`${K}/bases/${baseId}`);
}

async function search(admin: Api, baseId: string, query: string): Promise<Hit[]> {
  return admin.post<Hit[]>(`${K}/bases/${baseId}/search`, { query }, 200);
}

async function expectDetail(admin: Api, method: string, route: string, data: unknown, status: number, detailText?: string) {
  const response = await admin.raw(method, route, { data });
  const text = await response.text();
  expect(response.status(), `${method} ${route}: ${text}`).toBe(status);
  if (detailText !== undefined) expect((JSON.parse(text) as { detail: unknown }).detail).toBe(detailText);
}

/** A site of this test's own on the stand-in web: `https://<host>/...`. */
async function site(standins: Standins, tag: string, pages: Record<string, SitePage>): Promise<string> {
  const host = `docs-${tag}.e2e.example`;
  await standins.fixtures({ site_hosts: { [host]: pages } });
  return `https://${host}`;
}

function html(title: string, text: string, links: string[] = []): SitePage {
  return { body: `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>${text}</p>${links.map((href) => `<a href="${href}">${href}</a>`).join(" ")}</body></html>` };
}

async function crawlDone(admin: Api, baseId: string): Promise<Crawl> {
  let latest: Crawl | undefined;
  await expect
    .poll(async () => {
      latest = (await admin.get<Crawl[]>(`${K}/bases/${baseId}/crawls`))[0];
      return latest?.status;
    }, { timeout: 30_000 })
    .toMatch(/^(completed|stopped|failed)$/);
  return latest!;
}

async function editor(page: Page, baseId: string) {
  await page.goto(at(`/admin/knowledge/${baseId}`));
  await expectRendered(page);
}

function documentRow(page: Page, name: string) {
  return page.locator("section.table-shell li").filter({ hasText: name });
}

function accept(page: Page) {
  page.once("dialog", (dialog) => void dialog.accept());
}

/** The folder of the workspace's stored files (the local document store). */
function storeDir(ws: Workspace): string {
  return path.join(UPLOADS, ws.tenantId);
}

test.describe("knowledge bases", () => {
  test("[KNOWLEDGE-001] create, find, rename and delete knowledge bases; names and descriptions are checked", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("k").slice(-6);
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/knowledge"));
    await expectRendered(page);
    await expect(page.getByText("No knowledge bases yet.")).toBeVisible();
    await expect(page.getByText("0 knowledge bases")).toBeVisible();

    // The form checks before it sends.
    await page.getByRole("link", { name: "New knowledge base" }).click();
    await expect(page).toHaveURL(/\/admin\/knowledge\/new$/);
    await page.getByRole("radio", { name: /Add content later/ }).click();
    const create = page.getByRole("button", { name: "Create", exact: true });
    await create.click();
    await expect(page.getByText("Give the knowledge base a name")).toBeVisible();
    await page.getByLabel("Name").fill("support docs");
    await create.click();
    await expect(page.getByText("Names are 3–100 letters, numbers, dashes or underscores (no spaces)")).toBeVisible();
    await page.getByLabel("Name").fill(`support_docs_${tag}`);
    await page.getByLabel("Description").fill("Too short");
    await create.click();
    await expect(page.getByText("Describe what's in it (at least 10 characters)")).toBeVisible();
    await page.getByLabel("Description").fill("Return policy and shipping times for the support team");
    await expect(page.getByText("53/500")).toBeVisible();
    await create.click();
    await expect(page).toHaveURL(/\/admin\/knowledge\/[0-9a-f-]{36}$/);
    const baseId = page.url().split("/").pop()!;
    await expect(page.getByRole("heading", { name: `support_docs_${tag}` })).toBeVisible();
    await expect(page.getByText("0 documents")).toBeVisible();
    await expect(page.getByText("0 passages")).toBeVisible();
    await expect(page.getByText("No agent or team searches this yet.")).toBeVisible();
    await expect(page.getByText("No documents yet: upload files or crawl a website above.")).toBeVisible();

    // Rename and describe again; another base's name (in any case) is taken.
    const other = await newBase(admin, `Other_${tag}`);
    const save = page.getByRole("button", { name: "Save" });
    await expect(save).toBeDisabled();
    await page.getByLabel("Name").fill(`other_${tag}`.toUpperCase());
    await save.click();
    await expect(page.getByRole("alert")).toHaveText(/A knowledge base with that name exists$/);
    await page.getByLabel("Name").fill(`handbook_${tag}`);
    await page.getByLabel("Description").fill("  The staff handbook: leave, expenses and travel  ");
    await save.click();
    await expect(page.getByRole("status")).toHaveText("Saved");
    await expect(page.getByLabel("Description")).toHaveValue("The staff handbook: leave, expenses and travel");
    await expect(save).toBeDisabled();
    expect(await detail(admin, baseId)).toMatchObject({ name: `handbook_${tag}`, description: "The staff handbook: leave, expenses and travel" });

    // The list: search by name or description, open, delete only once confirmed.
    await page.goto(at("/admin/knowledge"));
    await expect(page.getByText("2 knowledge bases")).toBeVisible();
    const rows = page.locator("section.table-shell ul > li");
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText(other.name);
    await expect(rows.filter({ hasText: `handbook_${tag}` })).toContainText("Empty");
    await page.getByLabel("Search knowledge bases").fill("EXPENSES");
    await expect(page.getByText("1 of 2 knowledge bases")).toBeVisible();
    await expect(rows).toHaveCount(1);
    await page.getByLabel("Search knowledge bases").fill("nothing like this");
    await expect(page.getByText("No knowledge bases match this search.")).toBeVisible();
    await page.getByLabel("Search knowledge bases").fill("");
    await page.getByRole("link", { name: `Open handbook_${tag}` }).click();
    await expect(page).toHaveURL(new RegExp(`/admin/knowledge/${baseId}$`));
    await page.goto(at("/admin/knowledge"));
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe(`Delete “${other.name}” and it? Agents and teams using it stop finding these documents. This cannot be undone.`);
      void dialog.dismiss();
    });
    await page.getByRole("button", { name: `Delete ${other.name}` }).click();
    await expect(rows).toHaveCount(2);
    accept(page);
    await page.getByRole("button", { name: `Delete ${other.name}` }).click();
    await expect(rows).toHaveCount(1);
    await admin.refused("GET", `${K}/bases/${other.id}`, 404);

    // Delete from its own page.
    await editor(page, baseId);
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe(`Delete “handbook_${tag}” with its 0 documents? This cannot be undone.`);
      void dialog.accept();
    });
    await page.getByRole("button", { name: "Delete" }).click();
    await expect(page).toHaveURL(/\/admin\/knowledge$/);
    await expect(page.getByText("No knowledge bases yet.")).toBeVisible();
  });

  test("[KNOWLEDGE-001] the API checks names, descriptions and who may build, and keeps bases to their workspace", async ({ apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("k").slice(-6);
    const nameRule = "Name: 3 to 100 letters, numbers, underscores or hyphens (e.g. company_docs)";
    for (const name of ["ab", "has space", "x".repeat(101), "dots.not.ok", ""]) {
      await expectDetail(admin, "POST", `${K}/bases`, { name, description: "Long enough description" }, 422, name.length > 100 ? undefined : nameRule);
    }
    for (const description of ["", "too short", "   padded    "]) {
      await expectDetail(admin, "POST", `${K}/bases`, { name: `ok_${tag}`, description }, 422, "Description: 10 to 500 characters");
    }
    await expectDetail(admin, "POST", `${K}/bases`, { name: `ok_${tag}`, description: "x".repeat(501) }, 422);
    const base = await newBase(admin, `  Policies-${tag}  `, "  What staff may and may not do  ");
    expect(base).toMatchObject({ name: `Policies-${tag}`, description: "What staff may and may not do", documents: 0, chunks: 0, crawling: false });
    await expectDetail(admin, "POST", `${K}/bases`, { name: `policies-${tag}`.toUpperCase(), description: "Another one with that name" }, 409, "A knowledge base with that name exists");
    const second = await newBase(admin, `Second_${tag}`);
    await expectDetail(admin, "PATCH", `${K}/bases/${second.id}`, { name: `policies-${tag}` }, 409, "A knowledge base with that name exists");
    await expectDetail(admin, "PATCH", `${K}/bases/${second.id}`, { name: "no" }, 422, nameRule);
    await expectDetail(admin, "PATCH", `${K}/bases/${second.id}`, { description: "short" }, 422, "Description: 10 to 500 characters");
    expect(await admin.patch<Base>(`${K}/bases/${second.id}`, { name: `Second_${tag}`, config: { note: "kept" } })).toMatchObject({ name: `Second_${tag}` });
    expect((await detail(admin, second.id)).max_upload_bytes).toBe(10_485_760);
    expect((await admin.get<Base[]>(`${K}/bases`)).map((item) => item.name)).toEqual([`Second_${tag}`, `Policies-${tag}`]);

    // Builders build knowledge bases too; members don't.
    const builder = await addPerson(admin, apiAs, "builder", "Bo");
    expect((await builder.api.get<Base[]>(`${K}/bases`)).length).toBe(2);
    await newBase(builder.api, `Built_${tag}`);
    const member = await addPerson(admin, apiAs, "end_user", "Em");
    for (const [method, route] of [["GET", `${K}/bases`], ["GET", `${K}/sources`], ["POST", `${K}/bases`], ["GET", `${K}/bases/${base.id}`], ["DELETE", `${K}/bases/${base.id}`]] as const) {
      await member.api.refused(method, route, 403, method === "POST" ? { name: `x_${tag}`, description: "Long enough description" } : undefined);
    }

    // Another workspace's base is never found.
    const acme = await apiAs({ email: "admin@acme.example.com" });
    const theirs = await newBase(acme, `acme_${tag}`);
    for (const [method, route, data] of [
      ["GET", `${K}/bases/${theirs.id}`, undefined],
      ["PATCH", `${K}/bases/${theirs.id}`, { description: "Taken over by someone else" }],
      ["DELETE", `${K}/bases/${theirs.id}`, undefined],
      ["GET", `${K}/bases/${theirs.id}/sources`, undefined],
      ["GET", `${K}/bases/${theirs.id}/crawls`, undefined],
      ["POST", `${K}/bases/${theirs.id}/search`, { query: "anything" }],
      ["POST", `${K}/bases/${theirs.id}/embed`, undefined],
      ["POST", `${K}/bases/${theirs.id}/crawl`, { url: "https://site.e2e.example/" }],
      ["POST", `${K}/bases/${theirs.id}/ingest/url`, { url: "https://site.e2e.example/" }],
      ["DELETE", `${K}/bases/${NOWHERE}`, undefined],
    ] as const) {
      await expectDetail(admin, method, route, data, 404, "Knowledge base not found");
    }
    expect((await acme.get<Detail>(`${K}/bases/${theirs.id}`)).description).toBe("Documents the tests search through");
    await admin.delete(`${K}/bases/${base.id}`, 204);
    await expectDetail(admin, "DELETE", `${K}/bases/${base.id}`, undefined, 404, "Knowledge base not found");
    await acme.delete(`${K}/bases/${theirs.id}`, 204);
  });
});

test.describe("documents", () => {
  test("[KNOWLEDGE-002] create a base from files of every kind Atlas reads; each is stored, indexed and searchable", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("k").slice(-6);
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/knowledge/new"));
    await page.getByLabel("Name").fill(`store_docs_${tag}`);
    await page.getByLabel("Description").fill("Everything the store team needs to know");
    await expect(page.getByRole("radio", { name: /Upload files/ })).toHaveAttribute("aria-checked", "true");
    await page.getByRole("button", { name: "Create & upload" }).click();
    await expect(page.getByText("Choose at least one file, or pick “Add content later”")).toBeVisible();
    await page.getByLabel("Files").setInputFiles([
      sample("warranty.pdf"),
      sample("shipping.docx"),
      sample("store-hours.doc"),
      sample("gift-cards.odt"),
      ...textFiles(tag),
    ]);
    await expect(page.getByText("10 files chosen")).toBeVisible();
    await page.getByRole("button", { name: "Create & upload" }).click();
    await expect(page).toHaveURL(/\/admin\/knowledge\/[0-9a-f-]{36}$/);
    const baseId = page.url().split("/").pop()!;
    await expect(page.getByText("10 documents")).toBeVisible();
    const kinds: Record<string, string> = {
      "warranty.pdf": "application/pdf",
      "shipping.docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "store-hours.doc": "application/msword",
      "gift-cards.odt": "application/vnd.oasis.opendocument.text",
      [`loyalty-${tag}.rtf`]: "application/rtf",
      [`products-${tag}.csv`]: "text/csv",
      [`faq-${tag}.json`]: "application/json",
      [`returns-${tag}.md`]: "text/markdown",
      [`notes-${tag}.txt`]: "text/plain",
      [`care-${tag}.html`]: "text/html",
    };
    const stored = await sources(admin, baseId);
    expect(Object.fromEntries(stored.map((item) => [item.metadata.filename, item.metadata.content_type]))).toEqual(kinds);
    for (const item of stored) {
      expect(item).toMatchObject({ kind: "upload", status: "ready", uri: expect.stringMatching(new RegExp(`${String(item.metadata.filename).replace(/[.]/g, "\\.")}$`)) });
      expect(item.metadata).toMatchObject({ keyword_only: false, embedding_model: expect.any(String) });
      expect(Number(item.metadata.chunk_count)).toBeGreaterThan(0);
      await expect(documentRow(page, String(item.metadata.filename))).toContainText("Upload");
      await expect(documentRow(page, String(item.metadata.filename))).toContainText("ready");
    }
    expect(stored.find((item) => item.metadata.filename === `care-${tag}.html`)!.metadata.title).toBe("Care guide");
    // The originals are kept in the workspace's own folder of the document store.
    expect(readdirSync(storeDir(ws)).filter((file) => file.endsWith("warranty.pdf"))).toHaveLength(1);

    // Each file's words are found.
    for (const [question, words] of [
      ["How long is the kettle warranty?", "two year warranty"],
      ["When do orders leave the warehouse?", "within two working days"],
      ["When does the Pune store open?", "opens at ten"],
      ["Do gift cards expire?", "never expire"],
      ["When do loyalty points double?", "first Monday"],
      ["What does a toaster cost?", "Toaster; price: 35"],
      ["Do you ship abroad?", "twelve countries"],
      ["How long do refunds take?", "five working days"],
      ["When does customer care answer the phone?", "eight until eight"],
      ["How often should I descale the kettle?", "Descale the kettle every month"],
    ] as const) {
      const hits = await search(admin, baseId, question);
      expect(hits.map((hit) => hit.content).join("\n"), question).toContain(words);
    }

    // The list shows it ready, with its documents.
    await page.goto(at("/admin/knowledge"));
    const row = page.locator("section.table-shell ul > li").filter({ hasText: `store_docs_${tag}` });
    await expect(row).toContainText("10");
    await expect(row).toContainText("Ready");
    await expect(row).not.toContainText("Keywords only");
  });

  test("[KNOWLEDGE-002] files Atlas can't read are named with the reason; duplicates, size and count limits", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("k").slice(-6);

    // Creating with one unreadable file still creates the base, and says which.
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/knowledge/new"));
    await page.getByLabel("Name").fill(`mixed_${tag}`);
    await page.getByLabel("Description").fill("Some files read, some don't");
    await page.getByLabel("Files").setInputFiles([sample("warranty.pdf"), sample("scanned.pdf")]);
    await page.getByRole("button", { name: "Create & upload" }).click();
    await expect(page.getByText("Created with 1 of 2 files. Couldn't read: scanned.pdf (The PDF has no text layer (scanned pages need OCR first))")).toBeVisible();
    await expect(page.getByRole("button", { name: "Open", exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Open the knowledge base" }).click();
    await expect(page.getByText("1 document", { exact: true })).toBeVisible();
    const baseId = page.url().split("/").pop()!;

    // On its page: duplicates are recognised; each failure is named.
    await page.getByLabel("Files").setInputFiles([
      sample("warranty.pdf"),
      sample("locked.pdf"),
      made(`empty-${tag}.txt`, ""),
      made(`photo-${tag}.png`, Buffer.from([0x89, 0x50, 0x4e, 0x47]), "image/png"),
      made(`broken-${tag}.docx`, "not a zip at all", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
      made(`fresh-${tag}.md`, "# Fresh\n\nA brand new page about pallet sizes."),
    ]);
    await page.getByRole("button", { name: "Upload 6" }).click();
    await expect(page.getByRole("status")).toHaveText("Added 1 document · 1 file already here · 4 couldn't be read");
    const failures = page.locator("ul").filter({ hasText: "locked.pdf" });
    await expect(failures).toContainText("locked.pdf — The PDF is password protected");
    await expect(failures).toContainText(`empty-${tag}.txt — The file is empty`);
    await expect(failures).toContainText(`photo-${tag}.png — Unsupported file type. Use PDF, Word (.docx, .doc), OpenDocument (.odt), RTF, CSV, JSON, Markdown, text or HTML.`);
    await expect(failures).toContainText(`broken-${tag}.docx — The file is damaged or not what its name says`);
    await expect(page.getByText("2 documents", { exact: true })).toBeVisible();

    // Too large for the browser to send.
    const big = made(`big-${tag}.txt`, Buffer.alloc(10_485_761, "a"));
    await page.getByLabel("Files").setInputFiles([big]);
    await expect(page.getByText(`Too large: big-${tag}.txt`)).toBeVisible();
    await expect(page.getByRole("button", { name: "Upload", exact: true })).toBeDisabled();

    // The API says the same, and holds the count.
    const tooBig = await upload(admin, baseId, big);
    expect(tooBig.failed).toEqual([{ filename: `big-${tag}.txt`, error: "The file is larger than 10 MB" }]);
    const many = await uploadMany(admin, baseId, Array.from({ length: 21 }, (_, index) => made(`n${index}-${tag}.txt`, `note ${index}`)));
    expect(many.status).toBe(422);
    expect((await many.json()).detail).toBe("Upload at most 20 files at a time");
    const twenty = await uploadMany(admin, baseId, Array.from({ length: 20 }, (_, index) => made(`n${index}-${tag}.txt`, `Twenty notes, number ${index}`)));
    expect(((await twenty.json()) as Upload).added).toHaveLength(20);
    const single = await admin.raw("POST", `${K}/bases/${baseId}/upload`, { multipart: { file: made(`one-${tag}.txt`, "A single upload about forklifts.") } as never });
    expect(single.status()).toBe(201);
    expect(await single.json()).toMatchObject({ kind: "upload", status: "ready" });
    const again = await admin.raw("POST", `${K}/bases/${baseId}/upload`, { multipart: { file: made(`renamed-${tag}.txt`, "A single upload about forklifts.") } as never });
    expect(((await again.json()) as Source).id).toBe(((await single.json()) as Source).id);
    const unreadable = await admin.raw("POST", `${K}/bases/${baseId}/upload`, { multipart: { file: made(`x-${tag}.exe`, "MZ", "application/octet-stream") } as never });
    expect(unreadable.status()).toBe(422);

    // A document too long to index is kept as failed, and says why.
    const lines = Array.from({ length: 16_000 }, (_, index) => `Line ${index} of the very long manual covers part number ${index * 7} in detail.`).join("\n");
    const long = await upload(admin, baseId, made(`manual-${tag}.txt`, lines));
    expect(long.added[0]).toMatchObject({ status: "failed", metadata: expect.objectContaining({ error_message: "The document is too long: more than 1,000 chunks", chunk_count: 0 }) });
    await page.reload();
    await expect(page.getByText("1 failed")).toBeVisible();
    await expect(documentRow(page, `manual-${tag}.txt`)).toContainText("The document is too long: more than 1,000 chunks");
    await expect(documentRow(page, `manual-${tag}.txt`)).toContainText("failed");
    await page.goto(at("/admin/knowledge"));
    await expect(page.locator("section.table-shell ul > li").filter({ hasText: `mixed_${tag}` })).toContainText("Some failed");
  });

  test("[KNOWLEDGE-006] reindex and remove documents; a missing stored file is reported; filter and page through", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("k").slice(-6);
    const base = await newBase(admin, `ops_${tag}`);
    const first = await upload(admin, base.id, made(`pallets-${tag}.md`, "# Pallets\n\nEuro pallets are 120 by 80 centimetres."), made(`trucks-${tag}.md`, "# Trucks\n\nThe trucks leave at six."));
    const pallets = first.added.find((item) => item.metadata.filename === `pallets-${tag}.md`)!;
    const trucks = first.added.find((item) => item.metadata.filename === `trucks-${tag}.md`)!;
    const page = await pageAs(ws.person);
    await editor(page, base.id);

    const reindexing = page.waitForResponse((response) => response.url().endsWith(`/sources/${pallets.id}/reindex`));
    await documentRow(page, `pallets-${tag}.md`).getByRole("button", { name: "Reindex" }).click();
    expect((await reindexing).status()).toBe(200);
    await expect(documentRow(page, `pallets-${tag}.md`)).toContainText("ready");
    const reindexed = await admin.post<Source>(`${K}/sources/${pallets.id}/reindex`, undefined, 200);
    expect(reindexed).toMatchObject({ id: pallets.id, status: "ready" });

    // The stored original went missing: reindexing says so instead of failing.
    const [file] = readdirSync(storeDir(ws)).filter((name) => name.endsWith(`trucks-${tag}.md`));
    rmSync(path.join(storeDir(ws), file));
    await documentRow(page, `trucks-${tag}.md`).getByRole("button", { name: "Reindex" }).click();
    await expect(documentRow(page, `trucks-${tag}.md`)).toContainText("The stored file is no longer available");
    await expect(documentRow(page, `trucks-${tag}.md`)).toContainText("failed");
    expect((await sources(admin, base.id)).find((item) => item.id === trucks.id)!.status).toBe("failed");

    // Remove: confirmed first; the stored original goes too.
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toBe(`Remove “pallets-${tag}.md” from this knowledge base?`);
      void dialog.dismiss();
    });
    await page.getByRole("button", { name: `Remove pallets-${tag}.md` }).click();
    await expect(documentRow(page, `pallets-${tag}.md`)).toBeVisible();
    accept(page);
    await page.getByRole("button", { name: `Remove pallets-${tag}.md` }).click();
    await expect(documentRow(page, `pallets-${tag}.md`)).toHaveCount(0);
    await expect(page.getByText("1 document", { exact: true })).toBeVisible();
    expect(readdirSync(storeDir(ws)).filter((name) => name.endsWith(`pallets-${tag}.md`))).toEqual([]);
    expect((await search(admin, base.id, "How big is a euro pallet?")).map((hit) => hit.content).join(" ")).not.toContain("Euro pallets");
    await expectDetail(admin, "POST", `${K}/sources/${pallets.id}/reindex`, undefined, 404, "Knowledge source not found");
    await expectDetail(admin, "DELETE", `${K}/sources/${pallets.id}`, undefined, 404, "Knowledge source not found");

    // Another workspace's documents can't be touched.
    const acme = await apiAs({ email: "admin@acme.example.com" });
    const theirBase = await newBase(acme, `acme_ops_${tag}`);
    const [theirs] = (await upload(acme, theirBase.id, made(`acme-${tag}.txt`, "Acme only text"))).added;
    await expectDetail(admin, "POST", `${K}/sources/${theirs.id}/reindex`, undefined, 404, "Knowledge source not found");
    await expectDetail(admin, "DELETE", `${K}/sources/${theirs.id}`, undefined, 404, "Knowledge source not found");
    expect((await admin.get<Source[]>(`${K}/sources`)).map((item) => item.id)).toEqual([trucks.id]);
    await acme.delete(`${K}/bases/${theirBase.id}`, 204);

    // Many documents: a filter appears past eight, and fifty show at a time.
    for (let start = 0; start < 60; start += 20) {
      await uploadMany(admin, base.id, Array.from({ length: 20 }, (_, index) => made(`memo-${start + index}-${tag}.txt`, `Memo number ${start + index} about shelf ${start + index}`)));
    }
    await page.reload();
    await expect(page.getByText("61 documents")).toBeVisible();
    const listed = page.locator("section.table-shell").filter({ has: page.getByRole("heading", { name: "Documents" }) }).locator("ul > li");
    await expect(listed).toHaveCount(50);
    await page.getByRole("button", { name: "Show more (11 left)" }).click();
    await expect(listed).toHaveCount(61);
    await page.getByLabel("Filter documents").fill(`memo-5`);
    await expect(listed).toHaveCount(11);
    await page.getByLabel("Filter documents").fill("no such document");
    await expect(page.getByText("No documents match this filter.")).toBeVisible();
  });
});

test.describe("web pages and sites", () => {
  test("[KNOWLEDGE-003] add one page or a linked document; crawl a site honouring robots.txt; a second crawl updates what changed", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("k").slice(-6);
    const pdf = readFileSync(fixture("warranty.pdf")).toString("base64");
    const pages: Record<string, SitePage> = {
      "/": html("Help centre", `Welcome to the help centre ${tag}.`, ["/returns", "/shipping", "/private/salaries", "/manual.pdf", "/broken", "/logo.png", "https://elsewhere.e2e.example/", "mailto:help@e2e.example"]),
      "/returns": html("Returns", "Refunds are paid within thirty days of the return."),
      "/shipping": html("Shipping", "Parcels travel by courier and arrive in three days.", ["/returns", "/shipping#top"]),
      "/private/salaries": html("Salaries", "Never index this page."),
      "/manual.pdf": { body_base64: pdf, content_type: "application/pdf" },
      "/broken": { status: 500, body: "boom" },
      "/robots.txt": { body: "User-agent: *\nDisallow: /private/\n", content_type: "text/plain" },
    };
    const root = await site(standins, tag, pages);
    const base = await newBase(admin, `help_${tag}`);
    const page = await pageAs(ws.person);
    await editor(page, base.id);

    // One page.
    await page.getByRole("tab", { name: "Web page" }).click();
    await page.getByLabel("Page address").fill(`${root}/returns`);
    await page.getByRole("button", { name: "Add page" }).click();
    await expect(page.getByRole("status")).toHaveText("Added the page");
    const returns = documentRow(page, "Returns");
    await expect(returns).toContainText("Web page");
    await expect(returns.getByRole("link", { name: `${root}/returns` })).toHaveAttribute("target", "_blank");
    // A linked document is read as a document.
    await page.getByLabel("Page address").fill(`${root}/manual.pdf`);
    const ingested = page.waitForResponse((response) => response.url().endsWith(`/bases/${base.id}/ingest/url`) && response.request().method() === "POST");
    await page.getByRole("button", { name: "Add page" }).click();
    expect((await ingested).status()).toBe(201);
    await expect(page.getByLabel("Page address")).toHaveValue("");
    await expect(documentRow(page, "manual.pdf")).toBeVisible();
    const stored = await sources(admin, base.id);
    expect(stored.map((item) => [item.kind, item.metadata.source_url, item.metadata.page_type]).sort()).toEqual([
      ["url", `${root}/manual.pdf`, "application/pdf"],
      ["url", `${root}/returns`, "text/html"],
    ]);
    expect((await search(admin, base.id, "kettle warranty")).map((hit) => hit.content).join(" ")).toContain("two year warranty");

    // The whole site: robots.txt keeps /private out, other sites and images aren't followed.
    await page.getByRole("tab", { name: "Whole website" }).click();
    await page.getByLabel("Start page").fill(`${root}/`);
    await page.getByLabel("Pages").fill("600");
    await page.getByLabel("Pages").blur();
    await expect(page.getByLabel("Pages")).toHaveValue("500");
    await page.getByLabel("Pages").fill("20");
    await page.getByRole("button", { name: "Start crawl" }).click();
    const panel = page.getByRole("region", { name: "Website crawl" });
    await expect(panel).toBeVisible();
    await expect(panel).toContainText(`docs-${tag}.e2e.example`);
    await expect(panel.getByText("Finished")).toBeVisible({ timeout: 30_000 });
    const crawl = await crawlDone(admin, base.id);
    expect(crawl).toMatchObject({ status: "completed", start_url: `${root}/`, max_pages: 20, pages_skipped: 1, pages_failed: 1, error: null });
    // Returns and the manual were already here with the same text: unchanged, not doubled.
    expect(crawl.pages_unchanged).toBe(2);
    expect(crawl.pages_indexed).toBe(2);
    expect(crawl.pages_fetched).toBe(5);
    expect(crawl.failures).toEqual([{ url: `${root}/broken`, error: "The site answered 500" }]);
    await expect(panel).toContainText("Blocked by robots.txt1");
    await panel.getByRole("button", { name: "Show pages that failed (1)" }).click();
    await expect(panel).toContainText(`${root}/broken — The site answered 500`);
    const crawled = await sources(admin, base.id);
    expect(crawled.filter((item) => item.kind === "web").map((item) => item.metadata.source_url).sort()).toEqual([`${root}/`, `${root}/shipping`]);
    expect(crawled.some((item) => String(item.metadata.source_url).includes("private"))).toBe(false);
    expect((await standins.outbox("site")).filter((entry) => entry.host === `docs-${tag}.e2e.example` && entry.path === "/private/salaries")).toEqual([]);
    expect((await standins.outbox("site")).some((entry) => entry.host === "elsewhere.e2e.example")).toBe(false);
    await expect(documentRow(page, "Shipping")).toContainText("Website");
    await panel.getByRole("button", { name: "Hide", exact: true }).click();
    await expect(panel).toBeHidden();

    // Crawl again after a page changed: only that one is updated.
    await standins.fixtures({ site_hosts: { [`docs-${tag}.e2e.example`]: { ...pages, "/shipping": html("Shipping", "Parcels now arrive in two days.") } } });
    const again = await admin.post<Crawl>(`${K}/bases/${base.id}/crawl`, { url: `${root}/`, max_pages: 20 }, 202);
    expect(again.status).toBe("queued");
    const second = await crawlDone(admin, base.id);
    expect(second).toMatchObject({ status: "completed", pages_indexed: 1, pages_unchanged: 3 });
    expect((await sources(admin, base.id)).length).toBe(crawled.length);
    expect((await search(admin, base.id, "How fast do parcels arrive?")).map((hit) => hit.content).join(" ")).toContain("two days");
    expect((await admin.get<Crawl[]>(`${K}/bases/${base.id}/crawls`)).length).toBe(2);

    // A page limit stops it early.
    const limited = await newBase(admin, `limited_${tag}`);
    await admin.post(`${K}/bases/${limited.id}/crawl`, { url: `${root}/`, max_pages: 2 }, 202);
    expect(await crawlDone(admin, limited.id)).toMatchObject({ status: "completed", pages_fetched: 2, max_pages: 2 });
    for (const body of [{ url: `${root}/`, max_pages: 0 }, { url: `${root}/`, max_pages: 501 }, { url: "x", max_pages: 5 }]) {
      await expectDetail(admin, "POST", `${K}/bases/${limited.id}/crawl`, body, 422);
    }
  });

  test("[KNOWLEDGE-003] creating a base from a website, stopping a crawl, one crawl per base and two per workspace, and an interrupted crawl", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("k").slice(-6);
    const many = Array.from({ length: 80 }, (_, index) => `/page-${index}`);
    const pages: Record<string, SitePage> = { "/": html("Index", "Every page of the archive.", many) };
    for (const [index, route] of many.entries()) pages[route] = html(`Page ${index}`, `Archive entry ${index} about topic ${index * 3}.`);
    const root = await site(standins, tag, pages);

    const page = await pageAs(ws.person);
    await page.goto(at("/admin/knowledge/new"));
    await page.getByLabel("Name").fill(`archive_${tag}`);
    await page.getByLabel("Description").fill("The whole archive, page by page");
    await page.getByRole("radio", { name: /Scrape a website/ }).click();
    await page.getByLabel("Start page").fill("ftp://files.e2e.example/");
    await page.getByRole("button", { name: "Create & scrape" }).click();
    await expect(page.getByText("Only http:// and https:// addresses can be fetched")).toBeVisible();
    await page.getByLabel("Start page").fill("not an address");
    await page.getByRole("button", { name: "Create & scrape" }).click();
    await expect(page.getByText("That isn't a valid web address")).toBeVisible();
    await page.getByLabel("Start page").fill(`${root}/`);
    await page.getByLabel("Pages").fill("80");
    await page.getByRole("button", { name: "Create & scrape" }).click();
    await expect(page).toHaveURL(/\/admin\/knowledge\/[0-9a-f-]{36}$/);
    const baseId = page.url().split("/").pop()!;
    const panel = page.getByRole("region", { name: "Website crawl" });
    await expect(panel.getByText(/Starting|Crawling/)).toBeVisible();
    await expect(panel.getByRole("progressbar", { name: "Pages read against the limit" })).toBeVisible();

    // While it runs: no second crawl here, and the list says it's crawling.
    await page.getByRole("tab", { name: "Whole website" }).click();
    await expect(page.getByText("A crawl is already running for this knowledge base.")).toBeVisible();
    await page.getByLabel("Start page").fill(`${root}/`);
    await expect(page.getByRole("button", { name: "Start crawl" })).toBeDisabled();
    await expectDetail(admin, "POST", `${K}/bases/${baseId}/crawl`, { url: `${root}/` }, 409, "This knowledge base is already crawling a site; stop it first");
    expect((await admin.get<Base[]>(`${K}/bases`)).find((item) => item.id === baseId)!.crawling).toBe(true);
    const other = await newBase(admin, `other_${tag}`);
    const third = await newBase(admin, `third_${tag}`);
    await admin.post(`${K}/bases/${other.id}/crawl`, { url: `${root}/`, max_pages: 80 }, 202);
    await expectDetail(admin, "POST", `${K}/bases/${third.id}/crawl`, { url: `${root}/` }, 409, "At most 2 crawls run at a time; wait for one to finish");

    // Stop both.
    await panel.getByRole("button", { name: "Stop" }).click();
    await expect(panel.getByText("Stopped")).toBeVisible({ timeout: 30_000 });
    const stopped = await crawlDone(admin, baseId);
    expect(stopped.status).toBe("stopped");
    expect(stopped.pages_fetched).toBeLessThan(80);
    const otherCrawl = (await admin.get<Crawl[]>(`${K}/bases/${other.id}/crawls`))[0];
    expect((await admin.post<Crawl>(`${K}/crawls/${otherCrawl.id}/stop`, undefined, 200)).status).toMatch(/^(stopping|stopped|completed)$/);
    await crawlDone(admin, other.id);
    const acme = await apiAs({ email: "admin@acme.example.com" });
    await expectDetail(acme, "POST", `${K}/crawls/${otherCrawl.id}/stop`, undefined, 404, "Crawl not found");

    // A crawl whose worker vanished (the API restarted) shows as interrupted, and no
    // longer blocks a new one.
    const { id: stalled } = await (await standins.request.post(`${API_URL}/e2e/knowledge/stalled-crawl`, { data: { tenant_id: ws.tenantId, knowledge_base_id: third.id, start_url: `${root}/` } })).json() as { id: string };
    expect((await admin.get<Crawl[]>(`${K}/bases/${third.id}/crawls`))[0]).toMatchObject({ id: stalled, status: "interrupted" });
    expect((await admin.get<Base[]>(`${K}/bases`)).find((item) => item.id === third.id)!.crawling).toBe(false);
    await editor(page, third.id);
    await expect(page.getByRole("region", { name: "Website crawl" })).toBeHidden();
    expect((await admin.post<Crawl>(`${K}/crawls/${stalled}/stop`, undefined, 200)).status).toBe("interrupted");
    const fresh = await admin.post<Crawl>(`${K}/bases/${third.id}/crawl`, { url: `${root}/`, max_pages: 3 }, 202);
    expect(fresh.status).toBe("queued");
    await crawlDone(admin, third.id);
    // Watching a crawl when its worker goes quiet: the panel says it was interrupted.
    await (await standins.request.post(`${API_URL}/e2e/knowledge/stalled-crawl`, { data: { tenant_id: ws.tenantId, knowledge_base_id: other.id, start_url: `${root}/`, seconds: 290 } })).json();
    await editor(page, other.id);
    const interrupted = page.getByRole("region", { name: "Website crawl" });
    await expect(interrupted.getByText("Crawling")).toBeVisible();
    await expect(interrupted.getByText("Interrupted")).toBeVisible({ timeout: 30_000 });
    await expect(interrupted).toContainText("The crawl stopped reporting (the server may have restarted). Pages read so far are kept; start the crawl again to continue.");
    await expect(interrupted.getByRole("button", { name: "Stop" })).toBeHidden();
    await interrupted.getByRole("button", { name: "Hide", exact: true }).click();
    await expect(interrupted).toBeHidden();
  });

  test("[KNOWLEDGE-007] addresses that aren't public web pages are refused, before and after redirects", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("k").slice(-6);
    const root = await site(standins, tag, {
      "/ok": html("Fine", "A public page."),
      "/to-metadata": { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } },
      "/to-localhost": { status: 301, headers: { location: "http://localhost/health" } },
      "/loop": { status: 302, headers: { location: "/loop" } },
      "/nowhere": { status: 302 },
      "/empty": html("", ""),
      "/missing-type": { body: "\u0000\u0001binary", content_type: "application/octet-stream" },
      "/huge": { body: "x".repeat(5 * 1024 * 1024 + 10), content_type: "text/plain" },
    });
    const base = await newBase(admin, `safe_${tag}`);
    const ingest = (url: string) => admin.raw("POST", `${K}/bases/${base.id}/ingest/url`, { data: { url } });
    for (const [url, why] of [
      ["file:///etc/passwd", "Only http:// and https:// addresses can be fetched"],
      ["gopher://site.e2e.example/", "Only http:// and https:// addresses can be fetched"],
      ["http://localhost:7810/health", "Only the standard web ports (80 and 443) can be fetched"],
      ["http://localhost/", "That address points at a private or internal network"],
      ["http://api.localhost/", "That address points at a private or internal network"],
      ["http://127.0.0.1/", "That address points at a private or internal network"],
      ["http://10.1.2.3/", "That address points at a private or internal network"],
      ["http://192.168.1.1/", "That address points at a private or internal network"],
      ["http://169.254.169.254/latest/meta-data/", "That address points at a private or internal network"],
      ["http://[::1]/", "That address points at a private or internal network"],
      ["http://[::ffff:127.0.0.1]/", "That address points at a private or internal network"],
      ["https://user:secret@site.e2e.example/", "Addresses with a user name or password aren't allowed"],
      ["https://site.e2e.example:8443/", "Only the standard web ports (80 and 443) can be fetched"],
      ["https:///nohost", "The address has no host"],
      ["https://no-such-host.invalid/", "no-such-host.invalid could not be found"],
      [`${root}/to-metadata`, "That address points at a private or internal network"],
      [`${root}/to-localhost`, "That address points at a private or internal network"],
      [`${root}/loop`, "Too many redirects"],
      [`${root}/nowhere`, "The site redirected without saying where"],
      [`${root}/not-here`, "The site answered 404"],
      [`${root}/empty`, "The page has no text to index"],
      [`${root}/huge`, "The page is larger than 5 MB"],
    ] as const) {
      const refused = await ingest(url);
      expect(refused.status(), url).toBe(422);
      expect((await refused.json()).detail, url).toBe(why);
    }
    const binary = await ingest(`${root}/missing-type`);
    expect(binary.status()).toBe(422);
    expect((await ingest(`${root}/ok`)).status()).toBe(201);
    expect((await sources(admin, base.id)).map((item) => item.metadata.source_url)).toEqual([`${root}/ok`]);
    // Nothing reached the private addresses: only the stand-in site was asked.
    expect((await standins.outbox("blocked")).filter((entry) => /169\.254|127\.0\.0\.1|localhost/.test(entry.host))).toEqual([]);

    // A crawl may start with any web address, but private ones fail inside it.
    for (const [url, why] of [
      ["ftp://site.e2e.example/", "Only http:// and https:// addresses can be fetched"],
      ["https://site.e2e.example:8443/", "Only the standard web ports (80 and 443) can be fetched"],
      ["https://site.e2e.example:99999/", "That isn't a valid web address"],
      ["https://a:b@site.e2e.example/", "Addresses with a user name or password aren't allowed"],
    ]) {
      await expectDetail(admin, "POST", `${K}/bases/${base.id}/crawl`, { url }, 409, why);
    }
    expect(await admin.get<Crawl[]>(`${K}/bases/${base.id}/crawls`)).toEqual([]);
    await admin.post(`${K}/bases/${base.id}/crawl`, { url: "http://127.0.0.1/", max_pages: 5 }, 202);
    expect(await crawlDone(admin, base.id)).toMatchObject({ status: "failed", error: "That address points at a private or internal network", pages_indexed: 0 });

    // The page says what the server said.
    const page = await pageAs(ws.person);
    await editor(page, base.id);
    await expect(page.getByRole("region", { name: "Website crawl" })).toBeHidden();
    await page.getByRole("tab", { name: "Web page" }).click();
    await page.getByLabel("Page address").fill("javascript:alert(1)");
    await page.getByRole("button", { name: "Add page" }).click();
    await expect(page.getByText("Only http:// and https:// addresses can be fetched")).toBeVisible();
    await page.getByLabel("Page address").fill("http://169.254.169.254/");
    await page.getByRole("button", { name: "Add page" }).click();
    await expect(page.getByText("That address points at a private or internal network")).toBeVisible();
    await page.getByRole("tab", { name: "Whole website" }).click();
    await page.getByLabel("Start page").fill("https://site.e2e.example:8443/");
    await page.getByRole("button", { name: "Start crawl" }).click();
    await expect(page.getByText("Only the standard web ports (80 and 443) can be fetched")).toBeVisible();
  });
});

test.describe("finding passages", () => {
  test("[KNOWLEDGE-004] test retrieval on the page, and the search API's limits", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("k").slice(-6);
    const base = await newBase(admin, `retrieval_${tag}`);
    await upload(admin, base.id, ...textFiles(tag));
    const page = await pageAs(ws.person);
    await editor(page, base.id);
    const question = page.getByLabel("Question");
    await expect(page.getByRole("button", { name: "Search" })).toBeDisabled();
    await question.fill("How long do refunds take?");
    await question.press("Enter");
    const results = page.locator("ol > li");
    await expect(results.first()).toContainText("Refunds take five working days");
    await expect(results.first()).toContainText("#1");
    await expect(results.first()).toContainText("by meaning");
    await expect(results.first()).toContainText(`returns-${tag}.md`);
    // Nothing close enough: the nearest passages are still offered, ranked.
    await question.fill("zebra crossing velocity");
    await page.getByRole("button", { name: "Search" }).click();
    await expect(results.first()).toContainText("#1");
    expect((await search(admin, base.id, "zebra crossing velocity")).length).toBeGreaterThan(0);
    // A base with nothing in it finds nothing.
    const empty = await newBase(admin, `empty_${tag}`);
    await editor(page, empty.id);
    await page.getByLabel("Question").fill("How long do refunds take?");
    await page.getByRole("button", { name: "Search" }).click();
    await expect(page.getByText("Nothing matched. Try other words, or add documents that cover this.")).toBeVisible();
    expect(await search(admin, empty.id, "How long do refunds take?")).toEqual([]);

    const hits = await admin.post<Hit[]>(`${K}/bases/${base.id}/search`, { query: "descale kettle", top_k: 2, score_threshold: 0 }, 200);
    expect(hits.length).toBeLessThanOrEqual(2);
    expect(hits[0]).toMatchObject({ content: expect.stringContaining("Descale the kettle"), metadata: expect.objectContaining({ matched_by: "meaning", filename: `care-${tag}.html` }) });
    expect(hits[0].score).toBeGreaterThan(0);
    for (const body of [{ query: "" }, { query: "x".repeat(4001) }, { query: "x", top_k: 0 }, { query: "x", top_k: 21 }, { query: "x", score_threshold: 1.5 }, { query: "x", score_threshold: -0.1 }]) {
      await expectDetail(admin, "POST", `${K}/bases/${base.id}/search`, body, 422);
    }
  });

  test("[KNOWLEDGE-004] without an embedding key documents are found by keywords; once there is one, Embed now", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("k").slice(-6);
    await standins.fixtures({ embeddings_off: { [ws.tenantId]: true } });
    const base = await newBase(admin, `keywords_${tag}`);
    const added = await upload(admin, base.id, ...textFiles(tag));
    expect(added.added.every((item) => item.metadata.keyword_only === true && item.metadata.embedding_model === null)).toBe(true);
    const summary = await detail(admin, base.id);
    expect(summary).toMatchObject({ embeddings_available: false, chunks: 6, keyword_only_chunks: 6 });
    expect((await search(admin, base.id, "refunds"))[0]).toMatchObject({ metadata: expect.objectContaining({ matched_by: "keywords" }) });
    await expectDetail(admin, "POST", `${K}/bases/${base.id}/embed`, undefined, 409, "Embeddings need an OpenAI credential: add one in Credentials. Until then documents are found by keywords.");

    const page = await pageAs(ws.person);
    await page.goto(at("/admin/knowledge"));
    await expect(page.locator("section.table-shell ul > li").filter({ hasText: `keywords_${tag}` })).toContainText("Keywords only");
    await editor(page, base.id);
    await expect(page.getByText("6 passages can only be found by keywords")).toBeVisible();
    await expect(page.getByText("Add an OpenAI credential (LLMs) to find documents by meaning, then embed them here.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Embed now" })).toBeDisabled();
    await expect(documentRow(page, `returns-${tag}.md`)).toContainText("keywords");
    await page.getByLabel("Question").fill("refunds");
    await page.getByRole("button", { name: "Search" }).click();
    await expect(page.locator("ol > li").first()).toContainText("by keywords");

    // Now the workspace has a key: embed what's waiting.
    await standins.fixtures({ embeddings_off: { [ws.tenantId]: false } });
    await page.reload();
    await expect(page.getByText("Embed them so questions worded differently still find them.")).toBeVisible();
    await page.getByRole("button", { name: "Embed now" }).click();
    await expect(page.getByRole("status")).toHaveText("Embedded 6 passages: these documents are now found by meaning");
    await expect(page.getByText("can only be found by keywords")).toHaveCount(0);
    await expect(documentRow(page, `returns-${tag}.md`)).not.toContainText("keywords");
    expect(await admin.post(`${K}/bases/${base.id}/embed`, undefined, 200)).toEqual({ embedded: 0, pending: 0 });
    expect((await search(admin, base.id, "refunds"))[0].metadata.matched_by).toBe("meaning");
  });
});

test.describe("used by agents and teams", () => {
  test("[KNOWLEDGE-005] an agent and a team answer with passages from their knowledge bases; attach, detach and limits", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("k").slice(-6);
    const base = await newBase(admin, `policies_${tag}`, "Return and refund policies");
    await upload(admin, base.id, made(`refunds-${tag}.md`, `# Refunds\n\nRefunds are paid to the original card within 14 days, reference ${tag}.`));
    const other = await newBase(admin, `unrelated_${tag}`, "Nothing about refunds here");
    const agent = await publishedAgent(admin, `Desk ${tag}`);

    // Attach on the agent's page.
    const page = await pageAs(ws.person);
    await page.goto(at(`/admin/agents/${agent.id}`));
    await expectRendered(page);
    const picker = page.locator("section").filter({ has: page.getByRole("heading", { name: "Knowledge", exact: true }) });
    await expect(picker).toContainText("None");
    await picker.getByRole("list", { name: "Knowledge bases to attach" }).getByRole("button").filter({ hasText: `policies_${tag}` }).click();
    await expect(picker.getByRole("list", { name: "Attached knowledge bases" })).toContainText(`policies_${tag}`);
    await expect(picker.getByRole("list", { name: "Attached knowledge bases" })).toContainText("1 document · Ready");
    await expect(picker).toContainText("1 base");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(async () => (await admin.get<{ knowledge_base_ids: string[] }>(`/admin/agents/${agent.id}`)).knowledge_base_ids).toEqual([base.id]);
    await admin.post(`/admin/agents/${agent.id}/publish`, undefined, 200);

    // Runs get the closest passages with their message.
    await runAgent(admin, agent.id, `How long do refunds take? #reply ok ${tag}-1`);
    const asked = (await standins.outbox("model")).map((entry) => entry.body as { last_user?: string }).find((body) => body?.last_user?.includes(`ok ${tag}-1`));
    expect(asked?.last_user).toContain(`Refunds are paid to the original card within 14 days, reference ${tag}.`);

    // Used by: the agent, then a team too.
    const team = await publishedTeam(admin, agent.id, `Crew ${tag}`);
    await admin.patch(`/admin/teams/${team.id}`, { settings: { knowledge_base_ids: [base.id] } });
    await admin.post(`/admin/teams/${team.id}/publish`, undefined, 200);
    expect((await detail(admin, base.id)).used_by).toEqual([
      { id: agent.id, name: agent.name, kind: "agent" },
      { id: team.id, name: team.name, kind: "team" },
    ]);
    await runTeam(admin, team.id, `Refunds please #reply ok ${tag}-2`);
    const teamCalls = (await standins.outbox("model")).map((entry) => entry.body as { last_user?: string }).filter((body) => body?.last_user?.includes(`ok ${tag}-2`));
    expect(teamCalls.some((body) => body.last_user!.includes(`reference ${tag}`))).toBe(true);
    await editor(page, base.id);
    await expect(page.getByRole("link", { name: agent.name })).toHaveAttribute("href", new RegExp(`/admin/agents/${agent.id}$`));
    await expect(page.getByRole("link", { name: team.name })).toHaveAttribute("href", new RegExp(`/admin/teams/${team.id}$`));

    // Only this workspace's bases, at most ten.
    const acme = await apiAs({ email: "admin@acme.example.com" });
    const theirs = await newBase(acme, `acme_policies_${tag}`);
    await expectDetail(admin, "PATCH", `/admin/agents/${agent.id}`, { knowledge_base_ids: [theirs.id] }, 422, "Knowledge base not found");
    await expectDetail(admin, "PATCH", `/admin/teams/${team.id}`, { settings: { knowledge_base_ids: [theirs.id] } }, 422, "Knowledge base not found");
    const eleven = [base.id, other.id];
    for (let index = 0; index < 9; index += 1) eleven.push((await newBase(admin, `extra_${index}_${tag}`)).id);
    await expectDetail(admin, "PATCH", `/admin/agents/${agent.id}`, { knowledge_base_ids: eleven }, 422);
    await expectDetail(admin, "PATCH", `/admin/teams/${team.id}`, { settings: { knowledge_base_ids: eleven } }, 422);
    await acme.delete(`${K}/bases/${theirs.id}`, 204);

    // The page stops at ten, with a search once the choices are many.
    await page.goto(at(`/admin/agents/${agent.id}`));
    await expect(picker.getByLabel("Find a knowledge base")).toBeVisible();
    const choices = picker.getByRole("list", { name: "Knowledge bases to attach" });
    await picker.getByLabel("Find a knowledge base").fill(`unrelated_${tag}`);
    await expect(choices.getByRole("button")).toHaveCount(1);
    await picker.getByLabel("Find a knowledge base").fill("");
    for (let attached = 1; attached < 10; attached += 1) await choices.getByRole("button").first().click();
    await expect(picker).toContainText("10 is the most that can be attached.");
    await expect(choices).toBeHidden();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(async () => (await admin.get<{ knowledge_base_ids: string[] }>(`/admin/agents/${agent.id}`)).knowledge_base_ids.length).toBe(10);
    await admin.patch(`/admin/agents/${agent.id}`, { knowledge_base_ids: [base.id] });

    // Detach on the page.
    await page.goto(at(`/admin/agents/${agent.id}`));
    await picker.getByRole("button", { name: `Detach policies_${tag}` }).click();
    await expect(picker).toContainText("None");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(async () => (await admin.get<{ knowledge_base_ids: string[] }>(`/admin/agents/${agent.id}`)).knowledge_base_ids).toEqual([]);

    // Deleting a base an agent still uses warns, and the agent keeps working.
    await admin.patch(`/admin/agents/${agent.id}`, { knowledge_base_ids: [other.id] });
    await editor(page, other.id);
    page.once("dialog", (dialog) => {
      expect(dialog.message()).toContain(`Still attached to ${agent.name}: they stop finding these documents.`);
      void dialog.accept();
    });
    await page.getByRole("button", { name: "Delete" }).click();
    await expect(page).toHaveURL(/\/admin\/knowledge$/);
    await page.goto(at(`/admin/agents/${agent.id}`));
    await expect(picker.getByRole("list", { name: "Attached knowledge bases" })).toContainText("A deleted knowledge base");
    await admin.post(`/admin/agents/${agent.id}/publish`, undefined, 200);
    const after = await runAgent(admin, agent.id, `#reply still fine ${tag}`);
    expect(after.status).toBe(200);
  });
});

test.describe("other sources", () => {
  test("[KNOWLEDGE-008] a file already in the workspace's document store, and a file from GitHub", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const admin = ws.api;
    const tag = unique("k").slice(-6);
    const base = await newBase(admin, `sources_${tag}`);

    // The store: only this workspace's own files.
    mkdirSync(storeDir(ws), { recursive: true });
    const mine = path.join(storeDir(ws), `${crypto.randomUUID()}-handbook-${tag}.md`);
    writeFileSync(mine, "# Handbook\n\nNew starters get a laptop on their first day.");
    const page = await pageAs(ws.person);
    await editor(page, base.id);
    await page.getByRole("tab", { name: "Document store" }).click();
    await page.getByLabel("Stored document address").fill(pathToFileURL(mine).href);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByRole("status")).toHaveText("Added the stored document");
    await expect(documentRow(page, `handbook-${tag}.md`)).toContainText("Store");
    const acme = await apiAs({ email: "admin@acme.example.com" });
    const acmeBase = await newBase(acme, `acme_store_${tag}`);
    await upload(acme, acmeBase.id, made(`acme-secret-${tag}.txt`, "Acme's private plans"));
    const acmeFile = readdirSync(UPLOADS)
      .filter((dir) => dir !== ws.tenantId && existsSync(path.join(UPLOADS, dir)))
      .flatMap((dir) => readdirSync(path.join(UPLOADS, dir)).filter((name) => name.endsWith(`acme-secret-${tag}.txt`)).map((name) => path.join(UPLOADS, dir, name)))[0];
    for (const uri of [pathToFileURL(acmeFile).href, "file:///etc/hosts", `${pathToFileURL(storeDir(ws)).href}/../../../../etc/hosts`, pathToFileURL(path.join(storeDir(ws), "missing.md")).href, "s3://bucket/other/x.pdf", "handbook.md"]) {
      await expectDetail(admin, "POST", `${K}/bases/${base.id}/ingest/s3`, { uri }, 404, "Document URI not found in store");
    }
    await page.getByLabel("Stored document address").fill(pathToFileURL(acmeFile).href);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByText("Document URI not found in store")).toBeVisible();
    // Removing a store document leaves the file where it was.
    const storeSource = (await sources(admin, base.id)).find((item) => item.kind === "s3")!;
    await admin.delete(`${K}/sources/${storeSource.id}`, 204);
    expect(existsSync(mine)).toBe(true);
    await acme.delete(`${K}/bases/${acmeBase.id}`, 204);

    // GitHub: a public repository, a private one with the workspace's token.
    await standins.fixtures({
      github: {
        [`acme-${tag}/handbook`]: { files: { "main:docs/leave.md": "# Leave\n\nEveryone gets 24 days of leave.", "main:src/app.py": "print('pay day is the 28th')", "v2:docs/leave.md": "# Leave\n\nEveryone gets 26 days of leave." } },
        [`acme-${tag}/private`]: { token: `ghp_${tag}`, files: { "main:README.md": "# Private\n\nThe office code is 4321." } },
      },
    });
    await page.getByRole("tab", { name: "GitHub file" }).click();
    await expect(page.getByLabel("Branch or tag")).toHaveValue("main");
    await page.getByLabel("Repository").fill(`acme-${tag}/handbook`);
    await page.getByLabel("File path").fill("docs/leave.md");
    await page.getByRole("button", { name: "Add file" }).click();
    await expect(page.getByRole("status")).toHaveText("Added the GitHub file");
    await expect(documentRow(page, "leave.md")).toContainText("GitHub");
    await page.getByLabel("File path").fill("docs/leave.md");
    await page.getByLabel("Branch or tag").fill("v2");
    await page.getByRole("button", { name: "Add file" }).click();
    await expect(page.getByRole("status")).toHaveText("Added the GitHub file");
    const code = await admin.post<Source>(`${K}/bases/${base.id}/ingest/github`, { repo: `acme-${tag}/handbook`, path: "src/app.py" }, 201);
    expect(code.metadata).toMatchObject({ filename: "app.py.txt", repo: `acme-${tag}/handbook`, path: "src/app.py", ref: "main", credential_id: null });
    expect((await search(admin, base.id, "how many days of leave")).map((hit) => hit.content).join(" ")).toMatch(/24 days[\s\S]*|26 days/);

    for (const [body, status, why] of [
      [{ repo: "no-slash", path: "x.md" }, 400, "repo must be owner/name"],
      [{ repo: "a/b/c", path: "x.md" }, 400, "repo must be owner/name"],
      [{ repo: `acme-${tag}/handbook`, path: "docs" }, 400, "GitHub fetch failed: check the repository, path and access"],
      [{ repo: `acme-${tag}/handbook`, path: "missing.md" }, 400, "GitHub fetch failed: check the repository, path and access"],
      [{ repo: `acme-${tag}/private`, path: "README.md" }, 400, "GitHub fetch failed: check the repository, path and access"],
      [{ repo: `acme-${tag}/handbook`, path: "docs/leave.md", credential_id: NOWHERE }, 404, "Credential not found"],
    ] as const) {
      await expectDetail(admin, "POST", `${K}/bases/${base.id}/ingest/github`, body, status, why);
    }
    const token = await admin.post<{ id: string }>("/admin/credentials", { name: `GitHub ${tag}`, provider: "github", value: `ghp_${tag}` }, 201);
    const secret = await admin.post<Source>(`${K}/bases/${base.id}/ingest/github`, { repo: `acme-${tag}/private`, path: "README.md" }, 201);
    expect(secret.metadata).toMatchObject({ filename: "README.md", credential_id: null });
    const chosen = await admin.post<Source>(`${K}/bases/${base.id}/ingest/github`, { repo: `acme-${tag}/private`, path: "README.md", credential_id: token.id }, 201);
    expect(chosen.id).toBe(secret.id);
    const githubCalls = (await standins.outbox("github")).filter((entry) => entry.path.startsWith(`/repos/acme-${tag}/private`));
    expect(githubCalls.some((entry) => entry.authorization && entry.status === 200)).toBe(true);
    expect(JSON.stringify(githubCalls)).not.toContain(`ghp_${tag}`);
    await page.getByLabel("Repository").fill("no-slash");
    await page.getByLabel("File path").fill("x.md");
    await page.getByRole("button", { name: "Add file" }).click();
    await expect(page.getByText("repo must be owner/name")).toBeVisible();
  });
});
