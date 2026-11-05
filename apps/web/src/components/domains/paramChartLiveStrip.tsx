/** Live market strip for Param Chart — updates from SSE ``live_metrics`` (1 Hz). */

import { cn } from "@/lib/utils";
import type { ParamChartMetricValue } from "@/lib/api/admin";

export type ParamChartLiveStripMetric = {
  id: string;
  check_no: number;
  label: string;
};

const STRIP_LABELS: Record<string, string> = {
  chk_003: "ADX",
  max_pain_check: "Max pain",
  chk_008: "PCR",
  chk_006: "ATM IV",
  chk_001: "OI",
  chk_009: "IV percentile",
};

function metricNum(value: ParamChartMetricValue | null | undefined): number | null {
  if (value == null) return null;
  const raw = value.value;
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function formatOi(value: number | null): string {
  if (value == null) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

function formatNum(value: number | null, digits = 2): string {
  if (value == null) return "—";
  if (Number.isInteger(value)) return value.toLocaleString();
  return value.toFixed(digits);
}

type Tone = "pos" | "neg" | "neutral" | "muted";

function toneClass(tone: Tone) {
  if (tone === "pos") return "text-teal";
  if (tone === "neg") return "text-rose";
  if (tone === "muted") return "text-slate-muted";
  return "text-ink";
}

function stripDisplay(
  id: string,
  value: ParamChartMetricValue | null | undefined,
): { text: string; tone: Tone; hint?: string } {
  const n = metricNum(value);
  switch (id) {
    case "chk_003":
      return {
        text: formatNum(n, 2),
        tone: n == null ? "muted" : n < 25 ? "pos" : "neg",
        hint:
          value?.hint ||
          (n != null && n >= 25 ? "Trending" : undefined),
      };
    case "max_pain_check":
      return {
        text: n != null ? String(Math.round(n)) : "—",
        tone: "neutral",
      };
    case "chk_008":
      return {
        text: formatNum(n, 2),
        tone:
          n == null
            ? "muted"
            : n >= 1.0 && n <= 1.3
              ? "pos"
              : "neutral",
      };
    case "chk_006":
      return {
        text: n != null ? `${formatNum(n, 2)}%` : "—",
        tone: "neutral",
      };
    case "chk_001":
      return { text: formatOi(n), tone: "neutral" };
    case "chk_009": {
      if (n == null) return { text: "—", tone: "muted" };
      const band =
        n >= 70 ? "High" : n <= 30 ? "Low" : n >= 50 ? "Elevated" : "Mid";
      return {
        text: `${Math.round(n)}`,
        tone: n >= 70 ? "neg" : n <= 30 ? "pos" : "neutral",
        hint: band,
      };
    }
    default:
      return { text: formatNum(n, 2), tone: "neutral" };
  }
}

export function ParamChartLiveStrip({
  metrics,
  defs,
  fetchedAt,
  streamIntervalMs = 1000,
}: {
  metrics?: Record<string, ParamChartMetricValue>;
  defs?: ParamChartLiveStripMetric[];
  fetchedAt?: number | null;
  streamIntervalMs?: number;
}) {
  const items =
    defs?.length ?
      defs.map((d) => ({
        id: d.id,
        label: STRIP_LABELS[d.id] ?? d.label,
      }))
    : Object.entries(STRIP_LABELS).map(([id, label]) => ({ id, label }));

  const hasAnyValue = items.some(({ id }) => metricNum(metrics?.[id]) != null);

  const refreshed =
    fetchedAt != null ?
      new Date(fetchedAt * 1000).toLocaleTimeString(undefined, {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    : null;

  return (
    <div className="mt-2 shrink-0 rounded-md border border-line bg-canvas/50 px-3 py-2">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-muted">
          Live params
        </span>
        <span className="text-[10px] tabular-nums text-slate-muted">
          {refreshed ? `Updated ${refreshed}` : "Waiting for stream…"}
          {streamIntervalMs ? ` · ${Math.round(streamIntervalMs / 1000)}s` : null}
          {refreshed && !hasAnyValue ?
            " · warming Signal/chain"
          : null}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3 lg:grid-cols-6">
        {items.map(({ id, label }) => {
          const live = metrics?.[id];
          const { text, tone, hint } = stripDisplay(id, live);
          return (
            <div key={id} className="flex min-w-0 items-baseline gap-1.5">
              <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide text-slate-muted">
                {label}
              </span>
              <span
                className={cn(
                  "truncate text-sm font-semibold tabular-nums",
                  toneClass(tone),
                )}
                title={live?.label ?? label}
              >
                {text}
                {hint ? (
                  <span className="ml-1 text-[10px] font-medium text-slate-muted">
                    · {hint}
                  </span>
                ) : null}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
