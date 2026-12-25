import { useState } from "react";

import { ExamplesTab } from "@/components/training/ExamplesTab";
import { LearnTab } from "@/components/training/LearnTab";
import { TryTab } from "@/components/training/TryTab";
import { Button } from "@/components/ui/Button";
import { Select } from "@/components/ui/Field";
import { RefreshIcon } from "@/components/ui/icons";
import { Switch } from "@/components/ui/Switch";
import { Link } from "@/i18n/navigation";
import { formatApiError } from "@/lib/agentos/client";
import {
  getTrainingStats,
  listTrainingTargets,
  saveTrainingSettings,
  type TrainingSettings,
  type TrainingStats,
  type TrainingTarget,
} from "@/lib/api/training";
import { useAgentOsToken } from "@/lib/auth/token";
import { cn } from "@/lib/utils";

type Tab = "learn" | "examples" | "try";

const TABS: Array<{ key: Tab; label: string }> = [
  { key: "learn", label: "Learn from activities" },
  { key: "examples", label: "Examples" },
  { key: "try", label: "Try a message" },
];

function initialTab(): Tab {
  if (typeof window === "undefined") return "learn";
  const wanted = new URLSearchParams(window.location.search).get("tab");
  return TABS.some((tab) => tab.key === wanted) ? (wanted as Tab) : "learn";
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl border border-line bg-raised/40 px-4 py-3">
      <p className="th-label">{label}</p>
      <p className="mt-1 font-display text-2xl font-semibold tabular-nums">{value}</p>
      {hint ? <p className="mt-0.5 text-xs text-slate-muted">{hint}</p> : null}
    </div>
  );
}

/** The Training page: learn from conversations, review examples, see what guides a run. */
export function TrainingPanel({
  initialStats,
  initialTargets,
}: {
  initialStats: TrainingStats;
  initialTargets: TrainingTarget[];
}) {
  const { getAccessToken } = useAgentOsToken();
  const [stats, setStats] = useState(initialStats);
  const [targets, setTargets] = useState(initialTargets);
  const [tab, setTab] = useState<Tab>(initialTab);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Bumped by the Refresh button, so the open tab reloads its own list too.
  const [reloads, setReloads] = useState(0);

  async function refresh() {
    try {
      const token = await getAccessToken();
      const [nextStats, nextTargets] = await Promise.all([getTrainingStats(token), listTrainingTargets(token)]);
      setStats(nextStats);
      setTargets(nextTargets.items);
      setError(null);
    } catch (reason) {
      setError(formatApiError(reason, "Could not refresh"));
    }
  }

  async function saveSettings(next: TrainingSettings) {
    setBusy(true);
    setError(null);
    try {
      const saved = await saveTrainingSettings(await getAccessToken(), next);
      setStats((current) => ({ ...current, settings: saved }));
    } catch (reason) {
      setError(formatApiError(reason, "Could not save"));
    } finally {
      setBusy(false);
    }
  }

  function choose(next: Tab) {
    setTab(next);
    const url = new URL(window.location.href);
    if (next === "learn") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    window.history.replaceState(window.history.state, "", url);
  }

  const settings = stats.settings;
  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">Training</h1>
          <p className="mt-0.5 max-w-3xl text-sm text-slate-muted">
            Teach agents and teams from their own conversations. Analyse an activity to draft examples of good
            answers, correct and approve them, and approved examples guide future runs on similar questions.
          </p>
        </div>
        <Button
          variant="secondary"
          icon={<RefreshIcon />}
          onClick={() => {
            setReloads((value) => value + 1);
            void refresh();
          }}
        >
          Refresh
        </Button>
      </header>

      <section className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-xl border border-line bg-raised/40 px-4 py-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold">Guide runs with approved examples</p>
          <p className="text-xs text-slate-muted">
            {settings.use_in_runs
              ? "On: the closest approved examples join each run's context."
              : "Off: examples are kept, but no run sees them."}
          </p>
        </div>
        <label className="flex items-center gap-2 whitespace-nowrap text-xs text-slate-muted">
          Up to
          <Select
            aria-label="Examples per run"
            className="w-auto py-1"
            value={settings.max_examples}
            disabled={busy || !settings.use_in_runs}
            onChange={(event) => void saveSettings({ ...settings, max_examples: Number(event.target.value) })}
          >
            {Array.from({ length: 10 }, (_, index) => index + 1).map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
          per run
        </label>
        <Switch
          checked={settings.use_in_runs}
          label="Guide runs with approved examples"
          disabled={busy}
          onChange={(value) => void saveSettings({ ...settings, use_in_runs: value })}
        />
      </section>

      {!stats.embeddings_available ? (
        <p role="status" className="rounded-xl border border-amber/30 bg-amber/10 px-4 py-2.5 text-sm text-ink">
          No OpenAI credential, so examples are matched by keywords rather than meaning.{" "}
          <Link href="/admin/credentials" className="font-semibold text-teal hover:underline">
            Add one in Credentials
          </Link>{" "}
          to match by meaning.
        </p>
      ) : null}
      {error ? <p className="text-sm text-rose">{error}</p> : null}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Stat
          label="Activities analysed"
          value={stats.activities_analyzed.toLocaleString()}
          hint={`of ${stats.activities.toLocaleString()} agent and team activities`}
        />
        <Stat label="Approved examples" value={stats.approved.toLocaleString()} hint="Guide runs" />
        <Stat label="Drafts to review" value={stats.drafts.toLocaleString()} hint="Not used until approved" />
        <Stat
          label="Embedded"
          value={`${stats.coverage}%`}
          hint={stats.pending_embeddings ? `${stats.pending_embeddings} waiting` : "All matched by meaning"}
        />
        <Stat label="Times used" value={stats.times_used.toLocaleString()} hint="Examples added to runs" />
      </div>

      <div role="tablist" aria-label="Training" className="flex gap-1 border-b border-line">
        {TABS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            onClick={() => choose(item.key)}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm font-medium transition",
              tab === item.key ? "border-teal text-ink" : "border-transparent text-slate-muted hover:text-ink",
            )}
          >
            {item.label}
            {item.key === "examples" && stats.drafts ? (
              <span className="ml-1.5 rounded-full bg-amber/15 px-1.5 text-xs text-amber">{stats.drafts}</span>
            ) : null}
          </button>
        ))}
      </div>
      <div role="tabpanel">
        {tab === "learn" ? (
          <LearnTab targets={targets} reloads={reloads} onChanged={() => void refresh()} />
        ) : tab === "examples" ? (
          <ExamplesTab
            targets={targets}
            embeddingsAvailable={stats.embeddings_available}
            reloads={reloads}
            onChanged={() => void refresh()}
          />
        ) : (
          <TryTab targets={targets} maxExamples={settings.max_examples} />
        )}
      </div>
    </div>
  );
}
