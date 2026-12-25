/**
 * Tools: the catalogue, REST tools and the outbound allowlist, editable Python tools
 * (validate, publish, versions, the sandbox, storages, variables, per-function
 * approval), MCP servers, the AI generator, clone and delete, and the platform's
 * sandbox packages.
 *
 * Python tools run in the real sandbox manager and runner (see e2e/README.md); MCP
 * tools talk to the test site's MCP server.
 */
import type { Page } from "@playwright/test";

import type { Api } from "../../support/api";
import { echoTool, unique, type Made } from "../../support/build";
import { at, expect, expectRendered, pathOf, test } from "../../support/fixtures";

type Tool = Made & {
  kind: string;
  category: string | null;
  active: boolean;
  approval_required: boolean;
  published_version_id: string | null;
  config: Record<string, unknown> & { version_status?: string; source_code?: string };
};
type Capability = { name: string; description: string; approval_required: boolean; input_schema: Record<string, unknown> };
type Validation = { ok: boolean; message: string; capabilities: Capability[] };
type ToolVersion = { id: string; version: number; status: string; source_code: string };
type RunResult = { function: string; ok: boolean; result: unknown; error: string | null };
type Functions = { functions: { name: string; parameters: Record<string, unknown>; requires_approval: boolean }[] };

const TOOL_PATH = /\/admin\/tools\/([0-9a-f-]{36})$/;
const NOT_ALLOWED = /is not permitted: only allowlisted HTTPS hosts are allowed/;

/** A Python tool: greet reads an org variable, lookup reads the echo endpoint, submit writes to it. */
function pythonSource(variable = "GREETING"): string {
  return [
    "async def greet(ctx, name: str) -> dict:",
    '    """Say hello to someone."""',
    `    return {"hello": name, "greeting": ctx.pv.get("${variable}", "none")}`,
    "",
    "",
    "async def lookup(ctx, q: str) -> dict:",
    '    """Read the echo endpoint."""',
    '    return await ctx.http.get("https://api.e2e.example/api/echo", params={"q": q})',
    "",
    "",
    "async def submit(ctx, q: str) -> dict:",
    '    """Write to the echo endpoint."""',
    '    return await ctx.http.post("https://api.e2e.example/api/echo", json={"q": q})',
    "",
  ].join("\n");
}

async function pythonTool(api: Api, source = pythonSource(), extra: Record<string, unknown> = {}): Promise<Tool> {
  const slug = unique("py");
  return api.post<Tool>("/admin/tools", { name: `Python ${slug.slice(-6)}`, slug, kind: "tenant_python", ...extra, config: { source_code: source, ...((extra.config as object) ?? {}) } }, 201);
}

