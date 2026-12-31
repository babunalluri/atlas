import { useCallback, useEffect, useRef, useState } from "react";

import { Link, useRouter } from "@/i18n/navigation";
import { CreateTicketDialog } from "@/components/support/CreateTicketDialog";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Field";
import { ChevronLeftIcon, ChevronRightIcon, PlusIcon, RefreshIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import { targetTypeLabel } from "@/lib/api/activities";
import {
  TICKET_PAGE_SIZE as PAGE_SIZE,
  TICKET_TABS,
  listTickets,
  runTicketAction,
  ticketNumber,
  ticketStatusLabel,
  ticketStatusTone,
  type SupportTicket,
  type TicketPage,
  type TicketTab,
} from "@/lib/api/support-tickets";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

const DESK_HINT: Record<string, string> = {
  admin: "Every ticket in this workspace. L1 support claims and escalates; L2 handles escalations.",
  support_l1: "Level 1 tickets. Start work to claim one, then resolve it or escalate it to L2.",
  support_l2: "Tickets escalated to Level 2, and those you are working on.",
};

function Counter({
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

export function TicketList({
  initial,
  canCreate,
  desk,
}: {
  initial: TicketPage;
  /** Admins raise tickets on any activity; support users only work them. */
  canCreate: boolean;
  desk: "admin" | "support_l1" | "support_l2";
}) {
  const { getAccessToken } = useAgentOsToken();
  const router = useRouter();
  const [data, setData] = useState(initial);
  const [tab, setTab] = useState<TicketTab>("all");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const first = useRef(true);
  const request = useRef(0);

  const load = useCallback(
    async (nextTab: TicketTab, nextQ: string, nextPage: number) => {
      const id = ++request.current;
      setLoading(true);
      setError(null);
      try {
        const result = await listTickets(await getAccessToken(), {
          tab: nextTab,
          q: nextQ,
          page: nextPage,
          pageSize: PAGE_SIZE,
        });
        if (id === request.current) setData(result);
      } catch (reason) {
        if (id === request.current) setError(formatApiError(reason, "Could not load tickets"));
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
    const timer = setTimeout(() => void load(tab, q, page), 250);
    return () => clearTimeout(timer);
  }, [tab, q, page, load]);

  function pick(next: TicketTab) {
    setTab(next);
    setPage(1);
  }

  async function startWork(ticket: SupportTicket) {
    try {
      await runTicketAction(await getAccessToken(), ticket.id, "start_work");
      router.push(`/admin/support-tickets/${ticket.id}`);
    } catch (reason) {
      setError(formatApiError(reason, "Could not start work on the ticket"));
      void load(tab, q, page);
    }
  }

  const counts = data.counts;
  const totalPages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">Support Tickets</h1>
          <p className="mt-0.5 max-w-2xl text-sm text-slate-muted">{DESK_HINT[desk]}</p>
        </div>
        <div className="flex gap-2">
          <Button
            variant="secondary"
            icon={<RefreshIcon />}
            disabled={loading}
            onClick={() => void load(tab, q, page)}
          >
            Refresh
          </Button>
          {canCreate ? (
            <Button icon={<PlusIcon />} onClick={() => setCreating(true)}>
              Create ticket
            </Button>
          ) : null}
        </div>
      </header>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Counter label="Total tickets" value={counts.total} active={tab === "all"} onClick={() => pick("all")} />
        <Counter
          label="Unassigned"
          value={counts.unassigned}
          active={tab === "unassigned"}
          onClick={() => pick("unassigned")}
        />
        <Counter
          label="Escalated"
          value={counts.escalated}
          active={tab === "escalated"}
          onClick={() => pick("escalated")}
        />
        <Counter label="Closed" value={counts.closed} active={tab === "closed"} onClick={() => pick("closed")} />
      </div>

      <div role="tablist" aria-label="Tickets" className="flex flex-wrap gap-1 border-b border-line">
        {TICKET_TABS.map((item) => (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={tab === item.value}
            onClick={() => pick(item.value)}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm font-medium transition",
              tab === item.value
                ? "border-teal text-ink"
                : "border-transparent text-slate-muted hover:text-ink",
            )}
          >
            {item.label}
            {item.value === "assigned" ? ` (${counts.assigned})` : ""}
          </button>
        ))}
      </div>

      <section className="table-shell rounded-xl">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
          <Input
            aria-label="Search tickets"
            value={q}
            placeholder="Search by user, agent / team / flow, activity or #number…"
            className="min-w-[240px] flex-1"
            onChange={(event) => {
              setQ(event.target.value);
              setPage(1);
            }}
          />
          <div className="flex items-center gap-2 text-xs text-slate-muted">
            <span aria-live="polite">
              {loading ? "Loading…" : `${data.total} ticket${data.total === 1 ? "" : "s"}`}
            </span>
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
          {error ? <p className="w-full text-sm text-rose">{error}</p> : null}
        </div>

        <div className="hidden items-center gap-3 border-b border-line px-4 py-2.5 md:flex">
          <div className="grid min-w-0 flex-1 grid-cols-[0.5fr_0.9fr_0.9fr_1fr_1.6fr_0.9fr_0.7fr] gap-3">
            <span className="th-label">Ticket</span>
            <span className="th-label">Status</span>
            <span className="th-label">User</span>
            <span className="th-label">Agent / team / flow</span>
            <span className="th-label">Activity</span>
            <span className="th-label">Assigned to</span>
            <span className="th-label">Created</span>
          </div>
          <span className="th-label w-24 shrink-0 text-right">Actions</span>
        </div>
        <ul className={cn(loading && "opacity-60")}>
          {data.items.map((ticket) => (
            <li key={ticket.id} className="border-b border-line/60 last:border-0">
              <div className="flex items-center gap-3 px-4 py-2.5 transition hover:bg-mist/70">
                <Link
                  href={`/admin/support-tickets/${ticket.id}`}
                  className="grid min-w-0 flex-1 items-center gap-3 md:grid-cols-[0.5fr_0.9fr_0.9fr_1fr_1.6fr_0.9fr_0.7fr]"
                >
                  <p className="font-mono text-sm font-semibold">{ticketNumber(ticket.number)}</p>
                  <div>
                    <Badge dot tone={ticketStatusTone(ticket.status)}>
                      {ticketStatusLabel(ticket.status, ticket.level)}
                    </Badge>
                  </div>
                  <p className="truncate text-sm">{ticket.requesterLabel}</p>
                  <div className="min-w-0">
                    <p className="truncate text-sm">{ticket.activity.targetName ?? "Deleted"}</p>
                    <p className="text-xs text-slate-muted">
                      {targetTypeLabel(ticket.activity.targetType)}
                    </p>
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{ticket.activity.name}</p>
                    {ticket.message ? (
                      <p className="truncate text-xs text-slate-muted">{ticket.message}</p>
                    ) : null}
                  </div>
                  <p className="truncate text-sm text-ink-soft">{ticket.assigneeLabel ?? "—"}</p>
                  <p className="mono-cell text-slate-muted">{formatRelative(ticket.createdAt)}</p>
                </Link>
                <div className="flex w-24 shrink-0 justify-end">
                  {ticket.actions.includes("start_work") ? (
                    <Button size="sm" variant="secondary" onClick={() => void startWork(ticket)}>
                      Start work
                    </Button>
                  ) : (
                    <Link
                      href={`/admin/support-tickets/${ticket.id}`}
                      className="text-xs font-semibold text-teal hover:underline"
                    >
                      Open
                    </Link>
                  )}
                </div>
              </div>
            </li>
          ))}
          {data.items.length === 0 && !loading ? (
            <li className="px-4 py-10 text-center text-sm text-slate-muted">
              {q.trim() ? "No tickets match your search." : "No tickets here."}
            </li>
          ) : null}
        </ul>
      </section>

      {creating ? (
        <CreateTicketDialog
          onClose={() => setCreating(false)}
          onCreated={(ticket) => {
            setCreating(false);
            router.push(`/admin/support-tickets/${ticket.id}`);
          }}
        />
      ) : null}
    </div>
  );
}
