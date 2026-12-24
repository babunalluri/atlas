/**
 * Secrets & Variables (admins and builders): the org's values for its Python tools.
 *
 * A tool reads them by name as `self.pv["NAME"]` or `ctx.settings["NAME"]`, and gets only
 * the ones its code names. Secret values are write-only: the API never sends them back.
 */
import { apiFetch } from "@/lib/agentos/client";

export type ValueKind = "secret" | "variable";

export interface OrgValue {
  id: string;
  name: string;
  kind: ValueKind;
  /** Variables only; always null for a secret. */
  value: string | null;
  updatedAt: string;
  updatedBy: string;
  updatedByLabel: string;
  overridesPlatform: boolean;
}

export interface PlatformValue {
  name: string;
  kind: ValueKind;
  description: string;
  exposure: "platform_tools" | "all_tools";
  /** Whether this org's own value also replaces it for platform tools. */
  orgOverride: boolean;
  overridden: boolean;
  overrideId: string | null;
  updatedAt: string;
}

/** Starts with a letter or underscore; then letters, numbers, underscores and hyphens. */
export const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
export const NAME_RULE =
  "Start with a letter or underscore; use only letters, numbers, underscores and hyphens.";
const RESERVED = new Set(["storage_access"]);

/** Why a name can't be used, or null when it can. */
export function nameProblem(name: string, taken: string[] = []): string | null {
  const cleaned = name.trim();
  if (!cleaned) return "Enter a name.";
  if (!NAME_PATTERN.test(cleaned)) return NAME_RULE;
  if (RESERVED.has(cleaned.toLowerCase())) return `${cleaned} is reserved.`;
  if (taken.some((other) => other.toLowerCase() === cleaned.toLowerCase())) {
    return `${cleaned} already exists.`;
  }
  return null;
}

/** How a Python tool reads this value. */
export function codeFor(name: string): string {
  return `self.pv["${name}"]`;
}

type RawValue = {
  id: string;
  name: string;
  kind: ValueKind;
  value: string | null;
  updated_at: string;
  updated_by: string;
  updated_by_label: string;
  overrides_platform: boolean;
};

function mapValue(row: RawValue): OrgValue {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    value: row.kind === "variable" ? row.value : null,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    updatedByLabel: row.updated_by_label,
    overridesPlatform: row.overrides_platform,
  };
}

const BASE = "/admin/secrets-variables";

export async function listOrgValues(accessToken: string): Promise<OrgValue[]> {
  return (await apiFetch<RawValue[]>(BASE, { accessToken })).map(mapValue);
}

export async function listPlatformValues(accessToken: string): Promise<PlatformValue[]> {
  const rows = await apiFetch<
    Array<{
      name: string;
      kind: ValueKind;
      description: string;
      exposure: PlatformValue["exposure"];
      org_override: boolean;
      overridden: boolean;
      override_id: string | null;
      updated_at: string;
    }>
  >(`${BASE}/platform`, { accessToken });
  return rows.map((row) => ({
    name: row.name,
    kind: row.kind,
    description: row.description,
    exposure: row.exposure,
    orgOverride: row.org_override,
    overridden: row.overridden,
    overrideId: row.override_id,
    updatedAt: row.updated_at,
  }));
}

export async function createOrgValue(
  accessToken: string,
  input: { name: string; kind: ValueKind; value: string },
): Promise<OrgValue> {
  return mapValue(
    await apiFetch<RawValue>(BASE, {
      accessToken,
      method: "POST",
      body: { name: input.name.trim(), kind: input.kind, value: input.value },
    }),
  );
}

export async function updateOrgValue(
  accessToken: string,
  id: string,
  value: string,
): Promise<OrgValue> {
  return mapValue(
    await apiFetch<RawValue>(`${BASE}/${id}`, {
      accessToken,
      method: "PUT",
      body: { value },
    }),
  );
}

export async function deleteOrgValue(accessToken: string, id: string): Promise<void> {
  await apiFetch<void>(`${BASE}/${id}`, { accessToken, method: "DELETE" });
}
