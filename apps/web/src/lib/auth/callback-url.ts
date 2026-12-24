import { appUrl } from "@/lib/env";

/**
 * A path inside this app. Browsers read "\\" as "/" and drop tabs and newlines, so
 * "/\\evil.com" or "/<tab>/evil.com" would leave for another site like "//evil.com".
 */
export function isInAppPath(value: string): boolean {
  return (
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !value.includes("\\") &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

/**
 * Only allow same-origin relative paths as post-login redirects.
 * Absolute same-origin URLs are reduced to path+query+hash.
 */
export function safeAuthCallbackUrl(
  raw: string | null | undefined,
  fallback = "/admin",
): string {
  if (!raw) return fallback;
  const value = raw.trim();
  if (value.startsWith("/")) {
    return isInAppPath(value) ? value : fallback;
  }
  try {
    const url = new URL(value);
    const appBase = appUrl();
    const allowedOrigins = new Set<string>();
    if (appBase) {
      try {
        allowedOrigins.add(new URL(appBase).origin);
      } catch {
        // ignore invalid app base
      }
    }
    if (typeof window !== "undefined") {
      allowedOrigins.add(window.location.origin);
    }
    if (allowedOrigins.has(url.origin)) {
      // "https://app//evil.com" keeps the path "//evil.com": check what is left.
      const path = `${url.pathname}${url.search}${url.hash}`;
      return isInAppPath(path) ? path : fallback;
    }
  } catch {
    // fall through
  }
  return fallback;
}