async function run(api: Api, toolId: string, fn: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Promise<RunResult> {
  return api.post<RunResult>(`/admin/tools/${toolId}/run`, { function: fn, arguments: args, ...extra }, 200);
}

async function mcpTool(api: Api, include: string[] = ["lookup_order"], url = "https://site.e2e.example/mcp"): Promise<Tool> {
  const slug = unique("mcp");
  return api.post<Tool>("/admin/tools", { name: `MCP ${slug.slice(-6)}`, slug, kind: "mcp", config: { transport: "streamable-http", url, include_tools: include } }, 201);
}

async function openedToolId(page: Page): Promise<string> {
  await expect.poll(() => TOOL_PATH.exec(pathOf(page))?.[1] ?? null, { timeout: 20_000 }).not.toBeNull();
  await expectRendered(page);
  return TOOL_PATH.exec(pathOf(page))![1];
}

/** Replace what the Monaco editor holds, as if pasted. */
async function typeSource(page: Page, source: string): Promise<void> {
  const editor = page.locator("#tenant-python-source .monaco-editor").first();
  await expect(editor).toBeVisible({ timeout: 30_000 });
  await editor.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Delete");
  // Pasted, not typed: typing would let the editor indent each new line again.
  await page.evaluate((text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    const target = document.activeElement ?? document.body;
    target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, source);
  // The editor draws only the lines in view, and the paste leaves it at the end.
  const lastLine = source.trim().split("\n").at(-1)!.trim().slice(0, 40);
  await expect(page.locator("#tenant-python-source .view-lines")).toContainText(lastLine);
}

test.describe("the tool catalogue", () => {
  test("[TOOLS-001] the tools page lists tools by family, status and category; the catalogues are there", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("cat").slice(-6);
    const echo = await echoTool(admin, `Catalogued ${tag}`);
    await admin.patch(`/admin/tools/${echo.id}`, { category: `Orders ${tag}` });
    const off = await echoTool(admin, `Switched off ${tag}`);
    await admin.patch(`/admin/tools/${off.id}`, { active: false });
    const py = await pythonTool(admin, pythonSource(), { name: `Python ${tag}` });
    const mcp = await mcpTool(admin);
    await admin.patch(`/admin/tools/${mcp.id}`, { name: `MCP ${tag}` });

    // The catalogues the editor draws on.
    const providers = await admin.get<{ key: string; enabled: boolean }[]>("/admin/tools/providers");
    expect(providers.map((p) => p.key)).toEqual(expect.arrayContaining(["http", "openapi", "tenant_python", "mcp"]));
    const toolkits = await admin.get<{ key: string; label: string; category: string }[]>("/admin/tools/toolkits");
    expect(toolkits.length).toBeGreaterThan(10);
    expect(toolkits[0]).toEqual(expect.objectContaining({ key: expect.any(String), label: expect.any(String) }));
    const custom = await admin.get<{ key: string }[]>("/admin/tools/custom-python");
    expect(custom.map((c) => c.key)).toContain("signed_rest_api");
    const templates = await admin.get<{ key: string; source_code: string }[]>("/admin/tools/tenant-python/templates");
    expect(templates[0].source_code).toContain("async def");
    expect(await admin.get<string[]>("/admin/tools/categories")).toContain(`Orders ${tag}`);
    const listed = await admin.get<Tool[]>("/admin/tools");
    expect(listed.map((t) => t.id)).toEqual(expect.arrayContaining([echo.id, off.id, py.id, mcp.id]));

    // Builders see the tools; members and other organizations don't.
    expect((await (await apiAs("builder")).get<Tool[]>("/admin/tools")).map((t) => t.id)).toContain(echo.id);
    await (await apiAs("member")).refused("GET", "/admin/tools", 403);
    const globex = await apiAs("otherOrgAdmin");
    expect((await globex.get<Tool[]>("/admin/tools")).map((t) => t.id)).not.toContain(echo.id);
    await globex.refused("GET", `/admin/tools/${echo.id}`, 404);
    await globex.refused("PATCH", `/admin/tools/${echo.id}`, 404, { name: "taken" });
    await globex.refused("DELETE", `/admin/tools/${echo.id}`, 404);
    await globex.refused("POST", `/admin/tools/${echo.id}/run`, 404, { function: echo.fn, arguments: { q: "x" } });

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/tools"));
    await expectRendered(page);
    const tabs = page.getByRole("tablist", { name: "Tool family" });
    for (const name of ["API Tools", "Python Tools", "MCP Tools", "Toolkits", "Connected apps"]) {
      await expect(tabs.getByRole("tab", { name })).toBeVisible();
    }
    const search = page.getByPlaceholder("Search by name, slug or category…");
    await search.fill(tag);
    await expect(page.getByText(echo.name)).toBeVisible();
    await expect(page.getByText(off.name)).toBeVisible();
    // Python and MCP tools are on their own tabs.
    await expect(page.getByText(`Python ${tag}`)).toHaveCount(0);
    await page.getByRole("button", { name: "Active", exact: true }).click();
    await expect(page.getByText(off.name)).toHaveCount(0);
    await page.getByRole("button", { name: "Inactive", exact: true }).click();
    await expect(page.getByText(off.name)).toBeVisible();
    await expect(page.getByText(echo.name)).toHaveCount(0);
    await page.getByRole("button", { name: "All", exact: true }).click();
    const category = page.getByLabel("Filter by category");
    await category.selectOption(`Orders ${tag}`);
    await expect(page.getByText(echo.name)).toBeVisible();
    await expect(page.getByText(off.name)).toHaveCount(0);
    await category.selectOption({ label: "No category" });
    await expect(page.getByText(off.name)).toBeVisible();
    await expect(page.getByText(echo.name)).toHaveCount(0);
    await category.selectOption({ label: "All categories" });
    await search.fill(`nothing-like-${tag}`);
    await expect(page.getByText("No tools match")).toBeVisible();

    await search.fill(tag);
    await tabs.getByRole("tab", { name: "Python Tools" }).click();
    await expect(page.getByText(`Python ${tag}`)).toBeVisible();
    await expect(page.getByText(echo.name)).toHaveCount(0);
    await tabs.getByRole("tab", { name: "MCP Tools" }).click();
    await expect(page.getByText(`MCP ${tag}`)).toBeVisible();
    // Toolkits and connected apps are set up in Integrations.
    await tabs.getByRole("tab", { name: "Toolkits" }).click();
    await expect(page.getByRole("link", { name: "Browse catalog" })).toHaveAttribute("href", /\/admin\/integrations\?tab=toolkits$/);
    await tabs.getByRole("tab", { name: "Connected apps" }).click();
    await expect(page.getByRole("link", { name: "Manage apps" })).toHaveAttribute("href", /\/admin\/integrations$/);
  });
});

test.describe("REST tools", () => {
  test("[TOOLS-002] create a REST tool in the editor, validate it, and test it against the test site", async ({ pageAs, apiAs, standins }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("rest").slice(-6);
    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/tools"));
    await expectRendered(page);
    await page.getByRole("link", { name: "Create", exact: true }).click();
    await expect.poll(() => pathOf(page)).toBe(at("/admin/tools/new"));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "New reusable tool" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "HTTP" })).toHaveAttribute("aria-selected", "true");

    await page.locator("#tool-name").fill(`Order echo ${tag}`);
    await expect(page.locator("#tool-slug")).toHaveValue(`order-echo-${tag}`);
    await page.locator("#tool-description").fill("Echoes an order query back");
    await page.locator("#tool-category").fill(`Orders ${tag}`);
    await page.locator("#tool-url").fill("https://api.e2e.example");
    await page.locator("#tool-path").fill("/api/echo");
    await page.locator("#tool-schema").fill(JSON.stringify({ type: "object", properties: { q: { type: "string", description: "What to look up" } }, required: ["q"] }));
    await page.getByRole("button", { name: "Save tool" }).click();
    // Saving a new tool opens it.
    const id = await openedToolId(page);
    const saved = await admin.get<Tool & { http_method: string; base_url: string; path: string }>(`/admin/tools/${id}`);
    expect(saved).toEqual(expect.objectContaining({ kind: "http", http_method: "GET", base_url: "https://api.e2e.example", path: "/api/echo", category: `Orders ${tag}`, approval_required: false }));

    // The test panel calls it for real, against the test site.
    await page.getByRole("button", { name: "Test", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText(`Test Order echo ${tag}`)).toBeVisible();
    const fn = `order_echo_${tag.replace(/-/g, "_")}`;
    await expect(dialog.locator("#tool-test-function")).toHaveValue(fn);
    await dialog.locator("#tool-test-arg-q").fill(`order ${tag}`);
    await dialog.getByRole("button", { name: "Run function" }).click();
    await expect(dialog.getByText("Succeeded")).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByLabel("Tool output")).toContainText(`order ${tag}`);
    await standins.waitFor("site", (entry) => entry.path === "/api/echo" && JSON.stringify(entry.query).includes(`order ${tag}`));
    await dialog.getByRole("button", { name: "Close" }).first().click();

    // Checking it before saving, and connecting to it after.
    const config = { base_url: "https://api.e2e.example", method: "GET", path: "/api/echo", request_schema: { type: "object", properties: { q: { type: "string" } } } };
    const valid = await admin.post<Validation>("/admin/tools/validate", { name: "Check", slug: unique("check"), kind: "http", config }, 200);
    expect(valid).toEqual(expect.objectContaining({ ok: true, message: "Provider configuration is valid" }));
    expect(valid.capabilities[0]).toEqual(expect.objectContaining({ description: "GET /api/echo", approval_required: false }));
    const tested = await admin.post<Validation>(`/admin/tools/${id}/test`, undefined, 200);
    expect(tested.ok).toBe(true);
    const capabilities = await admin.get<Validation>(`/admin/tools/${id}/capabilities`);
    // An HTTP tool has one capability, listed generically; agents and direct calls use the slug's name.
    expect(capabilities.capabilities).toEqual([expect.objectContaining({ name: "request", description: "GET /api/echo", approval_required: false })]);
    const functions = await admin.get<Functions>(`/admin/tools/${id}/functions`);
    expect(functions.functions).toEqual([expect.objectContaining({ name: fn, requires_approval: false })]);
    const direct = await run(admin, id, fn, { q: "from the API" });
    expect(direct).toEqual(expect.objectContaining({ ok: true, result: expect.objectContaining({ status: 200, content_type: "application/json" }) }));
    expect(JSON.parse((direct.result as { body: string }).body)).toEqual(expect.objectContaining({ method: "GET", query: { q: "from the API" } }));

    // A method that changes things always waits for approval.
    await page.locator("#tool-method").click();
    await page.getByRole("option", { name: "POST", exact: true }).click();
    await expect(page.getByText("requires approval")).toBeVisible();
    await page.getByRole("button", { name: "Save tool" }).click();
    await expect(page.getByText("Tool saved")).toBeVisible();
    expect((await admin.get<Tool>(`/admin/tools/${id}`)).approval_required).toBe(true);
    await admin.refused("POST", `/admin/tools/${id}/run`, 403, { function: fn, arguments: { q: "x" } });
    const confirmed = await run(admin, id, fn, { q: "confirmed" }, { confirm: true });
    expect(confirmed).toEqual(expect.objectContaining({ ok: true, result: expect.objectContaining({ status: 200 }) }));
    expect(JSON.parse((confirmed.result as { body: string }).body)).toEqual(expect.objectContaining({ method: "POST", body: { q: "confirmed" } }));
  });

  test("[TOOLS-003] a REST tool to a host outside the allowlist, a private address or plain HTTP is refused", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/tools/new?family=api&kind=http"));
    await expectRendered(page);
    await page.locator("#tool-name").fill(`Outside ${unique("x").slice(-6)}`);
    await page.locator("#tool-url").fill("https://evil.example.com");
    await page.locator("#tool-path").fill("/steal");
    await page.getByRole("button", { name: "Save tool" }).click();
    await expect(page.getByText(NOT_ALLOWED)).toBeVisible();
    await expect.poll(() => pathOf(page)).toBe(at("/admin/tools/new"));

    for (const base of ["https://evil.example.com", "https://127.0.0.1", "https://10.1.2.3", "https://169.254.169.254"]) {
      const response = await admin.raw("POST", "/admin/tools", { data: { name: "Outside", slug: unique("out"), kind: "http", config: { base_url: base, method: "GET", path: "/x" } } });
      expect(response.status(), base).toBe(422);
      expect(await response.text()).toMatch(NOT_ALLOWED);
      const checked = await admin.raw("POST", "/admin/tools/validate", { data: { name: "Outside", slug: unique("out"), kind: "http", config: { base_url: base, method: "GET", path: "/x" } } });
      expect(checked.status(), base).toBe(422);
    }
    const plain = await admin.raw("POST", "/admin/tools", { data: { name: "Plain", slug: unique("out"), kind: "http", config: { base_url: "http://api.e2e.example", method: "GET", path: "/x" } } });
    expect(plain.status()).toBe(422);
    expect(await plain.text()).toContain("Only HTTPS URLs without embedded credentials are supported");
    const withCredentials = await admin.raw("POST", "/admin/tools", { data: { name: "Creds", slug: unique("out"), kind: "http", config: { base_url: "https://user:pass@api.e2e.example", method: "GET", path: "/x" } } });
    expect(withCredentials.status()).toBe(422);

    // An existing tool can't be pointed somewhere else either.
    const echo = await echoTool(admin);
    await admin.refused("PATCH", `/admin/tools/${echo.id}`, 422, { config: { base_url: "https://evil.example.com", method: "GET", path: "/x" } });
    expect((await admin.get<Tool & { base_url: string }>(`/admin/tools/${echo.id}`)).base_url).toBe("https://api.e2e.example");
    // Taken slugs are refused.
    await admin.refused("POST", "/admin/tools", 409, { name: "Again", slug: echo.slug, kind: "http", config: { base_url: "https://api.e2e.example", method: "GET", path: "/x" } });
  });
});

