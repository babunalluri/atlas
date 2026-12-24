import { useMemo, useState } from "react";

import { Link } from "@/i18n/navigation";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input, Select } from "@/components/ui/Field";
import { PlusIcon, RefreshIcon, TrashIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  MAX_THRESHOLDS,
  SEVERITY_LABEL,
  getAlerts,
  sameSettings,
  saveAlerts,
  severityTone,
  thresholdProblem,
  type AlertState,
  type Severity,
  type Threshold,
} from "@/lib/api/alerts";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

const COLUMNS = "md:grid-cols-[150px_170px_1fr_60px_40px]";
const SUGGESTED = [10_000, 2_000, 500, 100, 50, 10];

function nextThreshold(rows: Threshold[]): number {
  const taken = new Set(rows.map((row) => row.threshold));
  return SUGGESTED.find((value) => !taken.has(value)) ?? 0;
}

function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative h-5 w-9 shrink-0 rounded-full transition disabled:opacity-50",
        checked ? "bg-teal" : "bg-line-strong",
      )}
    >
      <span
        className={cn(
          "absolute top-0.5 size-4 rounded-full bg-canvas shadow transition-all",
          checked ? "left-[18px]" : "left-0.5",
        )}
      />
    </button>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl border border-line bg-raised/40 px-4 py-3">
      <p className="th-label">{label}</p>
      <p className="mt-1 font-display text-2xl font-semibold tabular-nums">{value}</p>
      {hint ? <p className="mt-0.5 text-xs text-slate-muted">{hint}</p> : null}
    </div>
  );
}

