/**
 * Setup guide (the Onboarding wizard): how far this workspace is through setting up.
 *
 * Steps follow Atlas's hierarchy: Wing → Teams and Flows → Agents → Tools, then LLMs,
 * People and Integrations. Each comes back with whether it looks done, a count and the
 * newest few. People and Integrations come back locked for builders.
 */
import { apiFetch } from "@/lib/agentos/client";

export type SetupStepKey =
  | "wings"
  | "flows"
  | "agents"
  | "tools"
  | "llms"
  | "people"
  | "integrations";

export interface SetupItem {
  id: string;
  name: string;
  detail: string;
  status: string;
}

export interface SetupStep {
  key: SetupStepKey;
  done: boolean;
  count: number;
  locked: boolean;
  items: SetupItem[];
  stats: Record<string, number>;
}

export interface SetupProgress {
  steps: SetupStep[];
  done: number;
  total: number;
}

export async function getSetupProgress(token: string): Promise<SetupProgress> {
  return apiFetch<SetupProgress>("/admin/setup", { accessToken: token });
}

/** Where the wizard sends you back to, after you leave it to create something. */
export const SETUP_RETURN_KEY = "atlas.setup.step";

export function rememberSetupStep(step: SetupStepKey): void {
  try {
    window.sessionStorage.setItem(SETUP_RETURN_KEY, step);
  } catch {
    // Private mode or storage off: there is just no "Back to setup" link.
  }
}

export function setupReturnStep(): SetupStepKey | null {
  try {
    const value = window.sessionStorage.getItem(SETUP_RETURN_KEY);
    return isSetupStep(value) ? value : null;
  } catch {
    return null;
  }
}

export function forgetSetupStep(): void {
  try {
    window.sessionStorage.removeItem(SETUP_RETURN_KEY);
  } catch {
    // nothing to forget
  }
}

const KEYS: readonly SetupStepKey[] = [
  "wings",
  "flows",
  "agents",
  "tools",
  "llms",
  "people",
  "integrations",
];

export function isSetupStep(value: unknown): value is SetupStepKey {
  return typeof value === "string" && (KEYS as readonly string[]).includes(value);
}

/** Where an item opens: its editor, or the page that manages it. Null when there is none. */
export function itemHref(step: SetupStepKey, item: SetupItem): string | null {
  const id = encodeURIComponent(item.id);
  switch (step) {
    case "wings":
      return `/admin/wings/${id}`;
    case "flows":
      return item.detail === "Flow" ? `/admin/workflows/${id}` : `/admin/teams/${id}`;
    case "agents":
      return `/admin/agents/${id}`;
    case "tools":
      if (item.detail === "integration") return "/admin/integrations";
      if (item.detail === "agentmail") return null;
      return `/admin/tools/${id}`;
    case "llms":
      return "/admin/llms";
    default:
      return null;
  }
}

/** The first step not done yet (that this person can do), else the first. */
export function firstOpenStep(steps: SetupStep[]): SetupStepKey {
  return (steps.find((step) => !step.done && !step.locked) ?? steps[0])?.key ?? "wings";
}
