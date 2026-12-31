/**
 * Memory (`/admin/memory`): shared memory groups of people, things and facts that
 * agents and teams learn from conversations and recall while running.
 *
 * Learning keeps what it finds as the person's own facts. A fact that would
 * help everyone waits as a share request until an admin approves it.
 */

import { apiFetch } from "@/lib/agentos/client";

export type FactScope = "shared" | "personal";
export type FactFilter = "all" | "shared" | "personal" | "requested" | "outdated";
export type ShareStatus = "none" | "requested" | "approved" | "rejected";

export const FACT_KINDS = ["preference", "correction", "decision", "procedure", "outcome", "other"] as const;
export type FactKind = (typeof FACT_KINDS)[number];
export const MAX_FACT_CHARS = 1000;
export const MAX_PROMPT_CHARS = 12_000;
export const MAX_GROUPS = 20;

export interface UsedBy {
  id: string;
  name: string;
  kind: "agent" | "team";
  learning: boolean;
  retrieval: boolean;
}

export interface MemoryGroup {
  id: string;
  slug: string;
  name: string;
  description: string;
  is_default: boolean;
  shared_facts: number;
  personal_facts: number;
  requested: number;
  outdated: number;
  entities: number;
  people: number;
  used_by: number;
  customized: boolean;
  created_at: string;
  updated_at: string;
}

export interface MemoryGroupDetail extends MemoryGroup {
  used_by_list: UsedBy[];
}

export interface GroupOption {
  id: string;
  slug: string;
  name: string;
  is_default: boolean;
}

export interface GroupSettings {
  extraction_prompt: string;
  temperature: number;
  max_response_tokens: number;
  recent_messages: number;
  chars_per_message: number;
  tool_results_per_message: number;
  chars_per_tool_result: number;
  total_excerpt_chars: number;
  max_facts: number;
  max_retrieval_chars: number;
}

export interface SettingsInfo {
  values: GroupSettings;
  defaults: GroupSettings;
  changed: Array<keyof GroupSettings>;
}

export interface MemoryFact {
  id: string;
  group_id: string;
  fact: string;
  kind: FactKind;
  subject: string | null;
  relation: string;
  object: string | null;
  scope: FactScope;
  owner_user_id: string | null;
  owner_label: string | null;
  origin: "learned" | "admin";
  source_type: "agent" | "team" | null;
  source_id: string | null;
  source_name: string | null;
  source_activity_id: string | null;
  share_status: ShareStatus;
  share_note: string;
  replaces_id: string | null;
  replaces_fact: string | null;
  share_requested_at: string | null;
  share_decided_by: string | null;
  share_decided_at: string | null;
  valid_at: string;
  invalid_at: string | null;
  embedded: boolean;
  use_count: number;
  last_used_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface ShareRequest extends MemoryFact {
  group_name: string;
}

export interface Page<T> {
  items: T[];
  total: number;
}

export interface MemoryEntity {
  id: string;
  name: string;
  kind: string;
  summary: string;
  facts: number;
  updated_at: string;
}

export interface AuditEntry {
  id: string;
  action: string;
  actor_id: string;
  actor_label: string;
  resource_type: string;
  resource_id: string | null;
  group_id: string | null;
  group_name: string | null;
  details: Record<string, unknown>;
  created_at: string;
}

export interface MyFact {
  id: string;
  fact: string;
  kind: FactKind;
  group_name: string;
  source_name: string | null;
  share_status: ShareStatus;
  created_at: string;
}

/** The ten settings, grouped and labelled as in Command's group settings page. */
export const SETTING_FIELDS: Array<{
  group: "Extraction" | "Conversation evidence" | "Retrieval";
  key: Exclude<keyof GroupSettings, "extraction_prompt">;
  label: string;
  min: number;
  max: number;
  step: number;
  hint?: string;
}> = [
  { group: "Extraction", key: "temperature", label: "Model temperature", min: 0, max: 1, step: 0.05 },
  { group: "Extraction", key: "max_response_tokens", label: "Maximum response tokens", min: 256, max: 16384, step: 1 },
  { group: "Conversation evidence", key: "recent_messages", label: "Recent messages", min: 1, max: 50, step: 1 },
  { group: "Conversation evidence", key: "chars_per_message", label: "Characters per message", min: 200, max: 20000, step: 1 },
  {
    group: "Conversation evidence",
    key: "tool_results_per_message",
    label: "Tool results per message",
    min: 0,
    max: 100,
    step: 1,
    hint: "0 leaves tool results out",
  },
  { group: "Conversation evidence", key: "chars_per_tool_result", label: "Characters per tool result", min: 100, max: 20000, step: 1 },
  { group: "Conversation evidence", key: "total_excerpt_chars", label: "Total excerpt characters", min: 1000, max: 50000, step: 1 },
  { group: "Retrieval", key: "max_facts", label: "Maximum facts per retrieval", min: 1, max: 50, step: 1 },
  { group: "Retrieval", key: "max_retrieval_chars", label: "Maximum retrieval characters", min: 500, max: 30000, step: 1 },
];

// ---- helpers --------------------------------------------------------------------------------

export function slugFrom(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 62);
  return slug.length >= 2 ? slug : `memory-${slug}`.replace(/-+$/, "");
}

