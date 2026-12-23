import { useCallback } from "react";

import {
  effectivePlatformTenantId,
  packAccessContext,
} from "@/lib/auth/access-context";
import {
  expireAccessToken,
  getSession,
  useSession,
} from "@/lib/auth/session";
import { devAuth, devIdentity } from "@/lib/env";

const DEV_TOKEN = "dev-token";

function pack(accessToken: string): string {
  return packAccessContext(accessToken, effectivePlatformTenantId(accessToken));
}

/**
 * Bearer token for API calls, packed with the selected platform tenant.
 *
 * The session store renews the access token before it expires and coalesces
 * concurrent renewals, so callers can ask for a token on every request.
 * Tenant packing reads the current selection each time.
 */
export async function getAccessToken(): Promise<string | null> {
  if (typeof window === "undefined") return null;
  if (devAuth()) return pack(DEV_TOKEN);
  const session = await getSession();
  return session?.accessToken ? pack(session.accessToken) : null;
}

export function devTenantHeaders(tenantId?: string): Record<string, string> {
  if (!devAuth()) return {};
  const identity = devIdentity();
  return {
    "x-dev-tenant-id": tenantId || identity.tenantId,
    "x-dev-user-id": identity.userId,
    "x-dev-role": identity.role,
  };
}

export function useAgentOsToken() {
  const { status } = useSession();
  const bypass = devAuth();

  const getAccessTokenCb = useCallback(async () => {
    const token = await getAccessToken();
    if (!token) throw new Error("Sign in required");
    return token;
  }, []);

  return {
    getAccessToken: getAccessTokenCb,
    isLoaded: bypass ? true : status !== "loading",
    isSignedIn: bypass ? true : status === "authenticated",
  };
}

/** Force the next call to renew the access token (after a 401). */
export function invalidateAccessTokenCache(): void {
  expireAccessToken();
}

/** @deprecated Use invalidateAccessTokenCache */
export function resetAccessTokenCacheForTests(): void {
  invalidateAccessTokenCache();
}
