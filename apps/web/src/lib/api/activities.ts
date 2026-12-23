/** Activities (`/admin/activities`): every conversation and run in the workspace. */

import { apiFetch } from "@/lib/agentos/client";

export type ActivityStatus = "running" | "needs_input" | "completed" | "failed" | "stopped";
export type ActivityChannel =
  | "chat"
  | "widget"
  | "api"
  | "wing"
  | "email"
  | "slack"
  | "whatsapp"
  | "telegram"
  | "scheduled";
export type ActivityTargetType = "agent" | "team" | "workflow";

export const ACTIVITY_CHANNELS: Array<{ value: ActivityChannel; label: string }> = [
  { value: "chat", label: "Live chats" },
  { value: "widget", label: "Customer chat" },
  { value: "scheduled", label: "Scheduled" },
  { value: "api", label: "API" },
  { value: "wing", label: "Wing dashboards" },
  { value: "email", label: "Email" },
  { value: "slack", label: "Slack" },
  { value: "whatsapp", label: "WhatsApp" },
  { value: "telegram", label: "Telegram" },
];

export const ACTIVITY_STATUSES: Array<{ value: ActivityStatus; label: string }> = [
  { value: "running", label: "In progress" },
  { value: "needs_input", label: "Needs input" },
  { value: "completed", label: "Completed" },
  { value: "failed", label: "Failed" },
  { value: "stopped", label: "Stopped" },
];

export function channelLabel(channel: string): string {
  return ACTIVITY_CHANNELS.find((item) => item.value === channel)?.label ?? channel;
}

export function statusLabel(status: string | null): string {
  return ACTIVITY_STATUSES.find((item) => item.value === status)?.label ?? "Unknown";
}

export function statusTone(
  status: string | null,
): "success" | "warning" | "danger" | "info" | "neutral" {
  switch (status) {
    case "completed":
      return "success";
    case "running":
      return "info";
    case "needs_input":
      return "warning";
    case "failed":
      return "danger";
    default:
      return "neutral";
  }
}

export function targetTypeLabel(type: string): string {
  return type === "workflow" ? "Flow" : type === "team" ? "Team" : "Agent";
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}

export interface ActivitySummary {
  id: string;
  sessionId: string;
  name: string;
  firstMessage: string | null;
  channel: ActivityChannel | string;
  status: ActivityStatus | null;
  userId: string;
  userLabel: string;
  targetType: ActivityTargetType;
  targetId: string | null;
  targetName: string | null;
  runCount: number;
  totalTokens: number;
  durationMs: number;
  createdAt: string;
  lastActivityAt: string | null;
}

export interface ActivityCounts {
  total: number;
  running: number;
  needs_input: number;
  completed: number;
  failed: number;
  stopped: number;
}

export interface ActivityPage {
  items: ActivitySummary[];
  total: number;
  page: number;
  pageSize: number;
  counts: ActivityCounts;
}

export interface ExecutionStep {
  name: string;
  kind: string;
  status: string;
  toolName: string | null;
  arguments: string | null;
  result: string | null;
  error: string | null;
  at: string;
}

export interface ActivityRun {
  id: string;
  runId: string | null;
  name: string;
  status: string;
  message: string;
  reply: string | null;
  error: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  modelId: string | null;
  tokens: TokenUsage;
  steps: ExecutionStep[];
}

export interface ActivityFeedback {
  id: string;
  traceId: string | null;
  userLabel: string;
  rating: 1 | -1;
  comment: string | null;
  createdAt: string;
}

export interface ActivityDetail extends ActivitySummary {
  tokens: TokenUsage;
  runs: ActivityRun[];
  runsShown: number;
  feedback: ActivityFeedback[];
  pendingApprovals: number;
}

export interface ActivityFilterChoices {
  users: Array<{ id: string; label: string }>;
  targets: Array<{ type: ActivityTargetType; id: string; name: string }>;
  wings: Array<{ id: string; name: string }>;
}

export interface ActivityQuery {
  channel?: ActivityChannel;
  status?: ActivityStatus;
  userId?: string;
  targetType?: ActivityTargetType;
  targetId?: string;
  wingId?: string;
  start?: string;
  end?: string;
  q?: string;
  page?: number;
  pageSize?: number;
}

