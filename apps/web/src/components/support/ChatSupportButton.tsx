import { useCallback, useEffect, useState } from "react";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Label, Textarea } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";
import { formatApiError } from "@/lib/agentos/client";
import {
  listMyTickets,
  raiseMyTicket,
  ticketEventLabel,
  ticketNumber,
  ticketStatusLabel,
  ticketStatusTone,
  type RequesterTicket,
} from "@/lib/api/support-tickets";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatRelative } from "@/lib/utils";

/** "Get help" in a conversation: raise a support ticket on it and follow its progress. */
export function ChatSupportButton({ sessionId }: { sessionId: string }) {
  const { getAccessToken } = useAgentOsToken();
  const [tickets, setTickets] = useState<RequesterTicket[]>([]);
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setTickets(await listMyTickets(await getAccessToken(), sessionId));
    } catch {
      setTickets([]); // a brand-new conversation has no record yet
    }
  }, [getAccessToken, sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function send() {
    setBusy(true);
    setError(null);
    try {
      const ticket = await raiseMyTicket(await getAccessToken(), sessionId, message);
      setTickets((current) => [ticket, ...current]);
      setMessage("");
    } catch (reason) {
      setError(formatApiError(reason, "Could not reach support"));
    } finally {
      setBusy(false);
    }
  }

  const active = tickets.find((ticket) => ticket.status !== "resolved");

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpen(true);
          void load();
        }}
        className="rounded-lg border border-line bg-raised/70 px-3 py-1.5 text-xs font-medium text-slate-muted transition hover:border-[var(--tenant-accent)]/60 hover:text-ink"
      >
        {active ? `Help requested ${ticketNumber(active.number)}` : "Get help"}
      </button>
      {open ? (
        <Modal
          title="Get help with this conversation"
          subtitle="Support can read this conversation to help you."
          onClose={() => setOpen(false)}
          className="h-auto max-w-lg"
        >
          <div className="space-y-4">
            {!active ? (
              <div className="space-y-2">
                <Label htmlFor="chat-ticket-message" hint="Optional">
                  What went wrong?
                </Label>
                <Textarea
                  id="chat-ticket-message"
                  autoFocus
                  value={message}
                  maxLength={2000}
                  onChange={(event) => setMessage(event.target.value)}
                />
                {error ? <p className="text-sm text-rose">{error}</p> : null}
                <div className="flex justify-end">
                  <Button disabled={busy} onClick={() => void send()}>
                    {busy ? "Sending…" : "Send to support"}
                  </Button>
                </div>
              </div>
            ) : null}
            {tickets.length ? (
              <ul aria-label="Your tickets" className="space-y-3">
                {tickets.map((ticket) => (
                  <li key={ticket.id} className="rounded-lg border border-line p-3">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-sm font-semibold">
                        {ticketNumber(ticket.number)}
                      </span>
                      <Badge dot tone={ticketStatusTone(ticket.status)}>
                        {ticket.status === "open" ? "Waiting for support" : ticketStatusLabel(ticket.status)}
                      </Badge>
                    </div>
                    {ticket.resolution ? (
                      <p className="mt-2 text-sm">{ticket.resolution}</p>
                    ) : null}
                    <ol className="mt-2 space-y-0.5 text-xs text-slate-muted">
                      {ticket.history.map((step, index) => (
                        <li key={`${step.kind}-${index}`}>
                          {ticketEventLabel(step.kind)} · {formatRelative(step.at)}
                        </li>
                      ))}
                    </ol>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </>
  );
}
