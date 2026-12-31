import { useCallback, useEffect, useState } from "react";

import { Badge } from "@/components/ui/Badge";
import { Button, buttonClassName } from "@/components/ui/Button";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PlusIcon,
  RefreshIcon,
} from "@/components/ui/icons";
import { Link, useRouter } from "@/i18n/navigation";
import { formatApiError } from "@/lib/agentos/client";
import {
  firstOpenStep,
  forgetSetupStep,
  getSetupProgress,
  isSetupStep,
  itemHref,
  rememberSetupStep,
  type SetupProgress,
  type SetupStep,
  type SetupStepKey,
} from "@/lib/api/setup-guide";
import { useAgentOsToken } from "@/lib/auth/token";
import { useSearchParams } from "@/lib/router";
import { cn } from "@/lib/utils";

type Action = { label: string; href: string };

type StepInfo = {
  title: string;
  description: string;
  /** Indented under Wing in the step list, as Command shows tasks, agents and tools. */
  nested?: boolean;
  heading: string;
  listTitle: string;
  listHint: string;
  empty: string;
  actions: Action[];
};

const STEPS: Record<SetupStepKey, StepInfo> = {
  wings: {
    title: "Wing",
    description: "Design wings for the roles and parts of your business.",
    heading: "Wing Creation",
    listTitle: "Wings in your workspace",
    listHint: "Start with an existing wing or create a new one.",
    empty: "No wings yet. A wing groups the teams, flows and tools one role uses.",
    actions: [{ label: "Create Wing", href: "/admin/wings" }],
  },
  flows: {
    title: "Teams & Flows",
    description: "Teams work together on a request; flows go step by step.",
    nested: true,
    heading: "Teams and Flows",
    listTitle: "Teams and flows in your workspace",
    listHint: "Publish one so people and the API can use it.",
    empty: "No teams or flows yet.",
    actions: [
      { label: "Create Team", href: "/admin/teams/new" },
      { label: "Create Flow", href: "/admin/workflows/new" },
    ],
  },
  agents: {
    title: "Agent",
    description: "Combine LLMs and tools to build AI agents.",
    nested: true,
    heading: "Agents",
    listTitle: "Agents in your workspace",
    listHint: "Teams and flows are made of agents.",
    empty: "No agents yet.",
    actions: [{ label: "Create Agent", href: "/admin/agents/new" }],
  },
  tools: {
    title: "Tool",
    description: "Add tools and integrations to extend what agents can do.",
    nested: true,
    heading: "Tools",
    listTitle: "Tools in your workspace",
    listHint: "APIs, Python, MCP servers and built-in toolkits.",
    empty: "No tools yet.",
    actions: [
      { label: "Create Tool", href: "/admin/tools/new?family=api&kind=http" },
      { label: "All tools", href: "/admin/tools" },
    ],
  },
  llms: {
    title: "LLMs",
    description: "Connect the language models your workspace uses.",
    heading: "LLMs",
    listTitle: "Models in your workspace",
    listHint: "Pick a default; agents can choose another.",
    empty: "No models yet. Agents need at least one.",
    actions: [{ label: "Add LLM", href: "/admin/llms" }],
  },
  people: {
    title: "People & Access",
    description: "Add people and choose what they can use.",
    heading: "People and access",
    listTitle: "People in your workspace",
    listHint: "Give each person a role, and wings for what they may use.",
    empty: "",
    actions: [
      { label: "Add User", href: "/admin/users/new" },
      { label: "All users", href: "/admin/users" },
    ],
  },
  integrations: {
    title: "Integrations",
    description: "Connect apps like Gmail and Outlook, and channels like Slack.",
    heading: "Integrations",
    listTitle: "Connected apps and channels",
    listHint: "Turn on apps people connect their own accounts to, or a chat channel.",
    empty: "",
    actions: [{ label: "Open Integrations", href: "/admin/integrations" }],
  },
};

const STATUS: Record<string, { label: string; tone: "success" | "neutral" | "info" | "warning" }> = {
  active: { label: "active", tone: "success" },
  published: { label: "published", tone: "success" },
  default: { label: "default", tone: "info" },
  draft: { label: "draft", tone: "neutral" },
  inactive: { label: "inactive", tone: "neutral" },
  not_published: { label: "not published", tone: "warning" },
};

const STAT_LABEL: Record<string, string> = {
  admins: "Admins",
  others: "Everyone else",
  pending: "Waiting to join",
  apps: "Apps turned on",
  channels: "Channels",
  teams: "Teams",
  flows: "Flows",
  published: "Published",
};

