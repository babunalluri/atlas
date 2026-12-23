import { useState } from "react";

import { Button } from "@/components/ui/Button";
import { FieldError, Label, Textarea } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";
import { formatApiError } from "@/lib/agentos/client";
import { generatePythonTool, type GeneratedPythonTool } from "@/lib/api/admin";
import { useAgentOsToken } from "@/lib/auth/token";

/** Describe a Python tool; the model drafts its code, which goes into the form unsaved. */
export function PythonToolGenerateDialog({
  replacing,
  onClose,
  onUse,
}: {
  /** The editor already has code that "Use this" would replace. */
  replacing: boolean;
  onClose: () => void;
  onUse: (draft: GeneratedPythonTool) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [prompt, setPrompt] = useState("");
  const [draft, setDraft] = useState<GeneratedPythonTool | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function generate() {
    if (prompt.trim().length < 10) {
      setError("Describe the tool in at least 10 characters.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setDraft(await generatePythonTool(await getAccessToken(), prompt.trim()));
    } catch (reason) {
      setError(formatApiError(reason, "Could not generate a tool"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Generate a Python tool with AI"
      subtitle="The code goes into the editor. Nothing is saved until you save the tool."
      onClose={onClose}
      dismissOnBackdrop={false}
      className="h-auto max-w-3xl"
    >
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          void generate();
        }}
      >
        <Label htmlFor="python-generate-prompt" hint="Which API, which actions, what comes back">
          Describe the tool
        </Label>
        <Textarea
          id="python-generate-prompt"
          autoFocus
          rows={3}
          maxLength={4000}
          value={prompt}
          placeholder="e.g. Look up an order by id on our orders API and return its status and ETA"
          onChange={(event) => setPrompt(event.target.value)}
        />
        <div className="flex justify-end">
          <Button type="submit" size="sm" variant={draft ? "secondary" : "accent"} disabled={busy}>
            {busy ? "Generating…" : draft ? "Generate again" : "Generate"}
          </Button>
        </div>
      </form>

      {draft ? (
        <div className="mt-3 space-y-2 border-t border-line pt-3">
          <p className="text-sm">
            <span className="font-medium">{draft.name}</span>
            {draft.category ? <span className="text-slate-muted"> · {draft.category}</span> : null}
          </p>
          {draft.description ? <p className="text-sm text-slate-muted">{draft.description}</p> : null}
          {draft.problem ? (
            <p className="rounded-md border border-rose/40 bg-rose/10 px-3 py-1.5 text-sm text-rose">
              The sandbox would reject this code: {draft.problem} You can still use it and fix it
              in the editor, or generate again.
            </p>
          ) : (
            <p className="text-xs text-slate-muted">
              Functions: <span className="font-mono text-ink">{draft.functions.join(", ")}</span>
              {Object.keys(draft.settings).length ? (
                <>
                  {" "}
                  · Settings it reads:{" "}
                  <span className="font-mono text-ink">{Object.keys(draft.settings).join(", ")}</span>
                </>
              ) : null}
            </p>
          )}
          <pre
            aria-label="Generated code"
            className="max-h-80 overflow-auto rounded-md border border-line bg-canvas px-3 py-2 font-mono text-[12px]"
          >
            {draft.sourceCode}
          </pre>
        </div>
      ) : null}

      <FieldError message={error ?? undefined} />
      <div className="mt-3 flex items-center justify-end gap-2">
        {draft && replacing ? (
          <span className="mr-auto text-xs text-slate-muted">This replaces the code in the editor.</span>
        ) : null}
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          variant="accent"
          disabled={!draft || busy}
          onClick={() => draft && onUse(draft)}
        >
          Use this code
        </Button>
      </div>
    </Modal>
  );
}
