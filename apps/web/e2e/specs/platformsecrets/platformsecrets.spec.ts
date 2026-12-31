/**
 * Platform Secrets: the secrets and variables the platform shares with every
 * organization. Platform tools receive them (all of them, or only the tools a value
 * names); a value exposed to all tools is also readable by every org's own code. An org
 * may keep its own value under the same name; only where the platform allows it does
 * that value replace the platform's for platform tools. Only platform admins see or
 * change them. Platform values are shared by every test, so each test uses names of its
 * own and removes them afterwards.
 */
import type { Page } from "@playwright/test";

import type { Api } from "../../support/api";
import { unique, workspaceOfOne } from "../../support/build";
import { at, expect, expectRendered, test } from "../../support/fixtures";

type PlatformValue = { id: string; name: string; kind: string; value: string | null; description: string; exposure: string; tools: string[]; org_override: boolean; orgs_with_own_value: number; updated_by_label: string };
type RunResult = { ok: boolean; result?: unknown; error?: string | null };

const NOWHERE = "00000000-0000-0000-0000-000000000000";

async function expectDetail(api: Api, method: string, path: string, data: unknown, status: number, detail?: string) {
  const response = await api.raw(method, path, { data });
  const text = await response.text();
  expect(response.status(), `${method} ${path}: ${text}`).toBe(status);
  if (detail !== undefined) expect((JSON.parse(text) as { detail: unknown }).detail).toBe(detail);
}

function name(prefix: string): string {
  return `${prefix}_${unique("p").slice(-6).replace(/-/g, "")}`.toLowerCase();
}

function rows(page: Page, list: "Platform secrets" | "Platform variables") {
  return page.getByRole("list", { name: list }).getByRole("listitem");
}

/** An org's published Python tool that returns everything it was given (it names `mentions`). */
async function showTool(api: Api, mentions: string[]): Promise<string> {
  const slug = unique("py");
  const source = [
    "from agno.tools import Toolkit",
    "",
    `NAMES = ${JSON.stringify(mentions)}`,
    "",
    "",
    "class Show(Toolkit):",
    "    def show(self) -> dict:",
    '        """Everything this tool was given."""',
    "        return {key: self.pv[key] for key in self.pv if key != 'storage_access'}",
    "",
  ].join("\n");
  const tool = await api.post<{ id: string }>("/admin/tools", { name: `Show ${slug.slice(-6)}`, slug, kind: "tenant_python", config: { source_code: source } }, 201);
  await api.post(`/admin/tools/${tool.id}/publish`, undefined, 200);
  return tool.id;
}

async function shown(api: Api, toolId: string): Promise<Record<string, unknown>> {
  const run = await api.post<RunResult>(`/admin/tools/${toolId}/run`, { function: "show", arguments: {} }, 200);
  expect(run.ok, run.error ?? "").toBe(true);
  return run.result as Record<string, unknown>;
}

async function removeAll(platform: Api, names: string[]): Promise<void> {
  const all = await platform.get<PlatformValue[]>("/admin/platform/secrets");
  for (const row of all.filter((value) => names.includes(value.name))) await platform.delete(`/admin/platform/secrets/${row.id}`, 204);
}