export function slugProblem(slug: string): string | null {
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug)) {
    return "Use 2–63 lower-case letters, numbers or dashes, starting with a letter or number.";
  }
  return null;
}

/** Problems with the settings form, by key; empty when it can be saved. */
export function settingsProblems(values: GroupSettings): Partial<Record<keyof GroupSettings, string>> {
  const problems: Partial<Record<keyof GroupSettings, string>> = {};
  const prompt = values.extraction_prompt.trim();
  if (prompt.length < 20) problems.extraction_prompt = "Write at least 20 characters.";
  if (values.extraction_prompt.length > MAX_PROMPT_CHARS) {
    problems.extraction_prompt = `At most ${MAX_PROMPT_CHARS.toLocaleString()} characters.`;
  }
  for (const field of SETTING_FIELDS) {
    const value = values[field.key];
    if (!Number.isFinite(value) || value < field.min || value > field.max) {
      problems[field.key] = `Between ${field.min.toLocaleString()} and ${field.max.toLocaleString()}.`;
    } else if (field.step === 1 && !Number.isInteger(value)) {
      problems[field.key] = "A whole number.";
    }
  }
  return problems;
}

export function changedKeys(values: GroupSettings, saved: GroupSettings): Array<keyof GroupSettings> {
  return (Object.keys(saved) as Array<keyof GroupSettings>).filter((key) => values[key] !== saved[key]);
}

export function factStatus(fact: Pick<MemoryFact, "scope" | "share_status" | "invalid_at">): {
  label: string;
  tone: "neutral" | "success" | "warning" | "danger" | "info";
} {
  if (fact.invalid_at) return { label: "Outdated", tone: "neutral" };
  if (fact.share_status === "requested") return { label: "Waiting to be shared", tone: "warning" };
  if (fact.scope === "shared") return { label: "Shared", tone: "success" };
  if (fact.share_status === "rejected") return { label: "Personal (sharing declined)", tone: "info" };
  return { label: "Personal", tone: "info" };
}

