"use client";

import { useEffect, useRef } from "react";

import {
  formatSheetValue,
  type NiftySheetHistory,
  type NiftySheetSpec,
} from "@/lib/nifty-sheet-eval";
import { cn } from "@/lib/utils";

function sectionSortKey(sectionId: string): number {
  const parts = sectionId.split(":").map((p) => Number(p));
  if (parts.length === 3 && parts.every((n) => !Number.isNaN(n))) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  if (parts.length === 2 && parts.every((n) => !Number.isNaN(n))) {
    return parts[0] * 3600 + parts[1] * 60;
  }
  return 0;
}

/** History dump: param names across the top, one row per second (IST). */
export function NiftySheetHistoryGrid({
  history,
  specs,
  className,
}: {
  history: NiftySheetHistory | null | undefined;
  specs: NiftySheetSpec[];
  className?: string;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const sections = [...(history?.sections ?? [])].sort(
    (a, b) =>
      sectionSortKey(String(a.section_id)) -
      sectionSortKey(String(b.section_id)),
  );
  const columns = [...specs].sort((a, b) => a.row - b.row);
  const sectionCount = sections.length;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || sectionCount === 0) return;
    el.scrollTop = el.scrollHeight;
  }, [sectionCount, history?.updated_at]);

  if (!sections.length) {
    return (
      <p className={cn("px-3 py-10 text-center text-sm text-slate-muted", className)}>
        No rows yet for {history?.day || "today"}. History adds one row per second
        while the sheet stream is open.
      </p>
    );
  }

  return (
    <div
      ref={scrollRef}
      className={cn("min-h-0 flex-1 overflow-auto overscroll-contain", className)}
    >
      <table className="w-full min-w-max border-collapse text-sm">
        <thead className="sticky top-0 z-10 bg-raised shadow-sm">
          <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-slate-muted">
            <th className="sticky left-0 z-20 min-w-[5.5rem] bg-raised px-3 py-2 font-medium">
              Time
            </th>
            <th className="sticky left-[5.5rem] z-20 min-w-[4.5rem] bg-raised px-2 py-2 font-medium">
              Spot
            </th>
            {columns.map((spec) => (
              <th
                key={spec.id}
                className="min-w-[4.75rem] whitespace-nowrap px-2 py-2 text-center font-medium"
                title={spec.hint}
              >
                {spec.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sections.map((sec) => (
            <tr
              key={`${sec.section_id}-${sec.ts_ms}`}
              className="border-b border-line/60 hover:bg-raised/30"
            >
              <td
                className="sticky left-0 z-10 bg-canvas px-3 py-1.5 font-mono text-xs font-medium text-ink"
                title={sec.heading}
              >
                {sec.section_id}
              </td>
              <td className="sticky left-[5.5rem] z-10 bg-canvas px-2 py-1.5 text-center font-mono text-xs tabular-nums text-slate-muted">
                {sec.spot != null
                  ? sec.spot.toLocaleString("en-IN", { maximumFractionDigits: 1 })
                  : "—"}
              </td>
              {columns.map((spec) => {
                const raw = sec.values?.[spec.feed_key];
                const val =
                  raw === null || raw === undefined || Number.isNaN(Number(raw))
                    ? null
                    : Number(raw);
                return (
                  <td
                    key={`${sec.section_id}-${spec.id}`}
                    className="px-2 py-1.5 text-center font-mono text-xs tabular-nums text-ink"
                  >
                    {formatSheetValue(val, spec.id)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
