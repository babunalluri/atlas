import { useState } from "react";

import { AssistedTextField, Switch } from "@/components/team-builder/TeamTaskSettings";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { FieldError, Input, Label, Select, Textarea } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";
import { formatApiError } from "@/lib/agentos/client";
import { testAgent, type AgentTestResult } from "@/lib/api/admin";
import type { AgentSettings } from "@/lib/api/types";
import { useAgentOsToken } from "@/lib/auth/token";
import { parseOutputSchema } from "@/lib/validation/agent-form";

const STARTER_SCHEMA = `{
  "type": "object",
  "properties": {
    "answer": { "type": "string" }
  },
  "required": ["answer"]
}`;

export function schemaToText(schema: Record<string, unknown> | null): string {
  return schema ? JSON.stringify(schema, null, 2) : "";
}

/** Goal, expected output, output format, tool-call limit and learning. */
export function AgentBehaviourSection({
  settings,
  onChange,
  schemaText,
  onSchemaText,
  modelId,
  errors,
}: {
  settings: AgentSettings;
  onChange: (settings: AgentSettings) => void;
  /** The output-schema textarea; blank means plain text output. */
  schemaText: string;
  onSchemaText: (text: string) => void;
  modelId: string;
  errors: Record<string, string>;
}) {
  const [structured, setStructured] = useState(schemaText.trim() !== "");
  const schemaError = structured ? parseOutputSchema(schemaText).error : null;

  function set<K extends keyof AgentSettings>(key: K, value: AgentSettings[K]) {
    onChange({ ...settings, [key]: value });
  }

  return (
    <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
      <h2 className="text-sm font-semibold">Goal &amp; output</h2>
      <AssistedTextField
        id="agent-goal"
        label="Goal"
        hint="What the agent is for, in a sentence or two"
        value={settings.goal}
        onChange={(value) => set("goal", value)}
        kind="goal"
        subject="agent"
        modelId={modelId}
        maxLength={4000}
        rows={2}
      />
      <AssistedTextField
        id="agent-expected-output"
        label="Expected output"
        hint="What a good answer looks like"
        value={settings.expectedOutput}
        onChange={(value) => set("expectedOutput", value)}
        kind="expected_output"
        subject="agent"
        modelId={modelId}
        maxLength={8000}
        rows={3}
      />
      <FieldError message={errors.settings} />

      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        <div>
          <Label htmlFor="agent-output-format">Output format</Label>
          <Select
            id="agent-output-format"
            value={structured ? "json" : "text"}
            onChange={(event) => {
              const next = event.target.value === "json";
              setStructured(next);
              if (next && !schemaText.trim()) onSchemaText(STARTER_SCHEMA);
              if (!next) onSchemaText("");
            }}
          >
            <option value="text">Plain text</option>
            <option value="json">JSON matching a schema</option>
          </Select>
        </div>
        <div>
          <Label htmlFor="agent-tool-limit" hint="1–50 per run">
            Tool call limit
          </Label>
          <Input
            id="agent-tool-limit"
            type="number"
            min={1}
            max={50}
            step={1}
            value={Number.isFinite(settings.toolCallLimit) ? settings.toolCallLimit : ""}
            onChange={(event) => set("toolCallLimit", Number.parseInt(event.target.value, 10))}
          />
        </div>
        <div className="flex items-end pb-1">
          <Switch
            id="agent-learning"
            label="Learning"
            hint="Remember what works across runs"
            checked={settings.learning}
            onChange={(learning) => set("learning", learning)}
          />
        </div>
        <div className="flex items-end pb-1">
          <Switch
            id="agent-impressions"
            label="Impressions"
            hint="Learn how each person likes to work, and use it with them"
            checked={settings.impressions}
            onChange={(impressions) => set("impressions", impressions)}
          />
        </div>
      </div>

      {structured ? (
        <div>
          <Label htmlFor="agent-output-schema" hint='JSON Schema with "type": "object"'>
            Output schema
          </Label>
          <Textarea
            id="agent-output-schema"
            value={schemaText}
            rows={8}
            spellCheck={false}
            onChange={(event) => onSchemaText(event.target.value)}
            className="min-h-0 font-mono text-[13px]"
          />
          <FieldError message={schemaError ?? undefined} />
        </div>
      ) : null}
    </section>
  );
}

