/**
 * Tenant isolation, checked against every route the API has (from the test-only route
 * list, so a new route is checked the day it is added). Another organization's admin
 * reaches none of an organization's things by id: reads are "not found", and no change
 * or deletion lands (each thing reads the same afterwards). Members get 403 on every
 * admin API; builders on people, billing, alerts, keys and the platform; support people
 * on everything but the support desk; organization admins on every platform API.
 *
 * Each check collects what answered otherwise, so a failure lists exactly which routes.
 */
import type { APIRequestContext } from "@playwright/test";

import type { Api } from "../../support/api";
import { addPerson, echoTool, publishedAgent, publishedFlow, publishedTeam, runTeam, unique, wing, workspaceOfOne } from "../../support/build";
import { API_URL, expect, test } from "../../support/fixtures";

type Route = { method: string; path: string };

async function allRoutes(request: APIRequestContext): Promise<Route[]> {
  const response = await request.get(`${API_URL}/e2e/routes`);
  expect(response.status()).toBe(200);
  return (await response.json()) as Route[];
}

const PARAM = /\{(\w+)\}/g;

function params(path: string): string[] {
  return [...path.matchAll(PARAM)].map((m) => m[1]);
}

/** Send one request as `api` with an empty body; the status it answered. */
async function statusOf(api: Api, route: Route, path: string): Promise<number> {
  const write = ["POST", "PUT", "PATCH"].includes(route.method);
  return (await api.raw(route.method, path, write ? { data: {} } : {})).status();
}

/** Run `check` over `items`, a few at a time. */
async function inBatches<T>(items: T[], check: (item: T) => Promise<void>, size = 6): Promise<void> {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(check));
}

/** Every route under these prefixes, filled with ids that exist nowhere: the status each answered other than 403. */
async function notRefused(api: Api, routes: Route[], under: (path: string) => boolean): Promise<string[]> {
  const nowhere = crypto.randomUUID();
  const odd: string[] = [];
  await inBatches(
    routes.filter((r) => under(r.path)),
    async (route) => {
      const status = await statusOf(api, route, route.path.replace(PARAM, nowhere));
      if (status !== 403) odd.push(`${route.method} ${route.path} → ${status}`);
    },
  );
  return odd.sort();
}

/**
 * Admin-app routes every signed-in person uses about themselves: their workspace and
 * its set-up state (where the app sends them), and changing their own password. Making
 * a first workspace is refused inside (only an organization's admin, and only while it
 * has none), which ONBOARDING_IS_REFUSED checks.
 */
const EVERYONE = new Set(["/admin/workspace", "/admin/onboarding/status", "/admin/users/me/password", "/admin/onboarding/workspace"]);
const ADMIN_API = (path: string) => (path.startsWith("/admin/") || path.startsWith("/api/admin/")) && !EVERYONE.has(path);

/** A person who already has an organization can't make another workspace for it. */
async function onboardingIsRefused(api: Api): Promise<void> {
  const tried = await api.raw("POST", "/admin/onboarding/workspace", { data: { name: "Another one", slug: unique("another") } });
  expect([403, 409]).toContain(tried.status());
}
const PLATFORM_API = (path: string) => path.startsWith("/admin/platform/");

