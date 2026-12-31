import { Link } from "@/i18n/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import { Badge } from "@/components/ui/Badge";
import { Button, buttonClassName } from "@/components/ui/Button";
import { Input, Select } from "@/components/ui/Field";
import { PencilIcon, PlusIcon, TrashIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  deleteImpression,
  getImpressionStats,
  listImpressions,
  plural,
  title,
  type Impression,
  type ImpressionStats,
  type TargetType,
} from "@/lib/api/impressions";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatRelative } from "@/lib/utils";

const PAGE = 25;
const ROW = "md:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1.6fr)_0.7fr_auto]";

function Stat({ label, value, hint }: { label: string; value: number; hint: string }) {
  return (
    <div className="rounded-xl border border-line bg-raised/40 px-4 py-3">
      <p className="th-label">{label}</p>
      <p className="mt-1 font-display text-2xl font-semibold tabular-nums">{value.toLocaleString()}</p>
      <p className="mt-0.5 text-xs text-slate-muted">{hint}</p>
    </div>
  );
}

export function ImpressionList({
  initialStats,
  initialPage,
}: {
  initialStats: ImpressionStats;
  initialPage: { items: Impression[]; total: number };
}) {
  const { getAccessToken } = useAgentOsToken();
  const [stats, setStats] = useState(initialStats);
  const [items, setItems] = useState(initialPage.items);
  const [total, setTotal] = useState(initialPage.total);
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<TargetType | "">("");
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = useRef(true);

  const load = useCallback(
    async (next: { q: string; kind: TargetType | ""; offset: number }) => {
      setLoading(true);
      setError(null);
      try {
        const token = await getAccessToken();
        const page = await listImpressions(token, {
          q: next.q,
          target_type: next.kind,
          limit: PAGE,
          offset: next.offset,
        });
        setItems(page.items);
        setTotal(page.total);
      } catch (reason) {
        setError(formatApiError(reason, "Couldn't load impressions"));
      } finally {
        setLoading(false);
      }
    },
    [getAccessToken],
  );

  // Search as people type, a moment after they stop.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const timer = window.setTimeout(() => void load({ q, kind, offset }), 300);
    return () => window.clearTimeout(timer);
  }, [q, kind, offset, load]);

  async function remove(row: Impression) {
    if (
      !window.confirm(
        `Delete ${title(row)}? The ${row.target_type} forgets everything it learned about ${row.user_label}.`,
      )
    ) {
      return;
    }
    try {
      const token = await getAccessToken();
      await deleteImpression(token, row.id);
      setItems((current) => current.filter((item) => item.id !== row.id));
      setTotal((value) => Math.max(0, value - 1));
      setStats(await getImpressionStats(token));
    } catch (reason) {
      setError(formatApiError(reason, "Couldn't delete the impression"));
    }
  }

  const end = Math.min(total, offset + items.length);

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">Impressions</h1>
          <p className="mt-0.5 max-w-2xl text-sm text-slate-muted">
            What each agent or team has learned about the people it talks to: how they like to
            work, their feedback, and facts. Turn on Impressions in an agent's or team's settings.
          </p>
        </div>
        <Link href="/admin/impressions/new" className={buttonClassName({ variant: "accent" })}>
          <PlusIcon />
          New impression
        </Link>
      </header>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Total impressions" value={stats.total} hint={plural(stats.facts, "fact") + " learned or added"} />
        <Stat label="With an impression" value={stats.with_impression} hint="Know how the person likes to work" />
        <Stat label="With feedback" value={stats.with_feedback} hint="Know what the person liked or not" />
        <Stat label="Recent" value={stats.recent} hint="Updated in the last 7 days" />
      </div>

      {error ? (
        <p className="rounded-md border border-rose/30 bg-rose/10 px-3 py-1.5 text-sm text-rose" role="alert">
          {error}
        </p>
      ) : null}

      <section className="table-shell rounded-xl">
        <div className="grid gap-2 border-b border-line px-4 py-3 sm:grid-cols-[minmax(0,1fr)_10rem_auto] sm:items-center">
          <Input
            value={q}
            aria-label="Search impressions"
            placeholder="Search by person, agent or team…"
            onChange={(event) => {
              setQ(event.target.value);
              setOffset(0);
            }}
          />
          <Select
            aria-label="Agents or teams"
            value={kind}
            onChange={(event) => {
              setKind(event.target.value as TargetType | "");
              setOffset(0);
            }}
          >
            <option value="">Agents and teams</option>
            <option value="agent">Agents</option>
            <option value="team">Teams</option>
          </Select>
          <p className="text-xs text-slate-muted">
            {loading ? "Loading…" : total ? `${offset + 1}–${end} of ${total}` : "None"}
          </p>
        </div>

        <div className={`hidden gap-3 border-b border-line px-4 py-2 md:grid ${ROW}`}>
          <span className="th-label">Person</span>
          <span className="th-label">Agent or team</span>
          <span className="th-label">Impression</span>
          <span className="th-label">Last updated</span>
          <span className="th-label w-16 text-right">Actions</span>
        </div>
        <ul>
          {items.map((row) => (
            <li
              key={row.id}
              className={`grid items-center gap-3 border-b border-line/60 px-4 py-2.5 transition last:border-0 hover:bg-mist/70 ${ROW}`}
            >
              <Link href={`/admin/impressions/${row.id}`} className="min-w-0">
                <p className="truncate text-sm font-medium">{row.user_label}</p>
              </Link>
              <div className="flex min-w-0 items-center gap-1.5">
                <Badge tone="neutral">{row.target_type}</Badge>
                <span className="truncate text-sm">{row.target_name ?? "Deleted"}</span>
              </div>
              <p className="truncate text-xs text-slate-muted">
                {row.impression || row.feedback || "—"}
                {row.facts_count ? ` · ${plural(row.facts_count, "fact")}` : ""}
              </p>
              <p className="mono-cell text-slate-muted">{formatRelative(row.updated_at)}</p>
              <div className="flex w-16 justify-end gap-0.5">
                <Link
                  href={`/admin/impressions/${row.id}`}
                  className={buttonClassName({ variant: "ghost", size: "icon" })}
                  aria-label={`Open ${title(row)}`}
                  title="Open"
                >
                  <PencilIcon />
                </Link>
                <Button
                  size="icon"
                  variant="danger"
                  aria-label={`Delete ${title(row)}`}
                  title="Delete"
                  onClick={() => void remove(row)}
                >
                  <TrashIcon />
                </Button>
              </div>
            </li>
          ))}
          {items.length === 0 && !loading ? (
            <li className="px-4 py-10 text-center text-sm text-slate-muted">
              {q.trim() || kind
                ? "No impressions match."
                : "No impressions yet. They appear as people talk to agents and teams with Impressions on."}
            </li>
          ) : null}
        </ul>
        {total > PAGE ? (
          <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={offset === 0 || loading}
              onClick={() => setOffset((value) => Math.max(0, value - PAGE))}
            >
              Previous
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={offset + PAGE >= total || loading}
              onClick={() => setOffset((value) => value + PAGE)}
            >
              Next
            </Button>
          </div>
        ) : null}
      </section>
    </div>
  );
}
