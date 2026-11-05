"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { NiftySheetHistoryGrid } from "@/components/domains/NiftySheetHistoryGrid";
import { streamNiftySheet } from "@/lib/api/nifty-sheet-stream";
import {
  evaluateNiftySheet,
  formatSheetValue,
  type NiftySheetEval,
  type NiftySheetSpec,
  type NiftySheetStreamPayload,
} from "@/lib/nifty-sheet-eval";
import { isRateLimited, nextStreamBackoffMs } from "@/lib/api/rate-limit";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn } from "@/lib/utils";

function StatusCell({ passed }: { passed: boolean | null }) {
  if (passed === null) {
    return (
      <span className="inline-block min-w-[4.5rem] text-center font-mono text-xs text-slate-muted">
        —
      </span>
    );
  }
  return (
    <span
      className={cn(
        "inline-block min-w-[4.5rem] rounded px-2 py-0.5 text-center font-mono text-xs font-semibold",
        passed
          ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
          : "bg-rose-500/15 text-rose-600 dark:text-rose-400",
      )}
    >
      {passed ? "PASS" : "FAIL"}
    </span>
  );
}

export function NiftyEntrySheetPanel({ active = true }: { active?: boolean }) {
  const { getAccessToken, isLoaded, isSignedIn } = useAgentOsToken();
  const [payload, setPayload] = useState<NiftySheetStreamPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [view, setView] = useState<"live" | "history">("live");
  const abortRef = useRef<AbortController | null>(null);

  const specs = useMemo(
    () => (payload?.specs?.length ? payload.specs : []) as NiftySheetSpec[],
    [payload?.specs],
  );

  const evaluation: NiftySheetEval | null = useMemo(() => {
    if (!payload?.feed || !specs.length) return null;
    return evaluateNiftySheet(payload.feed, specs);
  }, [payload?.feed, specs]);

  useEffect(() => {
    if (!active || !isLoaded || !isSignedIn) return;

    const ac = new AbortController();
    abortRef.current?.abort();
    abortRef.current = ac;
    let cancelled = false;

    (async () => {
      let delayMs = 1000;
      while (!cancelled && !ac.signal.aborted) {
        try {
          await streamNiftySheet({
            accessToken: await getAccessToken(),
            signal: ac.signal,
            onFrame: (frame) => {
              if (!cancelled) {
                setPayload(frame);
                setConnected(true);
                setError(null);
              }
            },
          });
          if (cancelled || ac.signal.aborted) return;
          delayMs = 1000;
        } catch (err) {
          if (cancelled || ac.signal.aborted) return;
          const msg =
            err instanceof Error ? err.message : "NIFTY sheet stream failed";
          if (isRateLimited(msg)) {
            delayMs = nextStreamBackoffMs(delayMs);
          } else {
            setError(msg);
            setConnected(false);
            delayMs = 3000;
          }
        }
        await new Promise((r) => setTimeout(r, delayMs));
      }
    })();

    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [active, getAccessToken, isLoaded, isSignedIn]);

  const entryReady = evaluation?.entry_ready ?? false;
  const spot = payload?.spot;
  const tickerPath = payload?.ticker?.path ?? "—";
  const sectionCount = payload?.history?.sections?.length ?? 0;
  const historyDay = payload?.history?.day ?? "";

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden p-3">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
        <div>
          <h2 className="text-sm font-semibold text-ink">
            NIFTY 50 Entry Sheet
          </h2>
          <p className="text-xs text-slate-muted">
            SSE only · 1 row per second to disk
            {historyDay ? ` · ${historyDay}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded border border-line bg-raised p-0.5 text-xs">
            <button
              type="button"
              className={cn(
                "rounded px-2.5 py-1 font-medium",
                view === "live" ? "bg-teal/15 text-teal" : "text-slate-muted",
              )}
              onClick={() => setView("live")}
            >
              Live
            </button>
            <button
              type="button"
              className={cn(
                "rounded px-2.5 py-1 font-medium",
                view === "history" ? "bg-teal/15 text-teal" : "text-slate-muted",
              )}
              onClick={() => setView("history")}
            >
              History ({sectionCount})
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs font-mono">
          <span className="text-slate-muted">
            Spot{" "}
            <span className="text-ink">
              {spot != null ? spot.toLocaleString("en-IN", { maximumFractionDigits: 2 }) : "—"}
            </span>
          </span>
          <span
            className={cn(
              "rounded px-2 py-0.5 font-semibold",
              entryReady
                ? "bg-emerald-500/15 text-emerald-600"
                : "bg-amber-500/15 text-amber-700",
            )}
          >
            {entryReady ? "ENTRY READY" : "NOT READY"}
          </span>
          <span className="text-slate-muted">
            {connected ? `feed ${tickerPath}` : "connecting…"}
          </span>
          </div>
        </div>
      </header>

      {error ? (
        <p className="shrink-0 rounded border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-700">
          {error}
        </p>
      ) : null}

      {payload?.live_warnings?.length ? (
        <ul className="shrink-0 space-y-1 text-xs text-amber-700">
          {payload.live_warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      ) : null}

      {view === "live" ? (
        <div className="min-h-0 flex-1 overflow-auto rounded border border-line bg-canvas/30">
          <table className="w-full min-w-[640px] border-collapse text-sm">
            <thead className="sticky top-0 z-10 bg-raised shadow-sm">
              <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-slate-muted">
                <th className="w-10 px-3 py-2 font-medium">#</th>
                <th className="px-3 py-2 font-medium">Check</th>
                <th className="px-3 py-2 font-medium">Live value</th>
                <th className="px-3 py-2 font-medium">Target</th>
                <th className="px-3 py-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {(evaluation?.rows ?? []).map((row) => (
                <tr
                  key={row.id}
                  className="border-b border-line/60 hover:bg-raised/40"
                  title={row.hint}
                >
                  <td className="px-3 py-2 font-mono text-xs text-slate-muted">
                    {row.row}
                  </td>
                  <td className="px-3 py-2 font-medium text-ink">{row.label}</td>
                  <td className="px-3 py-2 font-mono tabular-nums text-ink">
                    {formatSheetValue(row.value, row.id)}
                  </td>
                  <td className="px-3 py-2 font-mono text-xs text-slate-muted">
                    {row.target}
                  </td>
                  <td className="px-3 py-2">
                    <StatusCell passed={row.passed} />
                  </td>
                </tr>
              ))}
              {!evaluation?.rows.length ? (
                <tr>
                  <td
                    colSpan={5}
                    className="px-3 py-12 text-center text-sm text-slate-muted"
                  >
                    {payload?.engine_computing
                      ? "Warming NIFTY feed…"
                      : "Waiting for SSE feed…"}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded border border-line bg-canvas/30">
          <NiftySheetHistoryGrid history={payload?.history} specs={specs} />
        </div>
      )}

      {view === "live" && evaluation ? (
        <p className="shrink-0 text-center text-xs text-slate-muted">
          {evaluation.passed}/{evaluation.evaluable} gated checks passing
          {payload?.computed_at_ms
            ? ` · updated ${new Date(payload.computed_at_ms).toLocaleTimeString("en-IN")}`
            : ""}
        </p>
      ) : view === "history" ? (
        <p className="shrink-0 text-center text-xs text-slate-muted">
          Header = 11 params · each row = 1 second (IST) · scroll down for history
        </p>
      ) : null}
    </div>
  );
}
