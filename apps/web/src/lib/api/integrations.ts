/**
 * Integrations: connected apps (Gmail, Outlook, LinkedIn).
 *
 * Admins turn apps on for the workspace (`/admin/integrations`); each person
 * connects their own account (`/api/me/integrations`). Tokens never reach the
 * browser: connecting is a redirect through the API to the provider and back.
 */

import { apiFetch } from "@/lib/agentos/client";

export type Category = "communication" | "productivity";

export interface ScopeOption {
  scope: string;
  label: string;
}

export interface IntegrationTool {
  name: string;
  description: string;
  approval: boolean;
}

export interface IntegrationInstance {
  id: string;
  name: string;
  scopes: string[];
  /** Empty: the shared app. */
  client_id: string;
  has_secret: boolean;
  connections: number;
  updated_at: string;
}

export interface AdminIntegration {
  key: string;
  name: string;
  provider: "google" | "microsoft" | "linkedin";
  category: Category;
  description: string;
  required_scopes: string[];
  default_scopes: string[];
  scope_options: ScopeOption[];
  presets: Array<{ name: string; scopes: string[] }>;
  tools: IntegrationTool[];
  enabled: boolean;
  /** The platform has a shared OAuth app for it. */
  shared_app: boolean;
  connections: number;
  instances: IntegrationInstance[];
}

export interface AdminIntegrationsState {
  items: AdminIntegration[];
  categories: Category[];
  redirect_origins: string[];
  callback_url: string;
  app_origin: string;
}

export interface IntegrationConnection {
  id: string;
  integration_key: string;
  instance_id: string;
  instance_name: string;
  account_label: string;
  scopes: string[];
  status: "active" | "needs_reconnect";
  created_at: string;
  last_used_at: string | null;
  user_id?: string | null;
  user_name?: string | null;
  user_email?: string | null;
}

export interface ConnectOption {
  instance_id: string;
  name: string;
  scopes: string[];
  ready: boolean;
}

export interface MyIntegration {
  key: string;
  name: string;
  provider: AdminIntegration["provider"];
  category: Category;
  description: string;
  tools: IntegrationTool[];
  options: ConnectOption[];
  connections: IntegrationConnection[];
}

export interface InstanceInput {
  name: string;
  scopes: string[];
  client_id: string;
  /** Blank keeps the saved secret. */
  client_secret?: string;
}

export const CATEGORY_LABEL: Record<Category, string> = {
  communication: "Communication",
  productivity: "Productivity",
};

export const PROVIDER_LABEL: Record<AdminIntegration["provider"], string> = {
  google: "Google",
  microsoft: "Microsoft",
  linkedin: "LinkedIn",
};

export const MAX_ORIGINS = 20;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Search by name, description or tool; then by category ("" = all). */
export function filterIntegrations<T extends { name: string; description: string; category: Category; tools: IntegrationTool[] }>(
  items: T[],
  query: string,
  category: Category | "",
): T[] {
  const needle = query.trim().toLowerCase();
  return items.filter((item) => {
    if (category && item.category !== category) return false;
    if (!needle) return true;
    return (
      item.name.toLowerCase().includes(needle) ||
      item.description.toLowerCase().includes(needle) ||
      item.tools.some((tool) => tool.name.toLowerCase().includes(needle))
    );
  });
}

/** One origin per line (or comma): the same rules the server applies. */
export function parseOrigins(text: string): { origins: string[]; problem: string | null } {
  const origins: string[] = [];
  for (const raw of text.split(/[\n,]/)) {
    const value = raw.trim().replace(/\/+$/, "");
    if (!value) continue;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return { origins, problem: `${value} is not an origin` };
    }
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      (url.pathname && url.pathname !== "/") ||
      url.search ||
      url.hash ||
      value.replace(/^https?:\/\//, "").includes("/")
    ) {
      return {
        origins,
        problem: `${value} is not an origin: give scheme and host only, like https://app.example.com`,
      };
    }
    if (url.protocol === "http:" && !LOCAL_HOSTS.has(url.hostname)) {
      return { origins, problem: `${value} must use https (only localhost may use http)` };
    }
    const origin = `${url.protocol}//${url.host}`.toLowerCase();
    if (!origins.includes(origin)) origins.push(origin);
  }
  if (origins.length > MAX_ORIGINS) {
    return { origins, problem: `At most ${MAX_ORIGINS} redirect origins` };
  }
  return { origins, problem: null };
}

