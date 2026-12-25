/**
 * Make things to test with, through the API: published agents, teams and flows, an
 * HTTP tool, wings. Every name is unique, so tests running side by side (and runs
 * against the same servers) never collide. Runs answer from the scripted model:
 * a message `#reply TEXT` gets exactly TEXT back.
 */
import { expect } from "@playwright/test";

import { ACCOUNTS, type RoleKey } from "./accounts";
import type { Api } from "./api";

let counter = 0;

/** A short unique slug: `prefix-<time><random><n>`. */
export function unique(prefix: string): string {
  counter += 1;
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}${counter}`;
}

export type Made = { id: string; slug: string; name: string };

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