/** Run the saved agent once and show what it said and which tools it used. */
export function AgentTestDialog({
  agentId,
  agentName,
  hasPublished,
  unsaved,
  onClose,
}: {
  agentId: string;
  agentName: string;
  hasPublished: boolean;
  /** The form has changes the test will not see until they are saved. */
  unsaved: boolean;
  onClose: () => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [input, setInput] = useState("");
  const [version, setVersion] = useState<"draft" | "published">("draft");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AgentTestResult | null>(null);

  async function run() {
    if (!input.trim()) return;
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      setResult(await testAgent(await getAccessToken(), agentId, input.trim(), version));
    } catch (reason) {
      setError(formatApiError(reason, "The test run failed"));
    } finally {
      setRunning(false);
    }
  }

  return (
    <Modal
      title={`Test ${agentName || "agent"}`}
      subtitle="Runs once in a throwaway session. Nothing is kept."
      onClose={onClose}
      dismissOnBackdrop={false}
      className="h-auto max-w-2xl"
    >
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void run();
        }}
      >
        {unsaved && version === "draft" ? (
          <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs">
            You have unsaved changes. The test uses the last saved draft.
          </p>
        ) : null}
        <div>
          <Label htmlFor="agent-test-input">Test input</Label>
          <Textarea
            id="agent-test-input"
            autoFocus
            rows={4}
            maxLength={8000}
            value={input}
            placeholder="Ask the agent something"
            onChange={(event) => setInput(event.target.value)}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="w-44">
            <Select
              aria-label="Version to test"
              value={version}
              onChange={(event) => setVersion(event.target.value as "draft" | "published")}
            >
              <option value="draft">Saved draft</option>
              <option value="published" disabled={!hasPublished}>
                Published version
              </option>
            </Select>
          </div>
          <Button type="submit" variant="accent" size="sm" disabled={running || !input.trim()}>
            {running ? "Running…" : "Run test"}
          </Button>
        </div>
        <FieldError message={error ?? undefined} />
      </form>

      {result ? (
        <div className="mt-4 space-y-3 border-t border-line pt-3">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-muted">
            <Badge tone={result.status === "completed" ? "success" : "warning"}>
              {result.status === "completed" ? "Completed" : "Waiting for approval"}
            </Badge>
            <span>v{result.version}</span>
            {result.durationMs !== null ? <span>{(result.durationMs / 1000).toFixed(1)} s</span> : null}
            {result.inputTokens !== null || result.outputTokens !== null ? (
              <span>
                {result.inputTokens ?? 0} in · {result.outputTokens ?? 0} out tokens
              </span>
            ) : null}
          </div>
          <div>
            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-muted">Reply</p>
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-md border border-line bg-canvas px-3 py-2 text-sm">
              {result.content || "(no text)"}
            </pre>
          </div>
          {result.toolCalls.length ? (
            <div>
              <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-muted">
                Tool calls ({result.toolCalls.length})
              </p>
              <ul className="space-y-1.5">
                {result.toolCalls.map((call, index) => (
                  <li key={index} className="rounded-md border border-line px-2.5 py-1.5 text-xs">
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-medium">{call.name}</span>
                      {call.error ? <Badge tone="danger">failed</Badge> : null}
                    </div>
                    {call.arguments ? (
                      <pre className="mt-1 overflow-x-auto whitespace-pre-wrap font-mono text-slate-muted">
                        {call.arguments}
                      </pre>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-xs text-slate-muted">No tools were called.</p>
          )}
        </div>
      ) : null}
    </Modal>
  );
}
