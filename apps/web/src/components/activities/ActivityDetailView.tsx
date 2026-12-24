import { useState } from "react";

import { JsonTree } from "@/components/activities/JsonTree";
import { ActivityTickets } from "@/components/support/ActivityTickets";
import { ChatMarkdown } from "@/components/chat/ChatMarkdown";
import { BackLink } from "@/components/ui/BackLink";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyIcon, PencilIcon, StopIcon } from "@/components/ui/icons";
import { Modal } from "@/components/ui/Modal";
import { formatApiError } from "@/lib/agentos/client";
import { learnFromActivity } from "@/lib/api/impressions";
import { Link } from "@/i18n/navigation";
import {
  channelLabel,
  exportActivity,
  formatDuration,
  formatTokens,
  getActivity,
  getActivityLogs,
  renameActivity,
  statusLabel,
  statusTone,
  stopActivity,
  targetTypeLabel,
  type ActivityDetail,
  type ActivityRun,
  type TokenUsage,
} from "@/lib/api/activities";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn, formatRelative } from "@/lib/utils";

type Tab = "transcript" | "feedback" | "tickets";
type Panel = { kind: "logs"; text: string } | { kind: "json"; value: unknown } | null;

function runTone(status: string) {
  if (status === "completed") return "success" as const;
  if (status === "error") return "danger" as const;
  if (status === "paused") return "warning" as const;
  if (status === "running") return "info" as const;
  return "neutral" as const;
}

