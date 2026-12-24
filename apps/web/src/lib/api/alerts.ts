/**
 * Alerts: low-credit warnings for this workspace (`/admin/alerts`).
 */

import { apiFetch } from "@/lib/agentos/client";

export type Severity = "low" | "warning" | "high";

export interface Threshold {
  /** Missing on a row added in the browser; the server assigns one. */
  id?: string | null;
  severity: Severity;
  threshold: number;
  label: string;
  enabled: boolean;
}

export interface AlertEvent {
  id: string;
  threshold_id: string;
  severity: Severity;
  threshold: number;
  label: string;
  available: number;
  recipients: number;
  created_at: string;
}

export interface AlertState {
  enabled: boolean;
  thresholds: Threshold[];
  defaults: Threshold[];
  updated_at: string | null;
  status: {
    available: number | null;
    fired_threshold_ids: string[];
    fired_this_cycle: number;
    cycle_started_at: string | null;
    re_arm_mode: string;
    active_thresholds: number;
  };
  recipients: {
    admins: number;
    admins_with_email: number;
    platform: number;
    email_configured: boolean;
  };
  recent: AlertEvent[];
}

export const MAX_THRESHOLDS = 10;

export const SEVERITY_LABEL: Record<Severity, string> = {
  low: "Low priority",
  warning: "Warning",
  high: "High severity",
};

export function severityTone(severity: Severity): "info" | "warning" | "danger" {
  return severity === "high" ? "danger" : severity === "warning" ? "warning" : "info";
}

/** What's wrong with an edited list, or null. Mirrors the server's checks. */
export function thresholdProblem(rows: Threshold[]): string | null {
  if (rows.length > MAX_THRESHOLDS) return `At most ${MAX_THRESHOLDS} thresholds`;
  const seen = new Set<number>();
  for (const row of rows) {
    if (!Number.isInteger(row.threshold) || row.threshold < 0 || row.threshold > 1_000_000_000) {
      return "Thresholds are whole numbers of credits from 0 to 1,000,000,000";
    }
    if (seen.has(row.threshold)) return `Two thresholds at ${row.threshold.toLocaleString()} credits`;
    seen.add(row.threshold);
  }
  return null;
}

/** Same settings, ignoring order (the server sorts thresholds high to low). */
export function sameSettings(
  a: { enabled: boolean; thresholds: Threshold[] },
  b: { enabled: boolean; thresholds: Threshold[] },
): boolean {
  const key = (rows: Threshold[]) =>
    rows
      .map((row) =>
        JSON.stringify([row.id ?? "", row.severity, row.threshold, row.label.trim(), row.enabled]),
      )
      .sort()
      .join("|");
  return a.enabled === b.enabled && key(a.thresholds) === key(b.thresholds);
}

export function getAlerts(accessToken: string): Promise<AlertState> {
  return apiFetch("/admin/alerts", { accessToken });
}

export function saveAlerts(
  accessToken: string,
  input: { enabled: boolean; thresholds: Threshold[] },
): Promise<AlertState> {
  return apiFetch("/admin/alerts", { accessToken, method: "PUT", body: input });
}
