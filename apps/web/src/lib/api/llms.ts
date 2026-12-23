/** Workspace LLMs (`/admin/llms`): the models this workspace's agents and teams can use. */

import { apiFetch } from "@/lib/agentos/client";

import type { WorkspaceModelId } from "./types";

export type LLMProviderKey =
  | "openai"
  | "anthropic"
  | "gemini"
  | "groq"
  | "moonshot"
  | "nvidia"
  | "azure_openai"
  | "together"
  | "openrouter"
  | "deepseek"
  | "openai_compatible";

export interface LLMProvider {
  key: LLMProviderKey;
  label: string;
  modelHint: string;
  needsBaseUrl: boolean;
  keyOptional: boolean;
  /** A workspace credential for the provider is used when the model has no key of its own. */
  usesWorkspaceCredential: boolean;
  baseUrlHint: string | null;
}

export interface WorkspaceLLM {
  id: string;
  modelId: WorkspaceModelId;
  nickname: string;
  provider: string;
  providerLabel: string;
  modelName: string;
  baseUrl: string | null;
  hasApiKey: boolean;
  extraConfig: Record<string, unknown>;
  inputCostPerMillion: number | null;
  outputCostPerMillion: number | null;
  active: boolean;
  isDefault: boolean;
  isLiteDefault: boolean;
  lastTestedAt: string | null;
  lastTestOk: boolean | null;
  lastTestError: string | null;
  usageCount: number;
  updatedAt: string;
}

export interface LLMInput {
  nickname: string;
  provider: LLMProviderKey;
  modelName: string;
  /** Blank keeps the saved key when editing. */
  apiKey: string;
  clearApiKey?: boolean;
  baseUrl: string;
  extraConfig: Record<string, unknown>;
  inputCostPerMillion: number | null;
  outputCostPerMillion: number | null;
  active: boolean;
  isDefault: boolean;
  isLiteDefault: boolean;
}

export interface LLMTestResult {
  ok: boolean;
  reply: string;
  error: string | null;
  latencyMs: number;
}

interface BackendLLM {
  id: string;
  model_id: string;
  nickname: string;
  provider: string;
  provider_label: string;
  model_name: string;
  base_url: string | null;
  has_api_key: boolean;
  extra_config: Record<string, unknown>;
  input_cost_per_million: number | null;
  output_cost_per_million: number | null;
  active: boolean;
  is_default: boolean;
  is_lite_default: boolean;
  last_tested_at: string | null;
  last_test_ok: boolean | null;
  last_test_error: string | null;
  usage_count: number;
  updated_at: string;
}

export function mapLLM(raw: BackendLLM): WorkspaceLLM {
  return {
    id: raw.id,
    modelId: raw.model_id as WorkspaceModelId,
    nickname: raw.nickname,
    provider: raw.provider,
    providerLabel: raw.provider_label,
    modelName: raw.model_name,
    baseUrl: raw.base_url,
    hasApiKey: raw.has_api_key,
    extraConfig: raw.extra_config ?? {},
    inputCostPerMillion: raw.input_cost_per_million,
    outputCostPerMillion: raw.output_cost_per_million,
    active: raw.active,
    isDefault: raw.is_default,
    isLiteDefault: raw.is_lite_default,
    lastTestedAt: raw.last_tested_at,
    lastTestOk: raw.last_test_ok,
    lastTestError: raw.last_test_error,
    usageCount: raw.usage_count,
    updatedAt: raw.updated_at,
  };
}

export async function listLLMProviders(accessToken: string): Promise<LLMProvider[]> {
  const rows = await apiFetch<
    Array<{
      key: LLMProviderKey;
      label: string;
      model_hint: string;
      needs_base_url: boolean;
      key_optional: boolean;
      uses_workspace_credential: boolean;
      base_url_hint: string | null;
    }>
  >("/admin/llms/providers", { accessToken });
  return rows.map((row) => ({
    key: row.key,
    label: row.label,
    modelHint: row.model_hint,
    needsBaseUrl: row.needs_base_url,
    keyOptional: row.key_optional,
    usesWorkspaceCredential: row.uses_workspace_credential,
    baseUrlHint: row.base_url_hint,
  }));
}

export async function listLLMs(accessToken: string): Promise<WorkspaceLLM[]> {
  const rows = await apiFetch<BackendLLM[]>("/admin/llms", { accessToken });
  return rows.map(mapLLM);
}

/** Workspace models for pickers; an empty list if they cannot be loaded. */
export async function listWorkspaceModels(accessToken: string): Promise<WorkspaceLLM[]> {
  try {
    return await listLLMs(accessToken);
  } catch {
    return [];
  }
}

