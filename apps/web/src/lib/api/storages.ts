/**
 * Storages (`/admin/storages`): workspace databases of tables and JSON records.
 * Agents and teams use them by name when Enable storage is on; editable Python
 * tools use them as `self.storage` with their own Storage access setting.
 */

import { apiFetch } from "@/lib/agentos/client";

export type SchemaMode = "schemaless" | "schemafull";
export type StorageScope = "all" | "selected";
export type ToolStorageAccess = "none" | "read" | "write";

export const DEFAULT_QUOTA_MB = 100;
export const MAX_QUOTA_MB = 10240;
export const MAX_ATTACHED = 10;
export const TOOL_ACCESS_KEY = "storage_access";

export const FIELD_TYPES = [
  "any",
  "string",
  "number",
  "int",
  "float",
  "bool",
  "datetime",
  "object",
  "array",
] as const;

export interface Storage {
  id: string;
  name: string;
  display_name: string;
  description: string;
  schema_mode: SchemaMode;
  quota_mb: number;
  active: boolean;
  used_bytes: number;
  table_count: number;
  record_count: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface FieldSpec {
  name: string;
  type: string;
  default?: unknown;
}

export interface IndexSpec {
  name: string;
  fields: string[];
  unique: boolean;
}

export interface StorageTable {
  id: string;
  name: string;
  schema_mode: SchemaMode;
  fields: FieldSpec[];
  indexes: IndexSpec[];
  record_count: number;
  used_bytes: number;
  created_at: string;
  updated_at: string;
}

export interface UsedBy {
  id: string;
  name: string;
  kind: "agent" | "team";
  write: boolean;
}

export interface StorageDetail extends Storage {
  tables: StorageTable[];
  used_by: UsedBy[];
}

export interface StorageOption {
  id: string;
  name: string;
  display_name: string;
  description: string;
  active: boolean;
}

export interface StorageRecord {
  id: string;
  key: string;
  data: Record<string, unknown>;
  size_bytes: number;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface QueryResult {
  statement: number;
  kind: string;
  result: unknown;
  count: number;
  truncated: boolean;
  time_ms: number;
}

export interface ToolStorageSettings {
  access: ToolStorageAccess;
  scope: StorageScope;
  storage_ids: string[];
}

// ---- pure helpers (tested) ------------------------------------------------------------------

/** The storage name agents use: lowercase letters, numbers, - and _. */
export function nameFrom(displayName: string): string {
  const slug = displayName
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .replace(/-+/g, "-")
    .replace(/-$/, "");
  return slug.slice(0, 63);
}

export function nameProblem(name: string): string | null {
  if (!name.trim()) return "Give the storage a name";
  if (!/^[a-z][a-z0-9_-]{1,62}$/.test(name)) {
    return "Use 2–63 lowercase letters, numbers, - or _, starting with a letter";
  }
  return null;
}

export function tableNameProblem(name: string): string | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name)) {
    return "Use letters, numbers or _, starting with a letter or _";
  }
  return null;
}

export function fieldNameProblem(name: string): string | null {
  const parts = name.split(".");
  if (!name || parts.some((part) => !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(part))) {
    return "Use letters, numbers or _, with dots for nested fields (address.city)";
  }
  if (parts[0] === "id") return "id is the record id";
  return null;
}

export function quotaProblem(value: number): string | null {
  if (!Number.isInteger(value) || value < 1 || value > MAX_QUOTA_MB) {
    return `The quota is a whole number of MB from 1 to ${MAX_QUOTA_MB.toLocaleString()}`;
  }
  return null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** How full a storage is, 0–100. */
export function usedPercent(storage: Pick<Storage, "used_bytes" | "quota_mb">): number {
  const quota = storage.quota_mb * 1024 * 1024;
  if (quota <= 0) return 0;
  return Math.min(100, Math.round((storage.used_bytes / quota) * 1000) / 10);
}

/** A JSON object typed by an admin, or the problem with it. */
export function parseRecord(text: string): { value: Record<string, unknown> } | { problem: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { problem: `Not valid JSON: ${(error as Error).message}` };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { problem: "A record is a JSON object, like {\"name\": \"Asha\"}" };
  }
  return { value: value as Record<string, unknown> };
}

/** Query parameters typed as JSON (empty is fine), or the problem with them. */
export function parseParams(text: string): { value: Record<string, unknown> } | { problem: string } {
  if (!text.trim()) return { value: {} };
  const parsed = parseRecord(text);
  if ("problem" in parsed) return { problem: parsed.problem.replace("A record", "Parameters") };
  return parsed;
}

