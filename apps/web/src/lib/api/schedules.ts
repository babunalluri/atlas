/**
 * Schedules: run a team or flow on a timer.
 *
 * Admins use `/api/admin/schedules` (org schedules, plus pause/delete on
 * members' own). Members use `/api/me/schedules` for their own.
 */

import { apiFetch } from "@/lib/agentos/client";

export type TimingKind = "minutes" | "hours" | "daily" | "weekly" | "monthly" | "once" | "cron";
export type Audience = "self" | "users" | "org";
export type TargetType = "team" | "workflow";
export type RunStatus = "queued" | "running" | "completed" | "error" | "skipped";

export interface Timing {
  kind: TimingKind;
  every?: number;
  /** HH:MM, 24-hour, in the schedule's time zone. */
  time?: string;
  /** 0 = Monday … 6 = Sunday. */
  days?: number[];
  day?: number;
  /** Local date-time, YYYY-MM-DDTHH:MM. */
  run_at?: string;
  cron?: string;
}

export interface Schedule {
  id: string;
  name: string;
  scope: "org" | "user";
  owner: { user_id: string; name: string } | null;
  wing: { id: string; name: string } | null;
  target: { type: TargetType; id: string; name: string };
  audience: Audience;
  audience_user_ids: string[];
  audience_label: string;
  timing: Timing;
  timing_label: string;
  timezone: string;
  message: string;
  input_payload: Record<string, unknown>;
  enabled: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: RunStatus | null;
  last_error: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface ScheduleRun {
  id: string;
  trigger: "manual" | "cron";
  status: RunStatus;
  user: { user_id: string; name: string } | null;
  activity_id: string | null;
  error: string | null;
  reply: string | null;
  scheduled_for: string | null;
  queued_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export interface ScheduleTarget {
  target_type: TargetType;
  target_id: string;
  name: string;
  /** Admin catalog only: the wings that hold this team or flow. */
  wing_ids?: string[];
}

export interface ScheduleCatalog {
  wings: Array<{ id: string; name: string; status: string }>;
  targets: ScheduleTarget[];
}

export interface EligibleUser {
  user_id: string;
  name: string;
  email: string | null;
}

export interface TimingPreview {
  valid: boolean;
  error: string | null;
  label: string | null;
  next_runs: string[];
}

export interface ScheduleInput {
  name: string;
  wing_id?: string | null;
  target_type: TargetType;
  target_id: string;
  audience?: Audience;
  audience_user_ids?: string[];
  timing: Timing;
  timezone: string;
  message: string;
  enabled?: boolean;
}

export type ScheduleScope = "admin" | "me";

function base(scope: ScheduleScope): string {
  return scope === "admin" ? "/api/admin/schedules" : "/api/me/schedules";
}

export function listSchedules(
  token: string,
  scope: ScheduleScope,
  tab: "org" | "user" = "org",
): Promise<Schedule[]> {
  const query = scope === "admin" ? `?scope=${tab}` : "";
  return apiFetch<Schedule[]>(`${base(scope)}${query}`, { accessToken: token });
}

export function getScheduleCatalog(token: string): Promise<ScheduleCatalog> {
  return apiFetch<ScheduleCatalog>("/api/admin/schedules/targets/catalog", { accessToken: token });
}

export function listMyScheduleTargets(token: string): Promise<ScheduleTarget[]> {
  return apiFetch<ScheduleTarget[]>("/api/me/schedules/targets", { accessToken: token });
}

export function listEligibleUsers(
  token: string,
  target: { target_type: TargetType; target_id: string; wing_id?: string | null },
): Promise<EligibleUser[]> {
  const params = new URLSearchParams({
    target_type: target.target_type,
    target_id: target.target_id,
  });
  if (target.wing_id) params.set("wing_id", target.wing_id);
  return apiFetch<EligibleUser[]>(`/api/admin/schedules/eligible-users?${params}`, {
    accessToken: token,
  });
}

export function previewTiming(
  token: string,
  scope: ScheduleScope,
  timing: Timing,
  timezone: string,
): Promise<TimingPreview> {
  return apiFetch<TimingPreview>(`${base(scope)}/preview`, {
    accessToken: token,
    method: "POST",
    body: { timing, timezone },
  });
}

export function createSchedule(
  token: string,
  scope: ScheduleScope,
  input: ScheduleInput,
): Promise<Schedule> {
  return apiFetch<Schedule>(base(scope), { accessToken: token, method: "POST", body: input });
}

export function updateSchedule(
  token: string,
  scope: ScheduleScope,
  id: string,
  input: Partial<ScheduleInput>,
): Promise<Schedule> {
  return apiFetch<Schedule>(`${base(scope)}/${id}`, {
    accessToken: token,
    method: "PATCH",
    body: input,
  });
}

export function setScheduleEnabled(
  token: string,
  scope: ScheduleScope,
  id: string,
  enabled: boolean,
): Promise<Schedule> {
  return apiFetch<Schedule>(`${base(scope)}/${id}/state`, {
    accessToken: token,
    method: "POST",
    body: { enabled },
  });
}

export function runScheduleNow(
  token: string,
  scope: ScheduleScope,
  id: string,
): Promise<ScheduleRun[]> {
  return apiFetch<ScheduleRun[]>(`${base(scope)}/${id}/run`, {
    accessToken: token,
    method: "POST",
  });
}

export function listScheduleRuns(
  token: string,
  scope: ScheduleScope,
  id: string,
): Promise<ScheduleRun[]> {
  return apiFetch<ScheduleRun[]>(`${base(scope)}/${id}/runs`, { accessToken: token });
}

export async function deleteSchedule(
  token: string,
  scope: ScheduleScope,
  id: string,
): Promise<void> {
  await apiFetch<void>(`${base(scope)}/${id}`, { accessToken: token, method: "DELETE" });
}

// ------------------------------------------------------------- timing helpers

export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

function tomorrowAtNine(now: Date): string {
  const next = new Date(now);
  next.setDate(next.getDate() + 1);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}T09:00`;
}

/**
 * The timing a frequency starts with (Command's defaults). Switching from
 * minutes to hours keeps the number, as Command does.
 */
export function defaultTiming(kind: TimingKind, previous?: Timing, now = new Date()): Timing {
  switch (kind) {
    case "minutes":
      return { kind, every: previous?.every ?? 30 };
    case "hours":
      return { kind, every: previous?.every ?? 30 };
    case "daily":
      return { kind, time: previous?.time ?? "09:00" };
    case "weekly":
      return { kind, time: previous?.time ?? "09:00", days: previous?.days ?? [0] };
    case "monthly":
      return { kind, time: previous?.time ?? "09:00", day: previous?.day ?? 1 };
    case "once":
      return { kind, run_at: previous?.run_at ?? tomorrowAtNine(now) };
    case "cron":
      return { kind, cron: previous?.cron ?? "0 9 * * 1-5" };
  }
}

export function runStatusTone(
  status: RunStatus | null,
): "success" | "danger" | "warning" | "neutral" | "info" {
  if (status === "completed") return "success";
  if (status === "error") return "danger";
  if (status === "skipped") return "warning";
  if (status === "running" || status === "queued") return "info";
  return "neutral";
}

/** A fire time shown in the schedule's own time zone, e.g. "Tue 6 Jan, 09:00". */
export function formatInZone(iso: string, timezone: string): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: timezone,
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toLocaleString();
  }
}
