import { useCallback, useEffect, useRef, useState } from "react";

import { Link } from "@/i18n/navigation";
import { Badge } from "@/components/ui/Badge";
import { Button, buttonClassName } from "@/components/ui/Button";
import { Input, Select } from "@/components/ui/Field";
import { ChevronLeftIcon, ChevronRightIcon, EyeIcon, PencilIcon, RefreshIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  ACTIVITY_CHANNELS,
  ACTIVITY_PAGE_SIZE,
  ACTIVITY_STATUSES,
  channelLabel,
  formatTokens,
  EMPTY_ACTIVITY_FILTERS as EMPTY,
  activityQueryFromFilters as toQuery,
  listActivities,
  renameActivity,
  statusLabel,
  statusTone,
  targetTypeLabel,
  type ActivityFilterChoices,
  type ActivityFilters as Filters,
  type ActivityPage,
  type ActivityStatus,
  type ActivitySummary,
} from "@/lib/api/activities";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

const PAGE_SIZE = ACTIVITY_PAGE_SIZE;

function CounterTile({
  label,
  value,
  active,
  onClick,
}: {
  label: string;
  value: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "rounded-xl border px-4 py-3 text-left transition",
        active ? "border-teal bg-teal/[0.06]" : "border-line bg-raised hover:border-line-strong",
      )}
    >
      <p className="th-label">{label}</p>
      <p className="mt-1 font-display text-2xl font-semibold tabular-nums">{value}</p>
    </button>
  );
}

