/**
 * Training (`/admin/training`): turn real conversations into reviewed examples
 * that guide an agent's or team's future runs.
 */

import { apiFetch } from "@/lib/agentos/client";

export type TargetType = "agent" | "team";
export type ExampleStatus = "draft" | "approved";
export type EmbeddingFilter = "all" | "generated" | "pending";

export const MAX_QUESTION = 4000;
export const MAX_ANSWER = 12_000;
export const MAX_GUIDANCE = 2000;
/** Server thresholds: an approved example this close guides a run. */
export const VECTOR_MIN = 0.35;
export const KEYWORD_MIN = 0.34;

export interface TrainingSettings {
  use_in_runs: boolean;
  max_examples: number;
}

export interface TrainingStats {
  activities: number;
  activities_analyzed: number;
  examples: number;
  approved: number;
  drafts: number;
  with_embeddings: number;
  pending_embeddings: number;
  coverage: number;
  times_used: number;
  settings: TrainingSettings;
  embeddings_available: boolean;
}

export interface TrainingTarget {
  target_type: TargetType;
  target_id: string;
  name: string;
  wings: string[];
  activities: number;
  completed: number;
  approved: number;
  drafts: number;
}

export interface TargetActivity {
  id: string;
  name: string;
  channel: string | null;
  status: string | null;
  run_count: number;
  created_at: string;
  last_activity_at: string | null;
  thumbs_up: number;
  thumbs_down: number;
  analyzed: boolean;
  examples: number;
}

export interface TrainingExample {
  id: string;
  target_type: TargetType;
  target_id: string;
  target_name: string | null;
  source_activity_id: string | null;
  question: string;
  answer: string;
  guidance: string;
  status: ExampleStatus;
  has_embedding: boolean;
  embedding_current: boolean;
  use_count: number;
  last_used_at: string | null;
  approved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TrainingAnalysis {
  id: string;
  activity_id: string;
  summary: string;
  went_well: string[];
  to_improve: string[];
  example_count: number;
  created_at: string;
}

export interface ActivityTraining {
  analysis: TrainingAnalysis | null;
  examples: TrainingExample[];
}

export interface SearchHit extends TrainingExample {
  score: number;
  matched_by: "meaning" | "keywords";
  would_guide: boolean;
}

export interface ExampleFilters {
  target_type?: TargetType | "";
  target_id?: string;
  status?: ExampleStatus | "";
  embedding?: EmbeddingFilter;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface ExampleInput {
  target_type: TargetType;
  target_id: string;
  question: string;
  answer: string;
  guidance: string;
  status: ExampleStatus;
}

export function examplesQuery(filters: ExampleFilters): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === null || value === "" || value === "all") continue;
    params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** What's wrong with an example before it's sent, or null. Mirrors the server. */
export function exampleProblem(input: Pick<ExampleInput, "question" | "answer" | "guidance">): string | null {
  if (!input.question.trim()) return "Write the question";
  if (!input.answer.trim()) return "Write the answer";
  if (input.question.trim().length > MAX_QUESTION) return `The question is longer than ${MAX_QUESTION.toLocaleString()} characters`;
  if (input.answer.trim().length > MAX_ANSWER) return `The answer is longer than ${MAX_ANSWER.toLocaleString()} characters`;
  if (input.guidance.trim().length > MAX_GUIDANCE) return `The guidance is longer than ${MAX_GUIDANCE.toLocaleString()} characters`;
  return null;
}

export function embeddingLabel(example: Pick<TrainingExample, "has_embedding" | "embedding_current">): {
  label: string;
  tone: "success" | "warning" | "neutral";
} {
  if (example.has_embedding && example.embedding_current) return { label: "Embedded", tone: "success" };
  if (example.has_embedding) return { label: "Outdated", tone: "warning" };
  return { label: "Keywords only", tone: "neutral" };
}

/** "1 run", "3 runs". */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

export function scorePercent(score: number): string {
  return `${Math.round(Math.max(0, Math.min(1, score)) * 100)}%`;
}

export const getTrainingStats = (token: string) =>
  apiFetch<TrainingStats>("/admin/training/stats", { accessToken: token });

export const saveTrainingSettings = (token: string, body: TrainingSettings) =>
  apiFetch<TrainingSettings>("/admin/training/settings", { accessToken: token, method: "PUT", body });

export const listTrainingTargets = (token: string) =>
  apiFetch<{ items: TrainingTarget[] }>("/admin/training/targets", { accessToken: token });

export const listTargetActivities = (
  token: string,
  target: { target_type: TargetType; target_id: string },
  page: { limit?: number; offset?: number } = {},
) =>
  apiFetch<{ items: TargetActivity[]; total: number }>(
    `/admin/training/targets/${target.target_type}/${encodeURIComponent(target.target_id)}/activities${examplesQuery(page)}`,
    { accessToken: token },
  );

export const getActivityTraining = (token: string, activityId: string) =>
  apiFetch<ActivityTraining>(`/admin/training/activities/${encodeURIComponent(activityId)}`, {
    accessToken: token,
  });

export const analyzeActivity = (token: string, activityId: string) =>
  apiFetch<{ analysis: TrainingAnalysis; examples: TrainingExample[] }>("/admin/training/analyze", {
    accessToken: token,
    method: "POST",
    body: { activity_id: activityId },
  });

export const listExamples = (token: string, filters: ExampleFilters = {}) =>
  apiFetch<{ items: TrainingExample[]; total: number }>(
    `/admin/training/examples${examplesQuery(filters)}`,
    { accessToken: token },
  );

export const createExample = (token: string, body: ExampleInput) =>
  apiFetch<TrainingExample>("/admin/training/examples", { accessToken: token, method: "POST", body });

export const updateExample = (
  token: string,
  id: string,
  body: Partial<Pick<ExampleInput, "question" | "answer" | "guidance" | "status">>,
) =>
  apiFetch<TrainingExample>(`/admin/training/examples/${encodeURIComponent(id)}`, {
    accessToken: token,
    method: "PATCH",
    body,
  });

export const deleteExample = (token: string, id: string) =>
  apiFetch<void>(`/admin/training/examples/${encodeURIComponent(id)}`, {
    accessToken: token,
    method: "DELETE",
  });

export const bulkDeleteExamples = (token: string, ids: string[], embeddingsOnly = false) =>
  apiFetch<{ deleted?: number; embeddings_deleted?: number }>("/admin/training/examples/bulk-delete", {
    accessToken: token,
    method: "POST",
    body: { ids, embeddings_only: embeddingsOnly },
  });

export const setExamplesStatus = (token: string, ids: string[], status: ExampleStatus) =>
  apiFetch<{ updated: number }>("/admin/training/examples/bulk-status", {
    accessToken: token,
    method: "POST",
    body: { ids, status },
  });

/** Empty ``ids``: every example still waiting (up to 100 at a time). */
export const embedExamples = (token: string, ids: string[] = []) =>
  apiFetch<{ generated: number; pending: number }>("/admin/training/examples/embed", {
    accessToken: token,
    method: "POST",
    body: { ids },
  });

export const searchExamples = (
  token: string,
  body: { query: string; target_type?: TargetType; target_id?: string; approved_only?: boolean; limit?: number },
) =>
  apiFetch<{ mode: "meaning" | "keywords"; items: SearchHit[] }>("/admin/training/search", {
    accessToken: token,
    method: "POST",
    body,
  });
