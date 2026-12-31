import { useMemo, useState } from "react";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { FieldError, FieldHint, Input, Label, Select, Textarea } from "@/components/ui/Field";
import { PlayIcon, SaveIcon } from "@/components/ui/icons";
import { Modal } from "@/components/ui/Modal";
import { formatApiError } from "@/lib/agentos/client";
import {
  createLLM,
  parseExtraConfig,
  testLLM,
  updateLLM,
  type LLMInput,
  type LLMProvider,
  type LLMProviderKey,
  type LLMTestResult,
  type WorkspaceLLM,
} from "@/lib/api/llms";
import { useAgentOsToken } from "@/lib/auth/token";

function costText(value: number | null): string {
  return value === null ? "" : String(value);
}

function parseCost(text: string): number | null | "invalid" {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0 || value > 100_000) return "invalid";
  return value;
}

export function LLMFormDialog({
  providers,
  initial,
  onClose,
  onSaved,
}: {
  providers: LLMProvider[];
  /** The model being edited; leave out to add one. */
  initial?: WorkspaceLLM;
  onClose: () => void;
  onSaved: (llm: WorkspaceLLM) => void;
}) {
  const editing = Boolean(initial);
  const { getAccessToken } = useAgentOsToken();
  const [nickname, setNickname] = useState(initial?.nickname ?? "");
  const [provider, setProvider] = useState<LLMProviderKey>(
    (initial?.provider as LLMProviderKey | undefined) ?? providers[0]?.key ?? "openai",
  );
  const [modelName, setModelName] = useState(initial?.modelName ?? "");
  const [apiKey, setApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? "");
  const [extraText, setExtraText] = useState(
    initial && Object.keys(initial.extraConfig).length
      ? JSON.stringify(initial.extraConfig, null, 2)
      : "",
  );
  const [inputCost, setInputCost] = useState(costText(initial?.inputCostPerMillion ?? null));
  const [outputCost, setOutputCost] = useState(costText(initial?.outputCostPerMillion ?? null));
  const [active, setActive] = useState(initial?.active ?? true);
  const [isDefault, setIsDefault] = useState(initial?.isDefault ?? false);
  const [isLiteDefault, setIsLiteDefault] = useState(initial?.isLiteDefault ?? false);
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<LLMTestResult | null>(null);

  const info = providers.find((item) => item.key === provider);
  const extra = useMemo(() => parseExtraConfig(extraText), [extraText]);
  const baseUrlChanged = editing && (initial?.baseUrl ?? "") !== baseUrl.trim();
  const needsKeyAgain =
    baseUrlChanged && Boolean(initial?.hasApiKey) && !apiKey.trim() && !clearApiKey;

  function keyHint(): string {
    if (initial?.hasApiKey) return "A key is saved. Leave blank to keep it.";
    if (info?.keyOptional) return "Optional for this provider.";
    if (info?.usesWorkspaceCredential) {
      return "Leave blank to use this workspace's credential for the provider.";
    }
    return "Required for this provider.";
  }

  function collect(): LLMInput | string {
    if (!nickname.trim()) return "Give the model a nickname";
    if (!editing && !modelName.trim()) return "Enter the model name";
    if (info?.needsBaseUrl && !baseUrl.trim()) return `${info.label} needs a base URL`;
    if (extra.error) return extra.error;
    const inCost = parseCost(inputCost);
    const outCost = parseCost(outputCost);
    if (inCost === "invalid" || outCost === "invalid") {
      return "Costs must be numbers between 0 and 100000";
    }
    if (needsKeyAgain) return "Enter the API key again to change the base URL";
    return {
      nickname,
      provider,
      modelName,
      apiKey,
      clearApiKey,
      baseUrl: info?.needsBaseUrl ? baseUrl : "",
      extraConfig: extra.value ?? {},
      inputCostPerMillion: inCost,
      outputCostPerMillion: outCost,
      active,
      isDefault: active && isDefault,
      isLiteDefault: active && isLiteDefault,
    };
  }

  async function save() {
    const input = collect();
    if (typeof input === "string") {
      setError(input);
      return;
    }
    setBusy("save");
    setError(null);
    try {
      const token = await getAccessToken();
      const saved = initial
        ? await updateLLM(token, initial.id, input)
        : await createLLM(token, input);
      onSaved(saved);
    } catch (reason) {
      setError(formatApiError(reason, "Could not save the model"));
    } finally {
      setBusy(null);
    }
  }

  async function runTest() {
    if (extra.error) {
      setError(extra.error);
      return;
    }
    if (needsKeyAgain) {
      setError("Enter the API key again to test a different base URL");
      return;
    }
    setBusy("test");
    setError(null);
    setTestResult(null);
    try {
      const token = await getAccessToken();
      const result = await testLLM(
        token,
        initial
          ? {
              llmId: initial.id,
              baseUrl: info?.needsBaseUrl ? baseUrl : undefined,
              apiKey,
              extraConfig: extra.value ?? {},
            }
          : {
              provider,
              modelName,
              baseUrl: info?.needsBaseUrl ? baseUrl : undefined,
              apiKey,
              extraConfig: extra.value ?? {},
            },
      );
      setTestResult(result);
    } catch (reason) {
      setError(formatApiError(reason, "The test could not run"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Modal
      title={initial ? `Edit ${initial.nickname}` : "Add a model"}
      subtitle="The API key is encrypted and never shown again."
      onClose={onClose}
      dismissOnBackdrop={false}
      className="h-auto max-w-2xl"
    >
      <div className="space-y-4">
        <div className="grid gap-3 md:grid-cols-2">
          <div>
            <Label htmlFor="llm-nickname">Nickname</Label>
            <Input
              id="llm-nickname"
              value={nickname}
              maxLength={120}
              placeholder="Fast GPT"
              onChange={(event) => setNickname(event.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="llm-provider">Provider</Label>
            <Select
              id="llm-provider"
              value={provider}
              disabled={editing}
              onChange={(event) => {
                setProvider(event.target.value as LLMProviderKey);
                setTestResult(null);
              }}
            >
              {providers.map((item) => (
                <option key={item.key} value={item.key}>
                  {item.label}
                </option>
              ))}
            </Select>
          </div>
        </div>

        <div>
          <Label htmlFor="llm-model">
            {provider === "azure_openai" ? "Deployment name" : "Model name"}
          </Label>
          <Input
            id="llm-model"
            className="font-mono"
            value={modelName}
            disabled={editing}
            maxLength={255}
            placeholder={info?.modelHint}
            onChange={(event) => setModelName(event.target.value)}
          />
          {editing ? (
            <FieldHint>
              Provider and model are fixed once saved. Duplicate the model to change them.
            </FieldHint>
          ) : null}
        </div>

        {info?.needsBaseUrl ? (
          <div>
            <Label htmlFor="llm-base-url">Base URL</Label>
            <Input
              id="llm-base-url"
              className="font-mono"
              value={baseUrl}
              placeholder={info.baseUrlHint ?? "https://"}
              onChange={(event) => setBaseUrl(event.target.value)}
            />
            <FieldHint>
              HTTPS only, and the host must be on the workspace&apos;s allowed hosts list.
            </FieldHint>
          </div>
        ) : null}

        <div>
          <Label htmlFor="llm-api-key">API key</Label>
          <Input
            id="llm-api-key"
            type="password"
            autoComplete="off"
            value={apiKey}
            placeholder={initial?.hasApiKey ? "••••••••  (saved)" : ""}
            onChange={(event) => setApiKey(event.target.value)}
          />
          <FieldHint>{keyHint()}</FieldHint>
          {needsKeyAgain ? (
            <FieldError message="Changing the base URL needs the API key again." />
          ) : null}
          {initial?.hasApiKey ? (
            <label className="mt-1.5 flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                className="size-4 accent-teal"
                checked={clearApiKey}
                disabled={Boolean(apiKey.trim())}
                onChange={(event) => setClearApiKey(event.target.checked)}
              />
              Remove the saved key
            </label>
          ) : null}
        </div>

        <div className="grid gap-3 md:grid-cols-2">
          <div>
            <Label htmlFor="llm-input-cost">Input cost ($ per 1M tokens)</Label>
            <Input
              id="llm-input-cost"
              inputMode="decimal"
              value={inputCost}
              placeholder="0.40"
              onChange={(event) => setInputCost(event.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="llm-output-cost">Output cost ($ per 1M tokens)</Label>
            <Input
              id="llm-output-cost"
              inputMode="decimal"
              value={outputCost}
              placeholder="1.60"
              onChange={(event) => setOutputCost(event.target.value)}
            />
          </div>
        </div>

        <div>
          <Label htmlFor="llm-extra">Advanced settings (JSON)</Label>
          <Textarea
            id="llm-extra"
            className="font-mono text-xs"
            rows={4}
            value={extraText}
            placeholder={'{ "max_tokens": 2000, "top_p": 0.9 }'}
            onChange={(event) => setExtraText(event.target.value)}
          />
          {extra.error ? (
            <FieldError message={extra.error} />
          ) : (
            <FieldHint>
              top_p, max_tokens, frequency_penalty, presence_penalty, seed, stop,
              reasoning_effort, timeout{provider === "azure_openai" ? ", api_version" : ""}.
              Temperature is set on each agent.
            </FieldHint>
          )}
        </div>

        <fieldset className="flex flex-wrap gap-x-5 gap-y-2">
          <legend className="sr-only">Status</legend>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="size-4 accent-teal"
              checked={active}
              onChange={(event) => setActive(event.target.checked)}
            />
            Active
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="size-4 accent-teal"
              checked={active && isDefault}
              disabled={!active}
              onChange={(event) => setIsDefault(event.target.checked)}
            />
            Default for new agents and teams
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="size-4 accent-teal"
              checked={active && isLiteDefault}
              disabled={!active}
              onChange={(event) => setIsLiteDefault(event.target.checked)}
            />
            Lite default (AI helpers)
          </label>
        </fieldset>

        {testResult ? (
          <div
            role="status"
            className="rounded-lg border border-line bg-raised px-3 py-2 text-sm"
          >
            <div className="flex items-center gap-2">
              <Badge dot tone={testResult.ok ? "success" : "danger"}>
                {testResult.ok ? "connected" : "failed"}
              </Badge>
              <span className="mono-cell text-slate-muted">{testResult.latencyMs} ms</span>
            </div>
            <p className="mt-1 break-words text-xs text-ink-soft">
              {testResult.ok ? `Reply: ${testResult.reply || "(empty)"}` : testResult.error}
            </p>
          </div>
        ) : null}
        {error ? <p className="text-sm text-rose">{error}</p> : null}

        <div className="flex flex-wrap justify-end gap-2 border-t border-line pt-4">
          <Button variant="ghost" onClick={onClose} disabled={busy !== null}>
            Cancel
          </Button>
          <Button
            variant="secondary"
            icon={<PlayIcon />}
            disabled={busy !== null || (!editing && !modelName.trim())}
            onClick={() => void runTest()}
          >
            {busy === "test" ? "Testing…" : "Test connection"}
          </Button>
          <Button
            variant="accent"
            icon={<SaveIcon />}
            disabled={busy !== null}
            onClick={() => void save()}
          >
            {busy === "save" ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