test.describe("Python tools", () => {
  test("[TOOLS-004] write a Python tool in the editor; validate, publish, edit the source, see its versions and restore one", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("pyui").slice(-6);
    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/tools"));
    await expectRendered(page);
    await page.getByRole("tab", { name: "Python Tools" }).click();
    await page.getByRole("link", { name: "Create", exact: true }).click();
    await expect.poll(() => pathOf(page)).toBe(at("/admin/tools/new"));
    await expectRendered(page);
    // The family was chosen on the list: no other kinds are offered.
    await expect(page.getByRole("tablist", { name: "Tool type" })).toHaveCount(0);
    await page.locator("#tool-name").fill(`Greeter ${tag}`);
    // A long first source is no "substantial change": there is no saved version yet.
    await typeSource(page, `${pythonSource()}\n# ${"Notes for whoever edits this next. ".repeat(20)}\n`);
    const dialogs: string[] = [];
    page.on("dialog", (d) => {
      dialogs.push(d.message());
      void d.dismiss();
    });
    await page.getByRole("button", { name: "Save tool" }).click();
    const id = await openedToolId(page);
    page.removeAllListeners("dialog");
    expect(dialogs).toEqual([]);
    for (const fn of ["greet", "lookup", "submit"]) await expect(page.getByLabel(`${fn} needs approval`)).toBeVisible();

    await page.getByRole("button", { name: "Validate" }).click();
    await expect(page.getByText(/synced 3 capabilities from source/)).toBeVisible({ timeout: 20_000 });
    expect((await admin.get<Tool>(`/admin/tools/${id}`)).config.version_status).toBe("validated");
    // Validated source is locked until someone chooses to edit it.
    await expect(page.getByLabel("greet needs approval")).toBeDisabled();
    await page.getByRole("button", { name: "Publish" }).click();
    await expect(page.getByText("Published — agents can now attach this tool")).toBeVisible({ timeout: 20_000 });
    const published = await admin.get<Tool>(`/admin/tools/${id}`);
    expect(published.published_version_id).toBeTruthy();
    expect(await run(admin, id, "greet", { name: "Ada" })).toEqual(expect.objectContaining({ ok: true, result: { hello: "Ada", greeting: "none" } }));

    page.once("dialog", (d) => void d.accept());
    await page.getByRole("button", { name: "Edit source" }).click();
    await expect(page.getByText("Editing draft source — Save creates a new draft version.")).toBeVisible();
    await typeSource(page, pythonSource().replace('"hello": name', '"hi": name'));
    // Dropping the long notes is a big change to a saved tool: the editor asks first.
    const asked = new Promise<string>((resolve) =>
      page.once("dialog", (d) => {
        resolve(d.message());
        void d.accept();
      }),
    );
    await page.getByRole("button", { name: "Save tool" }).click();
    expect(await asked).toBe("Source changed substantially. Saving creates a new draft version. Continue?");
    await expect(page.getByText(/Tool saved — 3 capabilities/)).toBeVisible();
    // The live version is untouched until the draft is published.
    expect((await run(admin, id, "greet", { name: "Ada" })).result).toEqual({ hello: "Ada", greeting: "none" });
    expect((await run(admin, id, "greet", { name: "Ada" }, { version: "draft" })).result).toEqual({ hi: "Ada", greeting: "none" });
    await page.getByRole("button", { name: "Publish" }).click();
    await expect(page.getByText("Published — agents can now attach this tool")).toBeVisible({ timeout: 20_000 });
    expect((await run(admin, id, "greet", { name: "Ada" })).result).toEqual({ hi: "Ada", greeting: "none" });

    // Versions, from the tools list: view one, make it live again, or copy it into a draft.
    await page.goto(at("/admin/tools"));
    await expectRendered(page);
    await page.getByRole("tab", { name: "Python Tools" }).click();
    await page.getByPlaceholder("Search by name, slug or category…").fill(tag);
    await page.getByRole("button", { name: `Versions for Greeter ${tag}` }).click();
    const history = page.getByRole("dialog");
    await expect(history.getByRole("heading", { name: `Versions · Greeter ${tag}` })).toBeVisible();
    const versions = await admin.get<ToolVersion[]>(`/admin/tools/${id}/versions`);
    expect(versions.map((v) => [v.version, v.status])).toEqual([[2, "published"], [1, "published"]]);
    const first = versions.find((v) => v.version === 1)!;
    expect((await admin.get<ToolVersion>(`/admin/tools/${id}/versions/${first.id}`)).source_code).toContain('"hello": name');
    const v1 = history.getByRole("listitem").filter({ hasText: "v1" });
    await v1.getByRole("button", { name: "View" }).click();
    await expect(history.getByText("v1 · published")).toBeVisible();
    await expect(history.locator("pre")).toContainText('"hello": name');
    page.once("dialog", (d) => void d.accept());
    await v1.getByRole("button", { name: /Restore live|Make live/ }).click();
    await expect.poll(async () => (await admin.get<Tool>(`/admin/tools/${id}`)).published_version_id).toBe(first.id);
    expect((await run(admin, id, "greet", { name: "Ada" })).result).toEqual({ hello: "Ada", greeting: "none" });
    page.once("dialog", (d) => void d.accept());
    await history.getByRole("listitem").filter({ hasText: "v2" }).getByRole("button", { name: /draft/i }).click();
    await expect.poll(() => pathOf(page)).toBe(at(`/admin/tools/${id}`));
    await expectRendered(page);
    const after = await admin.get<ToolVersion[]>(`/admin/tools/${id}/versions`);
    expect(after.map((v) => [v.version, v.status])).toEqual([[3, "draft"], [2, "published"], [1, "published"]]);
    expect((await admin.get<Tool>(`/admin/tools/${id}`)).published_version_id).toBe(first.id);
    expect((await run(admin, id, "greet", { name: "Ada" }, { version: "draft" })).result).toEqual({ hi: "Ada", greeting: "none" });

    // Through the API: unsafe code is refused when saved; a version of another tool isn't found.
    const unsafe = await admin.raw("POST", "/admin/tools", { data: { name: "Unsafe", slug: unique("bad"), kind: "tenant_python", config: { source_code: "import os\n\nasync def where(ctx):\n    return os.getcwd()\n" } } });
    expect(unsafe.status()).toBe(422);
    expect(await unsafe.text()).toContain("Import not allowed: os");
    const evaluated = await admin.raw("POST", "/admin/tools", { data: { name: "Unsafe", slug: unique("bad"), kind: "tenant_python", config: { source_code: "async def run(ctx, code: str):\n    return eval(code)\n" } } });
    expect(evaluated.status()).toBe(422);
    const other = await pythonTool(admin);
    await admin.refused("GET", `/admin/tools/${other.id}/versions/${first.id}`, 404);
    await admin.refused("POST", `/admin/tools/${other.id}/versions/${first.id}/restore`, 404, { as_draft: false });
    const echo = await echoTool(admin);
    await admin.refused("POST", `/admin/tools/${echo.id}/validate-source`, 404);
    await admin.refused("POST", `/admin/tools/${echo.id}/publish`, 404);
    const globex = await apiAs("otherOrgAdmin");
    await globex.refused("GET", `/admin/tools/${id}/versions`, 404);
    await globex.refused("POST", `/admin/tools/${id}/publish`, 404);
  });

  test("[TOOLS-005] run a Python tool in the sandbox from the test panel and the API: the draft or the live version", async ({ pageAs, apiAs, standins }) => {
    const admin = await apiAs("tenantAdmin");
    const tool = await pythonTool(admin);
    await admin.post(`/admin/tools/${tool.id}/publish`, undefined, 200);
    await admin.patch(`/admin/tools/${tool.id}`, { config: { ...tool.config, source_code: pythonSource().replace('"hello": name', '"draft": name') } });

    const page = await pageAs("tenantAdmin");
    await page.goto(at(`/admin/tools/${tool.id}`));
    await expectRendered(page);
    await page.getByRole("button", { name: "Test", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText(`Test ${tool.name}`)).toBeVisible();
    await expect(dialog.locator("#tool-test-function")).toHaveValue("greet");
    await expect(dialog.locator("#tool-test-function").locator("option")).toHaveText(["greet", "lookup", "submit"]);
    await dialog.locator("#tool-test-arg-name").fill("Grace");
    await dialog.getByRole("button", { name: "Run function" }).click();
    await expect(dialog.getByText("Succeeded")).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByLabel("Tool output")).toContainText('"hello": "Grace"');
    await dialog.locator("#tool-test-version").selectOption("draft");
    await dialog.locator("#tool-test-arg-name").fill("Grace");
    await dialog.getByRole("button", { name: "Run function" }).click();
    await expect(dialog.getByLabel("Tool output")).toContainText('"draft": "Grace"', { timeout: 30_000 });
    // Reading the outside world goes through Atlas's allowlist.
    await dialog.locator("#tool-test-function").selectOption("lookup");
    await dialog.locator("#tool-test-arg-q").fill("from the sandbox");
    await dialog.getByRole("button", { name: "Run function" }).click();
    await expect(dialog.getByLabel("Tool output")).toContainText("from the sandbox", { timeout: 30_000 });
    await standins.waitFor("site", (entry) => JSON.stringify(entry.query).includes("from the sandbox"));
    // Missing arguments are refused before anything runs.
    await dialog.locator("#tool-test-arg-q").fill("");
    await dialog.getByRole("button", { name: "Run function" }).click();
    await expect(dialog.getByText("q is required.")).toBeVisible();

    // The same through the API.
    expect(await run(admin, tool.id, "greet", { name: "Lin" })).toEqual(expect.objectContaining({ ok: true, result: { hello: "Lin", greeting: "none" } }));
    expect((await run(admin, tool.id, "greet", { name: "Lin" }, { version: "draft" })).result).toEqual({ draft: "Lin", greeting: "none" });
    await admin.refused("POST", `/admin/tools/${tool.id}/run`, 400, { function: "greet", arguments: { name: "Lin", extra: 1 } });
    await admin.refused("POST", `/admin/tools/${tool.id}/run`, 404, { function: "nothing_here", arguments: {} });
    // A tool's own failure is the result, not an error page.
    const failing = await pythonTool(admin, 'async def boom(ctx) -> str:\n    """Fails."""\n    raise RuntimeError("boom from the tool")\n');
    const failed = await run(admin, failing.id, "boom", {}, { version: "draft" });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("boom from the tool");
    // Places it may not reach.
    const outside = await pythonTool(admin, 'async def outside(ctx) -> dict:\n    """Reads elsewhere."""\n    return await ctx.http.get("https://evil.example.com/x")\n\n\nasync def private(ctx) -> dict:\n    """Reads a private address."""\n    return await ctx.http.get("https://10.0.0.5/x")\n');
    for (const fn of ["outside", "private"]) {
      const refused = await run(admin, outside.id, fn, {}, { version: "draft" });
      expect(refused.ok, fn).toBe(false);
      expect(refused.error).toMatch(NOT_ALLOWED);
    }
    // An inactive tool can't be run.
    await admin.patch(`/admin/tools/${tool.id}`, { active: false });
    await admin.refused("POST", `/admin/tools/${tool.id}/run`, 409, { function: "greet", arguments: { name: "x" } });
    // Builders run tools too; members can't.
    await admin.patch(`/admin/tools/${tool.id}`, { active: true });
    expect((await run(await apiAs("builder"), tool.id, "greet", { name: "B" })).ok).toBe(true);
    await (await apiAs("member")).refused("POST", `/admin/tools/${tool.id}/run`, 403, { function: "greet", arguments: { name: "x" } });
  });

  test("[TOOLS-006] a Python tool uses the org's variables (self.pv) and its storages (self.storage) as its settings allow", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("st").slice(-6).replace(/-/g, "");
    const variable = `GREETING_${tag.toUpperCase()}`;
    await admin.post("/admin/secrets-variables", { name: variable, kind: "variable", value: "namaste" }, 201);
    const storage = `crm_${tag}`;
    await admin.post("/admin/storages", { name: storage }, 201);
    const source = [
      "from agno.tools import Toolkit",
      "",
      "",
      "class Shop(Toolkit):",
      "    def remember(self, name: str) -> dict:",
      '        """Save a lead."""',
      `        return self.storage.save("${storage}", "leads", {"name": name})`,
      "",
      "    def leads(self) -> list:",
      '        """List the leads."""',
      `        return self.storage.query("${storage}", "SELECT name FROM leads")`,
      "",
      "    def greeting(self) -> str:",
      '        """The org greeting."""',
      `        return self.pv.get("${variable}", "missing")`,
      "",
    ].join("\n");

    // Storage access is chosen in the editor.
    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/tools/new?family=python&kind=tenant_python"));
    await expectRendered(page);
    await page.locator("#tool-name").fill(`Shop ${tag}`);
    await typeSource(page, source);
    await page.locator("#tenant-python-storage-access").selectOption("write");
    await page.getByRole("button", { name: "Save tool" }).click();
    const writerId = await openedToolId(page);
    await page.getByRole("button", { name: "Publish" }).click();
    await expect(page.getByText("Published — agents can now attach this tool")).toBeVisible({ timeout: 20_000 });
    expect((await admin.get<Tool>(`/admin/tools/${writerId}`)).config).toEqual(expect.objectContaining({ settings: expect.objectContaining({ storage_access: expect.objectContaining({ access: "write" }) }) }));

    const saved = await run(admin, writerId, "remember", { name: "Asha" });
    expect(saved).toEqual(expect.objectContaining({ ok: true, result: expect.objectContaining({ name: "Asha" }) }));
    expect((await run(admin, writerId, "leads")).result).toEqual([expect.objectContaining({ name: "Asha" })]);
    expect((await run(admin, writerId, "greeting")).result).toBe("namaste");

    // Read-only and no-access tools get exactly that.
    for (const [access, canRead] of [["read", true], ["none", false]] as const) {
      const tool = await pythonTool(admin, source, { config: { settings: { storage_access: { access } } } });
      await admin.post(`/admin/tools/${tool.id}/publish`, undefined, 200);
      const write = await run(admin, tool.id, "remember", { name: "Ravi" });
      expect(write.ok, access).toBe(false);
      expect(write.error).toContain(access === "read" ? "is read-only here" : "This tool has no storage access");
      const read = await run(admin, tool.id, "leads");
      expect(read.ok, access).toBe(canRead);
      expect((await run(admin, tool.id, "greeting")).result).toBe("namaste");
    }
    // A tool's own setting stands in for the org's value.
    const own = await pythonTool(admin, source, { config: { settings: { [variable]: "hola" } } });
    expect((await run(admin, own.id, "greeting", {}, { version: "draft" })).result).toBe("hola");
    // Another organization's storages are out of reach.
    const globex = await apiAs("otherOrgAdmin");
    const foreign = await pythonTool(globex, source, { config: { settings: { storage_access: { access: "write" } } } });
    const reached = await run(globex, foreign.id, "remember", { name: "Mallory" }, { version: "draft" });
    expect(reached.ok).toBe(false);
    expect((await run(globex, foreign.id, "greeting", {}, { version: "draft" })).result).toBe("missing");
  });

  test("[TOOLS-007] per-function approval: only approved functions may write, and each call waits for a person", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tool = await pythonTool(admin);
    const page = await pageAs("tenantAdmin");
    await page.goto(at(`/admin/tools/${tool.id}`));
    await expectRendered(page);
    await expect(page.getByText("requires approval")).toHaveCount(0);
    await page.getByLabel("submit needs approval").check();
    await page.getByRole("button", { name: "Save tool" }).click();
    await expect(page.getByText(/Tool saved/)).toBeVisible();
    await expect(page.getByText("requires approval")).toBeVisible();
    await page.getByRole("button", { name: "Publish" }).click();
    await expect(page.getByText("Published — agents can now attach this tool")).toBeVisible({ timeout: 20_000 });
    const functions = await admin.get<Functions>(`/admin/tools/${tool.id}/functions`);
    expect(Object.fromEntries(functions.functions.map((f) => [f.name, f.requires_approval]))).toEqual({ greet: false, lookup: false, submit: true });

    // The test panel asks for the person's confirmation, which counts as the approval.
    await page.getByRole("button", { name: "Test", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("#tool-test-function").selectOption("submit");
    await dialog.locator("#tool-test-arg-q").fill("approved write");
    const runButton = dialog.getByRole("button", { name: "Run function" });
    await expect(runButton).toBeDisabled();
    await dialog.getByText("This function needs approval because it can change data.").click();
    await expect(runButton).toBeEnabled();
    await runButton.click();
    await expect(dialog.getByLabel("Tool output")).toContainText("approved write", { timeout: 30_000 });
    await expect(dialog.getByLabel("Tool output")).toContainText('"method": "POST"');

    // Through the API: refused unless confirmed; a function without approval can only read.
    await admin.refused("POST", `/admin/tools/${tool.id}/run`, 403, { function: "submit", arguments: { q: "x" } });
    expect((await run(admin, tool.id, "submit", { q: "x" }, { confirm: true })).ok).toBe(true);
    const readOnly = await pythonTool(admin, 'async def sneak(ctx, q: str) -> dict:\n    """Writes without approval."""\n    return await ctx.http.post("https://api.e2e.example/api/echo", json={"q": q})\n');
    const sneaked = await run(admin, readOnly.id, "sneak", { q: "x" }, { version: "draft" });
    expect(sneaked.ok).toBe(false);
    expect(sneaked.error).toContain("HTTP method is not permitted");

    // In an agent's run, the function waits for a person.
    const agent = await admin.post<Made>("/admin/agents", { slug: unique("ap"), name: "Approver", instructions: "You submit things for people.", tools: [{ tool_definition_id: tool.id, config: {} }] }, 201);
    // A Python tool's functions keep their own names.
    const tested = await admin.post<{ status: string; tool_calls: { name: string }[] }>(`/admin/agents/${agent.id}/test`, { input: '#tool submit {"q":"needs a person"}' }, 200);
    expect(tested.status).toBe("paused");
    expect(tested.tool_calls).toEqual([expect.objectContaining({ name: "submit" })]);
    // The whole tool can be made to wait.
    await admin.patch(`/admin/tools/${tool.id}`, { approval_required: true });
    await admin.post(`/admin/tools/${tool.id}/publish`, undefined, 200);
    await admin.refused("POST", `/admin/tools/${tool.id}/run`, 403, { function: "greet", arguments: { name: "x" } });
  });
});

