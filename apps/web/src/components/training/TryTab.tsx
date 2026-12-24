import { useState } from "react";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Label, Select, Textarea } from "@/components/ui/Field";
import { SearchIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import { scorePercent, searchExamples, type SearchHit, type TrainingTarget } from "@/lib/api/training";
import { useAgentOsToken } from "@/lib/auth/token";

/** Type a message as a person would: see which examples would guide the run. */
export function TryTab({ targets, maxExamples }: { targets: TrainingTarget[]; maxExamples: number }) {
  const { getAccessToken } = useAgentOsToken();
  const [message, setMessage] = useState("");
  const [target, setTarget] = useState("");
  const [approvedOnly, setApprovedOnly] = useState(false);
  const [result, setResult] = useState<{ mode: string; items: SearchHit[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    if (!message.trim()) return;
    setBusy(true);
    setError(null);
    const [targetType, targetId] = target ? target.split(":") : [undefined, undefined];
    try {
      setResult(
        await searchExamples(await getAccessToken(), {
          query: message.trim(),
          target_type: targetType as "agent" | "team" | undefined,
          target_id: targetId,
          approved_only: approvedOnly,
          limit: 10,
        }),
      );
    } catch (reason) {
      setError(formatApiError(reason, "Search failed"));
    } finally {
      setBusy(false);
    }
  }

  const guiding = result?.items.filter((item) => item.would_guide).slice(0, maxExamples) ?? [];
  const guidingIds = new Set(guiding.map((item) => item.id));
  return (
    <div className="grid gap-4 lg:grid-cols-[360px_1fr]">
      <form
        className="space-y-3 rounded-xl border border-line bg-raised/40 p-4"
        onSubmit={(event) => {
          event.preventDefault();
          void run();
        }}
      >
        <div>
          <Label htmlFor="try-message">A person&apos;s message</Label>
          <Textarea
            id="try-message"
            rows={4}
            maxLength={4000}
            value={message}
            placeholder="e.g. I can't sign in, how do I get a new password?"
            onChange={(event) => setMessage(event.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="try-target">Agent or team</Label>
          <Select id="try-target" value={target} onChange={(event) => setTarget(event.target.value)}>
            <option value="">All agents and teams</option>
            {targets.map((item) => (
              <option key={`${item.target_type}:${item.target_id}`} value={`${item.target_type}:${item.target_id}`}>
                {item.name} ({item.target_type})
              </option>
            ))}
          </Select>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="size-4 accent-teal"
            checked={approvedOnly}
            onChange={(event) => setApprovedOnly(event.target.checked)}
          />
          Approved examples only
        </label>
        <Button type="submit" icon={<SearchIcon />} disabled={busy || !message.trim()}>
          {busy ? "Searching…" : "Find examples"}
        </Button>
        <p className="text-xs text-slate-muted">
          A run gets up to {maxExamples} approved examples close enough to the message, added to its context.
        </p>
      </form>

      <section className="space-y-3">
        {error ? <p className="text-sm text-rose">{error}</p> : null}
        {result === null ? (
          <p className="rounded-xl border border-dashed border-line px-4 py-10 text-center text-sm text-slate-muted">
            Results show here, closest first.
          </p>
        ) : (
          <>
            <p className="text-sm">
              {target
                ? guiding.length
                  ? `${guiding.length} example${guiding.length === 1 ? "" : "s"} would guide this run.`
                  : "No example is close enough to guide this run."
                : "Pick an agent or team to see what would guide its run."}{" "}
              <span className="text-xs text-slate-muted">
                Matched by {result.mode === "meaning" ? "meaning (embeddings)" : "keywords (no embedding credential)"}.
              </span>
            </p>
            {result.items.length === 0 ? (
              <p className="text-sm text-slate-muted">No example shares anything with this message.</p>
            ) : (
              <ul className="space-y-2">
                {result.items.map((item) => (
                  <li key={item.id} className="rounded-xl border border-line bg-raised/40 p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-display text-lg font-semibold tabular-nums">{scorePercent(item.score)}</span>
                      <Badge tone="neutral" uppercase={false}>
                        {item.matched_by}
                      </Badge>
                      <Badge tone={item.status === "approved" ? "success" : "warning"}>{item.status}</Badge>
                      {target && guidingIds.has(item.id) ? (
                        <Badge tone="info" uppercase={false}>
                          Would guide
                        </Badge>
                      ) : null}
                      <span className="ml-auto text-xs text-slate-muted">{item.target_name}</span>
                    </div>
                    <p className="mt-2 text-sm font-medium">{item.question}</p>
                    <p className="mt-0.5 line-clamp-3 text-xs text-slate-muted">{item.answer}</p>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>
    </div>
  );
}
