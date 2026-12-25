/** LLMs: the models a workspace's agents and teams use — adding, testing, editing, defaults, keys and base URLs. */
import type { Locator, Page } from "@playwright/test";

import type { Api } from "../../support/api";
import { answerOf, freshWorkspace, parseEvents, unique } from "../../support/build";
import { at, expect, expectRendered, pathOf, test } from "../../support/fixtures";

type LLM = {
  id: string;
  model_id: string;
  nickname: string;
  provider: string;
  provider_label: string;
  model_name: string;
  base_url: string | null;
  has_api_key: boolean;
  extra_config: Record<string, unknown>;
  input_cost_per_million: number | null;
  output_cost_per_million: number | null;
  active: boolean;
  is_default: boolean;
  is_lite_default: boolean;
  last_tested_at: string | null;
  last_test_ok: boolean | null;
  last_test_error: string | null;
  usage_count: number;
};
type Provider = { key: string; label: string; model_hint: string; needs_base_url: boolean; key_optional: boolean; base_url_hint: string; uses_workspace_credential: boolean };
type Tested = { ok: boolean; reply: string; error: string | null; latency_ms: number };
type Agent = { id: string; draft: { model_id: string } | null };

const COMPATIBLE = "OpenAI-compatible (vLLM, LiteLLM, Ollama…)";
const NOT_ALLOWED = /is not permitted/;
const KEY_AGAIN = "Enter the API key again to change the base URL";

async function addModel(api: Api, body: Record<string, unknown>): Promise<LLM> {
  return api.post<LLM>("/admin/llms", { provider: "openai", model_name: "gpt-4.1-mini", ...body }, 201);
}

/** A model's row on the list, found by its exact nickname. */
function rowOf(page: Page, nickname: string): Locator {
  return page.getByRole("listitem").filter({ has: page.getByText(nickname, { exact: true }) });
}

async function newAgent(api: Api, body: Record<string, unknown> = {}): Promise<Agent> {
  const slug = unique("agent");
  return api.post<Agent>("/admin/agents", { slug, name: `Agent ${slug.slice(-6)}`, instructions: "You help people.", ...body }, 201);
}

async function runAgent(api: Api, agentId: string, message: string) {
  const response = await api.raw("POST", "/v1/agents/tenant-agent/runs", {
    multipart: { message, session_id: crypto.randomUUID(), agent_config_id: agentId, stream: "true", background: "true", preview: "false" },
  });
  const body = await response.text();
  return { status: response.status(), events: response.ok() ? parseEvents(body) : [], body };
}

