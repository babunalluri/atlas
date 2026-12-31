import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "@/i18n/navigation";

import { PublicAccessSwitch } from "@/components/access/PublicAccessSwitch";
import { BackLink } from "@/components/ui/BackLink";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { EditorActions } from "@/components/ui/EditorActions";
import { FieldError, FieldHint, Input, Label, Select, Textarea } from "@/components/ui/Field";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CloseIcon,
  MinusIcon,
  PublishIcon,
  SaveIcon,
  TrashIcon,
} from "@/components/ui/icons";
import {
  deleteWorkflow,
  listToolFunctions,
  publishWorkflow,
  saveWorkflowDraft,
  type ToolFunctionInfo,
} from "@/lib/api/admin";
import type {
  AgentSummary,
  TeamSummary,
  ToolDefinition,
  WorkflowConfig,
  WorkflowDraftInput,
  WorkflowMode,
  WorkflowStep,
} from "@/lib/api/types";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatRelative } from "@/lib/utils";
import {
  ARGUMENTS_PROBLEM,
  MAX_PARALLEL_AGENTS,
  argumentSkeleton,
  parseToolArguments,
  stepProblem,
  type EditorStep,
} from "./flow-steps";

const STEP_TYPE_LABEL: Record<WorkflowStep["targetType"], string> = {
  agent: "agent",
  team: "team",
  agents: "parallel agents",
  tool: "tool",
};

let keySeed = 0;
function nextKey() {
  keySeed += 1;
  return `step-${keySeed}`;
}

function toEditorStep(step: WorkflowStep): EditorStep {
  return {
    ...step,
    key: nextKey(),
    argumentsText:
      step.targetType === "tool" ? JSON.stringify(step.toolArguments ?? {}, null, 2) : "",
  };
}

