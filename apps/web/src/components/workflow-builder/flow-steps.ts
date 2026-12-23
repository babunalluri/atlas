import type { WorkflowStep } from "@/lib/api/types";

export const MAX_PARALLEL_AGENTS = 8;
export const ARGUMENTS_PROBLEM = "arguments must be a JSON object";

/** A step plus editor-only state: a stable key and the raw arguments text. */
export type EditorStep = WorkflowStep & { key: string; argumentsText: string };

/** Parse a tool step's arguments text; null means it is not a JSON object. */
export function parseToolArguments(text: string): Record<string, unknown> | null {
  if (!text.trim()) return {};
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Starting arguments for a function: each parameter, empty. */
export function argumentSkeleton(parameters: Record<string, unknown>): Record<string, string> {
  const properties = parameters.properties;
  if (!properties || typeof properties !== "object") return {};
  return Object.fromEntries(Object.keys(properties).map((name) => [name, ""]));
}

/** What is wrong with a step, or null when it can be saved. */
export function stepProblem(step: EditorStep): string | null {
  if (!step.name.trim()) return "needs a name";
  if (step.targetType === "agents" && (step.agents?.length ?? 0) < 2) {
    return "needs at least 2 agents";
  }
  if (step.targetType === "tool") {
    if (!step.toolFunction) return "needs a function";
    if (parseToolArguments(step.argumentsText) === null) return ARGUMENTS_PROBLEM;
  }
  return null;
}