test.describe("the model list", () => {
  test("[LLMS-001] list the providers; add a model in the dialog and make it the default and the lite default; defaults are exclusive", async ({ pageAs, apiAs, standins }) => {
    // Defaults are workspace-wide, so this runs in a workspace of its own.
    const { person, api } = await freshWorkspace(standins, apiAs);
    const tag = unique("llm").slice(-6);
    const secret = `sk-e2e-${tag}-do-not-show`;

    const providers = await api.get<Provider[]>("/admin/llms/providers");
    expect(providers.map((p) => p.key)).toEqual(expect.arrayContaining(["openai", "anthropic", "gemini", "azure_openai", "openai_compatible"]));
    expect(providers.find((p) => p.key === "openai")).toMatchObject({ label: "OpenAI", model_hint: "gpt-4.1-mini", needs_base_url: false, uses_workspace_credential: true });
    expect(providers.find((p) => p.key === "openai_compatible")).toMatchObject({ label: COMPATIBLE, needs_base_url: true, key_optional: true, base_url_hint: "https://llm.example.com/v1" });

    const page = await pageAs(person);
    await page.goto(at("/admin/llms"));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "LLMs", exact: true })).toBeVisible();
    await expect(page.getByText("No models yet. Agents use the platform models until you add one.")).toBeVisible();

    await page.getByRole("button", { name: "Add model" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Add a model")).toBeVisible();
    await expect(dialog.getByText("The API key is encrypted and never shown again.")).toBeVisible();
    await expect(dialog.locator("#llm-provider option")).toHaveCount(providers.length);
    await dialog.locator("#llm-provider").selectOption("openai");
    await expect(dialog.locator("#llm-model")).toHaveAttribute("placeholder", "gpt-4.1-mini");
    await expect(dialog.getByText("Leave blank to use this workspace's credential for the provider.")).toBeVisible();
    // A base URL is only asked for where the provider needs one.
    await expect(dialog.locator("#llm-base-url")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByText("Give the model a nickname")).toBeVisible();
    await dialog.locator("#llm-nickname").fill(`Fast GPT ${tag}`);
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByText("Enter the model name")).toBeVisible();
    await dialog.locator("#llm-model").fill("gpt-4.1-mini");
    await dialog.locator("#llm-api-key").fill(secret);
    await dialog.locator("#llm-input-cost").fill("-1");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByText("Costs must be numbers between 0 and 100000")).toBeVisible();
    await dialog.locator("#llm-input-cost").fill("0.4");
    await dialog.locator("#llm-output-cost").fill("1.6");
    // Off models can't be defaults.
    await dialog.getByLabel("Active").uncheck();
    await expect(dialog.getByLabel("Default for new agents and teams")).toBeDisabled();
    await dialog.getByLabel("Active").check();
    await dialog.getByLabel("Default for new agents and teams").check();
    await dialog.getByLabel("Lite default (AI helpers)").check();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toHaveCount(0);

    const first = rowOf(page, `Fast GPT ${tag}`);
    await expect(first).toContainText("gpt-4.1-mini");
    await expect(first).toContainText("OpenAI");
    await expect(first).toContainText("$0.40 / $1.60");
    await expect(first).toContainText("default");
    await expect(first).toContainText("lite default");
    await expect(first).not.toContainText("no key");
    await expect(first.getByRole("button", { name: "Make default" })).toHaveCount(0);
    const listed = await api.get<LLM[]>("/admin/llms");
    expect(JSON.stringify(listed)).not.toContain(secret);
    const made = listed.find((m) => m.nickname === `Fast GPT ${tag}`)!;
    expect(made).toMatchObject({ provider: "openai", provider_label: "OpenAI", model_name: "gpt-4.1-mini", has_api_key: true, is_default: true, is_lite_default: true, active: true, input_cost_per_million: 0.4, output_cost_per_million: 1.6, base_url: null, usage_count: 0 });
    expect(made.model_id).toBe(`llm:${made.id}`);
    expect(JSON.stringify(await api.get(`/admin/llms/${made.id}`))).not.toContain(secret);
    // New agents start on the default.
    expect((await newAgent(api)).draft!.model_id).toBe(made.model_id);

    // A second model without a key; making it a default takes the badge from the first.
    const second = await addModel(api, { nickname: `Second ${tag}`, model_name: `gpt-lite-${tag}` });
    await page.reload();
    await expectRendered(page);
    const secondRow = rowOf(page, `Second ${tag}`);
    await expect(secondRow).toContainText("no key");
    await secondRow.getByRole("button", { name: "Make default" }).click();
    await expect(secondRow.getByRole("button", { name: "Make default" })).toHaveCount(0);
    await expect(first.getByRole("button", { name: "Make default" })).toBeVisible();
    await secondRow.getByRole("button", { name: "Make lite" }).click();
    await expect(first.getByRole("button", { name: "Make lite" })).toBeVisible();
    const after = Object.fromEntries((await api.get<LLM[]>("/admin/llms")).map((m) => [m.id, m]));
    expect(after[made.id]).toMatchObject({ is_default: false, is_lite_default: false });
    expect(after[second.id]).toMatchObject({ is_default: true, is_lite_default: true });
    expect((await newAgent(api)).draft!.model_id).toBe(second.model_id);
    // The AI helpers (here, the Python tool generator) run on the lite default.
    await api.patch(`/admin/llms/${second.id}`, { api_key: `sk-e2e-lite-${tag}` });
    await api.raw("POST", "/admin/tool-assist/generate-python", { data: { prompt: `Look up an order for ${tag} by its number.` } });
    await standins.waitFor("model", (e) => (e.body as { model?: string }).model === `gpt-lite-${tag}` && e.authorization);

    // Turning a default off takes its defaults away; an off model can't be made one.
    await secondRow.getByRole("button", { name: "Turn off" }).click();
    await expect(secondRow).toContainText("off");
    await expect(secondRow.getByRole("button", { name: "Turn on" })).toBeVisible();
    await expect(secondRow.getByRole("button", { name: "Make default" })).toHaveCount(0);
    expect(await api.get<LLM>(`/admin/llms/${second.id}`)).toMatchObject({ active: false, is_default: false, is_lite_default: false });
    await api.refused("PATCH", `/admin/llms/${second.id}`, 400, { is_default: true });
    const refused = await api.raw("PATCH", `/admin/llms/${second.id}`, { data: { is_lite_default: true } });
    expect(await refused.json()).toEqual({ detail: "Turn the model on before making it a default" });
    await secondRow.getByRole("button", { name: "Turn on" }).click();
    await expect(secondRow.getByRole("button", { name: "Turn off" })).toBeVisible();

    // Nicknames are unique in a workspace.
    const taken = await api.raw("POST", "/admin/llms", { data: { nickname: `Second ${tag}`, provider: "openai", model_name: "gpt-4.1" } });
    expect(taken.status()).toBe(409);
    expect(await taken.json()).toEqual({ detail: "A model with this nickname already exists" });
    await api.refused("PATCH", `/admin/llms/${second.id}`, 409, { nickname: `Fast GPT ${tag}` });
    // What a model is made of is checked.
    await api.refused("POST", "/admin/llms", 422, { nickname: `Bad ${tag}`, provider: "openai", model_name: "has spaces!" });
    await api.refused("POST", "/admin/llms", 422, { nickname: `Bad ${tag}`, provider: "no-such-provider", model_name: "x" });
    await api.refused("POST", "/admin/llms", 422, { nickname: "   ", provider: "openai", model_name: "x" });
    await api.refused("POST", "/admin/llms", 422, { nickname: `Bad ${tag}`, provider: "openai", model_name: "x", input_cost_per_million: 100_001 });
    await api.refused("POST", "/admin/llms", 422, { nickname: `Bad ${tag}`, provider: "openai", model_name: "x", extra_config: { temperature: 0.2 } });
    await api.refused("POST", "/admin/llms", 422, { nickname: `Bad ${tag}`, provider: "openai", model_name: "x", extra_config: { api_key: "sneaky" } });
  });
});

