import { keycloakIssuer } from "@/lib/env";

export function keycloakResetCredentialsUrl(): string {
  return `${keycloakIssuer()}/login-actions/reset-credentials`;
}
