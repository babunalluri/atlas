import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Link } from "@/i18n/navigation";
import { ScheduleEditor } from "@/components/schedules/ScheduleEditor";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input, Select } from "@/components/ui/Field";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  TrashIcon,
} from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  deleteSchedule,
  formatInZone,
  listScheduleRuns,
  listSchedules,
  runScheduleNow,
  runStatusTone,
  setScheduleEnabled,
  type Schedule,
  type ScheduleCatalog,
  type ScheduleRun,
} from "@/lib/api/schedules";
import { useAgentOsToken } from "@/lib/auth/token";
import { useSearchParams } from "@/lib/router";
import { cn, formatRelative } from "@/lib/utils";

type Tab = "org" | "user";
type StatusFilter = "all" | "enabled" | "paused";

const COLUMNS = "md:grid-cols-[1.5fr_1fr_1fr_0.8fr]";

function stateLabel(schedule: Schedule): { label: string; tone: "success" | "neutral" | "info" } {
  if (schedule.enabled) return { label: "Enabled", tone: "success" };
  if (schedule.timing.kind === "once" && schedule.last_run_at) return { label: "Done", tone: "info" };
  return { label: "Paused", tone: "neutral" };
}

function matches(schedule: Schedule, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return [schedule.name, schedule.target.name, schedule.wing?.name, schedule.owner?.name]
    .filter(Boolean)
    .some((value) => value!.toLowerCase().includes(needle));
}