test.describe("testing a model", () => {
  test("[LLMS-002] test a connection before and after saving; a failure says why and never shows the key", async ({ pageAs, apiAs, standins }) => {
    // No workspace credential here, so a model without a key has none to fall back on.
    const { person, api } = await freshWorkspace(standins, apiAs);
    const tag = unique("test").slice(-6);
    const secret = `sk-ant-e2e-${tag}-hidden`;
    const page = await pageAs(person);
    await page.goto(at("/admin/llms"));
    await expectRendered(page);

    // Before saving: the dialog calls the model with what's typed.
    await page.getByRole("button", { name: "Add model" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("#llm-nickname").fill(`Tested ${tag}`);
    await dialog.locator("#llm-provider").selectOption("openai");
    await expect(dialog.getByRole("button", { name: "Test connection" })).toBeDisabled();
    await dialog.locator("#llm-model").fill(`gpt-e2e-${tag}`);
    await dialog.getByRole("button", { name: "Test connection" }).click();
    // No key, and no workspace credential for OpenAI.
    await expect(dialog.getByRole("status")).toContainText("failed");
    await expect(dialog.getByRole("status")).toContainText("No API key for this OpenAI model: add one to the model or a workspace credential for the provider");
    await dialog.locator("#llm-api-key").fill(`sk-e2e-${tag}`);
    await dialog.getByRole("button", { name: "Test connection" }).click();
    await expect(dialog.getByRole("status")).toContainText("connected");
    await expect(dialog.getByRole("status")).toContainText("Reply: E2E model reply: Connection test");
    const call = await standins.waitFor("model", (e) => (e.body as { model?: string }).model === `gpt-e2e-${tag}`);
    expect(call).toMatchObject({ host: "api.openai.com", authorization: true });
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toHaveCount(0);

    // After saving: the row's test, which is remembered.
    const row = rowOf(page, `Tested ${tag}`);
    await row.getByRole("button", { name: `Test Tested ${tag}` }).click();
    await expect(page.getByRole("status")).toHaveText(new RegExp(`^Tested ${tag} answered in \\d+ ms\\.$`));
    await expect(row).toContainText(/tested /);
    const saved = (await api.get<LLM[]>("/admin/llms")).find((m) => m.nickname === `Tested ${tag}`)!;
    expect(saved).toMatchObject({ last_test_ok: true, last_test_error: null });
    expect(saved.last_tested_at).toBeTruthy();

    // A workspace credential for the provider stands in for a missing key.
    const keyless = await addModel(api, { nickname: `Keyless ${tag}`, model_name: `gpt-keyless-${tag}` });
    expect((await api.post<Tested>("/admin/llms/test", { llm_id: keyless.id }, 200)).ok).toBe(false);
    await api.post("/admin/credentials", { name: `OpenAI ${tag}`, provider: "openai", value: `sk-e2e-workspace-${tag}` }, 201);
    expect(await api.post<Tested>("/admin/llms/test", { llm_id: keyless.id }, 200)).toMatchObject({ ok: true, reply: "E2E model reply: Connection test", error: null });
    await standins.waitFor("model", (e) => (e.body as { model?: string }).model === `gpt-keyless-${tag}` && e.authorization);

    // A provider that can't be reached: the failure is kept on the row, without the key.
    const away = await addModel(api, { nickname: `Away ${tag}`, provider: "anthropic", model_name: "claude-e2e", api_key: secret });
    await page.reload();
    await expectRendered(page);
    const awayRow = rowOf(page, `Away ${tag}`);
    await awayRow.getByRole("button", { name: `Test Away ${tag}` }).click();
    await expect(page.getByRole("status")).toContainText(`Away ${tag} failed: `, { timeout: 60_000 });
    await expect(awayRow).toContainText("test failed");
    const failed = await api.get<LLM>(`/admin/llms/${away.id}`);
    expect(failed.last_test_ok).toBe(false);
    expect(failed.last_test_error).toBeTruthy();
    expect(JSON.stringify(failed)).not.toContain(secret);
    expect(await page.content()).not.toContain(secret);

    // The test endpoint checks what it's given.
    const empty = await api.raw("POST", "/admin/llms/test", { data: {} });
    expect(empty.status()).toBe(422);
    expect(await empty.json()).toEqual({ detail: "Choose a provider and a model name" });
    await api.refused("POST", "/admin/llms/test", 422, { provider: "openai", model_name: "not a name!" });
    await api.refused("POST", "/admin/llms/test", 422, { provider: "openai", model_name: "gpt-4.1", extra_config: { temperature: 1 } });
    await api.refused("POST", "/admin/llms/test", 422, { provider: "openai_compatible", model_name: "m" });
    await api.refused("POST", "/admin/llms/test", 404, { llm_id: crypto.randomUUID() });
  });
});

test.describe("keeping models", () => {
  test("[LLMS-003] edit a model (the saved key stays hidden), remove its key, duplicate it and delete it; a model in use stays", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("keep").slice(-6);
    const secret = `sk-e2e-${tag}-kept-secret`;
    const model = await addModel(admin, { nickname: `Kept ${tag}`, model_name: "gpt-4.1", api_key: secret, input_cost_per_million: 2, output_cost_per_million: 8, extra_config: { max_tokens: 2000 } });
    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/llms"));
    await expectRendered(page);
    const row = rowOf(page, `Kept ${tag}`);
    await expect(row).toContainText("$2.00 / $8.00");

    await row.getByRole("button", { name: `Edit Kept ${tag}` }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText(`Edit Kept ${tag}`)).toBeVisible();
    await expect(dialog.locator("#llm-provider")).toBeDisabled();
    await expect(dialog.locator("#llm-model")).toBeDisabled();
    await expect(dialog.getByText("Provider and model are fixed once saved. Duplicate the model to change them.")).toBeVisible();
    // The key is never sent back to the page.
    await expect(dialog.locator("#llm-api-key")).toHaveValue("");
    await expect(dialog.locator("#llm-api-key")).toHaveAttribute("placeholder", "••••••••  (saved)");
    await expect(dialog.getByText("A key is saved. Leave blank to keep it.")).toBeVisible();
    expect(await page.content()).not.toContain(secret);
    await expect(dialog.locator("#llm-extra")).toHaveValue(JSON.stringify({ max_tokens: 2000 }, null, 2));
    await dialog.locator("#llm-extra").fill("{ not json");
    await expect(dialog.getByText("Advanced settings must be valid JSON")).toBeVisible();
    await dialog.locator("#llm-extra").fill("[1, 2]");
    await expect(dialog.getByText("Advanced settings must be a JSON object")).toBeVisible();
    await dialog.locator("#llm-extra").fill('{ "temperature": 0.3 }');
    await expect(dialog.getByText("Set temperature on each agent, not on the model")).toBeVisible();
    await dialog.locator("#llm-extra").fill('{ "nonsense": 1 }');
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByText(/Extra inputs are not permitted|nonsense/)).toBeVisible();
    await dialog.locator("#llm-extra").fill('{ "max_tokens": 1000, "top_p": 0.5 }');
    await dialog.locator("#llm-nickname").fill(`Kept renamed ${tag}`);
    await dialog.locator("#llm-output-cost").fill("");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toHaveCount(0);
    const renamed = rowOf(page, `Kept renamed ${tag}`);
    await expect(renamed).toContainText("$2.00 / —");
    expect(await admin.get<LLM>(`/admin/llms/${model.id}`)).toMatchObject({ nickname: `Kept renamed ${tag}`, extra_config: { max_tokens: 1000, top_p: 0.5 }, output_cost_per_million: null, has_api_key: true, model_name: "gpt-4.1" });
    // Provider and model name can't change through the API either.
    await admin.patch(`/admin/llms/${model.id}`, { provider: "anthropic", model_name: "other" });
    expect(await admin.get<LLM>(`/admin/llms/${model.id}`)).toMatchObject({ provider: "openai", model_name: "gpt-4.1" });

    // Duplicates keep everything but the defaults, under a new nickname.
    await renamed.getByRole("button", { name: `Duplicate Kept renamed ${tag}` }).click();
    const copy = rowOf(page, `Kept renamed ${tag} (copy)`);
    await expect(copy).toBeVisible();
    await expect(copy).not.toContainText("no key");
    const second = await admin.post<LLM>(`/admin/llms/${model.id}/duplicate`, undefined, 201);
    expect(second).toMatchObject({ nickname: `Kept renamed ${tag} (copy 2)`, provider: "openai", model_name: "gpt-4.1", has_api_key: true, is_default: false, is_lite_default: false, extra_config: { max_tokens: 1000, top_p: 0.5 } });

    // Removing the saved key.
    await renamed.getByRole("button", { name: `Edit Kept renamed ${tag}` }).click();
    await dialog.getByLabel("Remove the saved key").check();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(renamed).toContainText("no key");
    expect((await admin.get<LLM>(`/admin/llms/${model.id}`)).has_api_key).toBe(false);

    // Deleting asks first; cancelling keeps it.
    page.once("dialog", (d) => void d.dismiss());
    await copy.getByRole("button", { name: `Delete Kept renamed ${tag} (copy)` }).click();
    await expect(copy).toBeVisible();
    const asked = new Promise<string>((resolve) =>
      page.once("dialog", (d) => {
        resolve(d.message());
        void d.accept();
      }),
    );
    await copy.getByRole("button", { name: `Delete Kept renamed ${tag} (copy)` }).click();
    expect(await asked).toBe(`Delete “Kept renamed ${tag} (copy)”? Its saved key is deleted too.`);
    await expect(copy).toHaveCount(0);
    await admin.delete(`/admin/llms/${second.id}`);
    await admin.refused("GET", `/admin/llms/${second.id}`, 404);
    await admin.refused("DELETE", `/admin/llms/${second.id}`, 404);

    // A model an agent uses can't be deleted.
    await newAgent(admin, { model_id: model.model_id });
    await page.reload();
    await expectRendered(page);
    await expect(renamed).toContainText("used by 1 version");
    await expect(renamed.getByRole("button", { name: `Delete Kept renamed ${tag}` })).toBeDisabled();
    const inUse = await admin.raw("DELETE", `/admin/llms/${model.id}`);
    expect(inUse.status()).toBe(409);
    expect(await inUse.json()).toEqual({ detail: "1 agent or team version uses this model. Switch them to another model first, or turn this one off." });
    expect((await admin.get<LLM>(`/admin/llms/${model.id}`)).usage_count).toBe(1);
  });

  test("[LLMS-007] builders manage models; members can't; another organization can't see them", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const builder = await apiAs("builder");
    const member = await apiAs("member");
    const other = await apiAs("otherOrgAdmin");
    const tag = unique("who").slice(-6);
    const built = await addModel(builder, { nickname: `Builder's ${tag}` });
    expect((await admin.get<LLM[]>("/admin/llms")).map((m) => m.id)).toContain(built.id);
    await builder.patch(`/admin/llms/${built.id}`, { nickname: `Builder's renamed ${tag}` });
    await builder.post("/admin/llms/test", { llm_id: built.id }, 200);
    const copy = await builder.post<LLM>(`/admin/llms/${built.id}/duplicate`, undefined, 201);
    await builder.delete(`/admin/llms/${copy.id}`);

    for (const [method, path, body] of [
      ["GET", "/admin/llms", undefined],
      ["GET", "/admin/llms/providers", undefined],
      ["GET", `/admin/llms/${built.id}`, undefined],
      ["POST", "/admin/llms", { nickname: `Member ${tag}`, provider: "openai", model_name: "gpt-4.1" }],
      ["PATCH", `/admin/llms/${built.id}`, { nickname: "Taken over" }],
      ["POST", `/admin/llms/${built.id}/duplicate`, undefined],
      ["POST", "/admin/llms/test", { llm_id: built.id }],
      ["DELETE", `/admin/llms/${built.id}`, undefined],
    ] as const) {
      await member.refused(method, path, 403, body);
    }
    for (const [method, path, body] of [
      ["GET", `/admin/llms/${built.id}`, undefined],
      ["PATCH", `/admin/llms/${built.id}`, { nickname: "Taken over" }],
      ["POST", `/admin/llms/${built.id}/duplicate`, undefined],
      ["POST", "/admin/llms/test", { llm_id: built.id }],
      ["DELETE", `/admin/llms/${built.id}`, undefined],
    ] as const) {
      await other.refused(method, path, 404, body);
    }
    expect((await other.get<LLM[]>("/admin/llms")).map((m) => m.id)).not.toContain(built.id);
    // An agent in another organization can't use it either.
    await other.refused("POST", "/admin/agents", 400, { slug: unique("theirs"), name: "Theirs", instructions: "Hi", model_id: built.model_id });
    expect((await admin.get<LLM>(`/admin/llms/${built.id}`)).nickname).toBe(`Builder's renamed ${tag}`);

    // Members are sent from the admin pages to their workspace.
    const page = await pageAs("member");
    await page.goto(at("/admin/llms"));
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at("/t/acme/chat"));
    await expect(page.getByRole("heading", { name: "LLMs", exact: true })).toHaveCount(0);
  });
});

