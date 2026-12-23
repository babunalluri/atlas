/**
 * Build-time settings (Vite inlines `VITE_*` variables).
 *
 * Read through these functions rather than `import.meta.env` directly so tests
 * can change values with `vi.stubEnv`.
 */

function read(name: string): string {
  const value = (import.meta.env as Record<string, string | undefined>)[name];
  return typeof value === "string" ? value.trim() : "";
}

function stripSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

/** Atlas API origin, e.g. http://localhost:7777. */
export function apiUrl(): string {
  return stripSlash(read("VITE_API_URL")) || "http://localhost:7777";
}

/** Public web origin, used in embed snippets and absolute links. */
export function appUrl(): string {
  const configured = stripSlash(read("VITE_APP_URL"));
  if (configured) return configured;
  return typeof window === "undefined" ? "http://localhost:3000" : window.location.origin;
}

/** Keycloak realm URL as browsers see it (account console links). */
export function keycloakIssuer(): string {
  return stripSlash(read("VITE_KEYCLOAK_ISSUER")) || "http://localhost:8080/realms/atlas";
}

/** Development only: skip sign-in and send x-dev-* headers instead. */
export function devAuth(): boolean {
  return read("VITE_DEV_AUTH") === "true" && import.meta.env.MODE !== "production";
}

export function devIdentity(): { tenantId: string; userId: string; role: string } {
  return {
    tenantId: read("VITE_DEV_TENANT_ID") || "11111111-1111-1111-1111-111111111111",
    userId: read("VITE_DEV_USER_ID") || "dev-admin",
    role: read("VITE_DEV_ROLE") || "tenant_admin",
  };
}

export function apiMocksEnabled(): boolean {
  return read("VITE_USE_MOCKS") === "1";
}