/** The label for a scope, or the scope itself (shortened for Google's long URLs). */
export function scopeLabel(options: ScopeOption[], scope: string): string {
  const known = options.find((option) => option.scope === scope)?.label;
  if (known) return known;
  return scope.replace("https://www.googleapis.com/auth/", "");
}

/** Why a connect flow ended; each has a message under `common.integrations.result`. */
export const CONNECT_REASONS = [
  "expired",
  "browser",
  "denied",
  "not_member",
  "disabled",
  "exchange",
  "invalid_grant",
  "unreachable",
  "identity",
  "not_configured",
] as const;

export type ConnectReason = (typeof CONNECT_REASONS)[number] | "connected" | "failed";

/** What the redirect back from a connect flow means, if it was one. */
export function connectResult(
  params: URLSearchParams,
): { key: string; ok: boolean; reason: ConnectReason } | null {
  const status = params.get("integration_status");
  if (!status) return null;
  const key = params.get("integration") ?? "";
  if (status === "connected") return { key, ok: true, reason: "connected" };
  const reason = params.get("integration_error") ?? "";
  const known = (CONNECT_REASONS as readonly string[]).includes(reason);
  return { key, ok: false, reason: known ? (reason as ConnectReason) : "failed" };
}

export const CONNECT_PARAMS = ["integration", "integration_status", "integration_error"];

// ---- admin ----

export function getIntegrationsAdmin(token: string) {
  return apiFetch<AdminIntegrationsState>("/admin/integrations", { accessToken: token });
}

export function setIntegrationEnabled(token: string, key: string, enabled: boolean) {
  return apiFetch<AdminIntegrationsState>(`/admin/integrations/${encodeURIComponent(key)}`, {
    accessToken: token,
    method: "PUT",
    body: { enabled },
  });
}

export function saveRedirectOrigins(token: string, origins: string[]) {
  return apiFetch<AdminIntegrationsState>("/admin/integrations/settings/redirect-origins", {
    accessToken: token,
    method: "PUT",
    body: { origins },
  });
}

export function createInstance(token: string, key: string, body: InstanceInput) {
  return apiFetch<AdminIntegrationsState>(
    `/admin/integrations/${encodeURIComponent(key)}/instances`,
    { accessToken: token, method: "POST", body },
  );
}

export function updateInstance(token: string, id: string, body: InstanceInput) {
  return apiFetch<AdminIntegrationsState>(
    `/admin/integrations/instances/${encodeURIComponent(id)}`,
    { accessToken: token, method: "PATCH", body },
  );
}

export function deleteInstance(token: string, id: string) {
  return apiFetch<AdminIntegrationsState & { disconnected: number }>(
    `/admin/integrations/instances/${encodeURIComponent(id)}`,
    { accessToken: token, method: "DELETE" },
  );
}

export function listIntegrationConnections(token: string, key?: string) {
  const query = key ? `?key=${encodeURIComponent(key)}` : "";
  return apiFetch<{ items: IntegrationConnection[]; total: number }>(
    `/admin/integrations/connections${query}`,
    { accessToken: token },
  );
}

export function revokeIntegrationConnection(token: string, id: string) {
  return apiFetch<void>(`/admin/integrations/connections/${encodeURIComponent(id)}`, {
    accessToken: token,
    method: "DELETE",
  });
}

// ---- people ----

export function getMyIntegrations(token: string) {
  return apiFetch<{ items: MyIntegration[] }>("/api/me/integrations", { accessToken: token });
}

/**
 * The API link that starts the provider sign-in; open it in this window.
 * The answer also sets a cookie on this browser: the link opens nowhere else.
 */
export async function connectIntegration(
  token: string,
  key: string,
  options: { instanceId?: string; returnTo?: string },
): Promise<string> {
  const { url } = await apiFetch<{ url: string }>(
    `/api/me/integrations/${encodeURIComponent(key)}/connect`,
    {
      accessToken: token,
      method: "POST",
      withCookies: true,
      body: { instance_id: options.instanceId || null, return_to: options.returnTo ?? null },
    },
  );
  return url;
}

export function disconnectIntegration(token: string, id: string) {
  return apiFetch<void>(`/api/me/integrations/connections/${encodeURIComponent(id)}`, {
    accessToken: token,
    method: "DELETE",
  });
}