test.describe("base URLs", () => {
  test("[LLMS-004] a base URL must be HTTPS on an allowed host; a private address is refused; providers without one ignore it", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("url").slice(-6);
    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/llms"));
    await expectRendered(page);
    await page.getByRole("button", { name: "Add model" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("#llm-nickname").fill(`Self-hosted ${tag}`);
    await dialog.locator("#llm-provider").selectOption("openai_compatible");
    await expect(dialog.getByText("Model name")).toBeVisible();
    await dialog.locator("#llm-model").fill("e2e-local-model");
    await expect(dialog.locator("#llm-base-url")).toHaveAttribute("placeholder", "https://llm.example.com/v1");
    await expect(dialog.getByText("HTTPS only, and the host must be on the workspace's allowed hosts list.")).toBeVisible();
    await expect(dialog.getByText("Optional for this provider.")).toBeVisible();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByText(`${COMPATIBLE} needs a base URL`)).toBeVisible();
    for (const url of ["http://api.e2e.example/v1", "https://llm.not-allowed.example/v1", "https://10.0.0.5/v1", "https://127.0.0.1/v1"]) {
      await dialog.locator("#llm-base-url").fill(url);
      await dialog.getByRole("button", { name: "Save" }).click();
      await expect(dialog.getByText(`Host '${new URL(url).hostname}' is not permitted: only allowlisted HTTPS hosts are allowed`, { exact: false })).toBeVisible();
    }
    await dialog.locator("#llm-base-url").fill("https://api.e2e.example/v1");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toHaveCount(0);
    const row = rowOf(page, `Self-hosted ${tag}`);
    await expect(row).toContainText(COMPATIBLE);
    await expect(row).toContainText("no key");
    const saved = (await admin.get<LLM[]>("/admin/llms")).find((m) => m.nickname === `Self-hosted ${tag}`)!;
    expect(saved).toMatchObject({ provider: "openai_compatible", base_url: "https://api.e2e.example/v1", has_api_key: false });

    // The same rules through the API.
    for (const base_url of ["http://api.e2e.example/v1", "https://llm.not-allowed.example/v1", "https://10.0.0.5/v1", "https://localhost/v1"]) {
      const refused = await admin.raw("POST", "/admin/llms", { data: { nickname: `Refused ${tag}`, provider: "openai_compatible", model_name: "m", base_url } });
      expect(refused.status(), base_url).toBe(422);
    }
    const missing = await admin.raw("POST", "/admin/llms", { data: { nickname: `Azure ${tag}`, provider: "azure_openai", model_name: "deployment" } });
    expect(await missing.json()).toEqual({ detail: "Azure OpenAI needs a base URL" });
    const outside = await admin.raw("POST", "/admin/llms", { data: { nickname: `Outside ${tag}`, provider: "openai_compatible", model_name: "m", base_url: "https://llm.not-allowed.example/v1" } });
    expect((await outside.json()).detail).toMatch(NOT_ALLOWED);
    await admin.refused("PATCH", `/admin/llms/${saved.id}`, 422, { base_url: "https://10.0.0.5/v1" });
    await admin.refused("POST", "/admin/llms", 422, { nickname: `Azure ${tag}`, provider: "azure_openai", model_name: "d", base_url: "https://api.e2e.example", extra_config: { api_version: "latest" } });
    // A provider with a fixed endpoint never keeps a base URL.
    const fixed = await addModel(admin, { nickname: `Fixed ${tag}`, base_url: "https://llm.not-allowed.example/v1" });
    expect(fixed.base_url).toBeNull();
    expect((await admin.patch<LLM>(`/admin/llms/${fixed.id}`, { base_url: "https://site.e2e.example/v1" })).base_url).toBeNull();
  });

  test("[LLMS-006] changing the base URL of a model with a saved key needs the key again", async ({ pageAs, apiAs, standins }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("move").slice(-6);
    const secret = `sk-e2e-${tag}-stays-home`;
    const model = await addModel(admin, { nickname: `Moving ${tag}`, provider: "openai_compatible", model_name: `e2e-moving-${tag}`, base_url: "https://api.e2e.example/v1", api_key: secret });
    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/llms"));
    await expectRendered(page);
    const row = rowOf(page, `Moving ${tag}`);
    await row.getByRole("button", { name: `Edit Moving ${tag}` }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.locator("#llm-base-url")).toHaveValue("https://api.e2e.example/v1");
    await dialog.locator("#llm-base-url").fill("https://site.e2e.example/v1");
    await expect(dialog.getByText("Changing the base URL needs the API key again.")).toBeVisible();
    await dialog.getByRole("button", { name: "Test connection" }).click();
    await expect(dialog.getByText("Enter the API key again to test a different base URL")).toBeVisible();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByText(KEY_AGAIN)).toBeVisible();
    // Typing the key again (for the new host) lets it through.
    await dialog.locator("#llm-api-key").fill(`sk-e2e-${tag}-for-the-new-host`);
    await expect(dialog.getByText("Changing the base URL needs the API key again.")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Test connection" }).click();
    await expect(dialog.getByRole("status")).toContainText("connected");
    await standins.waitFor("model", (e) => e.host === "site.e2e.example" && (e.body as { model?: string }).model === `e2e-moving-${tag}`);
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toHaveCount(0);
    expect(await admin.get<LLM>(`/admin/llms/${model.id}`)).toMatchObject({ base_url: "https://site.e2e.example/v1", has_api_key: true });

    // The API holds the same line, for saving and for testing.
    const refused = await admin.raw("PATCH", `/admin/llms/${model.id}`, { data: { base_url: "https://api.e2e.example/v1" } });
    expect(refused.status()).toBe(422);
    expect(await refused.json()).toEqual({ detail: KEY_AGAIN });
    const testRefused = await admin.raw("POST", "/admin/llms/test", { data: { llm_id: model.id, base_url: "https://api.e2e.example/v1" } });
    expect(testRefused.status()).toBe(422);
    expect(await testRefused.json()).toEqual({ detail: "Enter the API key again to test a different base URL" });
    // The same URL again, or dropping the key, is fine.
    await admin.patch(`/admin/llms/${model.id}`, { base_url: "https://site.e2e.example/v1" });
    expect(await admin.patch<LLM>(`/admin/llms/${model.id}`, { base_url: "https://api.e2e.example/v1", clear_api_key: true })).toMatchObject({ base_url: "https://api.e2e.example/v1", has_api_key: false });
    // Without a saved key there is nothing to protect.
    expect((await admin.patch<LLM>(`/admin/llms/${model.id}`, { base_url: "https://site.e2e.example/v1" })).base_url).toBe("https://site.e2e.example/v1");
  });
});

