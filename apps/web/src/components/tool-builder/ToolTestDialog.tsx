import { useEffect, useMemo, useState } from "react";

import {
  buildArguments,
  formatResult,
  initialValues,
  parameterFields,
} from "@/components/tool-builder/tool-test";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { FieldError, Input, Label, Select, Textarea } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";
import { formatApiError } from "@/lib/agentos/client";
import {
  listToolFunctions,
  runToolFunction,
  type ToolFunctionInfo,
  type ToolRunResult,
} from "@/lib/api/admin";
import { useAgentOsToken } from "@/lib/auth/token";

/** Pick a function, fill in its parameters, run it and read the output. */
export function ToolTestDialog({
  toolId,
  toolName,
  hasDraft,
  hasPublished,
  unsaved,
  onClose,
}: {
  toolId: string;
  toolName: string;
  /** Editable Python tools can run their saved draft. */
  hasDraft: boolean;
  hasPublished: boolean;
  unsaved: boolean;
  onClose: () => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [version, setVersion] = useState<"draft" | "published">(
    hasDraft && !hasPublished ? "draft" : "published",
  );
  const [functions, setFunctions] = useState<ToolFunctionInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState("");
  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [confirmed, setConfirmed] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ToolRunResult | null>(null);

  useEffect(() => {
    let live = true;
    setFunctions(null);
    setLoadError(null);
    void (async () => {
      try {
        const found = await listToolFunctions(await getAccessToken(), toolId, version);
        if (!live) return;
        setFunctions(found);
        setSelected((current) =>
          found.some((fn) => fn.name === current) ? current : (found[0]?.name ?? ""),
        );
      } catch (reason) {
        if (live) setLoadError(formatApiError(reason, "Could not load the tool's functions"));
      }
    })();
    return () => {
      live = false;
    };
  }, [getAccessToken, toolId, version]);

  const fn = functions?.find((item) => item.name === selected) ?? null;
  const fields = useMemo(() => parameterFields(fn?.parameters), [fn]);

  useEffect(() => {
    setValues(initialValues(fields));
    setConfirmed(false);
    setResult(null);
    setError(null);
  }, [fields]);

  async function run() {
    if (!fn) return;
    const built = buildArguments(fields, values);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      setResult(
        await runToolFunction(await getAccessToken(), toolId, {
          function: fn.name,
          arguments: built.arguments,
          version,
          confirm: fn.requiresApproval && confirmed,
        }),
      );
    } catch (reason) {
      setError(formatApiError(reason, "The run failed"));
    } finally {
      setRunning(false);
    }
  }

  return (
    <Modal
      title={`Test ${toolName || "tool"}`}
      subtitle="Calls the function for real, with this workspace's credentials."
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
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="tool-test-function">Function</Label>
            <Select
              id="tool-test-function"
              value={selected}
              disabled={!functions?.length}
              onChange={(event) => setSelected(event.target.value)}
            >
              {(functions ?? []).map((item) => (
                <option key={item.name} value={item.name}>
                  {item.name}
                </option>
              ))}
            </Select>
          </div>
          {hasDraft ? (
            <div>
              <Label htmlFor="tool-test-version">Version</Label>
              <Select
                id="tool-test-version"
                value={version}
                onChange={(event) => setVersion(event.target.value as "draft" | "published")}
              >
                <option value="draft">Saved draft</option>
                <option value="published" disabled={!hasPublished}>
                  Published version
                </option>
              </Select>
            </div>
          ) : null}
        </div>

        {unsaved ? (
          <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs">
            You have unsaved changes. The test uses what was last saved.
          </p>
        ) : null}
        <FieldError message={loadError ?? undefined} />
        {functions && functions.length === 0 ? (
          <p className="text-sm text-slate-muted">This tool has no functions to call.</p>
        ) : null}
        {functions === null && !loadError ? (
          <p className="text-sm text-slate-muted">Loading functions…</p>
        ) : null}

        {fn ? (
          <>
            {fn.description ? <p className="text-sm text-slate-muted">{fn.description}</p> : null}
            {fields.length === 0 ? (
              <p className="text-xs text-slate-muted">This function takes no parameters.</p>
            ) : (
              <div className="space-y-2.5">
                {fields.map((field) => {
                  const id = `tool-test-arg-${field.name}`;
                  const hint = [field.kind === "json" ? "JSON" : field.kind, field.required ? "required" : null]
                    .filter(Boolean)
                    .join(" · ");
                  if (field.kind === "boolean") {
                    return (
                      <label key={field.name} htmlFor={id} className="flex items-center gap-2 text-sm">
                        <input
                          id={id}
                          type="checkbox"
                          className="size-4 accent-teal"
                          checked={values[field.name] === true}
                          onChange={(event) =>
                            setValues((current) => ({ ...current, [field.name]: event.target.checked }))
                          }
                        />
                        <span className="font-mono">{field.name}</span>
                        {field.description ? (
                          <span className="text-xs text-slate-muted">{field.description}</span>
                        ) : null}
                      </label>
                    );
                  }
                  const value = typeof values[field.name] === "string" ? (values[field.name] as string) : "";
                  const set = (next: string) =>
                    setValues((current) => ({ ...current, [field.name]: next }));
                  return (
                    <div key={field.name}>
                      <Label htmlFor={id} hint={hint}>
                        <span className="font-mono normal-case">{field.name}</span>
                      </Label>
                      {field.options ? (
                        <Select id={id} value={value} onChange={(event) => set(event.target.value)}>
                          {!field.required ? <option value="">(not set)</option> : null}
                          {field.options.map((option) => (
                            <option key={option} value={option}>
                              {option}
                            </option>
                          ))}
                        </Select>
                      ) : field.kind === "json" ? (
                        <Textarea
                          id={id}
                          rows={3}
                          spellCheck={false}
                          value={value}
                          onChange={(event) => set(event.target.value)}
                          className="min-h-0 font-mono text-[13px]"
                        />
                      ) : (
                        <Input
                          id={id}
                          type={field.kind === "string" ? "text" : "number"}
                          step={field.kind === "integer" ? 1 : "any"}
                          value={value}
                          onChange={(event) => set(event.target.value)}
                        />
                      )}
                      {field.description ? (
                        <p className="mt-0.5 text-xs text-slate-muted">{field.description}</p>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}

            {fn.requiresApproval ? (
              <label className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 accent-teal"
                  checked={confirmed}
                  onChange={(event) => setConfirmed(event.target.checked)}
                />
                <span>
                  This function needs approval because it can change data. Running it here
                  counts as your approval and is recorded in the audit log.
                </span>
              </label>
            ) : null}

            <div className="flex justify-end">
              <Button
                type="submit"
                variant="accent"
                size="sm"
                disabled={running || (fn.requiresApproval && !confirmed)}
              >
                {running ? "Running…" : "Run function"}
              </Button>
            </div>
          </>
        ) : null}
        <FieldError message={error ?? undefined} />
      </form>

      {result ? (
        <div className="mt-4 space-y-2 border-t border-line pt-3">
          <div className="flex items-center gap-2 text-xs text-slate-muted">
            <Badge tone={result.ok ? "success" : "danger"}>{result.ok ? "Succeeded" : "Failed"}</Badge>
            <span>{(result.durationMs / 1000).toFixed(2)} s</span>
          </div>
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-muted">Output</p>
          <pre
            aria-label="Tool output"
            className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md border border-line bg-canvas px-3 py-2 font-mono text-[13px]"
          >
            {result.ok ? formatResult(result.result) : result.error}
          </pre>
        </div>
      ) : null}
    </Modal>
  );
}
