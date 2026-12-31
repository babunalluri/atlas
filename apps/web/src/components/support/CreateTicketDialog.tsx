import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/Button";
import { Input, Label, Textarea } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";
import { formatApiError } from "@/lib/agentos/client";
import { channelLabel, listActivities, type ActivitySummary } from "@/lib/api/activities";
import { createTicket, type SupportTicketDetail } from "@/lib/api/support-tickets";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

/** Create Support Ticket: Activity (required, searchable) and Message (optional). */
export function CreateTicketDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (ticket: SupportTicketDetail) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [q, setQ] = useState("");
  const [options, setOptions] = useState<ActivitySummary[]>([]);
  const [searching, setSearching] = useState(true);
  const [picked, setPicked] = useState<ActivitySummary | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  useEffect(() => {
    const id = ++request.current;
    setSearching(true);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const page = await listActivities(await getAccessToken(), { q, page: 1, pageSize: 8 });
          if (id === request.current) setOptions(page.items);
        } catch (reason) {
          if (id === request.current) setError(formatApiError(reason, "Could not search activities"));
        } finally {
          if (id === request.current) setSearching(false);
        }
      })();
    }, 250);
    return () => clearTimeout(timer);
  }, [q, getAccessToken]);

  async function submit() {
    if (!picked) return;
    setBusy(true);
    setError(null);
    try {
      onCreated(await createTicket(await getAccessToken(), { activityId: picked.id, message }));
    } catch (reason) {
      setError(formatApiError(reason, "Could not create the ticket"));
      setBusy(false);
    }
  }

  return (
    <Modal title="Create Support Ticket" onClose={onClose} className="h-auto max-w-2xl">
      <div className="space-y-4">
        <div>
          <Label htmlFor="ticket-activity">Activity</Label>
          {picked ? (
            <div className="flex items-center justify-between gap-3 rounded-md border border-teal bg-teal/[0.06] px-3 py-2">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{picked.name}</p>
                <p className="text-xs text-slate-muted">
                  {picked.userLabel} · {picked.targetName ?? "Deleted"} ·{" "}
                  {channelLabel(picked.channel)}
                </p>
              </div>
              <Button size="sm" variant="ghost" onClick={() => setPicked(null)}>
                Change
              </Button>
            </div>
          ) : (
            <>
              <Input
                id="ticket-activity"
                value={q}
                autoFocus
                placeholder="Search activities by name or first message…"
                onChange={(event) => setQ(event.target.value)}
              />
              <ul
                aria-label="Matching activities"
                className={cn(
                  "mt-2 max-h-64 overflow-auto rounded-md border border-line",
                  searching && "opacity-60",
                )}
              >
                {options.map((item) => (
                  <li key={item.id} className="border-b border-line/60 last:border-0">
                    <button
                      type="button"
                      onClick={() => setPicked(item)}
                      className="w-full px-3 py-2 text-left hover:bg-mist/70"
                    >
                      <p className="truncate text-sm font-medium">{item.name}</p>
                      <p className="text-xs text-slate-muted">
                        {item.userLabel} · {item.targetName ?? "Deleted"} ·{" "}
                        {formatRelative(item.lastActivityAt ?? item.createdAt)}
                      </p>
                    </button>
                  </li>
                ))}
                {!searching && options.length === 0 ? (
                  <li className="px-3 py-4 text-center text-sm text-slate-muted">
                    No activities match.
                  </li>
                ) : null}
              </ul>
            </>
          )}
        </div>
        <div>
          <Label htmlFor="ticket-message" hint="Optional">
            Message
          </Label>
          <Textarea
            id="ticket-message"
            value={message}
            maxLength={2000}
            placeholder="What should support look at?"
            onChange={(event) => setMessage(event.target.value)}
          />
        </div>
        {error ? <p className="text-sm text-rose">{error}</p> : null}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!picked || busy} onClick={() => void submit()}>
            {busy ? "Creating…" : "Create ticket"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