test.describe("models at work", () => {
  test("[LLMS-005] an agent on a workspace model runs on it; a model that's off or unknown can't be chosen", async ({ apiAs, standins }) => {
    const admin = await apiAs("tenantAdmin");
    const tag = unique("work").slice(-6);
    const own = await addModel(admin, { nickname: `Worker ${tag}`, provider: "openai_compatible", model_name: `e2e-worker-${tag}`, base_url: "https://api.e2e.example/v1" });
    const agent = await newAgent(admin, { model_id: own.model_id });
    expect(agent.draft!.model_id).toBe(own.model_id);
    await admin.post(`/admin/agents/${agent.id}/publish`, undefined, 200);
    const run = await runAgent(admin, agent.id, `#reply answered on ${tag}`);
    expect(run.status, run.body).toBe(200);
    expect(answerOf(run.events)).toBe(`answered on ${tag}`);
    const call = await standins.waitFor("model", (e) => (e.body as { model?: string }).model === `e2e-worker-${tag}`);
    expect(call.host).toBe("api.e2e.example");
    expect(call.path).toBe("/v1/chat/completions");
    // Publishing makes the draft the live version: one version uses the model.
    expect((await admin.get<LLM>(`/admin/llms/${own.id}`)).usage_count).toBe(1);

    // A model that's off can't be chosen, and one that doesn't exist neither.
    await admin.patch(`/admin/llms/${own.id}`, { active: false });
    const off = await admin.raw("POST", "/admin/agents", { data: { slug: unique("off"), name: "Off", instructions: "Hi", model_id: own.model_id } });
    expect(off.status()).toBe(400);
    expect(await off.json()).toEqual({ detail: `The model “Worker ${tag}” is turned off` });
    const unknown = await admin.raw("POST", "/admin/agents", { data: { slug: unique("unknown"), name: "Unknown", instructions: "Hi", model_id: `llm:${crypto.randomUUID()}` } });
    expect(unknown.status()).toBe(400);
    expect(await unknown.json()).toEqual({ detail: "Unknown workspace model" });
    // An agent already on it stops running until it's back on.
    const stopped = await runAgent(admin, agent.id, `#reply should not answer ${tag}`);
    expect(stopped.status === 200 ? answerOf(stopped.events) : stopped.body).not.toContain(`should not answer ${tag}`);
    await admin.patch(`/admin/llms/${own.id}`, { active: true });
    const back = await runAgent(admin, agent.id, `#reply back on ${tag}`);
    expect(answerOf(back.events)).toBe(`back on ${tag}`);
  });
});
