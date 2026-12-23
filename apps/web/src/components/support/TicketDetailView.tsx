import { useEffect, useState } from "react";

import { RunBlock, TokenTiles } from "@/components/activities/ActivityDetailView";
import { Link } from "@/i18n/navigation";
import { BackLink } from "@/components/ui/BackLink";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Label, Textarea } from "@/components/ui/Field";
import { ExternalLinkIcon } from "@/components/ui/icons";
import { Modal } from "@/components/ui/Modal";
import { formatApiError } from "@/lib/agentos/client";
import { channelLabel, statusLabel, statusTone, targetTypeLabel, type ActivityDetail } from "@/lib/api/activities";
import {
  getTicketActivity,
  runTicketAction,
  ticketEventLabel,
  ticketNumber,
  ticketStatusLabel,
  ticketStatusTone,
  type SupportTicketDetail,
  type TicketAction,
} from "@/lib/api/support-tickets";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatRelative } from "@/lib/utils";

const NOTE_DIALOG: Record<Exclude<TicketAction, "start_work">, { title: string; label: string; button: string }> = {
  escalate: {
    title: "Escalate to L2",
    label: "What should L2 know?",
    button: "Escalate",
  },
  resolve: {
    title: "Resolve ticket",
    label: "Resolution (the person who raised the ticket sees this)",
    button: "Resolve",
  },
};

function eventTone(kind: string) {
  if (kind === "resolved") return "success" as const;
  if (kind === "escalated") return "danger" as const;
  if (kind === "work_started") return "info" as const;
  return "neutral" as const;
}

