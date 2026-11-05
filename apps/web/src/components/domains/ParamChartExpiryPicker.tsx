"use client";

import { cn } from "@/lib/utils";
import type { ParamChartExpiryChoice } from "@/lib/api/admin";

export function ParamChartExpiryPicker({
  expiries,
  selected,
  loading,
  onSelect,
}: {
  expiries: ParamChartExpiryChoice[];
  selected: string;
  loading?: boolean;
  onSelect: (code: string) => void;
}) {
  if (!expiries.length) {
    return (
      <span className="text-[11px] text-slate-muted">
        {loading ? "Loading expiries…" : "No expiries"}
      </span>
    );
  }

  const visible = expiries.slice(0, 4);
  const rest = expiries.slice(4);

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {visible.map((exp) => {
        const active = selected === exp.code;
        return (
          <button
            key={exp.code}
            type="button"
            disabled={loading}
            onClick={() => onSelect(exp.code)}
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-[11px] font-semibold tabular-nums transition",
              active
                ? "border-[#2962ff] bg-[#2962ff]/10 text-[#2962ff]"
                : "border-line bg-raised text-slate-muted hover:text-ink",
            )}
            title={`${exp.expiry_date}${exp.fut_symbol ? ` · ${exp.fut_symbol}` : ""}`}
          >
            {exp.label}
            {exp.weekly ? " ʷ" : ""}
          </button>
        );
      })}
      {rest.length ? (
        <select
          className="max-w-[9rem] rounded-full border border-line bg-raised px-2 py-0.5 text-[11px] font-semibold"
          disabled={loading}
          value={rest.some((e) => e.code === selected) ? selected : ""}
          onChange={(e) => {
            if (e.target.value) onSelect(e.target.value);
          }}
        >
          <option value="" disabled>
            More…
          </option>
          {rest.map((exp) => (
            <option key={exp.code} value={exp.code}>
              {exp.label}
              {exp.weekly ? " ʷ" : ""} ({exp.code})
            </option>
          ))}
        </select>
      ) : null}
    </div>
  );
}
