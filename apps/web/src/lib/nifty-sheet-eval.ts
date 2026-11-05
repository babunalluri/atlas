/** NIFTY 50 entry sheet — row rules (mirrors backend nifty_entry_sheet.py). */

export type NiftySheetRule =
  | "lt"
  | "gt"
  | "abs_lte"
  | "between"
  | "info"
  | "iv_below_day_high";

export type NiftySheetSpec = {
  row: number;
  id: string;
  label: string;
  feed_key: string;
  rule: NiftySheetRule;
  target: number;
  target_high?: number;
  gates_entry: boolean;
  hint?: string;
};

export type NiftySheetFeed = Record<string, number | null | undefined>;

export type NiftySheetRow = {
  row: number;
  id: string;
  label: string;
  value: number | null;
  target: string;
  passed: boolean | null;
  gates_entry: boolean;
  hint?: string;
};

export type NiftySheetEval = {
  rows: NiftySheetRow[];
  entry_ready: boolean;
  passed: number;
  evaluable: number;
  gates_total: number;
};

export type NiftySheetSection = {
  section_id: string;
  heading: string;
  ts_ms: number;
  spot?: number | null;
  values: Record<string, number | null>;
};

export type NiftySheetHistory = {
  ok: boolean;
  day: string;
  sections: NiftySheetSection[];
  updated_at?: number;
};

export type NiftySheetStreamPayload = {
  ok: boolean;
  error?: string;
  underlying?: { symbol: string; label: string };
  engine_enabled?: boolean;
  engine_computing?: boolean;
  feed?: NiftySheetFeed;
  specs?: NiftySheetSpec[];
  live_warnings?: string[];
  spot?: number | null;
  atm_strike?: number | null;
  ticker?: {
    path?: string;
    connected?: boolean;
    last_tick_age_s?: number | null;
  };
  stream_interval_ms?: number;
  computed_at_ms?: number;
  history?: NiftySheetHistory;
  history_days?: string[];
};

function formatTarget(spec: NiftySheetSpec): string {
  const { rule, target, target_high: high, id } = spec;
  if (rule === "iv_below_day_high") return "< today high";
  if (id === "vix_chg") return `within ±${target} pts`;
  if (rule === "lt") return `< ${target}`;
  if (rule === "gt") return `> ${target}%`;
  if (rule === "abs_lte") return `within ±${target}%`;
  if (rule === "between") return `${target} – ${high ?? target}`;
  if (rule === "info") return "live";
  return String(target);
}

function evaluateRule(
  spec: NiftySheetSpec,
  value: number | null,
  feed: NiftySheetFeed,
): boolean | null {
  const { rule, target, target_high: high, id } = spec;
  if (rule === "info") return null;
  if (value === null || Number.isNaN(value)) return null;
  if (rule === "lt") return value < target;
  if (rule === "gt") return value > target;
  if (rule === "abs_lte") return Math.abs(value) <= target;
  if (rule === "between") {
    const hi = high ?? target;
    return value >= target && value <= hi;
  }
  if (rule === "iv_below_day_high") {
    const iv = feed.iv;
    const dayHigh = feed.iv_day_high;
    if (iv == null || dayHigh == null) return null;
    return iv < dayHigh;
  }
  if (id === "vix_chg") return Math.abs(value) <= target;
  return null;
}

export function evaluateNiftySheet(
  feed: NiftySheetFeed,
  specs: NiftySheetSpec[],
): NiftySheetEval {
  let evaluable = 0;
  let passed = 0;
  let gates_total = 0;

  const rows: NiftySheetRow[] = specs.map((spec) => {
    const raw = feed[spec.feed_key];
    const value =
      raw === null || raw === undefined || Number.isNaN(Number(raw))
        ? null
        : Number(raw);
    const ok = evaluateRule(spec, value, feed);
    if (spec.gates_entry) gates_total += 1;
    let displayPassed: boolean | null = ok;
    if (spec.rule === "info") displayPassed = null;
    if (spec.gates_entry && ok !== null) {
      evaluable += 1;
      if (ok) passed += 1;
    }
    return {
      row: spec.row,
      id: spec.id,
      label: spec.label,
      value,
      target: formatTarget(spec),
      passed: displayPassed,
      gates_entry: spec.gates_entry,
      hint: spec.hint,
    };
  });

  return {
    rows,
    entry_ready: evaluable > 0 && passed === evaluable,
    passed,
    evaluable,
    gates_total,
  };
}

export function formatSheetValue(value: number | null, id: string): string {
  if (value === null || Number.isNaN(value)) return "—";
  if (id === "pcr") return value.toFixed(3);
  if (id === "ivp" || id === "oi_pct_chg") return `${value.toFixed(1)}%`;
  if (id.endsWith("_chg") && id !== "vix_chg") return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
  if (id === "vix_chg") return `${value >= 0 ? "+" : ""}${value.toFixed(2)}`;
  if (id === "ce" || id === "pe") return value.toFixed(2);
  if (id === "adx") return value.toFixed(2);
  if (id === "iv_day_high") return value.toFixed(2);
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}
