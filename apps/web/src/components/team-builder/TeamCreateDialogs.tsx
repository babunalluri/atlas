import { useEffect, useState } from "react";

import { useRouter } from "@/i18n/navigation";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { FieldError, FieldHint, Input, Label, Textarea } from "@/components/ui/Field";
import { Modal } from "@/components/ui/Modal";
import { TrashIcon } from "@/components/ui/icons";
import { formatApiError } from "@/lib/agentos/client";
import { createTeamWithDraft } from "@/lib/api/admin";
import {
  createTeamFromTemplate,
  deleteTeamTemplate,
  generateTeamDraft,
  listTeamTemplates,
  type GeneratedTeam,
  type TeamTemplate,
} from "@/lib/api/team-tasks";
import { DEFAULT_TEAM_SETTINGS } from "@/lib/api/types";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatRelative } from "@/lib/utils";
import { slugifyName } from "@/lib/validation/agent-form";

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const MODE_LABEL = { coordinate: "Coordinate", route: "Route", lite: "Lite" } as const;

/* ---- AI generator ---------------------------------------------------------------- */

export function GenerateTeamDialog({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const { getAccessToken } = useAgentOsToken();
  const [prompt, setPrompt] = useState("");
  const [draft, setDraft] = useState<GeneratedTeam | null>(null);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [busy, setBusy] = useState<"generate" | "create" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function generate() {
    setBusy("generate");
    setError(null);
    try {
      const next = await generateTeamDraft(await getAccessToken(), prompt.trim());
      setDraft(next);
      setName(next.name);
      setSlug(next.slug);
    } catch (reason) {
      setError(formatApiError(reason, "Could not draft a team"));
    } finally {
      setBusy(null);
    }
  }

  async function create() {
    if (!draft) return;
    if (!SLUG_RE.test(slug)) {
      setError("Slug must be lowercase letters, numbers and hyphens");
      return;
    }
    setBusy("create");
    setError(null);
    const input = {
      name: name.trim() || draft.name,
      slug,
      description: draft.description,
      instructions: draft.instructions,
      mode: draft.mode,
      memberConfigIds: draft.memberConfigIds,
      toolDefinitionIds: draft.toolDefinitionIds,
      settings: {
        ...DEFAULT_TEAM_SETTINGS,
        expectedOutput: draft.expectedOutput,
        successCriteria: draft.successCriteria,
        suggestiveActions: draft.suggestiveActions,
      },
    };
    try {
      const token = await getAccessToken();
      let team;
      try {
        team = await createTeamWithDraft(token, input);
      } catch (reason) {
        // Some tools need settings or credentials before they can be attached;
        // create the team without them rather than failing.
        if (input.toolDefinitionIds.length === 0) throw reason;
        team = await createTeamWithDraft(token, { ...input, toolDefinitionIds: [] });
      }
      router.push(`/admin/teams/${team.id}`);
    } catch (reason) {
      setError(formatApiError(reason, "Could not create the team"));
      setBusy(null);
    }
  }

  return (
    <Modal
      title="Generate a team with AI"
      subtitle="Describe the job in plain words. Nothing is saved until you create it."
      onClose={onClose}
      dismissOnBackdrop={false}
      className="h-auto max-h-[92vh] max-w-2xl"
    >
      {!draft ? (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (prompt.trim().length >= 10) void generate();
          }}
        >
          <Label htmlFor="generate-prompt">What should this team do?</Label>
          <Textarea
            id="generate-prompt"
            autoFocus
            rows={6}
            maxLength={4000}
            value={prompt}
            placeholder="e.g. Answer customer billing questions, look up invoices in our CRM, and escalate disputes over ₹10,000 to a person."
            onChange={(event) => setPrompt(event.target.value)}
          />
          <FieldHint>
            It picks from your existing agents and tools, and fills in the instructions, expected
            output, success criteria and suggested prompts.
          </FieldHint>
          <FieldError message={error ?? undefined} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="accent"
              disabled={busy !== null || prompt.trim().length < 10}
            >
              {busy === "generate" ? "Generating…" : "Generate"}
            </Button>
          </div>
        </form>
      ) : (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="generated-name">Name</Label>
              <Input
                id="generated-name"
                value={name}
                maxLength={255}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="generated-slug">Slug</Label>
              <Input
                id="generated-slug"
                value={slug}
                maxLength={64}
                spellCheck={false}
                onChange={(event) => setSlug(event.target.value)}
              />
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Badge tone="info">{MODE_LABEL[draft.mode]}</Badge>
            <Badge>{draft.memberConfigIds.length} agents</Badge>
            <Badge>{draft.toolDefinitionIds.length} tools</Badge>
            <Badge>{draft.suggestiveActions.length} suggested prompts</Badge>
          </div>
          {draft.description ? (
            <p className="text-sm text-ink-soft">{draft.description}</p>
          ) : null}
          <div>
            <span className="th-label">Instructions</span>
            <pre className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap rounded-md border border-line bg-canvas p-3 font-mono text-xs">
              {draft.instructions}
            </pre>
          </div>
          {draft.expectedOutput ? (
            <p className="text-xs text-slate-muted">
              <span className="font-semibold">Expected output:</span> {draft.expectedOutput}
            </p>
          ) : null}
          <FieldError message={error ?? undefined} />
          <div className="flex justify-between gap-2">
            <Button type="button" variant="ghost" onClick={() => setDraft(null)}>
              Back
            </Button>
            <Button
              variant="accent"
              disabled={busy !== null || !name.trim()}
              onClick={() => void create()}
            >
              {busy === "create" ? "Creating…" : "Create team"}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

/* ---- templates ------------------------------------------------------------------- */

export function TemplatesDialog({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const { getAccessToken } = useAgentOsToken();
  const [templates, setTemplates] = useState<TeamTemplate[] | null>(null);
  const [using, setUsing] = useState<TeamTemplate | null>(null);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const rows = await listTeamTemplates(await getAccessToken());
        if (!cancelled) setTemplates(rows);
      } catch (reason) {
        if (!cancelled) setError(formatApiError(reason, "Could not load templates"));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getAccessToken]);

  function startUsing(template: TeamTemplate) {
    setUsing(template);
    setName(template.name);
    setSlug(slugifyName(template.name));
    setError(null);
  }

  async function use() {
    if (!using) return;
    if (!SLUG_RE.test(slug)) {
      setError("Slug must be lowercase letters, numbers and hyphens");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const teamId = await createTeamFromTemplate(await getAccessToken(), using.id, {
        name: name.trim(),
        slug,
      });
      router.push(`/admin/teams/${teamId}`);
    } catch (reason) {
      setError(formatApiError(reason, "Could not create the team"));
      setBusy(false);
    }
  }

  async function remove(template: TeamTemplate) {
    if (!window.confirm(`Delete the template “${template.name}”? Teams made from it stay.`)) return;
    setError(null);
    try {
      await deleteTeamTemplate(await getAccessToken(), template.id);
      setTemplates((rows) => rows?.filter((row) => row.id !== template.id) ?? null);
      if (using?.id === template.id) setUsing(null);
    } catch (reason) {
      setError(formatApiError(reason, "Could not delete the template"));
    }
  }

  return (
    <Modal
      title="Start from a template"
      subtitle="Save any team as a template from its page."
      onClose={onClose}
      className="h-auto max-h-[92vh] max-w-2xl"
    >
      <FieldError message={error ?? undefined} />
      {templates === null ? (
        <p className="text-sm text-slate-muted">Loading…</p>
      ) : templates.length === 0 ? (
        <p className="rounded-md border border-dashed border-line px-3 py-8 text-center text-sm text-slate-muted">
          No templates yet. Open a team and choose <strong>Save as template</strong>.
        </p>
      ) : (
        <ul className="max-h-[60vh] space-y-1.5 overflow-y-auto">
          {templates.map((template) => (
            <li key={template.id} className="rounded-lg border border-line p-3">
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{template.name}</p>
                  {template.description ? (
                    <p className="line-clamp-2 text-xs text-slate-muted">{template.description}</p>
                  ) : null}
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    <Badge tone="info">{MODE_LABEL[template.mode] ?? template.mode}</Badge>
                    {template.category ? <Badge>{template.category}</Badge> : null}
                    <span className="mono-cell text-slate-muted">
                      {template.memberCount} agents · {template.toolCount} tools ·{" "}
                      {formatRelative(template.createdAt)}
                    </span>
                  </div>
                </div>
                <Button size="sm" variant="secondary" onClick={() => startUsing(template)}>
                  Use
                </Button>
                <Button
                  size="icon"
                  variant="danger"
                  aria-label={`Delete ${template.name}`}
                  onClick={() => void remove(template)}
                >
                  <TrashIcon />
                </Button>
              </div>
              {using?.id === template.id ? (
                <form
                  className="mt-3 grid gap-2 border-t border-line pt-3 sm:grid-cols-[1fr_1fr_auto]"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void use();
                  }}
                >
                  <Input
                    aria-label="New team name"
                    value={name}
                    maxLength={255}
                    onChange={(event) => setName(event.target.value)}
                  />
                  <Input
                    aria-label="New team slug"
                    value={slug}
                    maxLength={64}
                    spellCheck={false}
                    onChange={(event) => setSlug(event.target.value)}
                  />
                  <Button type="submit" variant="accent" size="sm" disabled={busy || !name.trim()}>
                    {busy ? "Creating…" : "Create team"}
                  </Button>
                </form>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