export function ScheduleManager({
  initial,
  catalog,
}: {
  initial: Schedule[];
  catalog: ScheduleCatalog;
}) {
  const { getAccessToken } = useAgentOsToken();
  const search = useSearchParams();
  const [tab, setTab] = useState<Tab>("org");
  const [rows, setRows] = useState<Record<Tab, Schedule[] | null>>({ org: initial, user: null });
  const [q, setQ] = useState("");
  const [wingFilter, setWingFilter] = useState(search.get("wing") ?? "");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<Schedule | "new" | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [runsVersion, setRunsVersion] = useState(0);

  const load = useCallback(
    async (which: Tab) => {
      setLoading(true);
      setError(null);
      try {
        const list = await listSchedules(await getAccessToken(), "admin", which);
        setRows((current) => ({ ...current, [which]: list }));
      } catch (reason) {
        setError(formatApiError(reason, "Could not load schedules"));
      } finally {
        setLoading(false);
      }
    },
    [getAccessToken],
  );

  useEffect(() => {
    if (rows[tab] === null) void load(tab);
  }, [load, rows, tab]);

  const visible = useMemo(
    () =>
      (rows[tab] ?? []).filter(
        (schedule) =>
          matches(schedule, q) &&
          (!wingFilter || schedule.wing?.id === wingFilter) &&
          (statusFilter === "all" ||
            (statusFilter === "enabled" ? schedule.enabled : !schedule.enabled)),
      ),
    [q, rows, statusFilter, tab, wingFilter],
  );

  function replace(updated: Schedule) {
    setRows((current) => ({
      ...current,
      [tab]: (current[tab] ?? []).map((row) => (row.id === updated.id ? updated : row)),
    }));
  }

  async function act(schedule: Schedule, action: "toggle" | "run" | "delete") {
    if (
      action === "delete" &&
      !window.confirm(`Delete “${schedule.name}”? Its run history goes with it.`)
    ) {
      return;
    }
    setBusy(schedule.id);
    setError(null);
    try {
      const token = await getAccessToken();
      if (action === "toggle") {
        replace(await setScheduleEnabled(token, "admin", schedule.id, !schedule.enabled));
      } else if (action === "run") {
        await runScheduleNow(token, "admin", schedule.id);
        setOpen(schedule.id);
        setRunsVersion((value) => value + 1);
      } else {
        await deleteSchedule(token, "admin", schedule.id);
        setRows((current) => ({
          ...current,
          [tab]: (current[tab] ?? []).filter((row) => row.id !== schedule.id),
        }));
      }
    } catch (reason) {
      setError(formatApiError(reason, "That didn't work"));
    } finally {
      setBusy(null);
    }
  }

  const list = rows[tab];
  const settle = useCallback(() => void load(tab), [load, tab]);

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">Schedules</h1>
          <p className="mt-0.5 max-w-2xl text-sm text-slate-muted">
            Run a team or flow on a timer: for the workspace, for chosen people, or for everyone
            who holds it. Each run shows up in Activities.
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            variant="secondary"
            icon={<RefreshIcon />}
            disabled={loading}
            onClick={() => void load(tab)}
          >
            Refresh
          </Button>
          <Button icon={<PlusIcon />} onClick={() => setEditing("new")}>
            New schedule
          </Button>
        </div>
      </header>

      <div role="tablist" aria-label="Schedules" className="flex gap-1 border-b border-line">
        {(
          [
            ["org", "Org schedules"],
            ["user", "User schedules"],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={tab === value}
            onClick={() => {
              setTab(value);
              setOpen(null);
            }}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm font-medium transition",
              tab === value
                ? "border-teal text-ink"
                : "border-transparent text-slate-muted hover:text-ink",
            )}
          >
            {label}
          </button>
        ))}
      </div>

      <section className="table-shell rounded-xl">
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
          <Input
            aria-label="Search schedules"
            value={q}
            placeholder={
              tab === "org"
                ? "Search schedules, teams, flows or wings…"
                : "Search schedules, teams, flows or owners…"
            }
            className="min-w-[240px] flex-1"
            onChange={(event) => setQ(event.target.value)}
          />
          <div className="w-52 shrink-0">
            <Select
              aria-label="Filter by wing"
              value={wingFilter}
              onChange={(event) => setWingFilter(event.target.value)}
            >
              <option value="">All wings</option>
              {catalog.wings.map((wing) => (
                <option key={wing.id} value={wing.id}>
                  {wing.name}
                </option>
              ))}
            </Select>
          </div>
          <div className="flex gap-1">
            {(["all", "enabled", "paused"] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={statusFilter === value}
                onClick={() => setStatusFilter(value)}
                className={cn(
                  "rounded-md px-2.5 py-1.5 text-xs font-medium capitalize transition",
                  statusFilter === value
                    ? "bg-teal/12 text-teal"
                    : "text-slate-muted hover:bg-mist hover:text-ink",
                )}
              >
                {value}
              </button>
            ))}
          </div>
          {error ? <p className="w-full text-sm text-rose">{error}</p> : null}
        </div>

        <div className="hidden items-center gap-3 border-b border-line px-4 py-2.5 md:flex">
          <span className="w-4 shrink-0" />
          <div className={cn("grid min-w-0 flex-1 gap-3", COLUMNS)}>
            <span className="th-label">Schedule</span>
            <span className="th-label">{tab === "org" ? "Audience" : "Owner"}</span>
            <span className="th-label">Next run</span>
            <span className="th-label">Status</span>
          </div>
          <span className="th-label w-56 shrink-0 text-right">Actions</span>
        </div>

        <ul className={cn(loading && "opacity-60")}>
          {visible.map((schedule) => {
            const state = stateLabel(schedule);
            const expanded = open === schedule.id;
            return (
              <li key={schedule.id} className="border-b border-line/60 last:border-0">
                <div className="flex items-center gap-3 px-4 py-2.5 transition hover:bg-mist/70">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-label={expanded ? "Hide runs" : "Show runs"}
                    className="w-4 shrink-0 text-slate-muted hover:text-ink"
                    onClick={() => setOpen(expanded ? null : schedule.id)}
                  >
                    {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
                  </button>
                  <div className={cn("grid min-w-0 flex-1 items-center gap-3", COLUMNS)}>
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">{schedule.name}</p>
                      <p className="truncate text-xs text-slate-muted">
                        {schedule.target.name} · {schedule.target.type === "team" ? "Team" : "Flow"}
                        {schedule.wing ? ` · ${schedule.wing.name}` : ""}
                      </p>
                    </div>
                    <p className="truncate text-sm text-ink-soft">
                      {tab === "org" ? schedule.audience_label : (schedule.owner?.name ?? "—")}
                    </p>
                    <div className="min-w-0">
                      <p className="mono-cell truncate">
                        {schedule.next_run_at
                          ? formatInZone(schedule.next_run_at, schedule.timezone)
                          : "—"}
                      </p>
                      <p className="truncate text-xs text-slate-muted">
                        {schedule.timing_label} · {schedule.timezone}
                      </p>
                    </div>
                    <div className="min-w-0">
                      <Badge dot tone={state.tone}>
                        {state.label}
                      </Badge>
                      {schedule.last_status ? (
                        <p
                          className={cn(
                            "mt-1 truncate text-xs",
                            schedule.last_status === "error" ? "text-rose" : "text-slate-muted",
                          )}
                          title={schedule.last_error ?? undefined}
                        >
                          Last: {schedule.last_status}
                          {schedule.last_run_at ? ` · ${formatRelative(schedule.last_run_at)}` : ""}
                        </p>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex w-56 shrink-0 justify-end gap-1">
                    {tab === "org" ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<PlayIcon />}
                        disabled={busy === schedule.id}
                        onClick={() => void act(schedule, "run")}
                      >
                        Run now
                      </Button>
                    ) : null}
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={schedule.enabled ? "Pause" : "Resume"}
                      title={schedule.enabled ? "Pause" : "Resume"}
                      disabled={busy === schedule.id}
                      onClick={() => void act(schedule, "toggle")}
                    >
                      {schedule.enabled ? <PauseIcon /> : <PlayIcon />}
                    </Button>
                    {tab === "org" ? (
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label="Edit"
                        title="Edit"
                        onClick={() => setEditing(schedule)}
                      >
                        <PencilIcon />
                      </Button>
                    ) : null}
                    <Button
                      size="icon"
                      variant="danger"
                      aria-label="Delete"
                      title="Delete"
                      disabled={busy === schedule.id}
                      onClick={() => void act(schedule, "delete")}
                    >
                      <TrashIcon />
                    </Button>
                  </div>
                </div>
                {expanded ? (
                  <RunsPanel
                    schedule={schedule}
                    version={runsVersion}
                    onSettled={settle}
                  />
                ) : null}
              </li>
            );
          })}
          {list !== null && visible.length === 0 && !loading ? (
            <li className="px-4 py-10 text-center text-sm text-slate-muted">
              {(list ?? []).length === 0
                ? tab === "org"
                  ? "No schedules yet. Create one to run a team or flow on a timer."
                  : "No one has scheduled anything for themselves yet."
                : "No schedules match these filters."}
            </li>
          ) : null}
        </ul>
      </section>

      {editing ? (
        <ScheduleEditor
          catalog={catalog}
          schedule={editing === "new" ? null : editing}
          initialWingId={wingFilter || null}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            setEditing(null);
            if (editing === "new") {
              setTab("org");
              setRows((current) => ({ ...current, org: [saved, ...(current.org ?? [])] }));
            } else {
              replace(saved);
            }
          }}
        />
      ) : null}
    </div>
  );
}