export function ActivityList({
  initial,
  choices,
}: {
  initial: ActivityPage;
  choices: ActivityFilterChoices;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [data, setData] = useState(initial);
  const [filters, setFilters] = useState<Filters>(EMPTY);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = useRef(true);
  const request = useRef(0);

  const load = useCallback(
    async (next: Filters, nextPage: number) => {
      const id = ++request.current;
      setLoading(true);
      setError(null);
      try {
        const result = await listActivities(await getAccessToken(), toQuery(next, nextPage));
        if (id === request.current) setData(result);
      } catch (reason) {
        if (id === request.current) setError(formatApiError(reason, "Could not load activities"));
      } finally {
        if (id === request.current) setLoading(false);
      }
    },
    [getAccessToken],
  );

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    // Search waits for typing to pause; other filters load at once.
    const timer = setTimeout(() => void load(filters, page), 250);
    return () => clearTimeout(timer);
  }, [filters, page, load]);

  function change<K extends keyof Filters>(key: K, value: Filters[K]) {
    setFilters((current) => ({ ...current, [key]: value }));
    setPage(1);
  }

  async function rename(item: ActivitySummary) {
    const name = window.prompt("Activity name", item.name);
    if (name === null || !name.trim() || name.trim() === item.name) return;
    try {
      const saved = await renameActivity(await getAccessToken(), item.id, name);
      setData((current) => ({
        ...current,
        items: current.items.map((row) => (row.id === item.id ? saved : row)),
      }));
    } catch (reason) {
      setError(formatApiError(reason, "Could not rename the activity"));
    }
  }

  const filtered = JSON.stringify(filters) !== JSON.stringify(EMPTY);
  const totalPages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  const counts = data.counts;

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">Activities</h1>
          <p className="mt-0.5 max-w-2xl text-sm text-slate-muted">
            Every conversation and run in this workspace, from chat, the API, Wing dashboards,
            schedules, email and messaging apps.
          </p>
        </div>
        <Button
          variant="secondary"
          icon={<RefreshIcon />}
          disabled={loading}
          onClick={() => void load(filters, page)}
        >
          Refresh
        </Button>
      </header>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <CounterTile
          label="Total"
          value={counts.total}
          active={!filters.status}
          onClick={() => change("status", "")}
        />
        <CounterTile
          label="Completed"
          value={counts.completed}
          active={filters.status === "completed"}
          onClick={() => change("status", "completed")}
        />
        <CounterTile
          label="Running"
          value={counts.running}
          active={filters.status === "running"}
          onClick={() => change("status", "running")}
        />
        <CounterTile
          label="Needs input"
          value={counts.needs_input}
          active={filters.status === "needs_input"}
          onClick={() => change("status", "needs_input")}
        />
      </div>

      <div
        role="tablist"
        aria-label="Channel"
        className="flex flex-wrap gap-1 border-b border-line"
      >
        {[{ value: "" as const, label: "All" }, ...ACTIVITY_CHANNELS].map((tab) => {
          const selected = filters.channel === tab.value;
          return (
            <button
              key={tab.value || "all"}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => change("channel", tab.value)}
              className={cn(
                "-mb-px border-b-2 px-3 py-2 text-sm font-medium transition",
                selected
                  ? "border-teal text-ink"
                  : "border-transparent text-slate-muted hover:text-ink",
              )}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      <section className="table-shell rounded-xl">
        <div className="space-y-3 border-b border-line px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label="Search activities"
              value={filters.q}
              placeholder="Search by name or first message…"
              className="min-w-[220px] flex-1"
              onChange={(event) => change("q", event.target.value)}
            />
            <div className="w-44">
              <Select
                aria-label="Filter by user"
                value={filters.userId}
                onChange={(event) => change("userId", event.target.value)}
              >
                <option value="">All users</option>
                {choices.users.map((user) => (
                  <option key={user.id} value={user.id}>
                    {user.label}
                  </option>
                ))}
              </Select>
            </div>
            <div className="w-48">
              <Select
                aria-label="Filter by agent, team or flow"
                value={filters.target}
                onChange={(event) => change("target", event.target.value)}
              >
                <option value="">All agents, teams, flows</option>
                {(["team", "workflow", "agent"] as const).map((type) => {
                  const items = choices.targets.filter((target) => target.type === type);
                  if (!items.length) return null;
                  return (
                    <optgroup key={type} label={`${targetTypeLabel(type)}s`}>
                      {items.map((target) => (
                        <option key={target.id} value={`${type}:${target.id}`}>
                          {target.name}
                        </option>
                      ))}
                    </optgroup>
                  );
                })}
              </Select>
            </div>
            {choices.wings.length ? (
              <div className="w-40">
                <Select
                  aria-label="Filter by wing"
                  value={filters.wingId}
                  onChange={(event) => change("wingId", event.target.value)}
                >
                  <option value="">All wings</option>
                  {choices.wings.map((wing) => (
                    <option key={wing.id} value={wing.id}>
                      {wing.name}
                    </option>
                  ))}
                </Select>
              </div>
            ) : null}
            <div className="w-40">
              <Select
                aria-label="Filter by status"
                value={filters.status}
                onChange={(event) => change("status", event.target.value as ActivityStatus | "")}
              >
                <option value="">All statuses</option>
                {ACTIVITY_STATUSES.map((status) => (
                  <option key={status.value} value={status.value}>
                    {status.label}
                  </option>
                ))}
              </Select>
            </div>
            <label className="flex items-center gap-1.5 text-xs text-slate-muted">
              From
              <Input
                type="date"
                aria-label="Start date"
                className="w-36"
                value={filters.start}
                onChange={(event) => change("start", event.target.value)}
              />
            </label>
            <label className="flex items-center gap-1.5 text-xs text-slate-muted">
              To
              <Input
                type="date"
                aria-label="End date"
                className="w-36"
                value={filters.end}
                onChange={(event) => change("end", event.target.value)}
              />
            </label>
            {filtered ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setFilters(EMPTY);
                  setPage(1);
                }}
              >
                Clear filters
              </Button>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-muted">
            <p aria-live="polite">
              {loading
                ? "Loading…"
                : data.total === 0
                  ? "No activities match"
                  : `Showing ${(page - 1) * PAGE_SIZE + 1}–${Math.min(page * PAGE_SIZE, data.total)} of ${data.total}`}
            </p>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                icon={<ChevronLeftIcon />}
                disabled={page <= 1 || loading}
                onClick={() => setPage((current) => Math.max(1, current - 1))}
              >
                Previous
              </Button>
              <span className="mono-cell">
                {page} / {totalPages}
              </span>
              <Button
                size="sm"
                variant="secondary"
                icon={<ChevronRightIcon />}
                disabled={page >= totalPages || loading}
                onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
              >
                Next
              </Button>
            </div>
          </div>
          {error ? <p className="text-sm text-rose">{error}</p> : null}
        </div>

        <div className="hidden items-center gap-3 border-b border-line px-4 py-2.5 md:flex">
          <div className="grid min-w-0 flex-1 grid-cols-[0.8fr_0.6fr_2fr_0.7fr_1fr_0.6fr] gap-3">
            <span className="th-label">User</span>
            <span className="th-label">Time</span>
            <span className="th-label">Activity</span>
            <span className="th-label">Channel</span>
            <span className="th-label">Agent / team / flow</span>
            <span className="th-label">Tokens</span>
          </div>
          <span className="th-label shrink-0 text-right">Actions</span>
        </div>
        <ul className={cn(loading && "opacity-60")}>
          {data.items.map((item) => (
            <li key={item.id} className="border-b border-line/60 last:border-0">
              <div className="flex items-center gap-3 px-4 py-2.5 transition hover:bg-mist/70">
                <Link
                  href={`/admin/activities/${item.id}`}
                  className="grid min-w-0 flex-1 items-center gap-3 md:grid-cols-[0.8fr_0.6fr_2fr_0.7fr_1fr_0.6fr]"
                >
                  <p className="truncate text-sm">{item.userLabel}</p>
                  <p className="mono-cell text-slate-muted">
                    {formatRelative(item.lastActivityAt ?? item.createdAt)}
                  </p>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{item.name}</p>
                    <div className="mt-0.5 flex items-center gap-1.5">
                      <Badge dot tone={statusTone(item.status)}>
                        {statusLabel(item.status)}
                      </Badge>
                      <span className="mono-cell text-slate-muted">
                        {item.runCount} run{item.runCount === 1 ? "" : "s"}
                      </span>
                    </div>
                  </div>
                  <div>
                    <Badge tone="info" uppercase={false}>
                      {channelLabel(item.channel)}
                    </Badge>
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-sm">{item.targetName ?? "Deleted"}</p>
                    <p className="text-xs text-slate-muted">{targetTypeLabel(item.targetType)}</p>
                  </div>
                  <p className="mono-cell text-ink-soft">{formatTokens(item.totalTokens)}</p>
                </Link>
                <div className="flex shrink-0 items-center justify-end gap-0.5">
                  <Link
                    href={`/admin/activities/${item.id}`}
                    className={buttonClassName({ variant: "ghost", size: "icon" })}
                    aria-label={`View ${item.name}`}
                    title="View conversation"
                  >
                    <EyeIcon />
                  </Link>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Rename ${item.name}`}
                    title="Edit name"
                    onClick={() => void rename(item)}
                  >
                    <PencilIcon />
                  </Button>
                </div>
              </div>
            </li>
          ))}
          {data.items.length === 0 && !loading ? (
            <li className="px-4 py-10 text-center text-sm text-slate-muted">
              {filtered ? "No activities match these filters." : "No activity yet."}
            </li>
          ) : null}
        </ul>
      </section>
    </div>
  );
}
