/**
 * Impressions (`/admin/impressions`, `/api/me/impressions`): what an agent or
 * team has learned about one person (impression, feedback and facts), used in
 * that person's later conversations when the Impressions switch is on.
 */

import { apiFetch } from "@/lib/agentos/client";

export type TargetType = "agent" | "team";

export const MAX_TEXT = 1000;
export const MAX_FACT = 500;
export const MAX_FACTS = 30;

export interface Fact {
  id: string;
  fact: string;
  origin: "learned" | "manual";
  source_activity_id: string | null;
  source_activity_name: string | null;
  created_at: string;
  updated_at: string;
}

export interface Impression {
  id: string;
  target_type: TargetType;
  target_id: string;
  target_name: string | null;
  user_id: string;
  user_label: string;
  impression: string;
  feedback: string;
  facts_count: number;
  learned_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ImpressionDetail extends Impression {
  facts: Fact[];
  impressions_on: boolean;
}

export interface ImpressionStats {
  total: number;
  with_impression: number;
  with_feedback: number;
  recent: number;
  facts: number;
}

export interface Target {
  target_type: TargetType;
  target_id: string;
  name: string;
  impressions_on: boolean;
}

export interface Person {
  user_id: string;
  label: string;
  email: string | null;
}

export interface ImpressionFilters {
  q?: string;
  target_type?: TargetType | "";
  target_id?: string;
  limit?: number;
  offset?: number;
}

// ---- pure helpers (tested) ------------------------------------------------------------------

export function impressionsQuery(filters: ImpressionFilters): string {
  const params = new URLSearchParams();
  if (filters.q?.trim()) params.set("q", filters.q.trim());
  if (filters.target_type) params.set("target_type", filters.target_type);
  if (filters.target_id) params.set("target_id", filters.target_id);
  if (filters.limit !== undefined) params.set("limit", String(filters.limit));
  if (filters.offset !== undefined) params.set("offset", String(filters.offset));
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** What the server would refuse in an impression's text, or null. */
export function textProblem(label: string, value: string, limit = MAX_TEXT): string | null {
  if (value.trim().length > limit) {
    return `${label} is longer than ${limit.toLocaleString()} characters`;
  }
  return null;
}

export function factProblem(value: string, existing: Array<Pick<Fact, "fact">> = []): string | null {
  const text = value.trim();
  if (!text) return "Write the fact";
  if (text.length > MAX_FACT) return `Keep a fact under ${MAX_FACT} characters`;
  const key = factKey(text);
  if (existing.some((item) => factKey(item.fact) === key)) return "That fact is already there";
  return null;
}

export function factKey(text: string): string {
  return text.toLowerCase().split(/\s+/).filter(Boolean).join(" ").replace(/\.+$/, "");
}

export function targetKey(target: Pick<Target, "target_type" | "target_id">): string {
  return `${target.target_type}:${target.target_id}`;
}

export function parseTargetKey(key: string): { target_type: TargetType; target_id: string } | null {
  const [type, id] = key.split(":");
  if ((type !== "agent" && type !== "team") || !id) return null;
  return { target_type: type, target_id: id };
}

export function title(row: Pick<Impression, "target_name" | "target_type" | "user_label">): string {
  const who = row.target_name ?? `A deleted ${row.target_type}`;
  return `${who}’s impression of ${row.user_label}`;
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

// ---- admin ----------------------------------------------------------------------------------

export function getImpressionStats(accessToken: string): Promise<ImpressionStats> {
  return apiFetch<ImpressionStats>("/admin/impressions/stats", { accessToken });
}

export function listImpressions(
  accessToken: string,
  filters: ImpressionFilters = {},
): Promise<{ items: Impression[]; total: number }> {
  return apiFetch(`/admin/impressions${impressionsQuery(filters)}`, { accessToken });
}

export function listTargets(accessToken: string): Promise<Target[]> {
  return apiFetch<Target[]>("/admin/impressions/targets", { accessToken });
}

export function listPeople(accessToken: string): Promise<Person[]> {
  return apiFetch<Person[]>("/admin/impressions/people", { accessToken });
}

export function getImpression(accessToken: string, id: string): Promise<ImpressionDetail> {
  return apiFetch<ImpressionDetail>(`/admin/impressions/${id}`, { accessToken });
}

export function createImpression(
  accessToken: string,
  input: {
    target_type: TargetType;
    target_id: string;
    user_id?: string | null;
    impression: string;
    feedback: string;
  },
): Promise<ImpressionDetail> {
  return apiFetch<ImpressionDetail>("/admin/impressions", {
    accessToken,
    method: "POST",
    body: { ...input, user_id: input.user_id || null },
  });
}

export function updateImpression(
  accessToken: string,
  id: string,
  input: { impression?: string; feedback?: string },
): Promise<ImpressionDetail> {
  return apiFetch<ImpressionDetail>(`/admin/impressions/${id}`, {
    accessToken,
    method: "PATCH",
    body: input,
  });
}

export function deleteImpression(accessToken: string, id: string): Promise<void> {
  return apiFetch<void>(`/admin/impressions/${id}`, { accessToken, method: "DELETE" });
}

export function addFact(accessToken: string, id: string, fact: string): Promise<Fact> {
  return apiFetch<Fact>(`/admin/impressions/${id}/facts`, {
    accessToken,
    method: "POST",
    body: { fact: fact.trim() },
  });
}

export function updateFact(
  accessToken: string,
  id: string,
  factId: string,
  fact: string,
): Promise<Fact> {
  return apiFetch<Fact>(`/admin/impressions/${id}/facts/${factId}`, {
    accessToken,
    method: "PATCH",
    body: { fact: fact.trim() },
  });
}

export function deleteFact(accessToken: string, id: string, factId: string): Promise<void> {
  return apiFetch<void>(`/admin/impressions/${id}/facts/${factId}`, {
    accessToken,
    method: "DELETE",
  });
}

/** Learn from one activity now, whatever the agent's or team's switch says. */
export function learnFromActivity(accessToken: string, activityId: string): Promise<ImpressionDetail> {
  return apiFetch<ImpressionDetail>("/admin/impressions/learn", {
    accessToken,
    method: "POST",
    body: { activity_id: activityId },
  });
}

// ---- the person themselves ------------------------------------------------------------------

export function listMyImpressions(accessToken: string): Promise<ImpressionDetail[]> {
  return apiFetch<ImpressionDetail[]>("/api/me/impressions", { accessToken });
}

export function forgetImpression(accessToken: string, id: string): Promise<void> {
  return apiFetch<void>(`/api/me/impressions/${id}`, { accessToken, method: "DELETE" });
}

export function forgetFact(accessToken: string, id: string, factId: string): Promise<void> {
  return apiFetch<void>(`/api/me/impressions/${id}/facts/${factId}`, {
    accessToken,
    method: "DELETE",
  });
}
