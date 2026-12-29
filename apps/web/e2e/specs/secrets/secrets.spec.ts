/**
 * Secrets & Variables: the org's values for its Python tools. Secrets are write-only
 * (stored encrypted, never sent back), variables stay visible. The platform shares its
 * own values, listed by name only; an org may override them. A tool reads a value as
 * self.pv["NAME"] and gets only the values its code names; its own settings and the
 * running person's vault stand in front of the org's value. Admins and builders manage
 * them. Every test has a workspace of its own (platform values are shared, so they get
 * unique names and are removed afterwards).
 */
import type { Page } from "@playwright/test";

import type { Api } from "../../support/api";
import { addPerson, unique, workspaceOfOne } from "../../support/build";
import { at, expect, expectRendered, test } from "../../support/fixtures";

type Value = { id: string; name: string; kind: "secret" | "variable"; value: string | null; updated_by_label: string; overrides_platform: boolean };
type PlatformValue = { name: string; kind: string; description: string; exposure: string; org_override: boolean; overridden: boolean; override_id: string | null };
type RunResult = { ok: boolean; result?: unknown; error?: string | null };

const NOWHERE = "00000000-0000-0000-0000-000000000000";
const NAME_RULE = "Name must start with a letter or underscore and use only letters, numbers, underscores and hyphens (64 at most)";

async function expectDetail(api: Api, method: string, path: string, data: unknown, status: number, detail?: string) {
  const response = await api.raw(method, path, { data });
  const text = await response.text();
  expect(response.status(), `${method} ${path}: ${text}`).toBe(status);
  if (detail !== undefined) expect((JSON.parse(text) as { detail: unknown }).detail).toBe(detail);
}

/** A name only this test uses (upper case, so it reads like an env name). */
function name(prefix: string): string {
  return `${prefix}_${unique("v").slice(-6).replace(/-/g, "")}`.toUpperCase();
}

function rows(page: Page, list: "Secrets" | "Variables" | "Platform values") {
  return page.getByRole("list", { name: list }).getByRole("listitem");
}

/** A published Python tool whose `show` function returns everything it was given. */
async function showTool(api: Api, mentions: string[], settings: Record<string, unknown> = {}): Promise<string> {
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
    "        return {key: self.pv[key] for key in self.pv}",
    "",
  ].join("\n");
  const tool = await api.post<{ id: string }>("/admin/tools", { name: `Show ${slug.slice(-6)}`, slug, kind: "tenant_python", config: { source_code: source, settings } }, 201);
  await api.post(`/admin/tools/${tool.id}/publish`, undefined, 200);
  return tool.id;
}

async function shown(api: Api, toolId: string): Promise<Record<string, unknown>> {
  const run = await api.post<RunResult>(`/admin/tools/${toolId}/run`, { function: "show", arguments: {} }, 200);
  expect(run.ok, run.error ?? "").toBe(true);
  return Object.fromEntries(Object.entries(run.result as Record<string, unknown>).filter(([key]) => key !== "storage_access"));
}