test.describe("platform values", () => {
  test("[PSECRETS-001] the platform admin makes, edits and deletes platform secrets and variables; a secret is never sent back", async ({ pageAs, apiAs, standins }) => {
    const platform = await apiAs("platformAdmin");
    const ws = await workspaceOfOne(standins, apiAs);
    const secret = name("crm_token");
    const variable = name("crm_region");
    const hidden = `platform-${unique("s")}`;
    try {
      const page = await pageAs("platformAdmin");
      await page.goto(at("/admin/platform-secrets"));
      await expectRendered(page);
      await expect(page.getByRole("heading", { name: "Platform Secrets" })).toBeVisible();
      expect(await platform.get("/admin/platform/secrets/tools")).toEqual([{ key: "signed_rest_api", label: "Signed REST API" }]);

      // A secret for one platform tool.
      await page.getByRole("button", { name: "New platform secret" }).click();
      let dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("heading", { name: "New platform secret" })).toBeVisible();
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(dialog.getByText("Enter a name.")).toBeVisible();
      await expect(dialog.getByText("Enter a value.")).toBeVisible();
      await dialog.getByLabel("Name").fill("9lives");
      await expect(dialog.getByText("Start with a letter or underscore; use only letters, numbers, underscores and hyphens.")).toBeVisible();
      await dialog.getByLabel("Name").fill(secret);
      await expect(dialog.getByText(`Shared by every organization. Platform tools read it as context.pv["${secret}"].`)).toBeVisible();
      await dialog.getByLabel("Secret", { exact: true }).fill(hidden);
      await dialog.getByLabel("Description").fill(`The CRM token ${secret}`);
      await expect(dialog.getByRole("radio", { name: /Platform tools only/ })).toBeChecked();
      await dialog.getByRole("checkbox", { name: "Signed REST API" }).check();
      await expect(dialog.getByRole("switch", { name: "Let an org's own value replace it for platform tools" })).toHaveAttribute("aria-checked", "false");
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("status")).toHaveText(`${secret} saved`);
      await page.getByLabel("Search names").fill(secret);
      const secretRow = rows(page, "Platform secrets").filter({ hasText: secret });
      await expect(secretRow).toContainText(`The CRM token ${secret}`);
      await expect(secretRow).toContainText("Platform tools only");
      await expect(secretRow).toContainText("Signed REST API");
      expect(await page.content()).not.toContain(hidden);
      const made = (await platform.get<PlatformValue[]>("/admin/platform/secrets")).find((row) => row.name === secret)!;
      expect(made).toMatchObject({ kind: "secret", value: null, exposure: "platform_tools", tools: ["signed_rest_api"], org_override: false, orgs_with_own_value: 0 });
      // Search by description too.
      await page.getByLabel("Search names").fill(`crm token ${secret}`.toUpperCase());
      await expect(rows(page, "Platform secrets")).toHaveCount(1);
      await page.getByLabel("Search names").fill("nothing-like-it-anywhere");
      await expect(page.getByText("Nothing matches.")).toBeVisible();

      // Kept for platform tools only: org code never sees it.
      const tool = await showTool(ws.api, [secret, variable]);
      expect(await shown(ws.api, tool)).toEqual({});
      // Edited without a value: the value stays, now exposed to all tools.
      await page.getByLabel("Search names").fill(secret);
      await page.getByRole("button", { name: `Edit ${secret}` }).click();
      dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("heading", { name: `Edit ${secret}` })).toBeVisible();
      await expect(dialog.getByText("Leave the value empty to keep the current one; it stays hidden.")).toBeVisible();
      await expect(dialog.getByLabel("Name")).toHaveAttribute("readonly", "");
      await expect(dialog.getByLabel("Secret", { exact: true })).toHaveAttribute("placeholder", "Unchanged");
      await dialog.getByRole("radio", { name: /All tools, including org custom code/ }).check();
      await dialog.getByRole("checkbox", { name: "Signed REST API" }).uncheck();
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("status")).toHaveText(`${secret} updated`);
      await expect(secretRow).toContainText("All tools, including org custom code");
      await expect(secretRow).toContainText("All platform tools");
      expect(await shown(ws.api, tool)).toEqual({ [secret]: hidden });
      // A new value reaches org code at once.
      await page.getByRole("button", { name: `Edit ${secret}` }).click();
      await page.getByRole("dialog").getByLabel("Secret", { exact: true }).fill(`${hidden}-2`);
      await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(await shown(ws.api, tool)).toEqual({ [secret]: `${hidden}-2` });

      // A variable: its value shows.
      await page.getByRole("tab", { name: "Variables" }).click();
      await page.getByRole("button", { name: "New platform variable" }).click();
      dialog = page.getByRole("dialog");
      await dialog.getByLabel("Name").fill(variable);
      await dialog.getByLabel("Value", { exact: true }).fill("ap-south-1");
      await dialog.getByRole("radio", { name: /All tools, including org custom code/ }).check();
      await expect(dialog.getByText(`org code as self.pv["${variable}"]`)).toBeVisible();
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("status")).toHaveText(`${variable} saved`);
      await page.getByLabel("Search names").fill(variable);
      await expect(rows(page, "Platform variables").filter({ hasText: variable })).toContainText("ap-south-1");
      expect(await shown(ws.api, tool)).toEqual({ [secret]: `${hidden}-2`, [variable]: "ap-south-1" });
      await page.getByRole("button", { name: `Edit ${variable}` }).click();
      dialog = page.getByRole("dialog");
      await expect(dialog.getByText(`Change ${variable} for every organization.`)).toBeVisible();
      await dialog.getByLabel("Value", { exact: true }).fill("");
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(dialog.getByText("Enter a value.")).toBeVisible();
      await dialog.getByLabel("Value", { exact: true }).fill("eu-west-1");
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(rows(page, "Platform variables").filter({ hasText: variable })).toContainText("eu-west-1");
      expect((await shown(ws.api, tool))[variable]).toBe("eu-west-1");

      // Delete: tools stop receiving it.
      await page.getByRole("button", { name: `Delete ${variable}` }).click();
      dialog = page.getByRole("dialog");
      await expect(dialog).toContainText(`Delete ${variable}? Tools stop receiving it. This action cannot be undone.`);
      await dialog.getByRole("button", { name: "Delete" }).click();
      await expect(page.getByRole("status")).toHaveText(`${variable} deleted`);
      await expect(rows(page, "Platform variables")).toHaveCount(0);
      expect(await shown(ws.api, tool)).toEqual({ [secret]: `${hidden}-2` });

      // What the API checks.
      const base = { kind: "variable", value: "x" };
      await expectDetail(platform, "POST", "/admin/platform/secrets", { ...base, name: secret.toUpperCase() }, 400, `${secret.toUpperCase()} already exists`);
      await expectDetail(platform, "POST", "/admin/platform/secrets", { ...base, name: name("tool"), tools: ["teleporter"] }, 400, "teleporter is not a platform tool");
      await expectDetail(platform, "POST", "/admin/platform/secrets", { ...base, name: "9lives" }, 400);
      await expectDetail(platform, "POST", "/admin/platform/secrets", { ...base, name: "storage_access" }, 400, "storage_access is reserved");
      await expectDetail(platform, "POST", "/admin/platform/secrets", { kind: "secret", name: name("empty") }, 422);
      await expectDetail(platform, "POST", "/admin/platform/secrets", { ...base, name: name("expo"), exposure: "everyone" }, 422);
      await expectDetail(platform, "PUT", `/admin/platform/secrets/${NOWHERE}`, { description: "x" }, 404, "Not found");
      await expectDetail(platform, "DELETE", `/admin/platform/secrets/${NOWHERE}`, undefined, 404, "Not found");
    } finally {
      await removeAll(platform, [secret, variable]);
    }
  });

  test("[PSECRETS-002] an org may keep its own value under a platform name; it replaces the platform's for platform tools only where allowed", async ({ pageAs, apiAs, standins }) => {
    const platform = await apiAs("platformAdmin");
    const ws = await workspaceOfOne(standins, apiAs);
    const base = name("base_url");
    try {
      const made = await platform.post<PlatformValue>("/admin/platform/secrets", { name: base, kind: "variable", value: "https://platform.example.com", description: "Where platform tools send requests", exposure: "platform_tools" }, 201);
      // Off (the default): an org's own value is for its own code; platform tools keep the platform's.
      const org = await pageAs(ws.person);
      await org.goto(at("/admin/secrets-variables?tab=platform"));
      await expectRendered(org);
      const orgRow = org.getByRole("list", { name: "Platform values" }).getByRole("listitem").filter({ hasText: base });
      await expect(orgRow).toContainText("Where platform tools send requests");
      await expect(orgRow).toContainText("Platform tools only");
      await orgRow.getByRole("button", { name: `Override ${base} in this org` }).click();
      const dialog = org.getByRole("dialog");
      await expect(dialog.getByText("This org's own value replaces the platform's for your tools. Platform tools keep the platform's value.")).toBeVisible();
      await dialog.getByLabel("Value", { exact: true }).fill("https://org.example.com");
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(orgRow).toContainText("Platform tools keep the platform's value");
      const tool = await showTool(ws.api, [base]);
      expect(await shown(ws.api, tool)).toEqual({ [base]: "https://org.example.com" });

      // The platform admin sees how many orgs keep their own value, and allows it to replace the platform's.
      const page = await pageAs("platformAdmin");
      await page.goto(at("/admin/platform-secrets"));
      await expectRendered(page);
      await page.getByRole("tab", { name: "Variables" }).click();
      await page.getByLabel("Search names").fill(base);
      const row = rows(page, "Platform variables").filter({ hasText: base });
      await expect(row.getByTitle("Organizations with their own value under this name")).toHaveText("1");
      expect((await platform.get<PlatformValue[]>("/admin/platform/secrets")).find((value) => value.id === made.id)?.orgs_with_own_value).toBe(1);
      await page.getByRole("button", { name: `Edit ${base}` }).click();
      const edit = page.getByRole("dialog");
      await edit.getByRole("switch", { name: "Let an org's own value replace it for platform tools" }).click();
      await edit.getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("status")).toHaveText(`${base} updated`);
      await expect(row).toContainText("· replaces for platform tools");
      expect((await platform.get<PlatformValue[]>("/admin/platform/secrets")).find((value) => value.id === made.id)?.org_override).toBe(true);
      // The org sees that its value now replaces the platform's for platform tools too.
      await org.reload();
      await expectRendered(org);
      await expect(orgRow).toContainText("Platform tools use your value too");
      // Deleting it warns that orgs keep their own values for their code.
      await page.getByRole("button", { name: `Delete ${base}` }).click();
      await expect(page.getByRole("dialog")).toContainText(`Delete ${base}? Tools stop receiving it. 1 org(s) keep their own value under this name for their code.`);
      await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
      await expect(page.getByRole("status")).toHaveText(`${base} deleted`);
      // The org's own value stays, now an ordinary variable of its own.
      expect(await shown(ws.api, tool)).toEqual({ [base]: "https://org.example.com" });
      const own = (await ws.api.get<{ name: string; overrides_platform: boolean }[]>("/admin/secrets-variables")).find((value) => value.name === base);
      expect(own).toMatchObject({ overrides_platform: false });
    } finally {
      await removeAll(platform, [base]);
    }
  });

  test("[PSECRETS-003] org admins, builders and members can't see or change platform values", async ({ apiAs, standins, pageAs }) => {
    const platform = await apiAs("platformAdmin");
    const ws = await workspaceOfOne(standins, apiAs);
    const secret = name("guarded");
    try {
      const made = await platform.post<PlatformValue>("/admin/platform/secrets", { name: secret, kind: "secret", value: "never-for-orgs", exposure: "platform_tools" }, 201);
      for (const who of ["tenantAdmin", "builder", "member", "supportL2"] as const) {
        const api = await apiAs(who);
        for (const [method, path, data] of [
          ["GET", "/admin/platform/secrets", undefined],
          ["GET", "/admin/platform/secrets/tools", undefined],
          ["POST", "/admin/platform/secrets", { name: name("mine"), kind: "variable", value: "x" }],
          ["PUT", `/admin/platform/secrets/${made.id}`, { description: "mine now" }],
          ["DELETE", `/admin/platform/secrets/${made.id}`, undefined],
        ] as const) {
          await api.refused(method, path, 403, data);
        }
      }
      await ws.api.refused("GET", "/admin/platform/secrets", 403);
      // The org's own list names it, never its value.
      const listed = await ws.api.get<{ name: string }[]>("/admin/secrets-variables/platform");
      expect(listed.some((row) => row.name === secret)).toBe(true);
      expect(JSON.stringify(listed)).not.toContain("never-for-orgs");
      // The page isn't theirs: an org admin lands elsewhere.
      const page = await pageAs(ws.person);
      await page.goto(at("/admin/platform-secrets"));
      await expect(page.getByRole("heading", { name: "Platform Secrets" })).toHaveCount(0);
      // Nothing changed.
      expect((await platform.get<PlatformValue[]>("/admin/platform/secrets")).find((value) => value.id === made.id)).toMatchObject({ description: "", exposure: "platform_tools" });
    } finally {
      await removeAll(platform, [secret]);
    }
  });
});