/** One of nearly everything an organization keeps, with the ids that reach it. */
async function oneOfEverything(standins: Parameters<typeof workspaceOfOne>[0], apiAs: Parameters<typeof workspaceOfOne>[1]) {
  const ws = await workspaceOfOne(standins, apiAs);
  const api = ws.api;
  const tag = unique("iso").slice(-6).replace(/-/g, "");
  const agent = await publishedAgent(api, `Clerk ${tag}`);
  const team = await publishedTeam(api, agent.id, `Desk ${tag}`);
  const flow = await publishedFlow(api, agent.id, `Intake ${tag}`);
  const tool = await echoTool(api, `Echo ${tag}`);
  const mia = await addPerson(api, apiAs, "end_user", "Mia");
  const board = await wing(api, { members: [{ target_type: "team", config_id: team.id }], users: [mia.id] });
  const dashboard = await api.post<{ id: string }>(`/admin/wings/${board.id}/dashboards`, { name: `Board ${tag}`, html: "<p>board</p>" }, 201);
  const versionOf = async (path: string) => (await api.get<{ id: string }[]>(path))[0]?.id;
  const llm = await api.post<{ id: string }>("/admin/llms", { nickname: `Model ${tag}`, provider: "openai", model_name: "gpt-4.1-mini", api_key: `sk-${tag}` }, 201);
  const credential = await api.post<{ id: string }>("/admin/credentials", { name: `Cred ${tag}`, provider: "telegram", value: `123:${tag}` }, 201);
  const binding = await api.post<{ id: string }>("/admin/channels", { provider: "telegram", credential_id: credential.id, target_type: "team", target_config_id: team.id }, 201);
  const base = await api.post<{ id: string }>("/admin/knowledge/bases", { name: `base_${tag}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100), description: "Things only this organization keeps." }, 201);
  const storage = await api.post<{ id: string }>("/admin/storages", { name: `store_${tag}` }, 201);
  await api.post(`/admin/storages/${storage.id}/tables`, { name: "orders" }, 201);
  await api.post(`/admin/storages/${storage.id}/tables/orders/fields`, { name: "city", type: "string" }, 200);
  await api.post(`/admin/storages/${storage.id}/tables/orders/indexes`, { name: "by_city", fields: ["city"] }, 200);
  await api.post(`/admin/storages/${storage.id}/tables/orders/records`, { id: "seed", data: { city: "Pune" } }, 201);
  const group = await api.post<{ id: string }>("/admin/memory/groups", { name: `Group ${tag}` }, 201);
  const fact = await api.post<{ id: string }>(`/admin/memory/groups/${group.id}/facts`, { fact: `Doors ${tag} open at nine.` }, 201);
  const key = await api.post<{ id: string }>("/admin/api-keys", { kind: "personal", description: `key ${tag}`, role: "tenant_admin" }, 201);
  const account = await api.post<{ id: string }>("/admin/service-accounts", { name: `Robot ${tag}`, role: "end_user" }, 201);
  const department = await api.post<{ id: string }>("/admin/departments", { name: `Ops ${tag}` }, 201);
  const variable = await api.post<{ id: string }>("/admin/secrets-variables", { name: `region_${tag}`, kind: "variable", value: "eu" }, 201);
  const schedule = await api.post<{ id: string }>("/api/admin/schedules", { name: `Daily ${tag}`, target_type: "team", target_id: team.id, timing: { kind: "daily", time: "09:00" }, timezone: "UTC", message: "#reply daily" }, 201);
  const template = await api.post<{ id: string }>(`/admin/teams/${team.id}/template`, { name: `Template ${tag}` }, 201);
  const example = await api.post<{ id: string }>("/admin/training/examples", { target_type: "team", target_id: team.id, question: `Hours ${tag}?`, answer: "Nine to five." }, 201);
  const teamVersion = await versionOf(`/admin/teams/${team.id}/versions`);
  const evalDef = await api.post<{ id: string }>("/api/admin/evals", { name: `Eval ${tag}`, slug: `eval-${tag}`, target_type: "team", target_id: team.id, version_id: teamVersion, cases: [{ key: "a", name: "A", input: "#reply yes", expected_output: "yes" }] }, 201);
  const evalRun = await api.post<{ id: string }>(`/api/admin/evals/${evalDef.id}/runs`, undefined, 201);
  const learning = await api.post<{ learning_id: string }>("/api/admin/learnings", { learning_type: "user_profile", user_id: mia.id, content: { tag } }, 201);
  // A conversation of Mia's, its activity, trace and a support ticket from it.
  const sessionId = crypto.randomUUID();
  expect((await runTeam(mia.api, team.id, `#reply Kept ${tag}`, sessionId)).status).toBe(200);
  const ticket = await mia.api.post<{ id: string }>(`/api/sessions/${sessionId}/tickets`, { message: `Help ${tag}` }, 201);
  let activityId = "";
  await expect
    .poll(async () => {
      activityId = (await api.get<{ items: { id: string; session_id: string }[] }>(`/admin/activities?q=${encodeURIComponent(`Kept ${tag}`)}`)).items.find((i) => i.session_id === sessionId)?.id ?? "";
      return activityId;
    }, { timeout: 15_000 })
    .not.toBe("");
  const traceId = (await api.get<{ id: string }[]>(`/api/admin/traces?session_id=${sessionId}`))[0].id;
  const membership = (await api.get<{ items?: { id: string; user_id: string }[] } | { id: string; user_id: string }[]>("/admin/users"));
  const members = Array.isArray(membership) ? membership : (membership.items ?? []);
  const membershipId = members.find((m) => m.user_id === mia.id)?.id ?? mia.membershipId;

  const ids: Record<string, string> = {
    agent_id: agent.id,
    team_id: team.id,
    workflow_id: flow.id,
    tool_id: tool.id,
    wing_id: board.id,
    dashboard_id: dashboard.id,
    llm_id: llm.id,
    credential_id: credential.id,
    binding_id: binding.id,
    knowledge_base_id: base.id,
    storage_id: storage.id,
    table_name: "orders",
    field_name: "city",
    index_name: "by_city",
    group_id: group.id,
    fact_id: fact.id,
    key_id: key.id,
    account_id: account.id,
    department_id: department.id,
    variable_id: variable.id,
    schedule_id: schedule.id,
    template_id: template.id,
    example_id: example.id,
    definition_id: evalDef.id,
    run_id: evalRun.id,
    learning_id: learning.learning_id,
    external_session_id: sessionId,
    ticket_id: ticket.id,
    activity_id: activityId,
    trace_id: traceId,
    membership_id: membershipId,
    user_id: mia.id,
  };
  const versions: Record<string, string | undefined> = {
    agents: await versionOf(`/admin/agents/${agent.id}/versions`),
    teams: teamVersion,
    workflows: await versionOf(`/admin/workflows/${flow.id}/versions`),
    tools: await versionOf(`/admin/tools/${tool.id}/versions`),
    dashboards: await versionOf(`/admin/wings/${board.id}/dashboards/${dashboard.id}/versions`),
  };
  /** What the owner reads of each thing, to see that nothing changed. */
  const reads = [
    `/admin/agents/${agent.id}`,
    `/admin/teams/${team.id}`,
    `/admin/workflows/${flow.id}`,
    `/admin/tools/${tool.id}`,
    `/admin/wings/${board.id}`,
    `/admin/wings/${board.id}/dashboards/${dashboard.id}`,
    `/admin/llms/${llm.id}`,
    `/admin/knowledge/bases/${base.id}`,
    `/admin/storages/${storage.id}`,
    `/admin/storages/${storage.id}/tables/orders`,
    `/admin/storages/${storage.id}/tables/orders/records/seed`,
    `/admin/memory/groups/${group.id}`,
    `/admin/memory/groups/${group.id}/facts`,
    `/admin/service-accounts/${account.id}`,
    `/api/admin/schedules/${schedule.id}`,
    `/api/admin/evals/${evalDef.id}`,
    `/api/admin/learnings/${learning.learning_id}`,
    `/admin/support-tickets/${ticket.id}`,
    `/admin/users/${membershipId}`,
    "/admin/api-keys",
    "/admin/credentials",
    "/admin/channels",
    "/admin/departments",
    "/admin/secrets-variables",
    "/admin/team-templates",
    `/admin/training/examples?target_type=team&target_id=${team.id}`,
  ];
  return { ws, mia, ids, versions, reads };
}

function fillFor(path: string, ids: Record<string, string>, versions: Record<string, string | undefined>): string | null {
  let missing = false;
  const filled = path.replace(PARAM, (_, name: string) => {
    if (name === "version_id") {
      const kind = ["dashboards", "agents", "teams", "workflows", "tools"].find((k) => path.includes(`/${k}/`));
      if (kind && versions[kind]) return versions[kind];
      missing = true;
      return "";
    }
    if (name === "key" && path.includes("/records/")) return "seed";
    if (!(name in ids)) {
      missing = true;
      return "";
    }
    return encodeURIComponent(ids[name]);
  });
  return missing ? null : filled;
}

test.describe("tenant isolation", () => {
  test("[ISOLATION-001] another organization's admin reaches none of an organization's things by id: not found, and nothing changes", async ({ request, standins, apiAs }) => {
    test.setTimeout(240_000);
    const { ws, ids, versions, reads } = await oneOfEverything(standins, apiAs);
    const before = await Promise.all(reads.map(async (path) => JSON.stringify(await ws.api.get(path))));

    const outsider = await apiAs("tenantAdmin");
    const routes = (await allRoutes(request)).filter((r) => (r.path.startsWith("/admin/") && !PLATFORM_API(r.path)) || r.path.startsWith("/api/"));
    const reached: string[] = [];
    const notNotFound: string[] = [];
    const checked: string[] = [];
    await inBatches(routes, async (route) => {
      if (!params(route.path).length) return;
      const path = fillFor(route.path, ids, versions);
      if (path === null) return;
      checked.push(`${route.method} ${route.path}`);
      const status = await statusOf(outsider, route, path);
      if (status < 400) reached.push(`${route.method} ${route.path} → ${status}`);
      else if (route.method === "GET" && status !== 404) notNotFound.push(`${route.method} ${route.path} → ${status}`);
    });
    expect(checked.length).toBeGreaterThan(150);
    expect(reached.sort()).toEqual([]);
    expect(notNotFound.sort()).toEqual([]);

    // Whatever the outsider tried, everything reads the same to its owner.
    const after = await Promise.all(reads.map(async (path) => JSON.stringify(await ws.api.get(path))));
    for (const [index, path] of reads.entries()) expect(after[index], path).toBe(before[index]);

    // And its owner can still remove them: the channel, then the credential it used.
    await ws.api.delete(`/admin/channels/${ids.binding_id}`, 204);
    await ws.api.delete(`/admin/credentials/${ids.credential_id}`, 204);
    const credentials = await ws.api.get<{ id: string }[]>("/admin/credentials");
    expect(credentials.map((c) => c.id)).not.toContain(ids.credential_id);
  });

  test("[ISOLATION-002] members get 403 on every admin API", async ({ request, standins, apiAs }) => {
    test.setTimeout(180_000);
    const ws = await workspaceOfOne(standins, apiAs);
    const mia = await addPerson(ws.api, apiAs, "end_user", "Mia");
    expect(await notRefused(mia.api, await allRoutes(request), ADMIN_API)).toEqual([]);
    await onboardingIsRefused(mia.api);
  });

  test("[ISOLATION-003] builders get 403 on people, billing, alerts, keys and the platform", async ({ request, standins, apiAs }) => {
    test.setTimeout(180_000);
    const ws = await workspaceOfOne(standins, apiAs);
    const bo = await addPerson(ws.api, apiAs, "builder", "Bo");
    // Departments group wings, which builders make; people are the users and service accounts.
    const off = ["/admin/users", "/admin/service-accounts", "/admin/billing", "/admin/alerts", "/admin/api-keys", "/admin/platform/"];
    expect(await notRefused(bo.api, await allRoutes(request), (path) => off.some((prefix) => path.startsWith(prefix)) && !EVERYONE.has(path))).toEqual([]);
  });

  test("[ISOLATION-004] support people get 403 on everything but the support desk", async ({ request, standins, apiAs }) => {
    test.setTimeout(240_000);
    const ws = await workspaceOfOne(standins, apiAs);
    const routes = await allRoutes(request);
    const desk = (path: string) => path.startsWith("/admin/support-tickets");
    for (const role of ["support_l1", "support_l2"] as const) {
      const person = await addPerson(ws.api, apiAs, role, role === "support_l1" ? "Sue" : "Sal");
      expect(await notRefused(person.api, routes, (path) => ADMIN_API(path) && !desk(path)), role).toEqual([]);
      await onboardingIsRefused(person.api);
    }
  });

  test("[ISOLATION-005] organization admins get 403 on every platform API", async ({ request, standins, apiAs }) => {
    test.setTimeout(120_000);
    const ws = await workspaceOfOne(standins, apiAs);
    expect(await notRefused(ws.api, await allRoutes(request), PLATFORM_API)).toEqual([]);
  });
});