test.describe("the org's values", () => {
  test("[SECRETS-001] make, change and delete secrets and variables on the page; a secret is never shown again", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const secret = name("CRM_KEY");
    const variable = name("base_url").toLowerCase();
    const hidden = `s3cr3t-${unique("x")}`;
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/secrets-variables"));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "Secrets & Variables" })).toBeVisible();
    await expect(page.getByRole("tab", { name: /^Secrets/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("No secrets yet.")).toBeVisible();

    // A secret: what the dialog checks, then saved and hidden.
    await page.getByRole("button", { name: "New secret" }).click();
    let dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "New secret" })).toBeVisible();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByText("Enter a name.")).toBeVisible();
    await expect(dialog.getByText("Enter a value.")).toBeVisible();
    await dialog.getByLabel("Name").fill("9lives");
    await expect(dialog.getByText("Start with a letter or underscore; use only letters, numbers, underscores and hyphens.")).toBeVisible();
    await dialog.getByLabel("Name").fill("storage_access");
    await expect(dialog.getByText("storage_access is reserved.")).toBeVisible();
    await dialog.getByLabel("Name").fill(secret);
    await expect(dialog.getByText(`Tools read it as self.pv["${secret}"].`)).toBeVisible();
    await expect(dialog.getByLabel("Secret value")).toHaveAttribute("type", "password");
    await dialog.getByLabel("Secret value").fill(hidden);
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("status")).toHaveText(`${secret} saved`);
    const secretRow = rows(page, "Secrets").filter({ hasText: secret });
    await expect(secretRow).toContainText(`self.pv["${secret}"]`);
    await expect(secretRow).toContainText("••••••••");
    await expect(secretRow).toContainText(`Admin ${/^admin-(.+)@/.exec(ws.person.email)![1]}`);
    await expect(page.getByRole("tab", { name: /^Secrets/ })).toContainText("1");
    // The same name, whatever its case, is taken.
    await page.getByRole("button", { name: "New secret" }).click();
    dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name").fill(secret.toLowerCase());
    await dialog.getByLabel("Name").blur();
    await expect(dialog.getByText(`${secret.toLowerCase()} already exists.`)).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();

    // Never sent back: not in the list, not on the page.
    const listed = await ws.api.get<Value[]>("/admin/secrets-variables");
    expect(listed).toEqual([expect.objectContaining({ name: secret, kind: "secret", value: null, overrides_platform: false })]);
    await page.reload();
    await expectRendered(page);
    expect(await page.content()).not.toContain(hidden);
    // A new value, without seeing the old one.
    await page.getByRole("button", { name: `Edit ${secret}` }).click();
    dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Edit secret" })).toBeVisible();
    await expect(dialog.getByText(`Enter a new value for ${secret}. The current one stays hidden.`)).toBeVisible();
    await expect(dialog.getByLabel("Name")).toHaveAttribute("readonly", "");
    await expect(dialog.getByLabel("Secret value")).toHaveValue("");
    await dialog.getByLabel("Secret value").fill(`${hidden}-2`);
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status")).toHaveText(`${secret} updated`);

    // A variable: its value stays visible, and can be changed in place.
    await page.getByRole("tab", { name: /^Variables/ }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("tab")).toBe("variable");
    await expect(page.getByText("No variables yet.")).toBeVisible();
    await page.getByRole("button", { name: "New variable" }).click();
    dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name").fill(variable);
    await dialog.getByLabel("Value", { exact: true }).fill("https://crm.example.com");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("status")).toHaveText(`${variable} saved`);
    await expect(rows(page, "Variables").filter({ hasText: variable })).toContainText("https://crm.example.com");
    await page.getByRole("button", { name: `Edit ${variable}` }).click();
    dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel("Value", { exact: true })).toHaveValue("https://crm.example.com");
    await dialog.getByLabel("Value", { exact: true }).fill("https://crm2.example.com");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(rows(page, "Variables").filter({ hasText: variable })).toContainText("https://crm2.example.com");
    // Search, and the tab kept in the address.
    await page.reload();
    await expectRendered(page);
    await expect(page.getByRole("tab", { name: /^Variables/ })).toHaveAttribute("aria-selected", "true");
    await page.getByLabel("Search names").fill("nothing-like-it");
    await expect(page.getByText("No names match.")).toBeVisible();
    await page.getByLabel("Search names").fill(variable.slice(0, 6));
    await expect(rows(page, "Variables")).toHaveCount(1);

    // Delete.
    await page.getByRole("button", { name: `Delete ${variable}` }).click();
    dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Delete variable" })).toBeVisible();
    await expect(dialog).toContainText(`Delete ${variable}? Tools that read it get nothing from now on. This action cannot be undone.`);
    await dialog.getByRole("button", { name: "Delete" }).click();
    await expect(page.getByRole("status")).toHaveText(`${variable} deleted`);
    await expect(page.getByText("No variables yet.")).toBeVisible();
    expect((await ws.api.get<Value[]>("/admin/secrets-variables")).map((row) => row.name)).toEqual([secret]);
    expect((await ws.api.get<Value[]>("/admin/secrets-variables?kind=variable")).length).toBe(0);

    // What the API checks.
    const secretId = listed[0].id;
    await expectDetail(ws.api, "POST", "/admin/secrets-variables", { name: "9lives", kind: "secret", value: "x" }, 400, NAME_RULE);
    await expectDetail(ws.api, "POST", "/admin/secrets-variables", { name: "Storage_Access", kind: "variable", value: "x" }, 400, "Storage_Access is reserved");
    await expectDetail(ws.api, "POST", "/admin/secrets-variables", { name: secret.toLowerCase(), kind: "variable", value: "x" }, 400, `${secret.toLowerCase()} already exists`);
    await expectDetail(ws.api, "POST", "/admin/secrets-variables", { name: "blank", kind: "variable", value: "   " }, 400, "Value cannot be empty");
    await expectDetail(ws.api, "POST", "/admin/secrets-variables", { name: "toolong", kind: "variable", value: "x".repeat(16_385) }, 422);
    await expectDetail(ws.api, "POST", "/admin/secrets-variables", { name: "odd", kind: "password", value: "x" }, 422);
    await expectDetail(ws.api, "PUT", `/admin/secrets-variables/${secretId}`, { value: "  " }, 400, "Value cannot be empty");
    await expectDetail(ws.api, "PUT", `/admin/secrets-variables/${NOWHERE}`, { value: "x" }, 404, "Not found");
    await expectDetail(ws.api, "DELETE", `/admin/secrets-variables/${NOWHERE}`, undefined, 404, "Not found");
    // The value is trimmed; a variable's updated value is what comes back.
    const trimmed = await ws.api.post<Value>("/admin/secrets-variables", { name: "region", kind: "variable", value: "  eu  " }, 201);
    expect(trimmed.value).toBe("eu");
    expect((await ws.api.put<Value>(`/admin/secrets-variables/${trimmed.id}`, { value: "us" })).value).toBe("us");

    // Another workspace sees none of it and can't touch it.
    const other = await workspaceOfOne(standins, apiAs);
    expect(await other.api.get<Value[]>("/admin/secrets-variables")).toEqual([]);
    await expectDetail(other.api, "PUT", `/admin/secrets-variables/${secretId}`, { value: "mine now" }, 404, "Not found");
    await expectDetail(other.api, "DELETE", `/admin/secrets-variables/${secretId}`, undefined, 404, "Not found");
    // It can use the same names for values of its own.
    await other.api.post("/admin/secrets-variables", { name: secret, kind: "secret", value: "theirs" }, 201);
    expect((await ws.api.get<Value[]>("/admin/secrets-variables")).map((row) => row.name).sort()).toEqual([secret, "region"].sort());
  });

  test("[SECRETS-002] the platform's values are listed by name only; an org overrides them, and its tools see what they're allowed", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const shared = name("PLATFORM_REGION");
    const internal = name("PLATFORM_TOKEN");
    const platformHidden = `platform-${unique("p")}`;
    const made: string[] = [];
    try {
      // The platform admin who made the workspace shares two values: one with every tool, one with its own tools only.
      for (const body of [
        { name: shared, kind: "variable", value: "ap-south-1", description: "Where the platform runs", exposure: "all_tools" },
        { name: internal, kind: "secret", value: platformHidden, description: "The platform's own token", exposure: "platform_tools", org_override: true },
      ]) {
        made.push((await ws.owner.post<{ id: string }>("/admin/platform/secrets", body, 201)).id);
      }
      const listed = await ws.api.get<PlatformValue[]>("/admin/secrets-variables/platform");
      const mine = listed.filter((row) => [shared, internal].includes(row.name));
      expect(mine).toEqual(
        [
          expect.objectContaining({ name: shared, kind: "variable", description: "Where the platform runs", exposure: "all_tools", org_override: false, overridden: false, override_id: null }),
          expect.objectContaining({ name: internal, kind: "secret", exposure: "platform_tools", org_override: true, overridden: false }),
        ],
      );
      expect(JSON.stringify(listed)).not.toContain("ap-south-1");
      expect(JSON.stringify(listed)).not.toContain(platformHidden);

      // The Platform tab: names, what uses them, never the value.
      const page = await pageAs(ws.person);
      await page.goto(at("/admin/secrets-variables?tab=platform"));
      await expectRendered(page);
      await expect(page.getByRole("tab", { name: /^Platform/ })).toHaveAttribute("aria-selected", "true");
      await expect(page.getByRole("button", { name: /^New / })).toHaveCount(0);
      const sharedRow = rows(page, "Platform values").filter({ hasText: shared });
      await expect(sharedRow).toContainText("Where the platform runs");
      await expect(sharedRow).toContainText("All tools, including your code");
      await expect(sharedRow).toContainText("•••••••• · managed by the platform");
      await expect(rows(page, "Platform values").filter({ hasText: internal })).toContainText("Platform tools only");
      expect(await page.content()).not.toContain("ap-south-1");

      // Org code reads a value shared with all tools, and never one kept for the platform's tools.
      const tool = await showTool(ws.api, [shared, internal]);
      expect(await shown(ws.api, tool)).toEqual({ [shared]: "ap-south-1" });

      // Override: from the Platform tab, the org's own value replaces the platform's for its tools.
      await sharedRow.getByRole("button", { name: `Override ${shared} in this org` }).click();
      let dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("heading", { name: `Override ${shared}` })).toBeVisible();
      await expect(dialog.getByText("This org's own value replaces the platform's for your tools. Platform tools keep the platform's value.")).toBeVisible();
      await expect(dialog.getByLabel("Name")).toHaveValue(shared);
      await expect(dialog.getByLabel("Name")).toHaveAttribute("readonly", "");
      await dialog.getByLabel("Value", { exact: true }).fill("eu-west-1");
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("status")).toHaveText(`${shared} saved`);
      await expect(sharedRow.getByRole("button", { name: `Edit this org's ${shared}` })).toBeVisible();
      await expect(sharedRow).toContainText("Platform tools keep the platform's value");
      expect(await shown(ws.api, tool)).toEqual({ [shared]: "eu-west-1" });
      const internalRow = rows(page, "Platform values").filter({ hasText: internal });
      await internalRow.getByRole("button", { name: `Override ${internal} in this org` }).click();
      dialog = page.getByRole("dialog");
      await expect(dialog.getByText("This org's own value replaces the platform's for your tools and the platform's tools.")).toBeVisible();
      await dialog.getByLabel("Secret value").fill("our-own-token");
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(internalRow).toContainText("Platform tools use your value too");
      // The org's own value is its own: its tools read it.
      expect(await shown(ws.api, tool)).toEqual({ [shared]: "eu-west-1", [internal]: "our-own-token" });
      const overrides = await ws.api.get<PlatformValue[]>("/admin/secrets-variables/platform");
      expect(overrides.find((row) => row.name === shared)).toMatchObject({ overridden: true, override_id: expect.any(String) });
      // On the Variables tab it says it overrides the platform.
      await page.getByRole("tab", { name: /^Variables/ }).click();
      await expect(rows(page, "Variables").filter({ hasText: shared })).toContainText("Overrides platform");
      // Edit the override from the Platform tab.
      await page.getByRole("tab", { name: /^Platform/ }).click();
      await sharedRow.getByRole("button", { name: `Edit this org's ${shared}` }).click();
      dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("heading", { name: "Edit variable" })).toBeVisible();
      await dialog.getByLabel("Value", { exact: true }).fill("us-east-1");
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("status")).toHaveText(`${shared} updated`);
      expect((await shown(ws.api, tool))[shared]).toBe("us-east-1");
      // Deleting the override goes back to the platform's value.
      await page.getByRole("tab", { name: /^Variables/ }).click();
      await page.getByRole("button", { name: `Delete ${shared}` }).click();
      await expect(page.getByRole("dialog")).toContainText(`Delete ${shared}? Tools go back to the platform's value.`);
      await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
      await expect(page.getByRole("status")).toHaveText(`${shared} deleted`);
      await page.getByRole("tab", { name: /^Platform/ }).click();
      await expect(sharedRow.getByRole("button", { name: `Override ${shared} in this org` })).toBeVisible();
      expect((await shown(ws.api, tool))[shared]).toBe("ap-south-1");
      // Another org is untouched by this one's override.
      const other = await workspaceOfOne(standins, apiAs);
      const theirs = await showTool(other.api, [internal, shared]);
      expect(await shown(other.api, theirs)).toEqual({ [shared]: "ap-south-1" });
      // Platform values are the platform admin's to change: an org admin can't.
      await ws.api.refused("GET", "/admin/platform/secrets", 403);
      await ws.api.refused("POST", "/admin/platform/secrets", 403, { name: name("MINE"), kind: "variable", value: "x" });
    } finally {
      for (const id of made) await ws.owner.delete(`/admin/platform/secrets/${id}`, 204);
    }
  });
});