export function WorkflowEditor({
  initial,
  agents,
  teams,
  tools,
}: {
  initial: WorkflowConfig;
  agents: AgentSummary[];
  teams: TeamSummary[];
  tools: ToolDefinition[];
}) {
  const { getAccessToken } = useAgentOsToken();
  const router = useRouter();
  const [details, setDetails] = useState(() => ({
    name: initial.name,
    description: initial.description,
    mode: initial.mode,
  }));
  const [steps, setSteps] = useState<EditorStep[]>(() => initial.steps.map(toEditorStep));
  const [status, setStatus] = useState(initial.status);
  const [draftVersion, setDraftVersion] = useState(initial.draftVersion);
  const [publishedVersion, setPublishedVersion] = useState(initial.publishedVersion);
  const [busy, setBusy] = useState<"save" | "publish" | "delete" | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [functions, setFunctions] = useState<
    Record<string, ToolFunctionInfo[] | { error: string }>
  >({});
  const requested = useRef(new Set<string>());

  const targets = useMemo(
    () => [
      ...agents.map((agent) => ({
        id: agent.id,
        name: agent.name,
        slug: agent.slug,
        type: "agent" as const,
      })),
      ...teams.map((team) => ({
        id: team.id,
        name: team.name,
        slug: team.slug,
        type: "team" as const,
      })),
    ],
    [agents, teams],
  );
  const usableTools = useMemo(() => tools.filter((tool) => tool.active), [tools]);
  const toolById = useMemo(() => new Map(tools.map((tool) => [tool.id, tool])), [tools]);

  // Load each tool step's functions once, for the function picker.
  const toolIdsKey = [
    ...new Set(
      steps
        .filter((step) => step.targetType === "tool" && step.targetConfigId)
        .map((step) => step.targetConfigId),
    ),
  ]
    .sort()
    .join(",");
  useEffect(() => {
    for (const toolId of toolIdsKey ? toolIdsKey.split(",") : []) {
      if (requested.current.has(toolId)) continue;
      requested.current.add(toolId);
      void (async () => {
        try {
          const listed = await listToolFunctions(await getAccessToken(), toolId);
          setFunctions((previous) => ({ ...previous, [toolId]: listed }));
        } catch (err) {
          setFunctions((previous) => ({
            ...previous,
            [toolId]: {
              error: err instanceof Error ? err.message : "Could not load functions",
            },
          }));
        }
      })();
    }
  }, [toolIdsKey, getAccessToken]);

  function applyWorkflow(workflow: WorkflowConfig) {
    setDetails({
      name: workflow.name,
      description: workflow.description,
      mode: workflow.mode,
    });
    setSteps(workflow.steps.map(toEditorStep));
    setStatus(workflow.status);
    setDraftVersion(workflow.draftVersion);
    setPublishedVersion(workflow.publishedVersion);
  }

  function addStep(step: WorkflowStep) {
    setSteps((previous) => [...previous, toEditorStep(step)]);
  }

  function updateStep(key: string, patch: Partial<EditorStep>) {
    setSteps((previous) =>
      previous.map((step) => (step.key === key ? { ...step, ...patch } : step)),
    );
  }

  function move(index: number, direction: -1 | 1) {
    setSteps((previous) => {
      const next = [...previous];
      const target = index + direction;
      if (target < 0 || target >= next.length) return previous;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  function chooseFunction(step: EditorStep, name: string) {
    const listed = functions[step.targetConfigId];
    const info = Array.isArray(listed) ? listed.find((fn) => fn.name === name) : undefined;
    const current = parseToolArguments(step.argumentsText);
    const empty = !current || Object.keys(current).length === 0;
    updateStep(step.key, {
      toolFunction: name || null,
      ...(info && empty
        ? { argumentsText: JSON.stringify(argumentSkeleton(info.parameters), null, 2) }
        : {}),
    });
  }

  function draftInput(): WorkflowDraftInput | string {
    if (!details.name.trim()) return "Name is required";
    if (steps.length === 0) return "Add at least one step";
    for (const [index, step] of steps.entries()) {
      const problem = stepProblem(step);
      if (problem) return `Step ${index + 1} ${problem}`;
    }
    return {
      ...details,
      steps: steps.map(({ key: _key, argumentsText, ...step }) =>
        step.targetType === "tool"
          ? { ...step, toolArguments: parseToolArguments(argumentsText) ?? {} }
          : step,
      ),
    };
  }

  async function save() {
    const input = draftInput();
    if (typeof input === "string") {
      setBanner(input);
      return;
    }
    setBusy("save");
    setBanner(null);
    try {
      applyWorkflow(await saveWorkflowDraft(await getAccessToken(), initial.id, input));
      setBanner("Draft saved");
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Save failed");
    } finally {
      setBusy(null);
    }
  }

  async function publish() {
    const input = draftInput();
    if (typeof input === "string") {
      setBanner(input);
      return;
    }
    setBusy("publish");
    setBanner(null);
    try {
      await saveWorkflowDraft(await getAccessToken(), initial.id, input);
      const published = await publishWorkflow(await getAccessToken(), initial.id);
      applyWorkflow(published);
      setBanner(`Published v${published.publishedVersion}`);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Publish failed");
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!window.confirm(`Delete “${details.name || "this flow"}”? This cannot be undone.`)) {
      return;
    }
    setBusy("delete");
    setBanner(null);
    try {
      await deleteWorkflow(await getAccessToken(), initial.id);
      router.push("/admin/workflows");
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Delete failed");
      setBusy(null);
    }
  }

  return (
    <div className="space-y-3">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-1.5">
            <BackLink href="/admin/workflows" label="Back to flows" />
            <h1 className="min-w-0 truncate py-0.5 font-display text-2xl font-semibold leading-snug tracking-tight">
              {details.name || "Untitled flow"}
            </h1>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-muted">
            <Badge tone={status === "published" ? "success" : "warning"}>{status}</Badge>
            <span>draft v{draftVersion}</span>
            {publishedVersion ? <span>live v{publishedVersion}</span> : null}
            <span>/{initial.slug}</span>
            <span>{formatRelative(initial.updatedAt)}</span>
          </div>
        </div>
        <EditorActions>
          <Button
            type="button"
            variant="danger"
            size="sm"
            icon={<TrashIcon />}
            onClick={() => void remove()}
            disabled={busy !== null}
          >
            {busy === "delete" ? "Deleting…" : "Delete"}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            icon={<SaveIcon />}
            onClick={() => void save()}
            disabled={busy !== null}
          >
            {busy === "save" ? "Saving…" : "Save"}
          </Button>
          <Button
            type="button"
            variant="accent"
            size="sm"
            icon={<PublishIcon />}
            onClick={() => void publish()}
            disabled={busy !== null}
          >
            {busy === "publish" ? "Publishing…" : "Publish"}
          </Button>
        </EditorActions>
      </header>

      <PublicAccessSwitch
        kind="workflows"
        id={initial.id}
        slug={initial.slug}
        initial={initial.publicAccess}
        published={Boolean(publishedVersion)}
      />

      {banner ? (
        <p className="rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm">{banner}</p>
      ) : null}

      <section className="rounded-xl border border-line bg-raised/40 p-4">
        <div className="grid gap-3 md:grid-cols-3">
          <div className="md:col-span-2">
            <Label htmlFor="workflow-name">Name</Label>
            <Input
              id="workflow-name"
              value={details.name}
              onChange={(event) =>
                setDetails((previous) => ({ ...previous, name: event.target.value }))
              }
            />
          </div>
          <div>
            <Label htmlFor="workflow-mode">Mode</Label>
            <Select
              id="workflow-mode"
              value={details.mode}
              onChange={(event) =>
                setDetails((previous) => ({
                  ...previous,
                  mode: event.target.value as WorkflowMode,
                }))
              }
            >
              <option value="sequential">Sequential — one step after another</option>
              <option value="parallel">Parallel — every step at once</option>
            </Select>
          </div>
          <div className="md:col-span-3">
            <Label htmlFor="workflow-description">Description</Label>
            <Input
              id="workflow-description"
              value={details.description}
              onChange={(event) =>
                setDetails((previous) => ({ ...previous, description: event.target.value }))
              }
              placeholder="Optional"
            />
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-line bg-raised/40 p-4">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">Steps</h2>
          <Badge tone={steps.length > 0 ? "success" : "warning"}>
            {steps.length} {steps.length === 1 ? "step" : "steps"}
          </Badge>
        </div>

        {steps.length === 0 ? (
          <p className="mb-3 rounded-md border border-dashed border-line px-3 py-4 text-center text-sm text-slate-muted">
            No steps yet — add an agent, a team, parallel agents or a tool below.
          </p>
        ) : (
          <ol className="mb-3 space-y-1.5">
            {steps.map((step, index) => {
              const problem = stepProblem(step);
              return (
                <li
                  key={step.key}
                  className="space-y-2 rounded-md border border-line bg-canvas/40 px-2.5 py-2"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="w-5 shrink-0 text-center text-xs text-slate-muted">
                      {index + 1}
                    </span>
                    <Input
                      aria-label={`Step ${index + 1} name`}
                      value={step.name}
                      onChange={(event) => updateStep(step.key, { name: event.target.value })}
                      className="min-w-0 max-w-xs flex-1 py-1.5"
                    />
                    {step.targetType !== "agents" ? (
                      <span className="hidden min-w-0 truncate text-xs text-slate-muted sm:inline">
                        {step.targetName || step.targetSlug}
                      </span>
                    ) : null}
                    <Badge tone={step.targetType === "tool" ? "info" : "neutral"}>
                      {STEP_TYPE_LABEL[step.targetType]}
                    </Badge>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      icon={<ArrowUpIcon />}
                      aria-label={`Move step ${index + 1} up`}
                      onClick={() => move(index, -1)}
                      disabled={index === 0}
                    >
                      ↑
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      icon={<ArrowDownIcon />}
                      aria-label={`Move step ${index + 1} down`}
                      onClick={() => move(index, 1)}
                      disabled={index === steps.length - 1}
                    >
                      ↓
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      icon={<MinusIcon />}
                      onClick={() =>
                        setSteps((previous) => previous.filter((item) => item.key !== step.key))
                      }
                    >
                      Remove
                    </Button>
                  </div>

                  {step.targetType === "agents" ? (
                    <ParallelAgentsFields
                      step={step}
                      index={index}
                      agents={agents}
                      onChange={(next) => updateStep(step.key, { agents: next })}
                    />
                  ) : null}

                  {step.targetType === "tool" ? (
                    <ToolStepFields
                      step={step}
                      index={index}
                      tool={toolById.get(step.targetConfigId)}
                      functions={functions[step.targetConfigId]}
                      onFunction={(name) => chooseFunction(step, name)}
                      onArguments={(text) => updateStep(step.key, { argumentsText: text })}
                    />
                  ) : null}

                  <div>
                    <Label htmlFor={`workflow-step-${index}-condition`}>Condition expression</Label>
                    <Input
                      id={`workflow-step-${index}-condition`}
                      value={step.conditionExpression ?? ""}
                      onChange={(event) =>
                        updateStep(step.key, { conditionExpression: event.target.value || null })
                      }
                      placeholder="Optional CEL, e.g. input.priority == 'high'"
                      className="py-1.5 font-mono text-xs"
                    />
                  </div>
                  {/* Bad arguments are already flagged under the arguments box. */}
                  {problem && problem !== ARGUMENTS_PROBLEM ? (
                    <FieldError message={`This step ${problem}.`} />
                  ) : null}
                </li>
              );
            })}
          </ol>
        )}

        <div className="space-y-2 border-t border-line pt-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-muted">Add step</p>
          <div className="flex flex-wrap gap-1">
            {targets.map((target) => (
              <button
                key={`${target.type}:${target.id}`}
                type="button"
                onClick={() =>
                  addStep({
                    name: target.name,
                    targetType: target.type,
                    targetConfigId: target.id,
                    targetName: target.name,
                    targetSlug: target.slug,
                  })
                }
                className="rounded-md border border-line bg-raised px-2 py-1 text-left text-xs hover:border-teal/50"
              >
                <span className="font-medium">{target.name}</span>
                <span className="ml-1 capitalize text-slate-muted">{target.type}</span>
              </button>
            ))}
            {agents.length >= 2 ? (
              <button
                type="button"
                onClick={() =>
                  addStep({
                    name: "Parallel agents",
                    targetType: "agents",
                    targetConfigId: "",
                    agents: [],
                  })
                }
                className="rounded-md border border-dashed border-line bg-raised px-2 py-1 text-left text-xs hover:border-teal/50"
              >
                <span className="font-medium">Parallel agents</span>
                <span className="ml-1 text-slate-muted">several agents at once</span>
              </button>
            ) : null}
            {targets.length === 0 ? (
              <p className="text-sm text-slate-muted">Publish an agent or team first.</p>
            ) : null}
          </div>
          {usableTools.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {usableTools.map((tool) => (
                <button
                  key={`tool:${tool.id}`}
                  type="button"
                  disabled={tool.approvalRequired}
                  title={
                    tool.approvalRequired
                      ? "Needs human approval, so it can only run inside an agent or team"
                      : tool.description || undefined
                  }
                  onClick={() =>
                    addStep({
                      name: tool.name,
                      targetType: "tool",
                      targetConfigId: tool.id,
                      targetName: tool.name,
                      targetSlug: tool.slug,
                      toolFunction: null,
                      toolArguments: {},
                    })
                  }
                  className="rounded-md border border-line bg-raised px-2 py-1 text-left text-xs hover:border-teal/50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span className="font-medium">{tool.name}</span>
                  <span className="ml-1 text-slate-muted">tool</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}

function ParallelAgentsFields({
  step,
  index,
  agents,
  onChange,
}: {
  step: EditorStep;
  index: number;
  agents: AgentSummary[];
  onChange: (next: NonNullable<WorkflowStep["agents"]>) => void;
}) {
  const chosen = step.agents ?? [];
  const chosenIds = new Set(chosen.map((agent) => agent.configId));
  const remaining = agents.filter((agent) => !chosenIds.has(agent.id));
  return (
    <div>
      <Label htmlFor={`workflow-step-${index}-add-agent`}>Agents that run side by side</Label>
      <div className="flex flex-wrap items-center gap-1">
        {chosen.map((agent) => (
          <span
            key={agent.configId}
            className="inline-flex items-center gap-1 rounded-md border border-line bg-raised px-2 py-0.5 text-xs"
          >
            {agent.name}
            <button
              type="button"
              aria-label={`Remove ${agent.name} from step ${index + 1}`}
              onClick={() => onChange(chosen.filter((item) => item.configId !== agent.configId))}
              className="text-slate-muted hover:text-rose"
            >
              <CloseIcon className="h-3 w-3" />
            </button>
          </span>
        ))}
        {chosen.length < MAX_PARALLEL_AGENTS && remaining.length > 0 ? (
          <div className="w-48">
            <Select
              id={`workflow-step-${index}-add-agent`}
              value=""
              onChange={(event) => {
                const agent = agents.find((item) => item.id === event.target.value);
                if (agent) {
                  onChange([...chosen, { configId: agent.id, name: agent.name, slug: agent.slug }]);
                }
              }}
              className="py-1 text-xs"
            >
              <option value="">Add agent…</option>
              {remaining.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </Select>
          </div>
        ) : null}
      </div>
      <FieldHint>
        Each agent gets the same input, and the next step sees all of their answers. 2 to{" "}
        {MAX_PARALLEL_AGENTS} agents.
      </FieldHint>
    </div>
  );
}

function ToolStepFields({
  step,
  index,
  tool,
  functions,
  onFunction,
  onArguments,
}: {
  step: EditorStep;
  index: number;
  tool: ToolDefinition | undefined;
  functions: ToolFunctionInfo[] | { error: string } | undefined;
  onFunction: (name: string) => void;
  onArguments: (text: string) => void;
}) {
  const listed = Array.isArray(functions) ? functions : null;
  const loadError = functions && !Array.isArray(functions) ? functions.error : undefined;
  const callable = listed?.filter((fn) => !fn.requiresApproval) ?? [];
  const chosen = listed?.find((fn) => fn.name === step.toolFunction);
  const argumentsValid = parseToolArguments(step.argumentsText) !== null;
  return (
    <div className="grid gap-2 md:grid-cols-3">
      <div>
        <Label htmlFor={`workflow-step-${index}-function`}>Function</Label>
        {listed ? (
          <Select
            id={`workflow-step-${index}-function`}
            value={step.toolFunction ?? ""}
            onChange={(event) => onFunction(event.target.value)}
            className="py-1.5 text-xs"
          >
            <option value="">Choose a function…</option>
            {step.toolFunction && !callable.some((fn) => fn.name === step.toolFunction) ? (
              <option value={step.toolFunction}>{step.toolFunction} (not available)</option>
            ) : null}
            {callable.map((fn) => (
              <option key={fn.name} value={fn.name}>
                {fn.name}
              </option>
            ))}
          </Select>
        ) : (
          <Input
            id={`workflow-step-${index}-function`}
            value={step.toolFunction ?? ""}
            onChange={(event) => onFunction(event.target.value.trim())}
            placeholder={functions ? "Function name" : "Loading functions…"}
            className="py-1.5 font-mono text-xs"
          />
        )}
        <FieldError message={loadError} />
        {chosen?.description ? <FieldHint>{chosen.description}</FieldHint> : null}
        {tool && !tool.active ? <FieldError message="This tool is inactive." /> : null}
      </div>
      <div className="md:col-span-2">
        <Label htmlFor={`workflow-step-${index}-arguments`}>Arguments (JSON)</Label>
        <Textarea
          id={`workflow-step-${index}-arguments`}
          value={step.argumentsText}
          onChange={(event) => onArguments(event.target.value)}
          spellCheck={false}
          className="min-h-16 py-1.5 font-mono text-xs"
          placeholder={'{ "query": "{{input}}" }'}
        />
        {argumentsValid ? (
          <FieldHint>
            {"Use {{input}} for the flow's input and {{previous}} for the previous step's output."}
          </FieldHint>
        ) : (
          <FieldError message="Arguments must be a JSON object." />
        )}
      </div>
    </div>
  );
}
