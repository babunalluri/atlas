/**
 * The embedded workspace talks to the page that frames it with postMessage.
 *
 * Atlas → host: `{ type: "atlas:ready", org }` once loaded, and
 *               `{ type: "atlas:token-request", org }` when it needs a fresh token.
 * host → Atlas: `{ type: "atlas:token", token, kind? }` (kind "token" or "id_token").
 * Atlas → host: `{ type: "atlas:signed-in", org }` or `{ type: "atlas:error", reason }`.
 *
 * Only messages from the framing window, from an origin the organization allows, count.
 */
export type HostToken = { token: string; kind: "token" | "id_token" };

const MAX_TOKEN = 8000;

/** The token in a host message, or null when the message isn't one we accept. */
export function tokenFromMessage(
  event: { origin: string; source: unknown; data: unknown },
  allowedOrigins: string[],
  parent: unknown,
): (HostToken & { origin: string }) | null {
  if (event.source !== parent || !allowedOrigins.includes(event.origin)) return null;
  const data = event.data as { type?: unknown; token?: unknown; kind?: unknown } | null;
  if (!data || typeof data !== "object" || data.type !== "atlas:token") return null;
  if (typeof data.token !== "string" || !data.token || data.token.length > MAX_TOKEN) return null;
  const kind = data.kind === "id_token" ? "id_token" : "token";
  return { token: data.token, kind, origin: event.origin };
}

/** Post to the host. A message for an origin the frame isn't in is dropped by the browser. */
export function tellHost(
  parent: Window,
  origins: string[],
  message: Record<string, unknown>,
): void {
  for (const origin of origins) {
    try {
      parent.postMessage(message, origin);
    } catch {
      // An origin the browser can't target: skip it.
    }
  }
}
