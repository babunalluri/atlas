/**
 * Make things to test with, through the API: published agents, teams and flows, an
 * HTTP tool, wings. Every name is unique, so tests running side by side (and runs
 * against the same servers) never collide. Runs answer from the scripted model:
 * a message `#reply TEXT` gets exactly TEXT back.
 */
import { expect } from "@playwright/test";

import { ACCOUNTS, PASSWORD, type RoleKey } from "./accounts";
import type { Api, Standins } from "./api";
import { API_URL } from "./env";

let counter = 0;

/** A short unique slug: `prefix-<time><random><n>`. */
export function unique(prefix: string): string {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}${counter}`;
}

export type Made = { id: string; slug: string; name: string };

/** A new organization's admin, signed in, with a workspace created through the API.
 * For tests that change workspace-wide settings other tests would feel. */
export async function freshWorkspace(standins: Standins, apiAs: (who: { email: string }) => Promise<Api>) {
  const person = await standins.newPerson({ platformAdmin: true });
  const api = await apiAs(person);
  const name = `Fresh Works ${person.tag}`;
  const slug = `fresh-works-${person.tag}`;
  const made = await api.post<{ id: string }>("/admin/onboarding/workspace", { name, slug }, 201);
  return { person, api, name, slug, tenantId: made.id };
}

/**
 * A new workspace whose only person is an admin with a password, so every count is
 * exact. Making a workspace doesn't make its maker one of its people, so the platform
 * admin who made it (`owner`) adds them.
 */
export async function workspaceOfOne(standins: Standins, apiAs: (who: { email: string }) => Promise<Api>) {
  const fresh = await freshWorkspace(standins, apiAs);
  const email = `admin-${fresh.person.tag}@e2e.example`;
  const made = await fresh.api.post<{ user_id: string }>(
    "/admin/users",
    { email, display_name: `Admin ${fresh.person.tag}`, role: "tenant_admin", password: PASSWORD, password_confirm: PASSWORD },
    201,
  );
  return { name: fresh.name, slug: fresh.slug, tenantId: fresh.tenantId, owner: fresh.api, ownerEmail: fresh.person.email, person: { email }, api: await apiAs({ email }), id: made.user_id };
}

/** Another person in a workspace, signed in with the seeded password. */
export async function addPerson(
  admin: Api,
  apiAs: (who: { email: string }) => Promise<Api>,
  role: "tenant_admin" | "builder" | "end_user" | "support_l1" | "support_l2" = "end_user",
  name = "Sam",
) {
  const tag = unique("p").slice(-8);
  const email = `${name.toLowerCase()}-${tag}@e2e.example`;
  const made = await admin.post<{ id: string; user_id: string }>(
    "/admin/users",
    { email, display_name: `${name} ${tag}`, role, password: PASSWORD, password_confirm: PASSWORD },
    201,
  );
  return { email, name: `${name} ${tag}`, id: made.user_id, membershipId: made.id, api: await apiAs({ email }) };
}

export async function publishedAgent(api: Api, name = "Helper Agent"): Promise<Made> {
  const slug = unique("agent");
  const agent = await api.post<{ id: string }>(
    "/admin/agents",
    { slug, name: `${name} ${slug.slice(-6)}`, instructions: "You help people." },
    201,
  );
  const published = await api.post<{ id: string; slug: string; name: string; published_version_id: string | null }>(
    `/admin/agents/${agent.id}/publish`,
    undefined,
    200,
  );
  expect(published.published_version_id).toBeTruthy();
  return { id: published.id, slug: published.slug, name: published.name };
}

export async function publishedTeam(api: Api, agentId: string, name = "Helper Team"): Promise<Made> {
  const slug = unique("team");
  const team = await api.post<{ id: string }>(
    "/admin/teams",
    { slug, name: `${name} ${slug.slice(-6)}`, member_config_ids: [agentId] },
    201,
  );
  const published = await api.post<Made & { published_version_id: string | null }>(`/admin/teams/${team.id}/publish`, undefined, 200);
  expect(published.published_version_id).toBeTruthy();
  return { id: published.id, slug: published.slug, name: published.name };
}

export async function publishedFlow(api: Api, agentId: string, name = "Helper Flow"): Promise<Made> {
  const slug = unique("flow");
  const flow = await api.post<{ id: string }>(
    "/admin/workflows",
    {
      slug,
      name: `${name} ${slug.slice(-6)}`,
      mode: "sequential",
      steps: [{ name: "Ask the agent", target_type: "agent", target_config_id: agentId }],
    },
    201,
  );
  const published = await api.post<Made & { published_version_id: string | null }>(`/admin/workflows/${flow.id}/publish`, undefined, 200);
  expect(published.published_version_id).toBeTruthy();
  return { id: published.id, slug: published.slug, name: published.name };
}

/** An active HTTP tool on the stand-in test site: `fn({ q })` echoes the query back. */
export async function echoTool(api: Api, name = "Echo"): Promise<Made & { fn: string }> {
  const slug = unique("echo");
  const tool = await api.post<Made>(
    "/admin/tools",
    {
      name: `${name} ${slug.slice(-6)}`,
      slug,
      kind: "http",
      config: {
        base_url: "https://api.e2e.example",
        method: "GET",
        path: "/api/echo",
        request_schema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      },
    },
    201,
  );
  return { id: tool.id, slug: tool.slug, name: tool.name, fn: slug.replace(/-/g, "_") };
}

export type WingMember = { target_type: "team" | "workflow" | "tool"; config_id: string };

export async function wing(
  api: Api,
  options: { name?: string; status?: "draft" | "active" | "inactive"; members?: WingMember[]; users?: string[]; designation?: string } = {},
): Promise<Made> {
  const slug = unique("wing");
  const made = await api.post<Made>(
    "/admin/wings",
    { slug, name: options.name ?? `Wing ${slug.slice(-6)}`, status: options.status ?? "active", designation: options.designation ?? "" },
    201,
  );
  if (options.members?.length) await api.put(`/admin/wings/${made.id}/members`, { members: options.members });
  if (options.users?.length) await api.put(`/admin/wings/${made.id}/users`, { user_ids: options.users });
  return made;
}

/** The sign-in user id of seeded people in their organization (what wings are assigned to). */
export async function userIds(admin: Api, ...roles: RoleKey[]): Promise<string[]> {
  const users = await admin.get<{ items?: { user_id: string; email: string | null }[] } | { user_id: string; email: string | null }[]>(
    "/admin/users?page_size=200",
  );
  const list = Array.isArray(users) ? users : users.items ?? [];
  return roles.map((role) => {
    const found = list.find((user) => user.email === ACCOUNTS[role].email);
    if (!found) throw new Error(`${role} is not in the users list`);
    return found.user_id;
  });
}

/** One server-sent event from a run: `{ event, ... }`. */
export type RunEvent = { event?: string; run_id?: string; content?: unknown; [key: string]: unknown };

export function parseEvents(text: string): RunEvent[] {
  const events: RunEvent[] = [];
  for (const frame of text.split("\n\n")) {
    const data = frame
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice(6))
      .join("\n");
    if (!data) continue;
    try {
      events.push(JSON.parse(data) as RunEvent);
    } catch {
      // A frame that isn't JSON (a keep-alive) is not an event.
    }
  }
  return events;
}

/** What a run answered: the completed run's content, or the streamed pieces joined. */
export function answerOf(events: RunEvent[]): string {
  const done = [...events].reverse().find((e) => /RunCompleted$/.test(e.event ?? "") && typeof e.content === "string");
  if (done) return done.content as string;
  return events
    .filter((e) => /RunContent$/.test(e.event ?? "") && typeof e.content === "string")
    .map((e) => e.content as string)
    .join("");
}

type RunKind = "agent" | "team" | "workflow";

function runForm(kind: RunKind, configId: string, message: string, sessionId: string): Record<string, string> {
  return {
    message,
    session_id: sessionId,
    [`${kind}_config_id`]: configId,
    stream: "true",
    background: "true",
    preview: "false",
  };
}

async function runTarget(
  api: Api,
  kind: RunKind,
  configId: string,
  message: string,
  sessionId: string,
): Promise<{ status: number; events: RunEvent[]; sessionId: string; body: string }> {
  const response = await api.raw("POST", `/v1/${kind}s/tenant-${kind}/runs`, {
    multipart: runForm(kind, configId, message, sessionId),
  });
  const body = await response.text();
  return { status: response.status(), events: response.ok() ? parseEvents(body) : [], sessionId, body };
}

/** Run a published agent as this person, the way the workspace chat does, and read every event. */
export async function runAgent(api: Api, agentId: string, message: string, sessionId: string = crypto.randomUUID()) {
  return runTarget(api, "agent", agentId, message, sessionId);
}

/** Run a published team as this person, the way the workspace chat does, and read every event. */
export async function runTeam(api: Api, teamId: string, message: string, sessionId: string = crypto.randomUUID()) {
  return runTarget(api, "team", teamId, message, sessionId);
}

/** Run a published flow as this person, the way the workspace chat does, and read every event. */
export async function runFlow(api: Api, flowId: string, message: string, sessionId: string = crypto.randomUUID()) {
  return runTarget(api, "workflow", flowId, message, sessionId);
}

/**
 * Start a run and read its events as they come, to act on it mid-way (stop it,
 * reconnect to it). `until` reads until a condition holds; `rest` reads to the end.
 */
export async function openRun(api: Api, kind: RunKind, configId: string, message: string, sessionId: string = crypto.randomUUID()) {
  const form = new FormData();
  for (const [key, value] of Object.entries(runForm(kind, configId, message, sessionId))) form.set(key, value);
  const response = await fetch(`${API_URL}/v1/${kind}s/tenant-${kind}/runs`, { method: "POST", headers: api.headers(), body: form });
  expect(response.status, await (response.ok ? Promise.resolve("") : response.text())).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const events = () => parseEvents(text);
  return {
    sessionId,
    events,
    async until(done: (events: RunEvent[]) => boolean): Promise<RunEvent[]> {
      while (!done(events())) {
        const { value, done: ended } = await reader.read();
        if (ended) break;
        text += decoder.decode(value, { stream: true });
      }
      return events();
    },
    async rest(): Promise<RunEvent[]> {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      return events();
    },
    async drop(): Promise<void> {
      await reader.cancel();
    },
  };
}
