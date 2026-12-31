/**
 * Platform Secrets (platform admins only): secrets and variables shared by every org.
 *
 * Exposure decides who reads a value: the platform's own tools only, or org code too.
 * Secret values are write-only: the API never sends them back, and an edit without a
 * value keeps the current one.
 */
import { apiFetch } from "@/lib/agentos/client";

import type { ValueKind } from "./secrets-variables";

export type Exposure = "platform_tools" | "all_tools";

export interface PlatformTool {
  key: string;
  label: string;
}

export interface PlatformSecret {
  id: string;
  name: string;
  kind: ValueKind;
  /** Variables only; always null for a secret. */
  value: string | null;
  description: string;
  exposure: Exposure;
  /** Platform tools it is limited to; empty means all of them. */
  tools: string[];
  /** Whether an org's own value replaces it for platform tools too. */
  orgOverride: boolean;
  orgsWithOwnValue: number;
  updatedAt: string;
  updatedBy: string;
  updatedByLabel: string;
}

export interface PlatformSecretInput {
  /** Create only; a value's name can't change. */
  name?: string;
  kind?: ValueKind;
  /** Empty when editing keeps the current value. */
  value: string;
  description: string;
  exposure: Exposure;
  tools: string[];
  orgOverride: boolean;
}

type Raw = {
  id: string;
  name: string;
  kind: ValueKind;
  value: string | null;
  description: string;
  exposure: Exposure;
  tools: string[];
  org_override: boolean;
  orgs_with_own_value: number;
  updated_at: string;
  updated_by: string;
  updated_by_label: string;
};

function mapRow(row: Raw): PlatformSecret {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    value: row.kind === "variable" ? row.value : null,
    description: row.description,
    exposure: row.exposure,
    tools: row.tools,
    orgOverride: row.org_override,
    orgsWithOwnValue: row.orgs_with_own_value,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    updatedByLabel: row.updated_by_label,
  };
}

const BASE = "/admin/platform/secrets";

export async function listPlatformSecrets(accessToken: string): Promise<PlatformSecret[]> {
  return (await apiFetch<Raw[]>(BASE, { accessToken })).map(mapRow);
}

export async function listPlatformTools(accessToken: string): Promise<PlatformTool[]> {
  return apiFetch<PlatformTool[]>(`${BASE}/tools`, { accessToken });
}

/** The request body; an edit with no value leaves the current one alone. */
export function platformSecretBody(input: PlatformSecretInput, editing: boolean) {
  const shared = {
    description: input.description.trim(),
    exposure: input.exposure,
    tools: input.tools,
    org_override: input.orgOverride,
  };
  if (editing) return input.value.trim() ? { ...shared, value: input.value } : shared;
  return { ...shared, name: (input.name ?? "").trim(), kind: input.kind, value: input.value };
}

export async function createPlatformSecret(
  accessToken: string,
  input: PlatformSecretInput,
): Promise<PlatformSecret> {
  return mapRow(
    await apiFetch<Raw>(BASE, {
      accessToken,
      method: "POST",
      body: platformSecretBody(input, false),
    }),
  );
}

export async function updatePlatformSecret(
  accessToken: string,
  id: string,
  input: PlatformSecretInput,
): Promise<PlatformSecret> {
  return mapRow(
    await apiFetch<Raw>(`${BASE}/${id}`, {
      accessToken,
      method: "PUT",
      body: platformSecretBody(input, true),
    }),
  );
}

export async function deletePlatformSecret(accessToken: string, id: string): Promise<void> {
  await apiFetch<void>(`${BASE}/${id}`, { accessToken, method: "DELETE" });
}