function backendBody(input: LLMInput, editing: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    nickname: input.nickname.trim(),
    base_url: input.baseUrl.trim() || null,
    extra_config: input.extraConfig,
    input_cost_per_million: input.inputCostPerMillion,
    output_cost_per_million: input.outputCostPerMillion,
    active: input.active,
    is_default: input.isDefault,
    is_lite_default: input.isLiteDefault,
  };
  const key = input.apiKey.trim();
  if (key) body.api_key = key;
  if (editing) {
    if (input.clearApiKey && !key) body.clear_api_key = true;
  } else {
    body.provider = input.provider;
    body.model_name = input.modelName.trim();
  }
  return body;
}

export async function createLLM(accessToken: string, input: LLMInput): Promise<WorkspaceLLM> {
  return mapLLM(
    await apiFetch<BackendLLM>("/admin/llms", {
      accessToken,
      method: "POST",
      body: backendBody(input, false),
    }),
  );
}

export async function updateLLM(
  accessToken: string,
  id: string,
  input: LLMInput,
): Promise<WorkspaceLLM> {
  return mapLLM(
    await apiFetch<BackendLLM>(`/admin/llms/${encodeURIComponent(id)}`, {
      accessToken,
      method: "PATCH",
      body: backendBody(input, true),
    }),
  );
}

/** Change only the given switches (row actions). */
export async function setLLMFlags(
  accessToken: string,
  id: string,
  flags: Partial<{ active: boolean; isDefault: boolean; isLiteDefault: boolean }>,
): Promise<WorkspaceLLM> {
  const body: Record<string, boolean> = {};
  if (flags.active !== undefined) body.active = flags.active;
  if (flags.isDefault !== undefined) body.is_default = flags.isDefault;
  if (flags.isLiteDefault !== undefined) body.is_lite_default = flags.isLiteDefault;
  return mapLLM(
    await apiFetch<BackendLLM>(`/admin/llms/${encodeURIComponent(id)}`, {
      accessToken,
      method: "PATCH",
      body,
    }),
  );
}

export async function duplicateLLM(accessToken: string, id: string): Promise<WorkspaceLLM> {
  return mapLLM(
    await apiFetch<BackendLLM>(`/admin/llms/${encodeURIComponent(id)}/duplicate`, {
      accessToken,
      method: "POST",
    }),
  );
}

export async function deleteLLM(accessToken: string, id: string): Promise<void> {
  await apiFetch<void>(`/admin/llms/${encodeURIComponent(id)}`, {
    accessToken,
    method: "DELETE",
  });
}

/** Test a saved model (llmId), an unsaved form, or a saved model with edits. */
export async function testLLM(
  accessToken: string,
  input: {
    llmId?: string;
    provider?: LLMProviderKey;
    modelName?: string;
    baseUrl?: string;
    apiKey?: string;
    extraConfig?: Record<string, unknown>;
  },
): Promise<LLMTestResult> {
  const body: Record<string, unknown> = {};
  if (input.llmId) body.llm_id = input.llmId;
  if (input.provider) body.provider = input.provider;
  if (input.modelName?.trim()) body.model_name = input.modelName.trim();
  if (input.baseUrl !== undefined) body.base_url = input.baseUrl.trim();
  if (input.apiKey?.trim()) body.api_key = input.apiKey.trim();
  if (input.extraConfig) body.extra_config = input.extraConfig;
  const raw = await apiFetch<{
    ok: boolean;
    reply: string;
    error: string | null;
    latency_ms: number;
  }>("/admin/llms/test", { accessToken, method: "POST", body });
  return { ok: raw.ok, reply: raw.reply, error: raw.error, latencyMs: raw.latency_ms };
}

/** Parse the advanced-settings JSON box; returns an error message instead of throwing. */
export function parseExtraConfig(
  text: string,
): { value: Record<string, unknown>; error: null } | { value: null; error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { value: {}, error: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { value: null, error: "Advanced settings must be valid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { value: null, error: "Advanced settings must be a JSON object" };
  }
  if ("temperature" in parsed) {
    return { value: null, error: "Set temperature on each agent, not on the model" };
  }
  return { value: parsed as Record<string, unknown>, error: null };
}

/** "$0.40 / $1.60" per 1M tokens, or "—". */
export function formatCosts(llm: Pick<WorkspaceLLM, "inputCostPerMillion" | "outputCostPerMillion">): string {
  const money = (value: number | null) =>
    value === null ? "—" : `$${value.toFixed(2)}`;
  if (llm.inputCostPerMillion === null && llm.outputCostPerMillion === null) return "—";
  return `${money(llm.inputCostPerMillion)} / ${money(llm.outputCostPerMillion)}`;
}
