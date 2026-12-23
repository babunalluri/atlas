/** Read claims from Keycloak access tokens (display only; the API verifies). */

export function firstStringClaim(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (Array.isArray(value) && typeof value[0] === "string" && value[0].trim()) {
    return value[0];
  }
  return undefined;
}

const ADMIN_ORG_ROLE_PREFERENCE = [
  "platform_admin",
  "org:owner",
  "org:admin",
  "admin",
  "tenant_admin",
];

/** Prefer an admin org_role when Keycloak emits a mixed list. */
export function privilegedOrgRole(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const roles = value.filter(
      (item): item is string => typeof item === "string" && Boolean(item.trim()),
    );
    for (const preferred of ADMIN_ORG_ROLE_PREFERENCE) {
      if (roles.includes(preferred)) return preferred;
    }
  }
  return firstStringClaim(value);
}

export function decodeJwtPayload(token: string): Record<string, unknown> {
  const segment = token.split(".")[1];
  if (!segment) {
    throw new Error("invalid token");
  }
  const padded = segment
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(segment.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  const json = new TextDecoder().decode(bytes);
  const payload = JSON.parse(json) as unknown;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("invalid token");
  }
  return payload as Record<string, unknown>;
}
