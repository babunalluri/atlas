import { useState } from "react";

import { LLMFormDialog } from "@/components/llms/LLMFormDialog";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CloneIcon, PencilIcon, PlayIcon, PlusIcon, TrashIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import {
  deleteLLM,
  duplicateLLM,
  formatCosts,
  listLLMs,
  setLLMFlags,
  testLLM,
  type LLMProvider,
  type WorkspaceLLM,
} from "@/lib/api/llms";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatRelative } from "@/lib/utils";

type Dialog = { mode: "create" } | { mode: "edit"; llm: WorkspaceLLM } | null;

export function LLMList({
  initial,
  providers,
}: {
  initial: WorkspaceLLM[];
  providers: LLMProvider[];
}) {
  const { getAccessToken } = useAgentOsToken();
  const [llms, setLLMs] = useState(initial);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function reload() {
    setLLMs(await listLLMs(await getAccessToken()));
  }

  async function act(llm: WorkspaceLLM, work: () => Promise<void>, failure: string) {
    setBusyId(llm.id);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (reason) {
      setError(formatApiError(reason, failure));
    } finally {
      setBusyId(null);
    }
  }

  function setFlag(llm: WorkspaceLLM, flags: Parameters<typeof setLLMFlags>[2]) {
    return act(
      llm,
      async () => {
        await setLLMFlags(await getAccessToken(), llm.id, flags);
        // Defaults are exclusive, so other rows may have changed too.
        await reload();
      },
      "Could not update the model",
    );
  }

  function runTest(llm: WorkspaceLLM) {
    return act(
      llm,
      async () => {
        const result = await testLLM(await getAccessToken(), { llmId: llm.id });
        setNotice(
          result.ok
            ? `${llm.nickname} answered in ${result.latencyMs} ms.`
            : `${llm.nickname} failed: ${result.error ?? "no reply"}`,
        );
        await reload();
      },
      "The test could not run",
    );
  }

  function duplicate(llm: WorkspaceLLM) {
    return act(
      llm,
      async () => {
        const copy = await duplicateLLM(await getAccessToken(), llm.id);
        setLLMs((current) =>
          [...current, copy].sort((a, b) => a.nickname.localeCompare(b.nickname)),
        );
      },
      "Could not duplicate the model",
    );
  }

  function remove(llm: WorkspaceLLM) {
    if (!window.confirm(`Delete “${llm.nickname}”? Its saved key is deleted too.`)) {
      return Promise.resolve();
    }
    return act(
      llm,
      async () => {
        await deleteLLM(await getAccessToken(), llm.id);
        setLLMs((current) => current.filter((item) => item.id !== llm.id));
      },
      "Could not delete the model",
    );
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight">LLMs</h1>
          <p className="mt-0.5 max-w-2xl text-sm text-slate-muted">
            Models this workspace&apos;s agents and teams can use, each with its own key and
            costs. The default is used for new agents and teams; the lite default runs the AI
            helpers.
          </p>
        </div>
        <Button variant="accent" icon={<PlusIcon />} onClick={() => setDialog({ mode: "create" })}>
          Add model
        </Button>
      </header>
      {error ? <p className="text-sm text-rose">{error}</p> : null}
      {notice ? (
        <p role="status" className="text-sm text-ink-soft">
          {notice}
        </p>
      ) : null}

      <section className="table-shell rounded-xl">
        <div className="hidden items-center gap-3 border-b border-line px-4 py-2.5 md:flex">
          <div className="grid min-w-0 flex-1 grid-cols-[1.5fr_0.7fr_0.7fr_1.2fr] gap-3">
            <span className="th-label">Model</span>
            <span className="th-label">Provider</span>
            <span className="th-label">Cost / 1M in · out</span>
            <span className="th-label">Status</span>
          </div>
          <span className="th-label shrink-0 text-right">Actions</span>
        </div>
        <ul>
          {llms.map((llm) => {
            const busy = busyId === llm.id;
            return (
              <li key={llm.id} className="border-b border-line/60 last:border-0">
                <div className="flex flex-wrap items-center gap-3 px-4 py-2.5 transition hover:bg-mist/70">
                  <div className="grid min-w-0 flex-1 items-center gap-3 md:grid-cols-[1.5fr_0.7fr_0.7fr_1.2fr]">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">{llm.nickname}</p>
                      <p className="mono-cell truncate text-slate-muted">
                        {llm.modelName}
                        {llm.usageCount
                          ? ` · used by ${llm.usageCount} version${llm.usageCount === 1 ? "" : "s"}`
                          : ""}
                      </p>
                    </div>
                    <div>
                      <Badge tone="info" uppercase={false}>
                        {llm.providerLabel}
                      </Badge>
                    </div>
                    <p className="mono-cell text-ink-soft">{formatCosts(llm)}</p>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge dot tone={llm.active ? "success" : "neutral"}>
                        {llm.active ? "active" : "off"}
                      </Badge>
                      {llm.isDefault ? <Badge tone="success">default</Badge> : null}
                      {llm.isLiteDefault ? <Badge tone="info">lite default</Badge> : null}
                      {!llm.hasApiKey ? (
                        <Badge tone="neutral" uppercase={false}>
                          no key
                        </Badge>
                      ) : null}
                      {llm.lastTestOk === false ? (
                        <span title={llm.lastTestError ?? undefined}>
                          <Badge tone="danger">test failed</Badge>
                        </span>
                      ) : llm.lastTestOk && llm.lastTestedAt ? (
                        <span className="mono-cell text-slate-muted">
                          tested {formatRelative(llm.lastTestedAt)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center justify-end gap-0.5">
                    {llm.active && !llm.isDefault ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void setFlag(llm, { isDefault: true })}
                      >
                        Make default
                      </Button>
                    ) : null}
                    {llm.active && !llm.isLiteDefault ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void setFlag(llm, { isLiteDefault: true })}
                      >
                        Make lite
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void setFlag(llm, { active: !llm.active })}
                    >
                      {llm.active ? "Turn off" : "Turn on"}
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={`Test ${llm.nickname}`}
                      title="Test connection"
                      disabled={busy}
                      onClick={() => void runTest(llm)}
                    >
                      {busy ? "…" : <PlayIcon />}
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={`Edit ${llm.nickname}`}
                      title="Edit"
                      disabled={busy}
                      onClick={() => setDialog({ mode: "edit", llm })}
                    >
                      <PencilIcon />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={`Duplicate ${llm.nickname}`}
                      title="Duplicate"
                      disabled={busy}
                      onClick={() => void duplicate(llm)}
                    >
                      <CloneIcon />
                    </Button>
                    <Button
                      size="icon"
                      variant="danger"
                      aria-label={`Delete ${llm.nickname}`}
                      title={
                        llm.usageCount
                          ? "In use: switch its agents and teams to another model first"
                          : "Delete"
                      }
                      disabled={busy || llm.usageCount > 0}
                      onClick={() => void remove(llm)}
                    >
                      <TrashIcon />
                    </Button>
                  </div>
                </div>
              </li>
            );
          })}
          {llms.length === 0 ? (
            <li className="px-4 py-10 text-center text-sm text-slate-muted">
              No models yet. Agents use the platform models until you add one.
            </li>
          ) : null}
        </ul>
      </section>

      {dialog ? (
        <LLMFormDialog
          providers={providers}
          initial={dialog.mode === "edit" ? dialog.llm : undefined}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null);
            void reload().catch((reason) =>
              setError(formatApiError(reason, "Could not reload the models")),
            );
          }}
        />
      ) : null}
    </div>
  );
}