export function TicketDetailView({
  initial,
  isAdmin,
}: {
  initial: SupportTicketDetail;
  /** Admins also get a link to the full activity page; support users don't have one. */
  isAdmin: boolean;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [ticket, setTicket] = useState(initial);
  const [activity, setActivity] = useState<ActivityDetail | null>(null);
  const [activityError, setActivityError] = useState<string | null>(null);
  const [noteFor, setNoteFor] = useState<Exclude<TicketAction, "start_work"> | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const loaded = await getTicketActivity(await getAccessToken(), initial.id);
        if (!cancelled) setActivity(loaded);
      } catch (reason) {
        if (!cancelled) setActivityError(formatApiError(reason, "Could not load the activity"));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initial.id, getAccessToken]);

  async function act(action: TicketAction, text?: string) {
    setBusy(true);
    setError(null);
    try {
      setTicket(await runTicketAction(await getAccessToken(), ticket.id, action, text));
      setNoteFor(null);
      setNote("");
    } catch (reason) {
      setError(formatApiError(reason, "Could not update the ticket"));
    } finally {
      setBusy(false);
    }
  }

  const dialog = noteFor ? NOTE_DIALOG[noteFor] : null;

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          <BackLink href="/admin/support-tickets" label="Back to support tickets" />
          <div className="min-w-0">
            <h1 className="font-display text-2xl font-semibold tracking-tight">
              Ticket {ticketNumber(ticket.number)}
            </h1>
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-sm text-slate-muted">
              <Badge dot tone={ticketStatusTone(ticket.status)}>
                {ticketStatusLabel(ticket.status, ticket.level)}
              </Badge>
              <Badge tone="neutral">Level {ticket.level}</Badge>
              <span>Raised by {ticket.createdByLabel}</span>
              <span>·</span>
              <span>{formatRelative(ticket.createdAt)}</span>
            </div>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {ticket.actions.includes("start_work") ? (
            <Button disabled={busy} onClick={() => void act("start_work")}>
              Start work
            </Button>
          ) : null}
          {ticket.actions.includes("escalate") ? (
            <Button variant="secondary" disabled={busy} onClick={() => setNoteFor("escalate")}>
              Escalate to L2
            </Button>
          ) : null}
          {ticket.actions.includes("resolve") ? (
            <Button variant="accent" disabled={busy} onClick={() => setNoteFor("resolve")}>
              Resolve
            </Button>
          ) : null}
        </div>
      </header>
      {error ? <p className="text-sm text-rose">{error}</p> : null}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <section aria-label="Activity" className="min-w-0 space-y-4">
          <div className="rounded-xl border border-line bg-raised p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="th-label">Activity</p>
                <p className="mt-0.5 truncate font-medium">{ticket.activity.name}</p>
                <p className="mt-0.5 text-sm text-slate-muted">
                  {targetTypeLabel(ticket.activity.targetType)}:{" "}
                  {ticket.activity.targetName ?? "Deleted"} · {channelLabel(ticket.activity.channel)}{" "}
                  · {ticket.requesterLabel}
                </p>
              </div>
              {isAdmin ? (
                <Link
                  href={`/admin/activities/${ticket.activity.id}`}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-teal hover:underline"
                >
                  Open in Activities <ExternalLinkIcon className="size-3.5" />
                </Link>
              ) : null}
            </div>
            {ticket.message ? (
              <p className="mt-3 whitespace-pre-wrap border-t border-line pt-3 text-sm">
                {ticket.message}
              </p>
            ) : null}
          </div>

          {activityError ? <p className="text-sm text-rose">{activityError}</p> : null}
          {activity ? (
            <>
              <div className="flex items-center gap-2 text-sm">
                <Badge dot tone={statusTone(activity.status)}>
                  {statusLabel(activity.status)}
                </Badge>
                <span className="text-slate-muted">
                  {activity.runCount} run{activity.runCount === 1 ? "" : "s"}
                </span>
              </div>
              <TokenTiles tokens={activity.tokens} durationMs={activity.durationMs} />
              <h2 className="font-display text-lg font-semibold">Chat</h2>
              {activity.runCount > activity.runsShown ? (
                <p className="text-xs text-slate-muted">
                  Showing the latest {activity.runsShown} of {activity.runCount} runs.
                </p>
              ) : null}
              <ol className="space-y-5">
                {activity.runs.map((item) => (
                  <RunBlock key={item.id} run={item} />
                ))}
              </ol>
            </>
          ) : activityError ? null : (
            <p className="text-sm text-slate-muted">Loading the conversation…</p>
          )}
        </section>

        <aside className="space-y-4">
          <div className="rounded-xl border border-line bg-raised p-4">
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-sm">
              <dt className="text-slate-muted">Assigned to</dt>
              <dd>{ticket.assigneeLabel ?? "—"}</dd>
              <dt className="text-slate-muted">User</dt>
              <dd>{ticket.requesterLabel}</dd>
              {ticket.escalatedByLabel ? (
                <>
                  <dt className="text-slate-muted">Escalated by</dt>
                  <dd>{ticket.escalatedByLabel}</dd>
                </>
              ) : null}
              {ticket.resolvedAt ? (
                <>
                  <dt className="text-slate-muted">Closed</dt>
                  <dd>{formatRelative(ticket.resolvedAt)}</dd>
                </>
              ) : null}
            </dl>
            {ticket.resolution ? (
              <p className="mt-3 border-t border-line pt-3 text-sm">{ticket.resolution}</p>
            ) : null}
          </div>
          <div className="rounded-xl border border-line bg-raised p-4">
            <h2 className="th-label">History</h2>
            <ol aria-label="Ticket history" className="mt-3 space-y-3">
              {ticket.events.map((event) => (
                <li key={event.id} className="border-l-2 border-line pl-3">
                  <Badge tone={eventTone(event.kind)} uppercase={false}>
                    {ticketEventLabel(event.kind)}
                  </Badge>
                  <p className="mt-1 text-xs text-slate-muted">
                    {event.actorLabel} · {new Date(event.at).toLocaleString()}
                  </p>
                  {event.note && event.kind !== "created" ? (
                    <p className="mt-1 whitespace-pre-wrap text-sm">{event.note}</p>
                  ) : null}
                </li>
              ))}
            </ol>
          </div>
        </aside>
      </div>

      {dialog && noteFor ? (
        <Modal title={dialog.title} onClose={() => setNoteFor(null)} className="h-auto max-w-lg">
          <div className="space-y-3">
            <div>
              <Label htmlFor="ticket-note" hint="Optional">
                {dialog.label}
              </Label>
              <Textarea
                id="ticket-note"
                autoFocus
                value={note}
                maxLength={2000}
                onChange={(event) => setNote(event.target.value)}
              />
            </div>
            {error ? <p className="text-sm text-rose">{error}</p> : null}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setNoteFor(null)}>
                Cancel
              </Button>
              <Button disabled={busy} onClick={() => void act(noteFor, note)}>
                {busy ? "Saving…" : dialog.button}
              </Button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