type Raw = Record<string, unknown>;

function tokens(raw: Raw | undefined): TokenUsage {
  const value = (key: string) => Number(raw?.[key] ?? 0) || 0;
  return {
    inputTokens: value("input_tokens"),
    outputTokens: value("output_tokens"),
    totalTokens: value("total_tokens"),
    cacheReadTokens: value("cache_read_tokens"),
    cacheWriteTokens: value("cache_write_tokens"),
    reasoningTokens: value("reasoning_tokens"),
  };
}

export function mapActivity(raw: Raw): ActivitySummary {
  return {
    id: String(raw.id),
    sessionId: String(raw.session_id),
    name: String(raw.name ?? ""),
    firstMessage: (raw.first_message as string | null) ?? null,
    channel: String(raw.channel ?? "chat"),
    status: (raw.status as ActivityStatus | null) ?? null,
    userId: String(raw.user_id ?? ""),
    userLabel: String(raw.user_label ?? raw.user_id ?? ""),
    targetType: (raw.target_type as ActivityTargetType) ?? "agent",
    targetId: (raw.target_id as string | null) ?? null,
    targetName: (raw.target_name as string | null) ?? null,
    runCount: Number(raw.run_count ?? 0),
    totalTokens: Number(raw.total_tokens ?? 0),
    durationMs: Number(raw.duration_ms ?? 0),
    createdAt: String(raw.created_at),
    lastActivityAt: (raw.last_activity_at as string | null) ?? null,
  };
}

function mapRun(raw: Raw): ActivityRun {
  return {
    id: String(raw.id),
    runId: (raw.run_id as string | null) ?? null,
    name: String(raw.name ?? ""),
    status: String(raw.status ?? ""),
    message: String(raw.message ?? ""),
    reply: (raw.reply as string | null) ?? null,
    error: (raw.error as string | null) ?? null,
    startedAt: String(raw.started_at),
    endedAt: (raw.ended_at as string | null) ?? null,
    durationMs: (raw.duration_ms as number | null) ?? null,
    modelId: (raw.model_id as string | null) ?? null,
    tokens: tokens(raw.tokens as Raw),
    steps: ((raw.steps as Raw[]) ?? []).map((step) => ({
      name: String(step.name ?? ""),
      kind: String(step.kind ?? ""),
      status: String(step.status ?? ""),
      toolName: (step.tool_name as string | null) ?? null,
      arguments: (step.arguments as string | null) ?? null,
      result: (step.result as string | null) ?? null,
      error: (step.error as string | null) ?? null,
      at: String(step.at),
    })),
  };
}

export function mapActivityDetail(raw: Raw): ActivityDetail {
  return {
    ...mapActivity(raw),
    tokens: tokens(raw.tokens as Raw),
    runs: ((raw.runs as Raw[]) ?? []).map(mapRun),
    runsShown: Number(raw.runs_shown ?? 0),
    feedback: ((raw.feedback as Raw[]) ?? []).map((item) => ({
      id: String(item.id),
      traceId: (item.trace_id as string | null) ?? null,
      userLabel: String(item.user_label ?? ""),
      rating: Number(item.rating) === 1 ? 1 : -1,
      comment: (item.comment as string | null) ?? null,
      createdAt: String(item.created_at),
    })),
    pendingApprovals: Number(raw.pending_approvals ?? 0),
  };
}

export const ACTIVITY_PAGE_SIZE = 25;

/** The filter bar's state (form values, all strings). */
export type ActivityFilters = {
  channel: ActivityChannel | "";
  status: ActivityStatus | "";
  userId: string;
  target: string; // "<type>:<id>"
  wingId: string;
  start: string; // yyyy-mm-dd
  end: string;
  q: string;
};

export const EMPTY_ACTIVITY_FILTERS: ActivityFilters = {
  channel: "",
  status: "",
  userId: "",
  target: "",
  wingId: "",
  start: "",
  end: "",
  q: "",
};