/** The Onboarding wizard: set up the workspace step by step. */
export function SetupWizard({ workspaceName }: { workspaceName?: string | null }) {
  const { getAccessToken } = useAgentOsToken();
  const router = useRouter();
  const params = useSearchParams();
  const asked = params.get("step");
  const [progress, setProgress] = useState<SetupProgress | null>(null);
  const [current, setCurrent] = useState<SetupStepKey | null>(isSetupStep(asked) ? asked : null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const next = await getSetupProgress(await getAccessToken());
      setProgress(next);
      setCurrent((step) => step ?? firstOpenStep(next.steps));
    } catch (reason) {
      setError(formatApiError(reason));
    }
  }, [getAccessToken]);

  useEffect(() => {
    forgetSetupStep();
    void load();
  }, [load]);

  if (!progress || !current) {
    return error ? (
      <p role="alert" className="text-sm text-rose">
        {error}
      </p>
    ) : (
      <p className="text-sm text-slate-muted">Loading your setup…</p>
    );
  }

  const steps = progress.steps;
  const index = Math.max(0, steps.findIndex((step) => step.key === current));
  const step = steps[index];
  const info = STEPS[step.key];

  function go(key: SetupStepKey) {
    setCurrent(key);
    router.replace(`/admin/onboarding?step=${key}`, { scroll: false });
  }

  function leave(href: string) {
    rememberSetupStep(step.key);
    router.push(href);
  }

  return (
    <div className="mx-auto grid w-full max-w-6xl gap-6 lg:grid-cols-[380px_1fr]">
      <aside className="table-shell h-fit rounded-xl p-6" aria-label="Setup steps">
        <p className="text-sm text-slate-muted">
          Set up {workspaceName ? <strong className="text-ink">{workspaceName}</strong> : "your AI workspace"}{" "}
          to start building.
        </p>
        <div className="mt-3 flex items-center gap-2">
          <div
            className="h-1.5 flex-1 overflow-hidden rounded-full bg-fog"
            role="progressbar"
            aria-label="Setup progress"
            aria-valuemin={0}
            aria-valuemax={progress.total}
            aria-valuenow={progress.done}
          >
            <div
              className="h-full rounded-full bg-teal transition-all"
              style={{ width: `${(progress.done / Math.max(1, progress.total)) * 100}%` }}
            />
          </div>
          <span className="text-xs text-slate-muted">
            {progress.done} of {progress.total} done
          </span>
        </div>
        <ol className="mt-5 space-y-1">
          {steps.map((item) => {
            const meta = STEPS[item.key];
            const active = item.key === step.key;
            return (
              <li key={item.key} className={meta.nested ? "pl-8" : ""}>
                <button
                  type="button"
                  aria-current={active ? "step" : undefined}
                  onClick={() => go(item.key)}
                  className={cn(
                    "flex w-full items-start gap-3 rounded-lg px-2 py-2 text-left transition hover:bg-mist/70",
                    active && "bg-teal/8",
                  )}
                >
                  <span
                    className={cn(
                      "mt-0.5 flex shrink-0 items-center justify-center rounded-full border",
                      meta.nested ? "h-6 w-6" : "h-8 w-8",
                      item.done
                        ? "border-teal bg-teal text-white"
                        : active
                          ? "border-teal text-teal"
                          : "border-line text-slate-muted",
                    )}
                  >
                    {item.done ? (
                      <CheckIcon className="h-3.5 w-3.5" />
                    ) : (
                      <span className="text-xs">{steps.indexOf(item) + 1}</span>
                    )}
                  </span>
                  <span className="min-w-0">
                    <span
                      className={cn(
                        "block font-medium",
                        meta.nested ? "text-sm" : "text-base",
                        active ? "text-teal" : "text-ink",
                      )}
                    >
                      {meta.title}
                      {item.locked ? (
                        <span className="ml-2 text-xs font-normal text-slate-muted">admin</span>
                      ) : null}
                    </span>
                    <span className="block text-xs text-slate-muted">{meta.description}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      </aside>

      <section className="flex min-w-0 flex-col gap-4" aria-label={info.heading}>
        <div className="flex items-center justify-between gap-3">
          <h1 className="font-display text-2xl font-semibold tracking-tight">{info.heading}</h1>
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" icon={<RefreshIcon />} onClick={() => void load()}>
              Refresh
            </Button>
            <Link href="/admin" className={buttonClassName({ variant: "secondary", size: "sm" })}>
              Exit setup
            </Link>
          </div>
        </div>

        <div className="table-shell rounded-xl">
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-5 py-4">
            <div>
              <h2 className="text-base font-semibold">{info.listTitle}</h2>
              <p className="text-sm text-slate-muted">{info.listHint}</p>
            </div>
            {step.locked ? null : (
              <div className="flex flex-wrap gap-2">
                {info.actions.map((action, position) => (
                  <Button
                    key={action.href}
                    variant={position === 0 ? "accent" : "secondary"}
                    size="sm"
                    icon={position === 0 ? <PlusIcon /> : undefined}
                    onClick={() => leave(action.href)}
                  >
                    {action.label}
                  </Button>
                ))}
              </div>
            )}
          </div>
          <StepBody step={step} info={info} onOpen={leave} />
        </div>

        {error ? (
          <p role="alert" className="text-sm text-rose">
            {error}
          </p>
        ) : null}

        <div className="flex items-center justify-center gap-2">
          <Button
            variant="secondary"
            size="icon"
            aria-label="Previous step"
            disabled={index === 0}
            onClick={() => go(steps[index - 1].key)}
          >
            <ChevronLeftIcon />
          </Button>
          <span className="text-xs text-slate-muted">
            Step {index + 1} of {steps.length}
          </span>
          {index < steps.length - 1 ? (
            <Button
              variant="secondary"
              size="icon"
              aria-label="Next step"
              onClick={() => go(steps[index + 1].key)}
            >
              <ChevronRightIcon />
            </Button>
          ) : (
            <Link href="/admin" className={buttonClassName({ variant: "accent", size: "sm" })}>
              Finish
            </Link>
          )}
        </div>
      </section>
    </div>
  );
}

function StepBody({
  step,
  info,
  onOpen,
}: {
  step: SetupStep;
  info: StepInfo;
  onOpen: (href: string) => void;
}) {
  if (step.locked) {
    return (
      <p className="px-5 py-8 text-center text-sm text-slate-muted">
        An admin of your organization does this step.
      </p>
    );
  }
  const stats = Object.entries(step.stats);
  if (step.key === "people" || step.key === "integrations") {
    return (
      <div className="grid gap-3 px-5 py-5 sm:grid-cols-3">
        {step.key === "people" ? (
          <Stat label="People" value={step.count} />
        ) : null}
        {stats.map(([key, value]) => (
          <Stat key={key} label={STAT_LABEL[key] ?? key} value={value} />
        ))}
        {step.done ? null : (
          <p className="text-sm text-slate-muted sm:col-span-3">
            {step.key === "people"
              ? "Only you so far. Add the people who will use your wings."
              : "Nothing connected yet."}
          </p>
        )}
      </div>
    );
  }
  return (
    <div>
      {stats.length ? (
        <p className="border-b border-line px-5 py-2 text-xs text-slate-muted">
          {stats.map(([key, value]) => `${STAT_LABEL[key] ?? key}: ${value}`).join(" · ")}
        </p>
      ) : null}
      {step.items.length === 0 ? (
        <p className="px-5 py-8 text-center text-sm text-slate-muted">{info.empty}</p>
      ) : (
        <ul aria-label={info.listTitle}>
          {step.items.map((item) => {
            const href = itemHref(step.key, item);
            const status = STATUS[item.status];
            return (
              <li
                key={item.id}
                className="flex items-center gap-3 border-b border-line/60 px-5 py-3 last:border-0"
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-teal/10 text-xs font-semibold uppercase text-teal">
                  {item.name.slice(0, 2)}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{item.name}</p>
                  {item.detail ? (
                    <p className="truncate text-xs text-slate-muted">{item.detail}</p>
                  ) : null}
                </div>
                {status ? <Badge tone={status.tone}>{status.label}</Badge> : null}
                {href ? (
                  <Button variant="ghost" size="sm" onClick={() => onOpen(href)}>
                    Open
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {step.count > step.items.length ? (
        <p className="border-t border-line px-5 py-2 text-xs text-slate-muted">
          Showing the newest {step.items.length} of {step.count}.
        </p>
      ) : null}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-line px-4 py-3">
      <p className="th-label">{label}</p>
      <p className="mt-1 font-display text-2xl font-semibold">{value}</p>
    </div>
  );
}