/** Recent runs of one schedule; polls while any is waiting or running. */
function RunsPanel({
  schedule,
  version,
  onSettled,
}: {
  schedule: Schedule;
  version: number;
  onSettled: () => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [runs, setRuns] = useState<ScheduleRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const pending = (runs ?? []).some((run) => run.status === "queued" || run.status === "running");

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const rows = await listScheduleRuns(await getAccessToken(), "admin", schedule.id);
        if (!cancelled) setRuns(rows);
      } catch (reason) {
        if (!cancelled) setError(formatApiError(reason, "Could not load runs"));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getAccessToken, schedule.id, tick, version]);

  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setTick((value) => value + 1), 2500);
    return () => clearTimeout(timer);
  }, [pending, runs]);

  // When the last waiting run ends, refresh the row's status.
  const wasPending = useRef(false);
  useEffect(() => {
    if (wasPending.current && !pending) onSettled();
    wasPending.current = pending;
  }, [onSettled, pending]);

  return (
    <div className="border-t border-line/60 bg-mist/40 px-11 py-3">
      <div className="mb-2 flex flex-wrap gap-x-6 gap-y-1 text-xs text-slate-muted">
        <span>Instructions: {schedule.message.slice(0, 160)}</span>
      </div>
      {error ? <p className="text-sm text-rose">{error}</p> : null}
      {runs === null ? (
        <p className="text-sm text-slate-muted">Loading runs…</p>
      ) : runs.length === 0 ? (
        <p className="text-sm text-slate-muted">No runs yet.</p>
      ) : (
        <ul className="divide-y divide-line/60 rounded-lg border border-line bg-raised">
          {runs.map((run) => (
            <li key={run.id} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
              <Badge dot tone={runStatusTone(run.status)}>
                {run.status}
              </Badge>
              <span className="mono-cell text-slate-muted">
                {formatRelative(run.completed_at ?? run.started_at ?? run.queued_at)}
              </span>
              <span className="text-xs text-slate-muted">
                {run.trigger === "manual" ? "Run now" : "On schedule"}
              </span>
              {run.user ? <span className="text-ink-soft">for {run.user.name}</span> : null}
              <span className="min-w-0 flex-1 truncate text-xs text-slate-muted">
                {run.error ?? run.reply ?? ""}
              </span>
              {run.activity_id ? (
                <Link
                  href={`/admin/activities/${run.activity_id}`}
                  className="text-xs font-semibold text-teal hover:underline"
                >
                  Activity
                </Link>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
