/**
 * Support Mode (platform admins only): sign in as someone in an organization, for support.
 *
 * Pick an organization, one of its people, where to land and why. The API returns a
 * one-time link (valid a few minutes) to open in a private window; the session it starts
 * lasts at most an hour and can be ended here.
 */
import { apiFetch } from "@/lib/agentos/client";

const BASE = "/admin/platform/support-mode";
const seg = encodeURIComponent;

export type SupportTarget = "user" | "admin";
export type GrantStatus = "waiting" | "active" | "ended" | "expired" | "cancelled";

export interface SupportOrg {
  id: string;
  name: string;
  slug: string;
  /** People who can be chosen: active, not platform admins. */
  people: number;
}

export interface SupportPerson {
  id: string;
  name: string;
  email: string;
  role: string;
  /** Whether their role opens the admin console. */
  adminUi: boolean;
}

export interface SupportLink {
  id: string;
  url: string;
  expiresAt: string;
}

export interface SupportGrant {
  id: string;
  orgName: string;
  orgSlug: string;
  userEmail: string;
  userName: string;
  target: SupportTarget;
  reason: string;
  by: string;
  createdAt: string;
  expiresAt: string;
  status: GrantStatus;
  sessionEndsAt: string | null;
}

type RawPerson = { id: string; name: string; email: string; role: string; admin_ui: boolean };
type RawGrant = {
  id: string;
  org_name: string;
  org_slug: string;
  user_email: string;
  user_name: string;
  target: SupportTarget;
  reason: string;
  by: string;
  created_at: string;
  expires_at: string;
  status: GrantStatus;
  session_ends_at: string | null;
};

function mapGrant(row: RawGrant): SupportGrant {
  return {
    id: row.id,
    orgName: row.org_name,
    orgSlug: row.org_slug,
    userEmail: row.user_email,
    userName: row.user_name,
    target: row.target,
    reason: row.reason,
    by: row.by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    status: row.status,
    sessionEndsAt: row.session_ends_at,
  };
}

/** A grant that can still be ended: a link not used yet, or a live session. */
export function canEnd(grant: Pick<SupportGrant, "status">): boolean {
  return grant.status === "waiting" || grant.status === "active";
}

const ROLE_LABEL: Record<string, string> = {
  tenant_admin: "Admin",
  builder: "Builder",
  support_l1: "Support L1",
  support_l2: "Support L2",
  end_user: "Member",
};

export function roleLabel(role: string): string {
  return ROLE_LABEL[role] ?? role.replaceAll("_", " ");
}

export async function listSupportOrgs(token: string): Promise<SupportOrg[]> {
  return apiFetch<SupportOrg[]>(`${BASE}/orgs`, { accessToken: token });
}

export async function listSupportPeople(token: string, orgId: string): Promise<SupportPerson[]> {
  const rows = await apiFetch<RawPerson[]>(`${BASE}/orgs/${seg(orgId)}/people`, {
    accessToken: token,
  });
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    adminUi: row.admin_ui,
  }));
}

export async function createSupportLink(
  token: string,
  input: { orgId: string; userId: string; target: SupportTarget; reason: string },
): Promise<SupportLink> {
  const row = await apiFetch<{ id: string; url: string; expires_at: string }>(`${BASE}/links`, {
    accessToken: token,
    method: "POST",
    body: {
      org_id: input.orgId,
      user_id: input.userId,
      target: input.target,
      reason: input.reason.trim(),
    },
  });
  return { id: row.id, url: row.url, expiresAt: row.expires_at };
}

export async function listSupportGrants(token: string): Promise<SupportGrant[]> {
  return (await apiFetch<RawGrant[]>(`${BASE}/grants`, { accessToken: token })).map(mapGrant);
}

export async function endSupportGrant(token: string, id: string): Promise<SupportGrant> {
  return mapGrant(
    await apiFetch<RawGrant>(`${BASE}/grants/${seg(id)}/end`, { accessToken: token, method: "POST" }),
  );
}
