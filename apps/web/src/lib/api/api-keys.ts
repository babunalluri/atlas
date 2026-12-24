/**
 * API keys and service accounts (admins only).
 *
 * A key acts as you (personal) or as a service account, with a role no higher than
 * what that subject holds. The key itself is returned once, when it is made.
 */
import { apiFetch } from "@/lib/agentos/client";
import type { UserWingAccess } from "@/lib/api/admin";

export type KeyRole = "end_user" | "builder" | "support_l1" | "support_l2" | "tenant_admin";
export type ServiceAccountRole = "end_user" | "builder" | "tenant_admin";
export type KeyStatus = "active" | "inactive" | "expired";

export const KEY_ROLE_LABELS: Record<KeyRole, string> = {
  end_user: "App access",
  builder: "Builder",
  support_l1: "Support · L1",
  support_l2: "Support · L2",
  tenant_admin: "Admin",
};

export const SERVICE_ACCOUNT_ROLES: Array<{ value: ServiceAccountRole; label: string; hint: string }> = [
  { value: "end_user", label: "Member", hint: "Runs the wings, teams and flows it is given." },
  { value: "builder", label: "Builder", hint: "Also builds wings, teams, flows, agents and tools." },
  { value: "tenant_admin", label: "Admin", hint: "Everything in this workspace." },
];

/** Keys that run out within this many days count as expiring soon. */
export const EXPIRING_SOON_DAYS = 7;

export interface ApiKey {
  id: string;
  description: string;
  keyPrefix: string;
  subjectType: "user" | "service_account";
  subjectId: string;
  actsAs: string;
  actsAsDetail: string;
  subjectFound: boolean;
  role: KeyRole;
  allowedRoles: KeyRole[];
  readOnly: boolean;
  mcp: boolean;
  expiresAt: string | null;
  status: KeyStatus;
  lastUsedAt: string | null;
  createdBy: string;
  createdAt: string;
}

export interface KeySubject {
  kind: "personal" | "service_account";
  id: string;
  name: string;
  allowedRoles: KeyRole[];
  isActive: boolean;
}

export interface ServiceAccount {
  id: string;
  name: string;
  handle: string;
  role: ServiceAccountRole;
  departmentId: string | null;
  departmentName: string | null;
  purpose: string;
  isActive: boolean;
  keys: number;
  activeKeys: number;
  lastUsedAt: string | null;
  wingIds: string[];
  createdBy: string;
  createdAt: string;
}

interface RawKey {
  id: string;
  description: string;
  key_prefix: string;
  subject_type: "user" | "service_account";
  subject_id: string;
  acts_as: string;
  acts_as_detail: string;
  subject_found: boolean;
  role: KeyRole;
  allowed_roles: KeyRole[];
  read_only: boolean;
  mcp: boolean;
  expires_at: string | null;
  status: KeyStatus;
  last_used_at: string | null;
  created_by: string;
  created_at: string;
}

interface RawAccount {
  id: string;
  name: string;
  handle: string;
  role: ServiceAccountRole;
  department_id: string | null;
  department_name: string | null;
  purpose: string;
  is_active: boolean;
  keys: number;
  active_keys: number;
  last_used_at: string | null;
  wing_ids: string[];
  created_by: string;
  created_at: string;
}