/** A default typed in the field form: JSON when it parses, else the text itself. */
export function parseDefault(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function fieldType(base: string, { optional, list }: { optional: boolean; list: boolean }): string {
  const inner = list ? `array<${base}>` : base;
  return optional && base !== "any" ? `option<${inner}>` : inner;
}

/** A Python tool's Storage access from its settings (missing: read every storage). */
export function toolStorageSettings(settings: Record<string, unknown> | null | undefined): ToolStorageSettings {
  const raw = (settings ?? {})[TOOL_ACCESS_KEY];
  if (!raw || typeof raw !== "object") return { access: "read", scope: "all", storage_ids: [] };
  const value = raw as Partial<ToolStorageSettings>;
  return {
    access: value.access === "none" || value.access === "write" ? value.access : "read",
    scope: value.scope === "selected" ? "selected" : "all",
    storage_ids: Array.isArray(value.storage_ids) ? value.storage_ids.map(String) : [],
  };
}

export function withToolStorageSettings(
  settings: Record<string, unknown>,
  storage: ToolStorageSettings,
): Record<string, unknown> {
  return {
    ...settings,
    [TOOL_ACCESS_KEY]: {
      access: storage.access,
      scope: storage.scope,
      storage_ids: storage.scope === "selected" ? storage.storage_ids : [],
    },
  };
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

// ---- API ------------------------------------------------------------------------------------

const base = "/admin/storages";
const enc = encodeURIComponent;

export function listStorages(accessToken: string, q = ""): Promise<Storage[]> {
  const query = q.trim() ? `?q=${enc(q.trim())}` : "";
  return apiFetch<Storage[]>(`${base}${query}`, { accessToken });
}

export function storageOptions(accessToken: string): Promise<StorageOption[]> {
  return apiFetch<StorageOption[]>(`${base}/dropdown`, { accessToken });
}

export function getStorage(accessToken: string, id: string): Promise<StorageDetail> {
  return apiFetch<StorageDetail>(`${base}/${enc(id)}`, { accessToken });
}

export function createStorage(
  accessToken: string,
  input: {
    name: string;
    display_name: string;
    description: string;
    schema_mode: SchemaMode;
    quota_mb: number;
  },
): Promise<StorageDetail> {
  return apiFetch<StorageDetail>(base, { accessToken, method: "POST", body: input });
}

export function updateStorage(
  accessToken: string,
  id: string,
  input: Partial<Pick<Storage, "display_name" | "description" | "active" | "quota_mb" | "schema_mode">>,
): Promise<StorageDetail> {
  return apiFetch<StorageDetail>(`${base}/${enc(id)}`, { accessToken, method: "PATCH", body: input });
}

export function deleteStorage(accessToken: string, id: string): Promise<void> {
  return apiFetch<void>(`${base}/${enc(id)}`, { accessToken, method: "DELETE" });
}

export function runQuery(
  accessToken: string,
  id: string,
  query: string,
  params: Record<string, unknown> = {},
): Promise<{ results: QueryResult[] }> {
  return apiFetch(`${base}/${enc(id)}/query`, {
    accessToken,
    method: "POST",
    body: { query, params },
  });
}

export function getTable(accessToken: string, id: string, table: string): Promise<StorageTable> {
  return apiFetch<StorageTable>(`${base}/${enc(id)}/tables/${enc(table)}`, { accessToken });
}

export function createTable(
  accessToken: string,
  id: string,
  input: { name: string; schema_mode: SchemaMode },
): Promise<StorageTable> {
  return apiFetch<StorageTable>(`${base}/${enc(id)}/tables`, {
    accessToken,
    method: "POST",
    body: input,
  });
}

export function updateTable(
  accessToken: string,
  id: string,
  table: string,
  schema_mode: SchemaMode,
): Promise<StorageTable> {
  return apiFetch<StorageTable>(`${base}/${enc(id)}/tables/${enc(table)}`, {
    accessToken,
    method: "PATCH",
    body: { schema_mode },
  });
}

export function deleteTable(accessToken: string, id: string, table: string): Promise<void> {
  return apiFetch<void>(`${base}/${enc(id)}/tables/${enc(table)}`, { accessToken, method: "DELETE" });
}

export function defineField(
  accessToken: string,
  id: string,
  table: string,
  input: { name: string; type: string; has_default: boolean; default?: unknown },
): Promise<StorageTable> {
  return apiFetch<StorageTable>(`${base}/${enc(id)}/tables/${enc(table)}/fields`, {
    accessToken,
    method: "POST",
    body: input,
  });
}

export function removeField(
  accessToken: string,
  id: string,
  table: string,
  field: string,
): Promise<StorageTable> {
  return apiFetch<StorageTable>(`${base}/${enc(id)}/tables/${enc(table)}/fields/${enc(field)}`, {
    accessToken,
    method: "DELETE",
  });
}

export function defineIndex(
  accessToken: string,
  id: string,
  table: string,
  input: IndexSpec,
): Promise<StorageTable> {
  return apiFetch<StorageTable>(`${base}/${enc(id)}/tables/${enc(table)}/indexes`, {
    accessToken,
    method: "POST",
    body: input,
  });
}

export function removeIndex(
  accessToken: string,
  id: string,
  table: string,
  index: string,
): Promise<StorageTable> {
  return apiFetch<StorageTable>(`${base}/${enc(id)}/tables/${enc(table)}/indexes/${enc(index)}`, {
    accessToken,
    method: "DELETE",
  });
}

export function listRecords(
  accessToken: string,
  id: string,
  table: string,
  { limit = 25, offset = 0 }: { limit?: number; offset?: number } = {},
): Promise<{ items: StorageRecord[]; total: number }> {
  return apiFetch(`${base}/${enc(id)}/tables/${enc(table)}/records?limit=${limit}&offset=${offset}`, {
    accessToken,
  });
}

export function createRecord(
  accessToken: string,
  id: string,
  table: string,
  input: { id?: string | null; data: Record<string, unknown> },
): Promise<StorageRecord> {
  return apiFetch<StorageRecord>(`${base}/${enc(id)}/tables/${enc(table)}/records`, {
    accessToken,
    method: "POST",
    body: { id: input.id?.trim() || null, data: input.data },
  });
}

export function updateRecord(
  accessToken: string,
  id: string,
  table: string,
  key: string,
  data: Record<string, unknown>,
): Promise<StorageRecord> {
  return apiFetch<StorageRecord>(`${base}/${enc(id)}/tables/${enc(table)}/records/${enc(key)}`, {
    accessToken,
    method: "PUT",
    body: { data, mode: "replace" },
  });
}

export function deleteRecord(accessToken: string, id: string, table: string, key: string): Promise<void> {
  return apiFetch<void>(`${base}/${enc(id)}/tables/${enc(table)}/records/${enc(key)}`, {
    accessToken,
    method: "DELETE",
  });
}