export function auditLabel(action: string): string {
  const labels: Record<string, string> = {
    "memory.group.create": "Created the group",
    "memory.group.update": "Renamed or described the group",
    "memory.group.settings": "Changed the settings",
    "memory.group.restore_defaults": "Restored the default settings",
    "memory.group.delete": "Deleted the group",
    "memory.fact.create": "Added a fact",
    "memory.fact.update": "Edited a fact",
    "memory.fact.outdated": "Marked a fact outdated",
    "memory.fact.restore": "Restored a fact",
    "memory.fact.delete": "Deleted a fact",
    "memory.fact.forget": "Forgot their own fact",
    "memory.share.approve": "Approved sharing a fact",
    "memory.share.reject": "Declined sharing a fact",
    "memory.learn": "Learned from a conversation",
  };
  return labels[action] ?? action;
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

// ---- API ------------------------------------------------------------------------------------

const base = "/admin/memory";
const enc = encodeURIComponent;

export function listGroups(accessToken: string): Promise<MemoryGroup[]> {
  return apiFetch<MemoryGroup[]>(`${base}/groups`, { accessToken });
}

export function groupOptions(accessToken: string): Promise<GroupOption[]> {
  return apiFetch<GroupOption[]>(`${base}/dropdown`, { accessToken });
}

export function getGroup(accessToken: string, id: string): Promise<MemoryGroupDetail> {
  return apiFetch<MemoryGroupDetail>(`${base}/groups/${enc(id)}`, { accessToken });
}

export function createGroup(
  accessToken: string,
  input: { name: string; slug?: string; description: string },
): Promise<MemoryGroupDetail> {
  return apiFetch<MemoryGroupDetail>(`${base}/groups`, { accessToken, method: "POST", body: input });
}

export function updateGroup(
  accessToken: string,
  id: string,
  input: { name?: string; description?: string },
): Promise<MemoryGroupDetail> {
  return apiFetch<MemoryGroupDetail>(`${base}/groups/${enc(id)}`, {
    accessToken,
    method: "PATCH",
    body: input,
  });
}

export function deleteGroup(accessToken: string, id: string): Promise<void> {
  return apiFetch<void>(`${base}/groups/${enc(id)}`, { accessToken, method: "DELETE" });
}

export function getSettings(accessToken: string, id: string): Promise<SettingsInfo> {
  return apiFetch<SettingsInfo>(`${base}/groups/${enc(id)}/settings`, { accessToken });
}

export function saveSettings(accessToken: string, id: string, values: GroupSettings): Promise<SettingsInfo> {
  return apiFetch<SettingsInfo>(`${base}/groups/${enc(id)}/settings`, {
    accessToken,
    method: "PUT",
    body: values,
  });
}

export function restoreDefaults(accessToken: string, id: string): Promise<SettingsInfo> {
  return apiFetch<SettingsInfo>(`${base}/groups/${enc(id)}/settings`, { accessToken, method: "DELETE" });
}

export function embedGroup(accessToken: string, id: string): Promise<{ embedded: number }> {
  return apiFetch<{ embedded: number }>(`${base}/groups/${enc(id)}/embed`, { accessToken, method: "POST" });
}

export function listFacts(
  accessToken: string,
  id: string,
  filters: { q?: string; scope?: FactFilter; person?: string; entityId?: string; limit?: number; offset?: number },
): Promise<Page<MemoryFact>> {
  const params = new URLSearchParams();
  if (filters.q?.trim()) params.set("q", filters.q.trim());
  if (filters.scope && filters.scope !== "all") params.set("scope", filters.scope);
  if (filters.person) params.set("person", filters.person);
  if (filters.entityId) params.set("entity_id", filters.entityId);
  params.set("limit", String(filters.limit ?? 25));
  params.set("offset", String(filters.offset ?? 0));
  return apiFetch<Page<MemoryFact>>(`${base}/groups/${enc(id)}/facts?${params.toString()}`, { accessToken });
}

export function addFact(
  accessToken: string,
  id: string,
  input: { fact: string; kind: FactKind; subject?: string; relation?: string; object?: string },
): Promise<MemoryFact> {
  return apiFetch<MemoryFact>(`${base}/groups/${enc(id)}/facts`, { accessToken, method: "POST", body: input });
}

export function updateFact(
  accessToken: string,
  factId: string,
  input: { fact?: string; kind?: FactKind },
): Promise<MemoryFact> {
  return apiFetch<MemoryFact>(`${base}/facts/${enc(factId)}`, { accessToken, method: "PATCH", body: input });
}

export function markOutdated(accessToken: string, factId: string): Promise<MemoryFact> {
  return apiFetch<MemoryFact>(`${base}/facts/${enc(factId)}/outdated`, { accessToken, method: "POST" });
}

export function restoreFact(accessToken: string, factId: string): Promise<MemoryFact> {
  return apiFetch<MemoryFact>(`${base}/facts/${enc(factId)}/restore`, { accessToken, method: "POST" });
}

export function deleteFact(accessToken: string, factId: string): Promise<void> {
  return apiFetch<void>(`${base}/facts/${enc(factId)}`, { accessToken, method: "DELETE" });
}

export function listEntities(accessToken: string, id: string, q = ""): Promise<Page<MemoryEntity>> {
  const query = q.trim() ? `?q=${enc(q.trim())}` : "";
  return apiFetch<Page<MemoryEntity>>(`${base}/groups/${enc(id)}/entities${query}`, { accessToken });
}

export function listRequests(
  accessToken: string,
  status: "requested" | "approved" | "rejected" = "requested",
): Promise<Page<ShareRequest>> {
  return apiFetch<Page<ShareRequest>>(`${base}/requests?status=${status}`, { accessToken });
}

export function decideRequest(
  accessToken: string,
  factId: string,
  approve: boolean,
  note: string,
): Promise<ShareRequest> {
  return apiFetch<ShareRequest>(`${base}/requests/${enc(factId)}/${approve ? "approve" : "reject"}`, {
    accessToken,
    method: "POST",
    body: { note },
  });
}

export function listAudit(
  accessToken: string,
  filters: { groupId?: string; limit?: number; offset?: number } = {},
): Promise<Page<AuditEntry>> {
  const params = new URLSearchParams();
  if (filters.groupId) params.set("group_id", filters.groupId);
  params.set("limit", String(filters.limit ?? 50));
  params.set("offset", String(filters.offset ?? 0));
  return apiFetch<Page<AuditEntry>>(`${base}/audit?${params.toString()}`, { accessToken });
}

export function listMyMemory(accessToken: string): Promise<MyFact[]> {
  return apiFetch<MyFact[]>("/api/me/memory", { accessToken });
}

export function forgetMyFact(accessToken: string, factId: string): Promise<void> {
  return apiFetch<void>(`/api/me/memory/${enc(factId)}`, { accessToken, method: "DELETE" });
}
