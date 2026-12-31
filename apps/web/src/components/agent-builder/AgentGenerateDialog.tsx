import { useState } from "react";

import { Button } from "@/components/ui/Button";
import { FieldError, Input, Label, Textarea } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";
import { formatApiError } from "@/lib/agentos/client";
import {
  createAgentFromDraft,
  generateAgentDraft,
  type GeneratedAgentDraft,
} from "@/lib/api/admin";
import type { AgentConfig } from "@/lib/api/types";
import { useAgentOsToken } from "@/lib/auth/token";

/** Describe an agent, review what the model proposes, then create it as a draft. */
export function AgentGenerateDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (agent: AgentConfig) => void;
}) {
  const { getAccessToken } = useAgentOsToken();
  const [prompt, setPrompt] = useState("");
  const [draft, setDraft] = useState<GeneratedAgentDraft | null>(null);
  const [busy, setBusy] = useState<"generate" | "create" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function generate() {
    if (!prompt.trim()) return;
    setBusy("generate");
    setError(null);
    try {
      setDraft(await generateAgentDraft(await getAccessToken(), prompt.trim()));
    } catch (reason) {
      setError(formatApiError(reason, "Could not generate an agent"));
    } finally {
      setBusy(null);
    }
  }

  async function create() {
    if (!draft) return;
    setBusy("create");
    setError(null);
    try {
      onCreated(await createAgentFromDraft(await getAccessToken(), draft));
    } catch (reason) {
      setError(formatApiError(reason, "Could not create the agent"));
      setBusy(null);
    }
  }

  function set<K extends keyof GeneratedAgentDraft>(key: K, value: GeneratedAgentDraft[K]) {
    setDraft((current) => (current ? { ...current, [key]: value } : current));
  }

  return (
    <Modal
      title="Generate an agent with AI"
      subtitle="Nothing is saved until you create it."
      onClose={onClose}
      dismissOnBackdrop={false}
      className="h-auto max-w-2xl"
    >
      <div className="space-y-3">
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            void generate();
          }}
        >
          <Label htmlFor="agent-generate-prompt" hint="What should it do, and for whom?">
            Describe the agent
          </Label>
          <Textarea
            id="agent-generate-prompt"
            autoFocus
            rows={3}
            maxLength={4000}
            value={prompt}
            placeholder="e.g. Answers customer questions about refunds using our order lookup tool"
            onChange={(event) => setPrompt(event.target.value)}
          />
          <div className="flex justify-end">
            <Button
              type="submit"
              size="sm"
              variant={draft ? "secondary" : "accent"}
              disabled={busy !== null || !prompt.trim()}
            >
              {busy === "generate" ? "Generating…" : draft ? "Generate again" : "Generate"}
            </Button>
          </div>
        </form>

        {draft ? (
          <div className="space-y-3 border-t border-line pt-3">
            <div className="grid gap-3 md:grid-cols-3">
              <div>
                <Label htmlFor="generated-name">Name</Label>
                <Input
                  id="generated-name"
                  maxLength={80}
                  value={draft.name}
                  onChange={(event) => set("name", event.target.value)}
                />
              </div>
              <div>
                <Label htmlFor="generated-slug">Slug</Label>
                <Input
                  id="generated-slug"
                  maxLength={64}
                  value={draft.slug}
                  onChange={(event) => set("slug", event.target.value)}
                />
              </div>
              <div>
                <Label htmlFor="generated-category">Category</Label>
                <Input
                  id="generated-category"
                  maxLength={100}
                  value={draft.category ?? ""}
                  onChange={(event) => set("category", event.target.value || null)}
                />
              </div>
            </div>
            <div>
              <Label htmlFor="generated-description">Description</Label>
              <Input
                id="generated-description"
                maxLength={280}
                value={draft.description}
                onChange={(event) => set("description", event.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="generated-goal">Goal</Label>
              <Textarea
                id="generated-goal"
                rows={2}
                maxLength={4000}
                value={draft.goal}
                onChange={(event) => set("goal", event.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="generated-instructions">Instructions</Label>
              <Textarea
                id="generated-instructions"
                rows={6}
                maxLength={20_000}
                value={draft.instructions}
                onChange={(event) => set("instructions", event.target.value)}
                className="min-h-0 font-mono text-[13px]"
              />
            </div>
            <p className="text-xs text-slate-muted">
              {draft.toolDefinitionIds.length
                ? `${draft.toolDefinitionIds.length} tool${draft.toolDefinitionIds.length === 1 ? "" : "s"} will be attached. You can change them after it is created.`
                : "No tools will be attached. You can add them after it is created."}
            </p>
          </div>
        ) : null}

        <FieldError message={error ?? undefined} />

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="accent"
            size="sm"
            disabled={!draft || busy !== null || !draft.name.trim() || !draft.slug.trim()}
            onClick={() => void create()}
          >
            {busy === "create" ? "Creating…" : "Create agent"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
