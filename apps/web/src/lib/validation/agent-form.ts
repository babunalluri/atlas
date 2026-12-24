import { z } from "zod";

import {
  ALLOWED_MODELS,
  DEFAULT_AGENT_SETTINGS,
  TOOL_CATALOG,
  type ModelId,
  type PlatformModelId,
  type ToolKind,
} from "@/lib/api/types";

const modelIds = ALLOWED_MODELS.map((m) => m.id) as [
  PlatformModelId,
  ...PlatformModelId[],
];
// A platform model, or a workspace model (`llm:<uuid>`) from the LLMs page.
export const modelIdSchema: z.ZodType<ModelId, z.ZodTypeDef, unknown> = z.union([
  z.enum(modelIds),
  z
    .string()
    .regex(/^llm:[0-9a-f-]{36}$/i, "Unknown model")
    .transform((value) => value as `llm:${string}`),
]);
const toolKinds = TOOL_CATALOG.map((t) => t.kind) as [ToolKind, ...ToolKind[]];

export const toolBindingSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(toolKinds),
  label: z.string().min(1),
  enabled: z.boolean(),
  config: z.record(z.unknown()),
  requiresApproval: z.boolean(),
  // Tenant reusable tools; must survive Save validation or backendDraft
  // falls back to tool_key=kind (often rest_mutate) and drops the definition.
  definitionId: z.string().min(1).optional(),
});

export const agentDraftSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, "Name must be at least 2 characters")
    .max(80, "Name is too long"),
  slug: z
    .string()
    .trim()
    .regex(
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
      "Slug must be lowercase letters, numbers, and hyphens",
    )
    .min(2)
    .max(64),
  description: z.string().trim().max(280).default(""),
  instructions: z
    .string()
    .trim()
    .min(16, "Instructions need more detail for a reliable agent")
    .max(20_000),
  model: modelIdSchema,
  temperature: z.number().min(0).max(1.5),
  memoryMode: z.enum(["session", "persistent"]),
  tools: z.array(toolBindingSchema),
  knowledgeBaseIds: z.array(z.string()).max(10, "Attach at most 10 knowledge bases"),
  frameworkAdapter: z.enum([
    "agno",
    "langgraph",
    "dspy",
    "claude_agent_sdk",
    "antigravity",
  ]),
  guardrails: z.object({
    promptInjection: z.boolean(),
    piiDetection: z.boolean(),
    openaiModeration: z.boolean(),
  }),
  category: z.string().trim().max(100, "Category is too long").nullable().default(null),
  settings: z
    .object({
    goal: z.string().trim().max(4000, "Goal is too long"),
    expectedOutput: z.string().trim().max(8000, "Expected output is too long"),
    toolCallLimit: z
      .number()
      .int("Tool call limit must be a whole number")
      .min(1, "Tool call limit must be between 1 and 50")
      .max(50, "Tool call limit must be between 1 and 50"),
    outputSchema: z.record(z.unknown()).nullable(),
    learning: z.boolean(),
    impressions: z.boolean(),
    storage: z.boolean(),
    storageScope: z.enum(["all", "selected"]),
    storageIds: z.array(z.string()).max(10, "Choose at most 10 storages"),
    storageWrite: z.boolean(),
    memoryLearning: z.boolean(),
    memoryRetrieval: z.boolean(),
    memoryGroupId: z.string().nullable(),
  })
    .default({ ...DEFAULT_AGENT_SETTINGS }),
});

const MAX_OUTPUT_SCHEMA_CHARS = 32_000;

/**
 * Read the output-schema textarea. Blank means "no schema". The server
 * checks the schema fully; this catches the mistakes worth showing inline.
 */
export function parseOutputSchema(
  text: string,
): { schema: Record<string, unknown> | null; error: string | null } {
  const trimmed = text.trim();
  if (!trimmed) return { schema: null, error: null };
  if (trimmed.length > MAX_OUTPUT_SCHEMA_CHARS) {
    return { schema: null, error: "The output schema is too large (32 KB at most)." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { schema: null, error: "The output schema is not valid JSON." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { schema: null, error: "The output schema must be a JSON object." };
  }
  if ((parsed as Record<string, unknown>).type !== "object") {
    return { schema: null, error: 'The output schema needs "type": "object" at the top.' };
  }
  return { schema: parsed as Record<string, unknown>, error: null };
}

export type AgentDraftFormValues = z.infer<typeof agentDraftSchema>;

export function slugifyName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/** Short unique slug for Create flows — avoid embedding Date.now() digits in the UI. */
export function provisionalSlug(prefix: string): string {
  const base = slugifyName(prefix) || "item";
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${base}-${suffix}`.slice(0, 64);
}

/** True when slug looks auto-generated (untitled + digits / random junk). */
export function isProvisionalSlug(slug: string): boolean {
  return /^(untitled|untitled-team|untitled-workflow|untitled-agent|team|agent|workflow)(-[a-z0-9]+)+$/i.test(
    slug,
  );
}

export function validateAgentDraft(input: unknown) {
  return agentDraftSchema.safeParse(input);
}