export function AlertsPanel({ initial }: { initial: AlertState }) {
  const { getAccessToken } = useAgentOsToken();
  const [state, setState] = useState(initial);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [rows, setRows] = useState<Threshold[]>(initial.thresholds);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  const problem = thresholdProblem(rows);
  const dirty = !sameSettings({ enabled, thresholds: rows }, state);
  const fired = useMemo(() => new Set(state.status.fired_threshold_ids), [state]);

  function update(index: number, patch: Partial<Threshold>) {
    setRows((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)));
    setBanner(null);
  }

  function apply(next: AlertState) {
    setState(next);
    setEnabled(next.enabled);
    setRows(next.thresholds);
  }

  async function refresh() {
    setBusy(true);
    try {
      apply(await getAlerts(await getAccessToken()));
      setError(null);
    } catch (reason) {
      setError(formatApiError(reason, "Could not load alerts"));
    } finally {
      setBusy(false);
    }
  }

  async function onSave() {
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const before = state.status.fired_this_cycle;
      const next = await saveAlerts(await getAccessToken(), {
        enabled,
        thresholds: rows.map((row) => ({ ...row, label: row.label.trim() })),
      });
      apply(next);
      const now = next.status.fired_this_cycle - before;
      setBanner(
        now > 0
          ? `Saved. Credits are already at or below ${now === 1 ? "one threshold" : `${now} thresholds`}, so ${now === 1 ? "that alert" : "those alerts"} went out now.`
          : "Saved.",
      );
    } catch (reason) {
      setError(formatApiError(reason, "Save failed"));
    } finally {
      setBusy(false);
    }
  }

  const available = state.status.available;
  const recipients = state.recipients;
  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">Alerts</h1>
          <p className="mt-0.5 max-w-2xl text-sm text-slate-muted">
            Email warnings when this workspace&apos;s credits fall to a threshold, before runs are
            blocked. Each alert fires once, then re-arms when credits are added.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            icon={<RefreshIcon />}
            disabled={busy}
            onClick={() => void refresh()}
          >
            Refresh
          </Button>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setRows(state.defaults.map((row) => ({ ...row })));
              setBanner("Defaults restored. Save to keep them.");
            }}
          >
            Reset to defaults
          </Button>
          <Button disabled={busy || !dirty || Boolean(problem)} onClick={() => void onSave()}>
            {busy ? "Saving…" : "Save changes"}
          </Button>
        </div>
      </header>

      <section className="flex items-center justify-between gap-4 rounded-xl border border-line bg-raised/40 px-4 py-3">
        <div>
          <p className="text-sm font-semibold">Credit alerts</p>
          <p className="text-xs text-slate-muted">
            Turn every alert for this organization on or off.
          </p>
        </div>
        <Switch
          checked={enabled}
          label="Credit alerts"
          onChange={(value) => {
            setEnabled(value);
            setBanner(null);
          }}
        />
      </section>

      {!enabled ? (
        <p
          role="status"
          className="rounded-xl border border-amber/30 bg-amber/10 px-4 py-2.5 text-sm text-ink"
        >
          Alerts are paused for this organization. Nobody is warned when credits run low.
        </p>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat
          label="Credits remaining"
          value={available == null ? "—" : available.toLocaleString()}
          hint={available == null ? "No usage yet" : "Balance plus this period's allowance"}
        />
        <Stat
          label="Fired this cycle"
          value={String(state.status.fired_this_cycle)}
          hint={
            state.status.cycle_started_at
              ? `Since ${formatRelative(state.status.cycle_started_at)}`
              : undefined
          }
        />
        <Stat label="Re-arm" value={state.status.re_arm_mode} hint="Alerts fire again after credits are added" />
        <Stat
          label="Active thresholds"
          value={String(state.status.active_thresholds)}
          hint={`of ${state.thresholds.length} saved`}
        />
      </div>

      <section className={cn("table-shell rounded-xl", !enabled && "opacity-50")}>
        <fieldset disabled={!enabled || busy} className="contents">
          <legend className="sr-only">Thresholds</legend>
          <div className="hidden items-center gap-3 border-b border-line px-4 py-2.5 md:grid md:grid-cols-[150px_170px_1fr_60px_40px]">
            <span className="th-label">Severity</span>
            <span className="th-label">Fires at</span>
            <span className="th-label">Label</span>
            <span className="th-label">On</span>
            <span />
          </div>
          {rows.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-slate-muted">
              No thresholds. Add one, or reset to the defaults.
            </p>
          ) : (
            <ul>
              {rows.map((row, index) => (
                <li
                  key={row.id ?? `new-${index}`}
                  className={cn(
                    "grid items-center gap-3 border-b border-line/60 px-4 py-2.5 last:border-0",
                    COLUMNS,
                  )}
                >
                  <Select
                    aria-label={`Severity ${index + 1}`}
                    value={row.severity}
                    onChange={(event) => update(index, { severity: event.target.value as Severity })}
                  >
                    {(Object.keys(SEVERITY_LABEL) as Severity[]).map((value) => (
                      <option key={value} value={value}>
                        {SEVERITY_LABEL[value]}
                      </option>
                    ))}
                  </Select>
                  <div className="flex items-center gap-2">
                    <Input
                      aria-label={`Credits ${index + 1}`}
                      type="number"
                      min={0}
                      step={1}
                      value={Number.isNaN(row.threshold) ? "" : row.threshold}
                      onChange={(event) =>
                        update(index, {
                          threshold: event.target.value === "" ? Number.NaN : Number(event.target.value),
                        })
                      }
                    />
                    <span className="text-xs text-slate-muted">credits</span>
                  </div>
                  <div className="flex min-w-0 items-center gap-2">
                    <Input
                      aria-label={`Label ${index + 1}`}
                      value={row.label}
                      maxLength={120}
                      placeholder={row.threshold === 0 ? "Credits exhausted" : "Heads-up"}
                      onChange={(event) => update(index, { label: event.target.value })}
                    />
                    {row.id && fired.has(row.id) ? (
                      <Badge tone={severityTone(row.severity)}>Fired</Badge>
                    ) : null}
                  </div>
                  <Switch
                    checked={row.enabled}
                    label={`Threshold ${index + 1} on`}
                    disabled={!enabled}
                    onChange={(value) => update(index, { enabled: value })}
                  />
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Delete threshold ${index + 1}`}
                    onClick={() => setRows((current) => current.filter((_, i) => i !== index))}
                  >
                    <TrashIcon />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-2.5">
            <Button
              variant="secondary"
              size="sm"
              icon={<PlusIcon />}
              disabled={!enabled || rows.length >= MAX_THRESHOLDS}
              onClick={() =>
                setRows((current) => [
                  ...current,
                  {
                    id: null,
                    severity: "low",
                    threshold: nextThreshold(current),
                    label: "",
                    enabled: true,
                  },
                ])
              }
            >
              Add alert
            </Button>
            <span className="text-xs text-slate-muted">
              {rows.length}/{MAX_THRESHOLDS} thresholds · a threshold of 0 means runs are blocked
            </span>
          </div>
        </fieldset>
      </section>

      {problem ? <p className="text-sm text-rose">{problem}</p> : null}
      {error ? <p className="text-sm text-rose">{error}</p> : null}
      {banner ? (
        <p role="status" className="rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm">
          {banner}
        </p>
      ) : null}

      <div className="grid gap-3 lg:grid-cols-2">
        <section className="rounded-xl border border-line bg-raised/40 p-4 text-sm">
          <p className="th-label">Who gets them</p>
          <ul className="mt-2 space-y-1">
            <li>
              Workspace admins: <strong>{recipients.admins}</strong>
              {recipients.admins !== recipients.admins_with_email
                ? ` (${recipients.admins_with_email} with an email address)`
                : ""}
            </li>
            <li>
              Platform alert list: <strong>{recipients.platform}</strong>{" "}
              {recipients.platform === 1 ? "address" : "addresses"}
            </li>
            <li className="text-slate-muted">Admins also see each alert in their bell.</li>
          </ul>
          {!recipients.email_configured ? (
            <p className="mt-2 rounded-md border border-amber/30 bg-amber/10 px-3 py-1.5 text-xs">
              Email isn&apos;t set up on this server, so alerts only reach admins in their bell.
            </p>
          ) : null}
          <Link
            href="/admin/users"
            className="mt-2 inline-block text-xs font-medium text-teal hover:underline"
          >
            Manage admins
          </Link>
        </section>

        <section className="rounded-xl border border-line bg-raised/40 p-4 text-sm">
          <p className="th-label">Recent alerts</p>
          {state.recent.length === 0 ? (
            <p className="mt-2 text-slate-muted">No alerts have fired yet.</p>
          ) : (
            <ul className="mt-2 divide-y divide-line/70">
              {state.recent.map((event) => (
                <li key={event.id} className="flex items-center justify-between gap-2 py-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Badge tone={severityTone(event.severity)}>
                        {SEVERITY_LABEL[event.severity]}
                      </Badge>
                      <span className="truncate font-medium">{event.label}</span>
                    </div>
                    <p className="text-xs text-slate-muted">
                      {event.available.toLocaleString()} credits left (alert at{" "}
                      {event.threshold.toLocaleString()}) · {event.recipients}{" "}
                      {event.recipients === 1 ? "recipient" : "recipients"}
                    </p>
                  </div>
                  <span className="shrink-0 text-xs text-slate-muted">
                    {formatRelative(event.created_at)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