test.describe("what a tool reads", () => {
  test("[SECRETS-003] a Python tool gets only the values its code names; its settings and the person's vault come first", async ({ apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const token = name("API_TOKEN");
    const near = `${token}_2`;
    const other = name("UNRELATED");
    const greeting = name("GREETING");
    await ws.api.post("/admin/secrets-variables", { name: token, kind: "secret", value: "org-token" }, 201);
    await ws.api.post("/admin/secrets-variables", { name: near, kind: "secret", value: "a-near-name" }, 201);
    await ws.api.post("/admin/secrets-variables", { name: other, kind: "secret", value: "never-seen" }, 201);
    const greetingRow = await ws.api.post<Value>("/admin/secrets-variables", { name: greeting, kind: "variable", value: "hello" }, 201);

    // Only whole names its code mentions: not a longer name that starts the same, not the rest.
    const tool = await showTool(ws.api, [token, greeting]);
    expect(await shown(ws.api, tool)).toEqual({ [token]: "org-token", [greeting]: "hello" });
    const nothing = await showTool(ws.api, []);
    expect(await shown(ws.api, nothing)).toEqual({});
    // A change is seen by the very next run; a deleted value is gone.
    await ws.api.put(`/admin/secrets-variables/${greetingRow.id}`, { value: "namaste" });
    expect((await shown(ws.api, tool))[greeting]).toBe("namaste");
    await ws.api.delete(`/admin/secrets-variables/${greetingRow.id}`, 204);
    expect(await shown(ws.api, tool)).toEqual({ [token]: "org-token" });

    // The tool's own setting stands in front of the org's value; a blank one doesn't.
    const own = await showTool(ws.api, [token], { [token]: "tool-token" });
    expect((await shown(ws.api, own))[token]).toBe("tool-token");
    const blank = await showTool(ws.api, [token], { [token]: "" });
    expect((await shown(ws.api, blank))[token]).toBe("org-token");

    // The running person's own value comes first, and only for them.
    expect(await ws.api.get("/api/me/vault")).toEqual([]);
    const kept = await ws.api.put<{ name: string; kind: string }>(`/api/me/vault/${token}`, { value: "  my-own-token  ", kind: "secret" });
    expect(kept).toMatchObject({ name: token, kind: "secret" });
    expect((await shown(ws.api, tool))[token]).toBe("my-own-token");
    const builder = await addPerson(ws.api, apiAs, "builder", "Bo");
    expect((await shown(builder.api, tool))[token]).toBe("org-token");
    // A vault entry the code doesn't name isn't passed in.
    await ws.api.put(`/api/me/vault/${other}_MINE`, { value: "private", kind: "variable" });
    expect(Object.keys(await shown(ws.api, tool))).toEqual([token]);
    const mine = await ws.api.get<{ name: string; kind: string }[]>("/api/me/vault");
    expect(mine.map((row) => [row.name, row.kind]).sort()).toEqual([[token, "secret"], [`${other}_MINE`, "variable"]].sort());
    expect(JSON.stringify(mine)).not.toContain("my-own-token");
    // Changed, then removed: back to the org's value.
    await ws.api.put(`/api/me/vault/${token}`, { value: "rotated", kind: "secret" });
    expect((await shown(ws.api, tool))[token]).toBe("rotated");
    await ws.api.delete(`/api/me/vault/${token}`, 204);
    expect((await shown(ws.api, tool))[token]).toBe("org-token");
    // What the vault routes check.
    await expectDetail(ws.api, "PUT", "/api/me/vault/9bad", { value: "x" }, 400, "Name must match ^[a-zA-Z][a-zA-Z0-9_]{0,63}$");
    await expectDetail(ws.api, "PUT", `/api/me/vault/${token}`, { value: "   " }, 422);
    await expectDetail(ws.api, "DELETE", `/api/me/vault/${token}`, undefined, 404, "Vault entry not found");
    await expectDetail(ws.api, "DELETE", "/api/me/vault/9bad", undefined, 400);
    // Members keep their own values too.
    const member = await addPerson(ws.api, apiAs, "end_user", "Mo");
    await member.api.put("/api/me/vault/my_key", { value: "member-value", kind: "secret" });
    expect((await member.api.get<{ name: string }[]>("/api/me/vault")).map((row) => row.name)).toEqual(["my_key"]);
    expect((await ws.api.get<{ name: string }[]>("/api/me/vault")).map((row) => row.name)).toEqual([`${other}_MINE`]);
    await member.api.delete("/api/me/vault/my_key", 204);
  });
});

test.describe("who manages them", () => {
  test("[SECRETS-004] builders manage secrets and variables; members and support can't", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspaceOfOne(standins, apiAs);
    const builder = await addPerson(ws.api, apiAs, "builder", "Bo");
    const secret = name("BUILDER_KEY");
    const page = await pageAs(builder);
    await page.goto(at("/admin/secrets-variables"));
    await expectRendered(page);
    await page.getByRole("button", { name: "New secret" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name").fill(secret);
    await dialog.getByLabel("Secret value").fill("built-by-bo");
    await dialog.getByRole("button", { name: "Save" }).click();
    const row = rows(page, "Secrets").filter({ hasText: secret });
    await expect(row).toContainText(builder.name);
    // The admin sees who changed it.
    const listed = await ws.api.get<Value[]>("/admin/secrets-variables");
    expect(listed).toEqual([expect.objectContaining({ name: secret, updated_by_label: builder.name })]);
    // The builder changes and deletes values an admin made, and sees the platform list.
    const adminMade = await ws.api.post<Value>("/admin/secrets-variables", { name: name("ADMIN_VAR"), kind: "variable", value: "a" }, 201);
    expect((await builder.api.put<Value>(`/admin/secrets-variables/${adminMade.id}`, { value: "b" })).updated_by_label).toBe(builder.name);
    await builder.api.delete(`/admin/secrets-variables/${adminMade.id}`, 204);
    expect(Array.isArray(await builder.api.get("/admin/secrets-variables/platform"))).toBe(true);
    await page.getByRole("button", { name: `Delete ${secret}` }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("No secrets yet.")).toBeVisible();

    // Members and support can't see or change them.
    const kept = await ws.api.post<Value>("/admin/secrets-variables", { name: name("KEPT"), kind: "secret", value: "k" }, 201);
    for (const role of ["end_user", "support_l1", "support_l2"] as const) {
      const person = await addPerson(ws.api, apiAs, role, "Sam");
      for (const [method, path, data] of [
        ["GET", "/admin/secrets-variables", undefined],
        ["GET", "/admin/secrets-variables/platform", undefined],
        ["POST", "/admin/secrets-variables", { name: "nope", kind: "variable", value: "x" }],
        ["PUT", `/admin/secrets-variables/${kept.id}`, { value: "x" }],
        ["DELETE", `/admin/secrets-variables/${kept.id}`, undefined],
      ] as const) {
        await person.api.refused(method, path, 403, data);
      }
    }
    expect((await ws.api.get<Value[]>("/admin/secrets-variables")).map((value) => value.id)).toEqual([kept.id]);
  });
});
