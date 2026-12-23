import { useCallback, useEffect, useState } from "react";

import { Link } from "@/i18n/navigation";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Label, Textarea } from "@/components/ui/Field";
import { formatApiError } from "@/lib/agentos/client";
import {
  createTicket,
  getTicket,
  listTickets,
  ticketEventLabel,
  ticketNumber,
  ticketStatusLabel,
  ticketStatusTone,
  type SupportTicketDetail,
} from "@/lib/api/support-tickets";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatRelative } from "@/lib/utils";

/** The Support Tickets tab on an activity: raise a ticket, see each ticket's history. */
export function ActivityTickets({ activityId }: { activityId: string }) {
  const { getAccessToken } = useAgentOsToken();
  const [tickets, setTickets] = useState<SupportTicketDetail[] | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const token = await getAccessToken();
      const page = await listTickets(token, { activityId, pageSize: 50 });
      setTickets(await Promise.all(page.items.map((item) => getTicket(token, item.id))));
    } catch (reason) {
      setError(formatApiError(reason, "Could not load tickets"));
      setTickets([]);
    }
  }, [activityId, getAccessToken]);

  useEffect(() => {
    void load();
  }, [load]);

  async function raise() {
    setBusy(true);
    setError(null);
    try {
      const ticket = await createTicket(await getAccessToken(), { activityId, message });
      setTickets((current) => [ticket, ...(current ?? [])]);
      setMessage("");
    } catch (reason) {
      setError(formatApiError(reason, "Could not create the ticket"));
    } finally {
      setBusy(false);
    }
  }

  const hasOpen = (tickets ?? []).some((ticket) => ticket.status !== "resolved");

  return (
    <section aria-label="Support tickets" className="space-y-4">
      {!hasOpen && tickets !== null ? (
        <div className="space-y-2 rounded-xl border border-line bg-raised p-4">
          <Label htmlFor="activity-ticket-message" hint="Optional">
            Message for support
          </Label>
          <Textarea
            id="activity-ticket-message"
            value={message}
            maxLength={2000}
            placeholder="What went wrong in this conversation?"
            onChange={(event) => setMessage(event.target.value)}
          />
          <div className="flex justify-end">
            <Button disabled={busy} onClick={() => void raise()}>
              {busy ? "Creating…" : "Create support ticket"}
            </Button>
          </div>
        </div>
      ) : null}
      {error ? <p className="text-sm text-rose">{error}</p> : null}
      {tickets === null ? <p className="text-sm text-slate-muted">Loading…</p> : null}
      {tickets?.length === 0 ? (
        <p className="text-sm text-slate-muted">No tickets on this activity.</p>
      ) : null}
      <ul className="space-y-3">
        {(tickets ?? []).map((ticket) => (
          <li key={ticket.id} className="rounded-xl border border-line bg-raised p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Link
                  href={`/admin/support-tickets/${ticket.id}`}
                  className="font-mono text-sm font-semibold text-teal hover:underline"
                >
                  {ticketNumber(ticket.number)}
                </Link>
                <Badge dot tone={ticketStatusTone(ticket.status)}>
                  {ticketStatusLabel(ticket.status, ticket.level)}
                </Badge>
              </div>
              <span className="text-xs text-slate-muted">
                {ticket.assigneeLabel ? `Assigned to ${ticket.assigneeLabel}` : "Not assigned"}
              </span>
            </div>
            {ticket.message ? <p className="mt-2 text-sm">{ticket.message}</p> : null}
            <ol className="mt-3 space-y-1 border-t border-line pt-2 text-xs">
              {ticket.events.map((event) => (
                <li key={event.id} className="flex flex-wrap gap-x-2">
                  <span className="font-medium">{ticketEventLabel(event.kind)}</span>
                  <span className="text-slate-muted">
                    {event.actorLabel} · {formatRelative(event.at)}
                  </span>
                  {event.note && event.kind !== "created" ? (
                    <span className="w-full text-ink-soft">{event.note}</span>
                  ) : null}
                </li>
              ))}
            </ol>
          </li>
        ))}
      </ul>
    </section>
  );
}
