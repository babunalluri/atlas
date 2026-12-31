import { useEffect, useState } from "react";

import { ExampleCard } from "@/components/training/ExampleCard";
import { ExampleEditor } from "@/components/training/ExampleEditor";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";
import { Link } from "@/i18n/navigation";
import { formatApiError } from "@/lib/agentos/client";
import {
  analyzeActivity,
  deleteExample,
  getActivityTraining,
  listTargetActivities,
  plural,
  updateExample,
  type ActivityTraining,
  type TargetActivity,
  type TrainingExample,
  type TrainingTarget,
} from "@/lib/api/training";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

const PAGE = 25;

function targetKey(target: TrainingTarget) {
  return `${target.target_type}:${target.target_id}`;
}

/** Pick an agent or team, then one of its activities to learn from. */
export function LearnTab({
  targets,
  reloads = 0,
  onChanged,
}: {
  targets: TrainingTarget[];
  /** Changes when the page is refreshed: load the list again. */
  reloads?: number;
  onChanged: () => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<TrainingTarget | null>(
    targets.find((item) => item.activities > 0) ?? targets[0] ?? null,
  );
  const [activities, setActivities] = useState<TargetActivity[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<TargetActivity | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!selected) return;
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const page = await listTargetActivities(await getAccessToken(), selected, { limit: PAGE, offset });
        if (cancelled) return;
        setActivities(page.items);
        setTotal(page.total);
        setError(null);
      } catch (reason) {
        if (!cancelled) setError(formatApiError(reason, "Could not load activities"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selected, offset, version, reloads, getAccessToken]);

  const needle = filter.trim().toLowerCase();
  const shown = needle
    ? targets.filter(
        (item) =>
          item.name.toLowerCase().includes(needle) ||
          item.wings.some((wing) => wing.toLowerCase().includes(needle)),
      )
    : targets;

  if (targets.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-line px-4 py-10 text-center text-sm text-slate-muted">
        No agents or teams yet. Build one, talk to it, then come back to learn from its conversations.
      </p>
    );
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[300px_1fr]">
      <aside className="space-y-2">
        <Input
          aria-label="Find an agent or team"
          placeholder="Find an agent, team or wing"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <ul className="max-h-[60vh] space-y-1.5 overflow-y-auto pr-1">
          {shown.map((item) => {
            const active = selected !== null && targetKey(selected) === targetKey(item);
            return (
              <li key={targetKey(item)}>
                <button
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setSelected(item);
                    setOffset(0);
                  }}
                  className={cn(
                    "w-full rounded-xl border px-3 py-2.5 text-left transition",
                    active ? "border-teal bg-teal/5" : "border-line bg-raised/40 hover:border-line-strong",
                  )}
                >
                  <span className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm font-semibold">{item.name}</span>
                    <Badge tone={item.target_type === "team" ? "info" : "neutral"}>{item.target_type}</Badge>
                  </span>
                  {item.wings.length ? (
                    <span className="mt-0.5 block truncate text-xs text-slate-muted">{item.wings.join(", ")}</span>
                  ) : null}
                  <span className="mt-1 flex flex-wrap gap-x-3 text-xs text-slate-muted">
                    <span>{plural(item.activities, "activity", "activities")}</span>
                    <span className="text-teal">{item.approved} approved</span>
                    {item.drafts ? <span className="text-amber">{item.drafts} to review</span> : null}
                  </span>
                </button>
              </li>
            );
          })}
          {shown.length === 0 ? <li className="px-2 py-4 text-sm text-slate-muted">Nothing matches.</li> : null}
        </ul>
      </aside>

      <section className="table-shell min-w-0 rounded-xl">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
          <div>
            <p className="text-sm font-semibold">{selected?.name ?? "Pick an agent or team"}</p>
            <p className="text-xs text-slate-muted">
              Analyse a conversation to draft examples from it. Thumbs down and errors become corrections.
            </p>
          </div>
          {total > PAGE ? (
            <div className="flex items-center gap-2 text-xs text-slate-muted">
              <span>
                {offset + 1}–{Math.min(offset + PAGE, total)} of {total.toLocaleString()}
              </span>
              <Button size="sm" variant="secondary" disabled={offset === 0} onClick={() => setOffset(offset - PAGE)}>
                Previous
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={offset + PAGE >= total}
                onClick={() => setOffset(offset + PAGE)}
              >
                Next
              </Button>
            </div>
          ) : null}
        </header>
        {error ? <p className="px-4 py-3 text-sm text-rose">{error}</p> : null}
        {loading && activities.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-slate-muted">Loading…</p>
        ) : activities.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-slate-muted">
            No conversations with this {selected?.target_type ?? "agent"} yet.
          </p>
        ) : (
          <ul className={cn(loading && "opacity-60")}>
            {activities.map((activity) => (
              <li
                key={activity.id}
                className="flex flex-wrap items-center gap-3 border-b border-line/60 px-4 py-3 last:border-0"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{activity.name}</p>
                  <p className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-slate-muted">
                    <span>{plural(activity.run_count, "run")}</span>
                    {activity.channel ? <span>{activity.channel}</span> : null}
                    <span>{formatRelative(activity.last_activity_at ?? activity.created_at)}</span>
                    {activity.thumbs_up ? <span className="text-teal">▲ {activity.thumbs_up}</span> : null}
                    {activity.thumbs_down ? <span className="text-rose">▼ {activity.thumbs_down}</span> : null}
                  </p>
                </div>
                {activity.analyzed ? (
                  <Badge tone="success" uppercase={false}>
                    Analysed · {plural(activity.examples, "example")}
                  </Badge>
                ) : null}
                <Button
                  size="sm"
                  variant={activity.analyzed ? "secondary" : "primary"}
                  onClick={() => setOpen(activity)}
                >
                  {activity.analyzed ? "Review" : "Analyse"}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {open && selected ? (
        <ActivityReview
          activity={open}
          target={selected}
          onClose={() => setOpen(null)}
          onChanged={() => {
            setVersion((value) => value + 1);
            onChanged();
          }}
        />
      ) : null}
    </div>
  );
}

/** One activity's analysis and the examples drafted from it. */
function ActivityReview({
  activity,
  target,
  onClose,
  onChanged,
}: {
  activity: TargetActivity;
  target: TrainingTarget;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [data, setData] = useState<ActivityTraining | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<TrainingExample | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const loaded = await getActivityTraining(await getAccessToken(), activity.id);
        if (!cancelled) setData(loaded);
      } catch (reason) {
        if (!cancelled) setError(formatApiError(reason, "Could not load this activity"));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activity.id, getAccessToken]);

  async function analyse() {
    setBusy(true);
    setError(null);
    try {
      const result = await analyzeActivity(await getAccessToken(), activity.id);
      setData((current) => ({
        analysis: result.analysis,
        examples: [...result.examples, ...(current?.examples ?? [])],
      }));
      onChanged();
    } catch (reason) {
      setError(formatApiError(reason, "The analysis failed"));
    } finally {
      setBusy(false);
    }
  }

  function replace(saved: TrainingExample) {
    setData((current) =>
      current
        ? { ...current, examples: current.examples.map((row) => (row.id === saved.id ? saved : row)) }
        : current,
    );
    onChanged();
  }

  async function approve(example: TrainingExample, approved: boolean) {
    setBusy(true);
    try {
      replace(await updateExample(await getAccessToken(), example.id, { status: approved ? "approved" : "draft" }));
    } catch (reason) {
      setError(formatApiError(reason, "Could not update the example"));
    } finally {
      setBusy(false);
    }
  }

  async function remove(example: TrainingExample) {
    if (!window.confirm("Delete this example?")) return;
    setBusy(true);
    try {
      await deleteExample(await getAccessToken(), example.id);
      setData((current) =>
        current ? { ...current, examples: current.examples.filter((row) => row.id !== example.id) } : current,
      );
      onChanged();
    } catch (reason) {
      setError(formatApiError(reason, "Could not delete the example"));
    } finally {
      setBusy(false);
    }
  }

  const analysis = data?.analysis ?? null;
  const drafts = data?.examples.filter((row) => row.status === "draft") ?? [];
  return (
    <Modal
      title={activity.name}
      subtitle={`${target.name} · ${plural(activity.run_count, "run")}`}
      onClose={onClose}
      dismissOnBackdrop={!busy}
      className="max-w-3xl"
      actions={
        <Link
          href={`/admin/activities/${activity.id}`}
          className="text-xs font-semibold text-teal hover:underline"
        >
          Open activity
        </Link>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-raised/40 px-4 py-3">
          <p className="max-w-xl text-xs text-slate-muted">
            The workspace&apos;s assistant model reads the conversation and its feedback, removes personal details, and
            drafts up to five examples. Nothing guides a run until you approve it.
          </p>
          <Button disabled={busy || data === null} onClick={() => void analyse()}>
            {busy ? "Analysing…" : analysis ? "Analyse again" : "Analyse"}
          </Button>
        </div>
        {error ? <p className="text-sm text-rose">{error}</p> : null}
        {data === null && !error ? <p className="text-sm text-slate-muted">Loading…</p> : null}
        {analysis ? (
          <section className="space-y-3">
            <div>
              <p className="th-label">Summary</p>
              <p className="mt-1 text-sm">{analysis.summary || "—"}</p>
              <p className="mt-1 text-xs text-slate-muted">Analysed {formatRelative(analysis.created_at)}</p>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Points title="Went well" items={analysis.went_well} tone="text-teal" />
              <Points title="To improve" items={analysis.to_improve} tone="text-amber" />
            </div>
          </section>
        ) : null}
        {data ? (
          <section className="space-y-3">
            <p className="text-sm font-semibold">
              Examples from this activity
              {drafts.length ? <span className="ml-2 text-xs font-normal text-amber">{drafts.length} to review</span> : null}
            </p>
            {data.examples.length === 0 ? (
              <p className="text-sm text-slate-muted">
                {analysis ? "The analysis found nothing worth reusing." : "Analyse the activity to draft examples."}
              </p>
            ) : (
              data.examples.map((example) => (
                <ExampleCard
                  key={example.id}
                  example={example}
                  busy={busy}
                  onApprove={(approved) => void approve(example, approved)}
                  onEdit={() => setEditing(example)}
                  onDelete={() => void remove(example)}
                />
              ))
            )}
          </section>
        ) : null}
      </div>
      {editing ? (
        <ExampleEditor
          example={editing}
          targets={[]}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            setEditing(null);
            replace(saved);
          }}
        />
      ) : null}
    </Modal>
  );
}

function Points({ title, items, tone }: { title: string; items: string[]; tone: string }) {
  return (
    <div className="rounded-xl border border-line px-4 py-3">
      <p className={cn("th-label", tone)}>{title}</p>
      {items.length ? (
        <ul className="mt-1.5 list-disc space-y-1 pl-4 text-sm">
          {items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      ) : (
        <p className="mt-1.5 text-sm text-slate-muted">—</p>
      )}
    </div>
  );
}