function mapKey(row: RawKey): ApiKey {
  return {
    id: row.id,
    description: row.description,
    keyPrefix: row.key_prefix,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    actsAs: row.acts_as,
    actsAsDetail: row.acts_as_detail,
    subjectFound: row.subject_found,
    role: row.role,
    allowedRoles: row.allowed_roles,
    readOnly: row.read_only,
    mcp: row.mcp,
    expiresAt: row.expires_at,
    status: row.status,
    lastUsedAt: row.last_used_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

function mapAccount(row: RawAccount): ServiceAccount {
  return {
    id: row.id,
    name: row.name,
    handle: row.handle,
    role: row.role,
    departmentId: row.department_id,
    departmentName: row.department_name,
    purpose: row.purpose,
    isActive: row.is_active,
    keys: row.keys,
    activeKeys: row.active_keys,
    lastUsedAt: row.last_used_at,
    wingIds: row.wing_ids,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

/** Counters for the API Keys page. */
export function keyCounts(keys: ApiKey[], now = Date.now()) {
  const soon = now + EXPIRING_SOON_DAYS * 24 * 60 * 60 * 1000;
  return {
    total: keys.length,
    active: keys.filter((key) => key.status === "active").length,
    expiringSoon: keys.filter(
      (key) =>
        key.status === "active" && key.expiresAt !== null && new Date(key.expiresAt).getTime() <= soon,
    ).length,
    expired: keys.filter((key) => key.status === "expired").length,
  };
}

// ---- API keys

export async function listApiKeys(accessToken: string): Promise<ApiKey[]> {
  return (await apiFetch<RawKey[]>("/admin/api-keys", { accessToken })).map(mapKey);
}

export async function listKeySubjects(accessToken: string): Promise<KeySubject[]> {
  const rows = await apiFetch<
    Array<{ kind: KeySubject["kind"]; id: string; name: string; allowed_roles: KeyRole[]; is_active: boolean }>
  >("/admin/api-keys/subjects", { accessToken });
  return rows.map((row) => ({
    kind: row.kind,
    id: row.id,
    name: row.name,
    allowedRoles: row.allowed_roles,
    isActive: row.is_active,
  }));
}

export interface NewApiKey {
  kind: "personal" | "service_account";
  serviceAccountId?: string | null;
  description: string;
  role: KeyRole;
  readOnly: boolean;
  mcp: boolean;
  expiresInDays: number | null;
}

export async function createApiKey(
  accessToken: string,
  input: NewApiKey,
): Promise<ApiKey & { key: string }> {
  const row = await apiFetch<RawKey & { key: string }>("/admin/api-keys", {
    accessToken,
    method: "POST",
    body: {
      kind: input.kind,
      service_account_id: input.kind === "service_account" ? input.serviceAccountId : null,
      description: input.description,
      role: input.role,
      read_only: input.readOnly,
      mcp: input.mcp,
      expires_in_days: input.expiresInDays,
    },
  });
  return { ...mapKey(row), key: row.key };
}

export interface ApiKeyPatch {
  description?: string;
  role?: KeyRole;
  readOnly?: boolean;
  mcp?: boolean;
  /** null: never expires. Leave out to keep. */
  expiresAt?: string | null;
  isActive?: boolean;
}

export async function updateApiKey(
  accessToken: string,
  keyId: string,
  patch: ApiKeyPatch,
): Promise<ApiKey> {
  const body: Record<string, unknown> = {};
  if (patch.description !== undefined) body.description = patch.description;
  if (patch.role !== undefined) body.role = patch.role;
  if (patch.readOnly !== undefined) body.read_only = patch.readOnly;
  if (patch.mcp !== undefined) body.mcp = patch.mcp;
  if (patch.expiresAt !== undefined) body.expires_at = patch.expiresAt;
  if (patch.isActive !== undefined) body.is_active = patch.isActive;
  return mapKey(
    await apiFetch<RawKey>(`/admin/api-keys/${keyId}`, { accessToken, method: "PATCH", body }),
  );
}

export async function extendApiKey(accessToken: string, keyId: string, days: number): Promise<ApiKey> {
  return mapKey(
    await apiFetch<RawKey>(`/admin/api-keys/${keyId}/extend`, {
      accessToken,
      method: "POST",
      body: { days },
    }),
  );
}

export async function revokeApiKey(accessToken: string, keyId: string): Promise<ApiKey> {
  return mapKey(
    await apiFetch<RawKey>(`/admin/api-keys/${keyId}/revoke`, { accessToken, method: "POST" }),
  );
}

export async function deleteApiKey(accessToken: string, keyId: string): Promise<void> {
  await apiFetch<void>(`/admin/api-keys/${keyId}`, { accessToken, method: "DELETE" });
}

// ---- Service accounts

export async function listServiceAccounts(accessToken: string): Promise<ServiceAccount[]> {
  return (await apiFetch<RawAccount[]>("/admin/service-accounts", { accessToken })).map(mapAccount);
}

export async function getServiceAccount(accessToken: string, accountId: string): Promise<ServiceAccount> {
  return mapAccount(await apiFetch<RawAccount>(`/admin/service-accounts/${accountId}`, { accessToken }));
}

export interface ServiceAccountInput {
  name: string;
  role: ServiceAccountRole;
  departmentId: string | null;
  purpose: string;
  wingIds: string[];
}

export async function createServiceAccount(
  accessToken: string,
  input: ServiceAccountInput,
): Promise<ServiceAccount> {
  return mapAccount(
    await apiFetch<RawAccount>("/admin/service-accounts", {
      accessToken,
      method: "POST",
      body: {
        name: input.name,
        role: input.role,
        department_id: input.departmentId,
        purpose: input.purpose,
        wing_ids: input.wingIds,
      },
    }),
  );
}

export async function updateServiceAccount(
  accessToken: string,
  accountId: string,
  patch: Partial<ServiceAccountInput> & { isActive?: boolean },
): Promise<ServiceAccount> {
  const body: Record<string, unknown> = {};
  if (patch.name !== undefined) body.name = patch.name;
  if (patch.role !== undefined) body.role = patch.role;
  if (patch.departmentId !== undefined) body.department_id = patch.departmentId;
  if (patch.purpose !== undefined) body.purpose = patch.purpose;
  if (patch.wingIds !== undefined) body.wing_ids = patch.wingIds;
  if (patch.isActive !== undefined) body.is_active = patch.isActive;
  return mapAccount(
    await apiFetch<RawAccount>(`/admin/service-accounts/${accountId}`, {
      accessToken,
      method: "PATCH",
      body,
    }),
  );
}

export async function deleteServiceAccount(accessToken: string, accountId: string): Promise<void> {
  await apiFetch<void>(`/admin/service-accounts/${accountId}`, { accessToken, method: "DELETE" });
}

export async function listServiceAccountKeys(accessToken: string, accountId: string): Promise<ApiKey[]> {
  return (
    await apiFetch<RawKey[]>(`/admin/service-accounts/${accountId}/keys`, { accessToken })
  ).map(mapKey);
}

export async function getServiceAccountWings(
  accessToken: string,
  accountId: string,
): Promise<UserWingAccess[]> {
  return apiFetch<UserWingAccess[]>(`/admin/service-accounts/${accountId}/wings`, { accessToken });
}