export function activityQueryFromFilters(
  filters: ActivityFilters,
  page: number,
): ActivityQuery {
  const [targetType, targetId] = filters.target ? filters.target.split(":") : [];
  return {
    channel: filters.channel || undefined,
    status: filters.status || undefined,
    userId: filters.userId || undefined,
    targetType: (targetType as ActivityTargetType) || undefined,
    targetId: targetId || undefined,
    wingId: filters.wingId || undefined,
    // Whole days in the viewer's time zone.
    start: filters.start ? new Date(`${filters.start}T00:00:00`).toISOString() : undefined,
    end: filters.end ? new Date(`${filters.end}T23:59:59.999`).toISOString() : undefined,
    q: filters.q || undefined,
    page,
    pageSize: ACTIVITY_PAGE_SIZE,
  };
}

export function activityQueryString(query: ActivityQuery): string {
  const params = new URLSearchParams();
  const set = (key: string, value: string | number | undefined) => {
    if (value !== undefined && value !== "") params.set(key, String(value));
  };
  set("channel", query.channel);
  set("status", query.status);
  set("user_id", query.userId);
  set("target_type", query.targetType);
  set("target_id", query.targetId);
  set("wing_id", query.wingId);
  set("start", query.start);
  set("end", query.end);
  set("q", query.q?.trim());
  set("page", query.page);
  set("page_size", query.pageSize);
  const text = params.toString();
  return text ? `?${text}` : "";
}

export async function listActivities(
  accessToken: string,
  query: ActivityQuery = {},
): Promise<ActivityPage> {
  const raw = await apiFetch<Raw>(`/admin/activities${activityQueryString(query)}`, {
    accessToken,
  });
  return {
    items: ((raw.items as Raw[]) ?? []).map(mapActivity),
    total: Number(raw.total ?? 0),
    page: Number(raw.page ?? 1),
    pageSize: Number(raw.page_size ?? 25),
    counts: raw.counts as unknown as ActivityCounts,
  };
}

export async function getActivityFilters(accessToken: string): Promise<ActivityFilterChoices> {
  const raw = await apiFetch<ActivityFilterChoices>("/admin/activities/filters", {
    accessToken,
  });
  return { users: raw.users ?? [], targets: raw.targets ?? [], wings: raw.wings ?? [] };
}

export async function getActivity(accessToken: string, id: string): Promise<ActivityDetail> {
  return mapActivityDetail(
    await apiFetch<Raw>(`/admin/activities/${encodeURIComponent(id)}`, { accessToken }),
  );
}

export async function getActivityLogs(accessToken: string, id: string): Promise<string> {
  const raw = await apiFetch<{ text: string }>(
    `/admin/activities/${encodeURIComponent(id)}/logs`,
    { accessToken },
  );
  return raw.text;
}

export async function exportActivity(accessToken: string, id: string): Promise<unknown> {
  return apiFetch<unknown>(`/admin/activities/${encodeURIComponent(id)}/export`, {
    accessToken,
  });
}

export async function renameActivity(
  accessToken: string,
  id: string,
  name: string,
): Promise<ActivitySummary> {
  return mapActivity(
    await apiFetch<Raw>(`/admin/activities/${encodeURIComponent(id)}`, {
      accessToken,
      method: "PATCH",
      body: { name: name.trim() },
    }),
  );
}

export async function stopActivity(
  accessToken: string,
  id: string,
): Promise<{ stopped: boolean; wasRunning: boolean }> {
  const raw = await apiFetch<{ stopped: boolean; was_running: boolean }>(
    `/admin/activities/${encodeURIComponent(id)}/stop`,
    { accessToken, method: "POST" },
  );
  return { stopped: raw.stopped, wasRunning: raw.was_running };
}

/** Thumbs up (1) or down (-1) on a reply in your own conversation. */
export async function giveFeedback(
  accessToken: string,
  sessionId: string,
  input: { rating: 1 | -1; runId?: string; comment?: string },
): Promise<void> {
  await apiFetch<unknown>(`/api/sessions/${encodeURIComponent(sessionId)}/feedback`, {
    accessToken,
    method: "POST",
    body: {
      rating: input.rating,
      ...(input.runId ? { run_id: input.runId } : {}),
      ...(input.comment?.trim() ? { comment: input.comment.trim() } : {}),
    },
  });
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${Math.round(value / 1000)}k`;
  return value.toLocaleString("en-US");
}

export function formatDuration(ms: number | null): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${ms} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} min ${Math.round(seconds % 60)} s`;
}
