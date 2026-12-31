/**
 * Command's task features for teams: templates, AI drafting and rephrasing,
 * and converting a team into an agent.
 */
import { apiFetch } from "@/lib/agentos/client";
import type { SuggestiveAction, TeamMode } from "@/lib/api/types";

export interface TeamTemplate {
  id: string;
  name: string;
  description: string;
  category: string | null;
  mode: TeamMode;
  modelId: string;
  memberCount: number;
  toolCount: number;
  createdBy: string;
  createdAt: string;
}

export interface GeneratedTeam {
  name: string;
  slug: string;
  description: string;
  mode: TeamMode;
  instructions: string;
  expectedOutput: string;
  successCriteria: string;
  memberConfigIds: string[];
  toolDefinitionIds: string[];
  suggestiveActions: SuggestiveAction[];
}

export type RephraseKind =
  | "instructions"
  | "expected_output"
  | "success_criteria"
  | "description"
  | "goal";

/** What the text belongs to, so the rewrite reads right. */
export type RephraseSubject = "team" | "agent";

interface BackendTemplate {
  id: string;
  name: string;
  description: string;
  category: string | null;
  mode: TeamMode;
  model_id: string;
  member_count: number;
  tool_count: number;
  created_by: string;
  created_at: string;
}

function mapTemplate(raw: BackendTemplate): TeamTemplate {
  return {
    id: raw.id,
    name: raw.name,
    description: raw.description,
    category: raw.category,
    mode: raw.mode,
    modelId: raw.model_id,
    memberCount: raw.member_count,
    toolCount: raw.tool_count,
    createdBy: raw.created_by,
    createdAt: raw.created_at,
  };
}

const seg = encodeURIComponent;

export async function listTeamTemplates(accessToken: string): Promise<TeamTemplate[]> {
  const rows = await apiFetch<BackendTemplate[]>("/admin/team-templates", { accessToken });
  return rows.map(mapTemplate);
}

export async function saveTeamAsTemplate(
  accessToken: string,
  teamId: string,
  input: { name?: string; description?: string; category?: string } = {},
): Promise<TeamTemplate> {
  return mapTemplate(
    await apiFetch<BackendTemplate>(`/admin/teams/${seg(teamId)}/template`, {
      accessToken,
      method: "POST",
      body: {
        ...(input.name?.trim() ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.category?.trim() ? { category: input.category.trim() } : {}),
      },
    }),
  );
}

export async function deleteTeamTemplate(accessToken: string, templateId: string): Promise<void> {
  await apiFetch<void>(`/admin/team-templates/${seg(templateId)}`, {
    accessToken,
    method: "DELETE",
  });
}

/** Start a new draft team from a template; returns the new team's id. */
export async function createTeamFromTemplate(
  accessToken: string,
  templateId: string,
  input: { name: string; slug: string },
): Promise<string> {
  const raw = await apiFetch<{ id: string }>(`/admin/team-templates/${seg(templateId)}/use`, {
    accessToken,
    method: "POST",
    body: input,
  });
  return raw.id;
}

export async function convertTeamToAgent(
  accessToken: string,
  teamId: string,
): Promise<{ agentId: string; slug: string; name: string }> {
  const raw = await apiFetch<{ agent_id: string; slug: string; name: string }>(
    `/admin/teams/${seg(teamId)}/convert-to-agent`,
    { accessToken, method: "POST", body: {} },
  );
  return { agentId: raw.agent_id, slug: raw.slug, name: raw.name };
}

export async function generateTeamDraft(
  accessToken: string,
  prompt: string,
  modelId?: string,
): Promise<GeneratedTeam> {
  const raw = await apiFetch<{
    name: string;
    slug: string;
    description: string;
    mode: TeamMode;
    instructions: string;
    expected_output: string;
    success_criteria: string;
    member_config_ids: string[];
    tool_definition_ids: string[];
    suggestive_actions: Array<{
      label: string;
      description?: string;
      prompt: string;
      active?: boolean;
    }>;
  }>("/admin/team-assist/generate", {
    accessToken,
    method: "POST",
    body: { prompt, ...(modelId ? { model_id: modelId } : {}) },
  });
  return {
    name: raw.name,
    slug: raw.slug,
    description: raw.description,
    mode: raw.mode,
    instructions: raw.instructions,
    expectedOutput: raw.expected_output,
    successCriteria: raw.success_criteria,
    memberConfigIds: raw.member_config_ids,
    toolDefinitionIds: raw.tool_definition_ids,
    suggestiveActions: raw.suggestive_actions.map((action) => ({
      label: action.label,
      description: action.description ?? "",
      prompt: action.prompt,
      active: action.active ?? true,
    })),
  };
}

export async function rephraseText(
  accessToken: string,
  text: string,
  kind: RephraseKind,
  modelId?: string,
  subject: RephraseSubject = "team",
): Promise<string> {
  const raw = await apiFetch<{ text: string }>("/admin/team-assist/rephrase", {
    accessToken,
    method: "POST",
    body: { text, kind, subject, ...(modelId ? { model_id: modelId } : {}) },
  });
  return raw.text;
}
