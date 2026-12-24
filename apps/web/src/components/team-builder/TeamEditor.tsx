import { useMemo, useState } from "react";
import { useTranslations } from "use-intl";
import { useRouter } from "@/i18n/navigation";

import { BackLink } from "@/components/ui/BackLink";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { EditorActions } from "@/components/ui/EditorActions";
import { Input, Label, Select } from "@/components/ui/Field";
import { ModelSelect } from "@/components/ui/ModelSelect";
import type { WorkspaceLLM } from "@/lib/api/llms";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BookIcon,
  CloneIcon,
  MinusIcon,
  PublishIcon,
  SaveIcon,
  TrashIcon,
} from "@/components/ui/icons";
import { PublicAccessSwitch } from "@/components/access/PublicAccessSwitch";
import { KnowledgePicker } from "@/components/knowledge/KnowledgePicker";
import { MemorySettingsSection } from "@/components/memory/MemorySettingsSection";
import { StorageAccessSection } from "@/components/storages/StoragePicker";
import { ToolAttachmentSection } from "@/components/tools/ToolAttachmentSection";
import {
  AdvancedSettings,
  AssistedTextField,
  SuggestiveActionsSection,
} from "@/components/team-builder/TeamTaskSettings";
import {
  backendModel,
  deleteTeam,
  publishTeam,
  saveTeamDraft,
  type CredentialSummary,
} from "@/lib/api/admin";
import { convertTeamToAgent, saveTeamAsTemplate } from "@/lib/api/team-tasks";
import {
  type AgentSummary,
  type TeamConfig,
  type TeamDraftInput,
  type TeamMode,
  type ToolDefinition,
} from "@/lib/api/types";
import { useAgentOsToken } from "@/lib/auth/token";
import { formatRelative } from "@/lib/utils";

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function applyTeamToForm(team: TeamConfig): TeamDraftInput {
  return {
    slug: team.slug,
    name: team.name,
    description: team.description,
    instructions: team.instructions,
    mode: team.mode,
    model: team.model,
    temperature: team.temperature,
    memberConfigIds: team.members.map((member) => member.agentConfigId),
    tools: team.tools,
    settings: team.settings,
  };
}

const MODE_HINTS: Record<TeamMode, string> = {
  coordinate: "The leader plans, hands work to member agents and combines their answers.",
  route: "The leader picks one member agent to answer each request.",
  lite: "One direct model call with the team's tools. Fastest; members are not used.",
};