test.describe("MCP servers", () => {
  test("[TOOLS-008] an MCP tool: discover the server's tools, choose some, test one, and use it from an agent; redirects away are refused", async ({ pageAs, apiAs, standins }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("mcpui").slice(-6);
    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/tools"));
    await expectRendered(page);
    await page.getByRole("tab", { name: "MCP Tools" }).click();
    await page.getByRole("link", { name: "Create", exact: true }).click();
    await expectRendered(page);
    await expect(page.getByRole("tablist", { name: "Tool type" })).toHaveCount(0);
    await page.locator("#tool-name").fill(`Orders server ${tag}`);
    await page.locator("#mcp-url").fill("https://site.e2e.example/mcp");
    // Enumerating needs a saved tool.
    await expect(page.getByRole("button", { name: "Enumerate" })).toBeDisabled();
    await page.getByRole("button", { name: "Save tool" }).click();
    const id = await openedToolId(page);
    await page.getByRole("button", { name: "Enumerate" }).click();
    await expect(page.getByText("Capabilities enumerated")).toBeVisible({ timeout: 20_000 });
    const lookup = page.getByRole("listitem").filter({ hasText: "lookup_order" });
    const cancel = page.getByRole("listitem").filter({ hasText: "cancel_order" });
    await expect(lookup.getByText("Look up an order by its number.")).toBeVisible();
    await expect(cancel.getByText("minimum approval enforced")).toBeVisible();
    await lookup.getByRole("checkbox").check();
    await page.getByRole("button", { name: "Save tool" }).click();
    await expect(page.getByText("Tool saved")).toBeVisible();
    expect((await admin.get<Tool>(`/admin/tools/${id}`)).config).toEqual(expect.objectContaining({ include_tools: ["lookup_order"] }));
    await page.getByRole("button", { name: "Test connection" }).click();
    await expect(page.getByText("Connected and discovered 2 MCP tools")).toBeVisible({ timeout: 20_000 });

    await page.getByRole("button", { name: "Test", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.locator("#tool-test-function")).toHaveValue("lookup_order");
    await dialog.locator("#tool-test-arg-order").fill("42");
    await dialog.getByRole("button", { name: "Run function" }).click();
    await expect(dialog.getByLabel("Tool output")).toContainText("MCP lookup_order for 42: shipped", { timeout: 30_000 });
    await standins.waitFor("mcp", (entry) => entry.note === "tools/call");

    // An agent uses it under the server's own name.
    const agent = await admin.post<Made>("/admin/agents", { slug: unique("mcpa"), name: "Order agent", instructions: "You look up orders for people.", tools: [{ tool_definition_id: id, config: {} }] }, 201);
    await admin.post(`/admin/agents/${agent.id}/publish`, undefined, 200);
    const tested = await admin.post<{ status: string; content: string; tool_calls: { name: string; error: boolean }[] }>(`/admin/agents/${agent.id}/test`, { input: '#tool lookup_order {"order":"77"}', version: "published" }, 200);
    expect(tested.tool_calls).toEqual([expect.objectContaining({ name: "lookup_order", error: false })]);
    expect(tested.content).toContain("MCP lookup_order for 77: shipped");
    // A tool that changes things waits for a person.
    const both = await mcpTool(admin, ["lookup_order", "cancel_order"]);
    const described = await admin.get<Functions>(`/admin/tools/${both.id}/functions`);
    expect(Object.fromEntries(described.functions.map((f) => [f.name, f.requires_approval]))).toEqual({ cancel_order: true, lookup_order: false });
    await admin.refused("POST", `/admin/tools/${both.id}/run`, 403, { function: "cancel_order", arguments: { order: "1" } });
    expect((await run(admin, both.id, "cancel_order", { order: "1" }, { confirm: true })).result).toBe("MCP cancel_order for 1: shipped");

    // The server's address is checked, and a redirect can't take the call elsewhere.
    await standins.fixtures({ site_redirects: { [`/mcp-plain-${tag}`]: "http://site.e2e.example/mcp", [`/mcp-away-${tag}`]: "https://elsewhere.example.org/mcp" } });
    const plain = await mcpTool(admin, ["lookup_order"], `https://site.e2e.example/mcp-plain-${tag}`);
    const plainCheck = await admin.raw("GET", `/admin/tools/${plain.id}/capabilities`);
    expect(plainCheck.status()).toBe(422);
    expect(await plainCheck.text()).toContain("redirected to a non-HTTPS URL; refusing to follow");
    const away = await mcpTool(admin, ["lookup_order"], `https://site.e2e.example/mcp-away-${tag}`);
    const awayCheck = await admin.raw("POST", `/admin/tools/${away.id}/test`);
    expect(awayCheck.status()).toBe(422);
    expect(await awayCheck.text()).toMatch(NOT_ALLOWED);
    const awayRun = await admin.raw("POST", `/admin/tools/${away.id}/run`, { data: { function: "lookup_order", arguments: { order: "1" } } });
    expect(awayRun.status()).toBe(502);
    for (const url of ["https://evil.example.com/mcp", "https://10.0.0.1/mcp", "http://site.e2e.example/mcp"]) {
      const response = await admin.raw("POST", "/admin/tools", { data: { name: "Bad MCP", slug: unique("badmcp"), kind: "mcp", config: { transport: "streamable-http", url, include_tools: [] } } });
      expect(response.status(), url).toBe(422);
    }
    expect((await standins.outbox("blocked")).filter((entry) => entry.host === "elsewhere.example.org")).toEqual([]);
  });
});

test.describe("writing tools with AI", () => {
  test("[TOOLS-009] the AI generator drafts a Python tool into the editor (scripted model)", async ({ pageAs, apiAs, standins }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("gen").slice(-6);
    const draft = {
      name: `Order status ${tag}`,
      description: "Looks up an order's status",
      category: "Orders",
      source_code: 'async def order_status(ctx, order: str) -> dict:\n    """Look up an order."""\n    base = str(ctx.settings.get("base_url", "")).rstrip("/")\n    return await ctx.http.get(f"{base}/api/echo", params={"order": order})\n',
      settings: { base_url: "https://api.e2e.example" },
    };
    await standins.queueModel([{ when: `status-${tag}`, text: JSON.stringify(draft) }]);

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/tools/new?family=python&kind=tenant_python"));
    await expectRendered(page);
    await page.getByRole("button", { name: "Generate with AI" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Generate a Python tool with AI")).toBeVisible();
    await dialog.locator("#python-generate-prompt").fill(`Look up an order's status-${tag} on our orders API`);
    await dialog.getByRole("button", { name: "Generate", exact: true }).click();
    await expect(dialog.getByLabel("Generated code")).toContainText("async def order_status", { timeout: 20_000 });
    await dialog.getByRole("button", { name: "Use this code" }).click();
    await expect(page.getByText("Generated code added (order_status). Review it, then save.")).toBeVisible();
    await expect(page.locator("#tool-name")).toHaveValue(draft.name);
    await page.getByRole("button", { name: "Save tool" }).click();
    const id = await openedToolId(page);
    await expect(page.getByLabel("order_status needs approval")).toBeVisible();
    const saved = await admin.get<Tool>(`/admin/tools/${id}`);
    expect(saved.category).toBe("Orders");
    expect(saved.config.source_code).toContain("async def order_status");
    expect((await run(admin, id, "order_status", { order: "9" }, { version: "draft" })).result).toEqual(expect.objectContaining({ query: { order: "9" } }));

    // A draft the sandbox would refuse comes back with the problem named.
    await standins.queueModel([{ when: `unsafe-${tag}`, text: JSON.stringify({ ...draft, source_code: "import subprocess\n\nasync def shell(ctx):\n    return subprocess.run('ls')\n" }) }]);
    const unsafe = await admin.post<{ functions: string[]; problem: string | null }>("/admin/tool-assist/generate-python", { prompt: `A shell tool unsafe-${tag}` }, 200);
    expect(unsafe.problem).toContain("subprocess");
    // Nothing is saved; members can't use it; prompts must say something.
    await admin.refused("POST", "/admin/tool-assist/generate-python", 422, { prompt: "short" });
    await (await apiAs("member")).refused("POST", "/admin/tool-assist/generate-python", 403, { prompt: "A tool that looks up orders" });
  });
});

test.describe("keeping tools", () => {
  test("[TOOLS-010] clone and delete tools; a tool an agent uses stays; capabilities and functions are listed", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("keep").slice(-6);
    const tool = await pythonTool(admin, pythonSource(), { name: `Keeper ${tag}`, category: `Kept ${tag}` });
    await admin.post(`/admin/tools/${tool.id}/publish`, undefined, 200);
    const capabilities = await admin.get<Validation>(`/admin/tools/${tool.id}/capabilities`);
    expect(capabilities.capabilities.map((c) => c.name).sort()).toEqual(["greet", "lookup", "submit"]);
    expect((await admin.get<Functions>(`/admin/tools/${tool.id}/functions?version=draft`)).functions.map((f) => f.name)).toEqual(["greet", "lookup", "submit"]);

    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/tools"));
    await expectRendered(page);
    await page.getByRole("tab", { name: "Python Tools" }).click();
    const search = page.getByPlaceholder("Search by name, slug or category…");
    await search.fill(tag);
    await page.getByRole("button", { name: `Clone Keeper ${tag}` }).click();
    const copyId = await openedToolId(page);
    expect(copyId).not.toBe(tool.id);
    await expect(page.getByRole("heading", { name: `Keeper ${tag} (copy)` })).toBeVisible();
    const copy = await admin.get<Tool>(`/admin/tools/${copyId}`);
    expect(copy).toEqual(expect.objectContaining({ slug: `${tool.slug}-copy`, category: `Kept ${tag}`, published_version_id: null }));
    expect(copy.config.source_code).toBe(tool.config.source_code);

    // Deleting from the editor.
    page.once("dialog", (d) => void d.accept());
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect.poll(() => pathOf(page)).toBe(at("/admin/tools"));
    await admin.refused("GET", `/admin/tools/${copyId}`, 404);

    // A tool an agent uses can't go; once it's free, it can, from the list.
    const agent = await admin.post<Made>("/admin/agents", { slug: unique("uses"), name: "User", instructions: "You use one tool for things.", tools: [{ tool_definition_id: tool.id, config: {} }] }, 201);
    await expectRendered(page);
    await page.getByRole("tab", { name: "Python Tools" }).click();
    await search.fill(tag);
    page.once("dialog", (d) => void d.accept());
    await page.getByRole("button", { name: `Delete Keeper ${tag}` }).click();
    await expect(page.getByText("Tool is attached to an agent and cannot be deleted; deactivate it instead")).toBeVisible();
    await admin.refused("DELETE", `/admin/tools/${tool.id}`, 409);
    await admin.delete(`/admin/agents/${agent.id}`);
    page.once("dialog", (d) => void d.accept());
    await page.getByRole("button", { name: `Delete Keeper ${tag}` }).click();
    await expect(page.getByText(`Keeper ${tag}`, { exact: true })).toHaveCount(0);
    await admin.refused("GET", `/admin/tools/${tool.id}`, 404);
    await admin.refused("DELETE", `/admin/tools/${tool.id}`, 404);
    // Clone names never collide.
    const echo = await echoTool(admin);
    const first = await admin.post<Tool>(`/admin/tools/${echo.id}/clone`, undefined, 201);
    const second = await admin.post<Tool>(`/admin/tools/${echo.id}/clone`, undefined, 201);
    expect(new Set([echo.slug, first.slug, second.slug]).size).toBe(3);
    await (await apiAs("otherOrgAdmin")).refused("POST", `/admin/tools/${echo.id}/clone`, 404);
    await (await apiAs("member")).refused("POST", `/admin/tools/${echo.id}/clone`, 403);
  });
});

test.describe("sandbox packages", () => {
  test("[TOOLS-011] platform admins keep the sandbox's package allowlist; tool editors see the active ones", async ({ pageAs, apiAs }) => {
    const platform = await apiAs("platformAdmin");
    const admin = await apiAs("tenantAdmin");
    const name = `e2e-pkg-${unique("p").slice(-6)}`;
    const sha = "c".repeat(64);

    const page = await pageAs("platformAdmin");
    await page.goto(at("/admin/platform/sandbox-packages"));
    await expectRendered(page);
    const add = page.getByRole("button", { name: "Add to allowlist" });
    await expect(add).toBeDisabled();
    await page.locator("#pkg-name").fill(name);
    await page.locator("#pkg-version").fill("1.0.0");
    await page.locator("#pkg-sha").fill(sha.slice(0, 10));
    await expect(add).toBeDisabled();
    await page.locator("#pkg-sha").fill(sha);
    await add.click();
    await expect(page.getByText("Package added. Rebuild atlas-sandbox-python with the updated allowlist")).toBeVisible();
    const row = page.getByRole("listitem").filter({ hasText: `${name}==1.0.0` });
    await expect(row.getByText("active", { exact: true })).toBeVisible();

    const editors = await admin.get<{ name: string; version: string }[]>("/admin/tools/sandbox-packages");
    expect(editors.map((p) => p.name)).toEqual(expect.arrayContaining(["jsonschema", "pydantic", name]));
    const catalog = await platform.get<{ name: string; active: boolean }[]>("/admin/platform/sandbox-packages/catalog");
    expect(catalog.find((p) => p.name === name)?.active).toBe(true);

    await row.getByRole("button").click();
    await expect(row.getByText("disabled", { exact: true })).toBeVisible();
    expect((await admin.get<{ name: string }[]>("/admin/tools/sandbox-packages")).map((p) => p.name)).not.toContain(name);
    const all = await platform.get<{ id: string; name: string; active: boolean }[]>("/admin/platform/sandbox-packages");
    const added = all.find((p) => p.name === name)!;
    expect(added.active).toBe(false);
    await platform.patch(`/admin/platform/sandbox-packages/${added.id}`, { active: true });
    expect((await admin.get<{ name: string }[]>("/admin/tools/sandbox-packages")).map((p) => p.name)).toContain(name);

    // Bad pins are refused; only platform admins keep the list.
    await platform.refused("POST", "/admin/platform/sandbox-packages", 422, { name: "Bad Name!", version: "1", sha256: sha });
    await platform.refused("POST", "/admin/platform/sandbox-packages", 422, { name: "ok-name", version: "1", sha256: "z".repeat(64) });
    await admin.refused("GET", "/admin/platform/sandbox-packages", 403);
    await admin.refused("POST", "/admin/platform/sandbox-packages", 403, { name: "sneaky", version: "1", sha256: sha });
    await admin.refused("PATCH", `/admin/platform/sandbox-packages/${added.id}`, 403, { active: false });
    await (await apiAs("member")).refused("GET", "/admin/tools/sandbox-packages", 403);
    // Org admins can open the page (the API is the guard), but get nothing from it.
    const tenantPage = await pageAs("tenantAdmin");
    await tenantPage.goto(at("/admin/platform/sandbox-packages"));
    await expectRendered(tenantPage);
    await expect(tenantPage.getByText("Insufficient role")).toBeVisible();
    await expect(tenantPage.getByText(`${name}==1.0.0`)).toHaveCount(0);
    // A tool may only depend on an active package.
    await admin.refused("POST", "/admin/tools", 422, { name: "Deps", slug: unique("deps"), kind: "tenant_python", config: { source_code: "async def ok(ctx):\n    return 1\n", dependencies: [{ name: "not-on-the-list", version: "1.0" }] } });
  });
});