export function TokenTiles({ tokens, durationMs }: { tokens: TokenUsage; durationMs: number }) {
  const tiles: Array<[string, string]> = [
    ["Tokens in", formatTokens(tokens.inputTokens)],
    ["Tokens out", formatTokens(tokens.outputTokens)],
    ["Total tokens", formatTokens(tokens.totalTokens)],
    ["Cache read", formatTokens(tokens.cacheReadTokens)],
    ["Cache write", formatTokens(tokens.cacheWriteTokens)],
    ["Reasoning", formatTokens(tokens.reasoningTokens)],
    ["Run time", formatDuration(durationMs)],
  ];
  return (
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
      {tiles.map(([label, value]) => (
        <div key={label} className="rounded-lg border border-line bg-raised px-3 py-2">
          <dt className="th-label">{label}</dt>
          <dd className="mt-0.5 font-mono text-sm tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function RunBlock({ run }: { run: ActivityRun }) {
  const [open, setOpen] = useState(false);
  const tools = run.steps.filter((step) => step.toolName);
  return (
    <li className="space-y-2">
      <div className="flex justify-end">
        <div className="max-w-[min(100%,40rem)] rounded-2xl bg-ink px-4 py-3 text-sm text-canvas">
          <p className="whitespace-pre-wrap">{run.message || "(empty message)"}</p>
          <p className="mt-1 text-right font-mono text-[10px] opacity-60">
            {new Date(run.startedAt).toLocaleString()}
          </p>
        </div>
      </div>
      <div className="flex justify-start">
        <div className="w-full max-w-[min(100%,48rem)] rounded-2xl border border-line bg-raised px-4 py-3 text-sm">
          <div className="mb-1.5 flex flex-wrap items-center gap-2">
            <Badge dot tone={runTone(run.status)}>
              {run.status}
            </Badge>
            <span className="mono-cell text-slate-muted">
              {formatDuration(run.durationMs)} · {formatTokens(run.tokens.inputTokens)} in ·{" "}
              {formatTokens(run.tokens.outputTokens)} out
            </span>
          </div>
          {run.reply ? (
            <ChatMarkdown content={run.reply} />
          ) : run.error ? null : (
            <p className="text-slate-muted">{run.status === "running" ? "Working…" : "No reply"}</p>
          )}
          {run.error ? <p className="mt-1 text-sm text-rose">{run.error}</p> : null}
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((current) => !current)}
            className="mt-2 text-xs font-semibold text-teal hover:underline"
          >
            {open ? "Hide" : "Show"} execution details
            {tools.length ? ` · ${tools.length} tool call${tools.length === 1 ? "" : "s"}` : ""}
          </button>
          {open ? (
            <div className="mt-2 space-y-2 rounded-lg border border-line bg-canvas p-3 text-xs">
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                <dt className="text-slate-muted">Ran</dt>
                <dd>{run.name}</dd>
                <dt className="text-slate-muted">Model</dt>
                <dd className="font-mono">{run.modelId ?? "—"}</dd>
                <dt className="text-slate-muted">Run id</dt>
                <dd className="font-mono">{run.runId ?? "—"}</dd>
                <dt className="text-slate-muted">Tokens</dt>
                <dd className="font-mono">
                  {run.tokens.totalTokens} total · {run.tokens.cacheReadTokens} cache read ·{" "}
                  {run.tokens.reasoningTokens} reasoning
                </dd>
              </dl>
              {run.steps.length ? (
                <ol className="space-y-1.5 border-t border-line pt-2">
                  {run.steps.map((step, index) => (
                    <li key={`${step.at}-${index}`}>
                      <p className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-slate-muted">
                          {new Date(step.at).toLocaleTimeString()}
                        </span>
                        <Badge tone={step.error ? "danger" : "neutral"} uppercase={false}>
                          {step.kind}
                        </Badge>
                        <span className="font-medium">{step.toolName ?? step.name}</span>
                      </p>
                      {step.arguments ? (
                        <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded bg-fog/50 p-2 font-mono">
                          {step.arguments}
                        </pre>
                      ) : null}
                      {step.result ? (
                        <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-fog/30 p-2 font-mono">
                          {step.result}
                        </pre>
                      ) : null}
                      {step.error ? <p className="mt-1 text-rose">{step.error}</p> : null}
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="text-slate-muted">No steps recorded.</p>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </li>
  );
}

export function ActivityDetailView({ initial }: { initial: ActivityDetail }) {
  const { getAccessToken } = useAgentOsToken();
  const [activity, setActivity] = useState(initial);
  const [tab, setTab] = useState<Tab>("transcript");
  const [panel, setPanel] = useState<Panel>(null);
  const [jsonView, setJsonView] = useState<"parsed" | "raw">("parsed");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [learnedId, setLearnedId] = useState<string | null>(null);

  async function run(label: string, work: (token: string) => Promise<void>, failure: string) {
    setBusy(label);
    setError(null);
    setNotice(null);
    setLearnedId(null);
    try {
      await work(await getAccessToken());
    } catch (reason) {
      setError(formatApiError(reason, failure));
    } finally {
      setBusy(null);
    }
  }

  const rename = () => {
    const name = window.prompt("Activity name", activity.name);
    if (name === null || !name.trim() || name.trim() === activity.name) return;
    void run(
      "rename",
      async (token) => {
        const saved = await renameActivity(token, activity.id, name);
        setActivity((current) => ({ ...current, name: saved.name }));
      },
      "Could not rename the activity",
    );
  };

  const stop = () => {
    if (!window.confirm("This will terminate the running activity.")) return;
    void run(
      "stop",
      async (token) => {
        const result = await stopActivity(token, activity.id);
        setNotice(
          result.wasRunning
            ? "Stopped."
            : "The run was no longer running anywhere; it is now marked as stopped.",
        );
        setActivity(await getActivity(token, activity.id));
      },
      "Could not stop the activity",
    );
  };

  const learn = () =>
    void run(
      "learn",
      async (token) => {
        const impression = await learnFromActivity(token, activity.id);
        setLearnedId(impression.id);
        setNotice(`Updated what ${impression.target_name ?? "it"} knows about ${impression.user_label}.`);
      },
      "Could not learn from this activity",
    );

  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text).then(
      () => setNotice("Copied."),
      () => setError("Copy failed"),
    );
  };

  const ups = activity.feedback.filter((item) => item.rating === 1).length;
  const downs = activity.feedback.length - ups;

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          <BackLink href="/admin/activities" label="Back to activities" />
          <div className="min-w-0">
          <h1 className="font-display text-2xl font-semibold tracking-tight">{activity.name}</h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-sm text-slate-muted">
            <Badge dot tone={statusTone(activity.status)}>
              {statusLabel(activity.status)}
            </Badge>
            <Badge tone="info" uppercase={false}>
              {channelLabel(activity.channel)}
            </Badge>
            <span>{activity.userLabel}</span>
            <span>·</span>
            <span>
              {targetTypeLabel(activity.targetType)}: {activity.targetName ?? "Deleted"}
            </span>
            <span>·</span>
            <span>Started {formatRelative(activity.createdAt)}</span>
            {activity.pendingApprovals ? (
              <Badge tone="warning">
                {activity.pendingApprovals} approval{activity.pendingApprovals === 1 ? "" : "s"} waiting
              </Badge>
            ) : null}
          </div>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {activity.status === "running" ? (
            <Button variant="danger" icon={<StopIcon />} disabled={busy !== null} onClick={stop}>
              {busy === "stop" ? "Stopping…" : "Stop"}
            </Button>
          ) : null}
          <Button variant="secondary" icon={<PencilIcon />} disabled={busy !== null} onClick={rename}>
            Edit name
          </Button>
          {activity.targetType === "agent" || activity.targetType === "team" ? (
            <Button
              variant="secondary"
              disabled={busy !== null}
              onClick={learn}
              title="Learn what this person prefers, for this agent or team"
            >
              {busy === "learn" ? "Learning…" : "Learn impression"}
            </Button>
          ) : null}
          <Button
            variant="secondary"
            disabled={busy !== null}
            onClick={() =>
              void run(
                "logs",
                async (token) => setPanel({ kind: "logs", text: await getActivityLogs(token, activity.id) }),
                "Could not load the logs",
              )
            }
          >
            Terminal logs
          </Button>
          <Button
            variant="secondary"
            disabled={busy !== null}
            onClick={() =>
              void run(
                "json",
                async (token) => setPanel({ kind: "json", value: await exportActivity(token, activity.id) }),
                "Could not load the JSON",
              )
            }
          >
            Response JSON
          </Button>
        </div>
      </header>
      {error ? <p className="text-sm text-rose">{error}</p> : null}
      {notice ? (
        <p role="status" className="text-sm text-ink-soft">
          {notice}
          {learnedId ? (
            <>
              {" "}
              <Link href={`/admin/impressions/${learnedId}`} className="underline">
                Open the impression
              </Link>
            </>
          ) : null}
        </p>
      ) : null}

      <TokenTiles tokens={activity.tokens} durationMs={activity.durationMs} />

      <div role="tablist" aria-label="Activity" className="flex gap-1 border-b border-line">
        {(
          [
            ["transcript", `Transcript (${activity.runCount})`],
            ["feedback", `Feedback (${activity.feedback.length})`],
            ["tickets", "Support tickets"],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={tab === value}
            onClick={() => setTab(value)}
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

      {tab === "transcript" ? (
        <section aria-label="Transcript">
          {activity.runCount > activity.runsShown ? (
            <p className="mb-3 text-xs text-slate-muted">
              Showing the latest {activity.runsShown} of {activity.runCount} runs.
            </p>
          ) : null}
          <ol className="space-y-5">
            {activity.runs.map((item) => (
              <RunBlock key={item.id} run={item} />
            ))}
          </ol>
        </section>
      ) : tab === "tickets" ? (
        <ActivityTickets activityId={activity.id} />
      ) : (
        <section aria-label="Feedback" className="space-y-3">
          {activity.feedback.length === 0 ? (
            <p className="text-sm text-slate-muted">No feedback yet.</p>
          ) : (
            <>
              <p className="text-sm text-ink-soft">
                {ups} helpful · {downs} not helpful
              </p>
              <ul className="table-shell rounded-xl">
                {activity.feedback.map((item) => (
                  <li
                    key={item.id}
                    className="flex items-start justify-between gap-3 border-b border-line/60 px-4 py-2.5 last:border-0"
                  >
                    <div>
                      <Badge tone={item.rating === 1 ? "success" : "danger"}>
                        {item.rating === 1 ? "helpful" : "not helpful"}
                      </Badge>
                      {item.comment ? <p className="mt-1 text-sm">{item.comment}</p> : null}
                    </div>
                    <p className="mono-cell shrink-0 text-right text-slate-muted">
                      {item.userLabel}
                      <br />
                      {formatRelative(item.createdAt)}
                    </p>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}

      {panel?.kind === "logs" ? (
        <Modal
          title="Terminal logs"
          subtitle="One line per recorded event."
          onClose={() => setPanel(null)}
          className="h-auto max-w-4xl"
          actions={
            <Button size="sm" variant="secondary" icon={<CopyIcon />} onClick={() => copy(panel.text)}>
              Copy
            </Button>
          }
        >
          <pre
            aria-label="Log text"
            className="max-h-[60vh] overflow-auto whitespace-pre rounded-lg bg-ink p-3 font-mono text-xs text-canvas"
          >
            {panel.text}
          </pre>
        </Modal>
      ) : null}
      {panel?.kind === "json" ? (
        <Modal
          title="Response JSON"
          onClose={() => setPanel(null)}
          className="h-auto max-w-4xl"
          actions={
            <Button
              size="sm"
              variant="secondary"
              icon={<CopyIcon />}
              onClick={() => copy(JSON.stringify(panel.value, null, 2))}
            >
              Copy JSON
            </Button>
          }
        >
          <div className="mb-2 flex gap-1">
            {(["parsed", "raw"] as const).map((view) => (
              <Button
                key={view}
                size="sm"
                variant={jsonView === view ? "primary" : "ghost"}
                onClick={() => setJsonView(view)}
              >
                {view === "parsed" ? "Parsed" : "Raw"}
              </Button>
            ))}
          </div>
          <div
            aria-label="Activity JSON"
            className="max-h-[60vh] overflow-auto rounded-lg border border-line bg-canvas p-3 font-mono text-xs"
          >
            {jsonView === "parsed" ? (
              <JsonTree value={panel.value} />
            ) : (
              <pre className="whitespace-pre-wrap break-words">
                {JSON.stringify(panel.value, null, 2)}
              </pre>
            )}
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