export function TeamEditor({
  initial,
  agents,
  toolDefinitions = [],
  credentials = [],
  workspaceModels = [],
}: {
  initial: TeamConfig;
  agents: AgentSummary[];
  toolDefinitions?: ToolDefinition[];
  credentials?: CredentialSummary[];
  workspaceModels?: WorkspaceLLM[];
}) {
  const { getAccessToken } = useAgentOsToken();
  const router = useRouter();
  const tCommon = useTranslations("common");
  const [form, setForm] = useState<TeamDraftInput>(() => applyTeamToForm(initial));
  const [status, setStatus] = useState(initial.status);
  const [draftVersion, setDraftVersion] = useState(initial.draftVersion);
  const [publishedVersion, setPublishedVersion] = useState(initial.publishedVersion);
  const [busy, setBusy] = useState<
    "save" | "publish" | "delete" | "template" | "convert" | null
  >(null);
  const [banner, setBanner] = useState<string | null>(null);

  const agentMap = useMemo(
    () => new Map(agents.map((agent) => [agent.id, agent])),
    [agents],
  );
  const available = agents.filter(
    (agent) => !form.memberConfigIds.includes(agent.id),
  );

  const credentialMap = useMemo(
    () => new Map(credentials.map((credential) => [credential.id, credential.name])),
    [credentials],
  );

  const credentialNames = useMemo(
    () => Object.fromEntries(credentialMap.entries()),
    [credentialMap],
  );

  function applyTeam(team: TeamConfig) {
    setForm(applyTeamToForm(team));
    setStatus(team.status);
    setDraftVersion(team.draftVersion);
    setPublishedVersion(team.publishedVersion);
  }

  function update<K extends keyof TeamDraftInput>(
    key: K,
    value: TeamDraftInput[K],
  ) {
    setForm((previous) => ({ ...previous, [key]: value }));
  }

  function toggleMember(agentId: string) {
    setForm((previous) => ({
      ...previous,
      memberConfigIds: previous.memberConfigIds.includes(agentId)
        ? previous.memberConfigIds.filter((id) => id !== agentId)
        : [...previous.memberConfigIds, agentId],
    }));
  }

  function moveMember(index: number, direction: -1 | 1) {
    setForm((previous) => {
      const next = [...previous.memberConfigIds];
      const target = index + direction;
      if (target < 0 || target >= next.length) return previous;
      [next[index], next[target]] = [next[target], next[index]];
      return { ...previous, memberConfigIds: next };
    });
  }

  async function save() {
    if (!form.name.trim() || !form.instructions.trim()) {
      setBanner("Name and instructions are required");
      return null;
    }
    const slug = form.slug.trim().toLowerCase();
    if (!SLUG_RE.test(slug)) {
      setBanner("Slug must be lowercase letters, numbers, and hyphens");
      return null;
    }
    setBusy("save");
    setBanner(null);
    try {
      const saved = await saveTeamDraft(
        await getAccessToken(),
        initial.id,
        { ...form, slug },
      );
      applyTeam(saved);
      setBanner("Draft saved");
      return saved;
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Save failed");
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function publish() {
    setBusy("publish");
    setBanner(null);
    try {
      await saveTeamDraft(await getAccessToken(), initial.id, form);
      const published = await publishTeam(await getAccessToken(), initial.id);
      applyTeam(published);
      setBanner(`Published v${published.publishedVersion}`);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Publish failed");
    } finally {
      setBusy(null);
    }
  }

  async function saveAsTemplate() {
    const name = window.prompt("Template name", form.name);
    if (name === null) return;
    setBusy("template");
    setBanner(null);
    try {
      // Templates copy the saved draft, so save what is on screen first.
      const saved = await save();
      if (!saved) return;
      const template = await saveTeamAsTemplate(await getAccessToken(), initial.id, { name });
      setBanner(`Saved as template “${template.name}”`);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Could not save the template");
    } finally {
      setBusy(null);
    }
  }

  async function convertToAgent() {
    if (
      !window.confirm(
        "Create a new agent with this team's instructions, model and tools? The team stays as it is.",
      )
    ) {
      return;
    }
    setBusy("convert");
    setBanner(null);
    try {
      const saved = await save();
      if (!saved) return;
      const agent = await convertTeamToAgent(await getAccessToken(), initial.id);
      router.push(`/admin/agents/${agent.agentId}`);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Could not create the agent");
      setBusy(null);
    }
  }

  async function remove() {
    if (
      !window.confirm(
        `Delete “${form.name || "this team"}”? This cannot be undone.`,
      )
    ) {
      return;
    }
    setBusy("delete");
    setBanner(null);
    try {
      await deleteTeam(await getAccessToken(), initial.id);
      router.push("/admin/teams");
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
            <BackLink href="/admin/teams" label="Back to teams" />
            <h1 className="min-w-0 truncate py-0.5 font-display text-2xl font-semibold leading-snug tracking-tight">
              {form.name || "Untitled team"}
            </h1>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-muted">
            <Badge tone={status === "published" ? "success" : "warning"}>
              {status}
            </Badge>
            <span>draft v{draftVersion}</span>
            {publishedVersion ? <span>live v{publishedVersion}</span> : null}
            <span>/{form.slug}</span>
            <span>{formatRelative(initial.updatedAt)}</span>
          </div>
        </div>
        <EditorActions>
          <Button
            variant="ghost"
            size="sm"
            icon={<BookIcon />}
            onClick={() => void saveAsTemplate()}
            disabled={busy !== null}
            title="Save this team as a reusable template"
          >
            {busy === "template" ? "Saving…" : "Save as template"}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon={<CloneIcon />}
            onClick={() => void convertToAgent()}
            disabled={busy !== null}
            title="Create a new agent from this team's instructions and tools"
          >
            {busy === "convert" ? "Converting…" : "Convert to agent"}
          </Button>
          <Button
            variant="danger"
            size="sm"
            icon={<TrashIcon />}
            onClick={() => void remove()}
            disabled={busy !== null}
          >
            {busy === "delete" ? "Deleting…" : "Delete"}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={<SaveIcon />}
            onClick={save}
            disabled={busy !== null}
          >
            {busy === "save" ? tCommon("saving") : tCommon("save")}
          </Button>
          <Button
            variant="accent"
            size="sm"
            icon={<PublishIcon />}
            onClick={publish}
            disabled={busy !== null}
          >
            {busy === "publish" ? "Publishing…" : "Publish"}
          </Button>
        </EditorActions>
      </header>

      <PublicAccessSwitch
        kind="teams"
        id={initial.id}
        slug={form.slug}
        initial={initial.publicAccess}
        published={Boolean(publishedVersion)}
      />

      {banner ? (
        <p className="rounded-md border border-teal/30 bg-teal/10 px-3 py-1.5 text-sm">
          {banner}
        </p>
      ) : null}

      <section className="rounded-xl border border-line bg-raised/40 p-4">
        <div className="grid gap-3 md:grid-cols-3">
          <div>
            <Label htmlFor="team-name">Name</Label>
            <Input
              id="team-name"
              value={form.name}
              onChange={(event) => update("name", event.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="team-slug">Slug</Label>
            <Input
              id="team-slug"
              value={form.slug}
              onChange={(event) => update("slug", event.target.value)}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
            />
          </div>
          <div>
            <Label htmlFor="team-mode">Mode</Label>
            <Select
              id="team-mode"
              value={form.mode}
              onChange={(event) => update("mode", event.target.value as TeamMode)}
            >
              <option value="coordinate">Coordinate</option>
              <option value="route">Route</option>
              <option value="lite">Lite (direct, low latency)</option>
            </Select>
          </div>
          <p className="-mt-1 text-xs text-slate-muted md:col-span-3">{MODE_HINTS[form.mode]}</p>
          <div className="md:col-span-3">
            <Label htmlFor="team-description">Description</Label>
            <Input
              id="team-description"
              value={form.description}
              onChange={(event) => update("description", event.target.value)}
              placeholder="Optional"
            />
          </div>
          <div className="md:col-span-2">
            <ModelSelect
              id="team-model"
              label={form.mode === "lite" ? "Model" : "Leader model"}
              value={form.model}
              onChange={(model) => update("model", model)}
              credentials={credentials}
              workspaceModels={workspaceModels}
            />
          </div>
          <div>
            <Label htmlFor="team-temperature" hint={form.temperature.toFixed(2)}>
              Temperature
            </Label>
            <input
              id="team-temperature"
              type="range"
              min={0}
              max={1.5}
              step={0.05}
              value={form.temperature}
              onChange={(event) =>
                update("temperature", Number.parseFloat(event.target.value))
              }
              className="mt-2 w-full accent-teal"
            />
          </div>
        </div>
      </section>

      <section className="space-y-3 rounded-xl border border-line bg-raised/40 p-4">
        <h2 className="text-sm font-semibold">Instructions &amp; criteria</h2>
        <AssistedTextField
          id="team-instructions"
          label="Instructions"
          value={form.instructions}
          onChange={(value) => update("instructions", value)}
          kind="instructions"
          modelId={backendModel(form.model)}
          rows={6}
        />
        <div className="grid gap-3 md:grid-cols-2">
          <AssistedTextField
            id="team-expected-output"
            label="Expected output"
            hint="What a good answer looks like"
            value={form.settings.expectedOutput}
            onChange={(value) => update("settings", { ...form.settings, expectedOutput: value })}
            kind="expected_output"
            modelId={backendModel(form.model)}
            rows={3}
          />
          <AssistedTextField
            id="team-success-criteria"
            label="Success criteria"
            hint="How to tell the answer is right"
            value={form.settings.successCriteria}
            onChange={(value) => update("settings", { ...form.settings, successCriteria: value })}
            kind="success_criteria"
            modelId={backendModel(form.model)}
            rows={3}
          />
        </div>
      </section>

      <AdvancedSettings
        settings={form.settings}
        mode={form.mode}
        onChange={(settings) => update("settings", settings)}
      />

      <ToolAttachmentSection
        tools={form.tools}
        onChange={(tools) => update("tools", tools)}
        toolDefinitions={toolDefinitions}
        credentialNames={credentialNames}
        description={
          form.mode === "lite"
            ? "Called directly by the model."
            : "Attached to the team leader (in addition to tools on member agents)."
        }
      />

      <KnowledgePicker
        id="team-knowledge"
        value={form.settings.knowledgeBaseIds}
        onChange={(knowledgeBaseIds) => update("settings", { ...form.settings, knowledgeBaseIds })}
        description={
          form.mode === "lite"
            ? "The team looks these up before it answers."
            : "The team leader looks these up before answering (member agents keep their own)."
        }
      />

      <MemorySettingsSection
        id="team-memory"
        subject="team"
        value={form.settings}
        onChange={(memory) => update("settings", { ...form.settings, ...memory })}
      />

      <StorageAccessSection
        id="team-storage"
        value={form.settings}
        onChange={(storage) => update("settings", { ...form.settings, ...storage })}
        description={
          form.mode === "lite"
            ? "Records the team can look up, and change if you allow it."
            : "Records the team leader can look up, and change if you allow it."
        }
      />

      <SuggestiveActionsSection
        actions={form.settings.suggestiveActions}
        onChange={(suggestiveActions) =>
          update("settings", { ...form.settings, suggestiveActions })
        }
      />

      {form.mode === "lite" ? (
        <p className="rounded-xl border border-dashed border-line px-4 py-3 text-sm text-slate-muted">
          Lite teams don&apos;t use member agents.
          {form.memberConfigIds.length > 0
            ? form.memberConfigIds.length === 1
              ? " The saved member comes back if you switch to Coordinate or Route."
              : ` The ${form.memberConfigIds.length} saved members come back if you switch to Coordinate or Route.`
            : ""}
        </p>
      ) : (
      <section className="rounded-xl border border-line bg-raised/40 p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">Members</h2>
          <Badge tone="neutral">
            {form.memberConfigIds.length} selected
          </Badge>
        </div>
        <p className="mb-3 text-xs text-slate-muted">
          Optional specialists for routing. The leader can use team tools
          without members. Order is routing priority.
        </p>

        {form.memberConfigIds.length === 0 ? (
          <p className="mb-3 rounded-md border border-dashed border-line px-3 py-4 text-center text-sm text-slate-muted">
            No members — leader-only team (tools on the leader still work).
          </p>
        ) : (
          <ul className="mb-3 space-y-1.5">
            {form.memberConfigIds.map((id, index) => {
              const agent = agentMap.get(id);
              if (!agent) return null;
              return (
                <li
                  key={id}
                  className="flex items-center gap-2 rounded-md border border-line bg-canvas/40 px-2.5 py-2"
                >
                  <span className="w-5 text-center text-xs text-slate-muted">
                    {index + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{agent.name}</p>
                  </div>
                  <Badge
                    tone={agent.status === "published" ? "success" : "warning"}
                  >
                    {agent.status}
                  </Badge>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<ArrowUpIcon />}
                    onClick={() => moveMember(index, -1)}
                    disabled={index === 0}
                  >
                    ↑
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<ArrowDownIcon />}
                    onClick={() => moveMember(index, 1)}
                    disabled={index === form.memberConfigIds.length - 1}
                  >
                    ↓
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<MinusIcon />}
                    onClick={() => toggleMember(id)}
                  >
                    Remove
                  </Button>
                </li>
              );
            })}
          </ul>
        )}

        <div className="border-t border-line pt-3">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-muted">
            Add agents
          </p>
          {available.length === 0 ? (
            <p className="text-sm text-slate-muted">
              All agents are already on this team.
            </p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {available.map((agent) => (
                <button
                  key={agent.id}
                  type="button"
                  onClick={() => toggleMember(agent.id)}
                  className="rounded-md border border-line bg-raised px-2.5 py-1.5 text-left text-sm hover:border-teal/50"
                >
                  <span className="font-medium">{agent.name}</span>
                  <span className="ml-1.5 text-xs text-slate-muted">+ Add</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </section>
      )}
    </div>
  );
}
