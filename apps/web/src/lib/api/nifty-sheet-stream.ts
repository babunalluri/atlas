import { agentOsUrl, formatApiError } from "@/lib/agentos/client";
import { parseSseChunk } from "@/lib/agentos/sse";
import type { NiftySheetStreamPayload } from "@/lib/nifty-sheet-eval";
import { unpackAccessContext } from "@/lib/auth/access-context";
import { devTenantHeaders } from "@/lib/auth/token";

function streamHeaders(accessToken: string): Record<string, string> {
  const access = unpackAccessContext(accessToken);
  return {
    Accept: "text/event-stream",
    Authorization: `Bearer ${access.token}`,
    ...(access.platformTenantId
      ? { "X-Platform-Tenant-ID": access.platformTenantId }
      : {}),
    ...devTenantHeaders(),
  };
}

/** NIFTY entry sheet — SSE only (no REST snapshot). */
export async function streamNiftySheet(options: {
  accessToken: string;
  signal?: AbortSignal;
  onFrame: (frame: NiftySheetStreamPayload) => void;
}): Promise<void> {
  const { accessToken, signal, onFrame } = options;
  let response: Response;
  try {
    response = await fetch(agentOsUrl("/admin/nifty-sheet/stream"), {
      method: "GET",
      headers: streamHeaders(accessToken),
      signal,
    });
  } catch (reason) {
    if (signal?.aborted) return;
    throw new Error(formatApiError(reason, "NIFTY sheet stream failed"));
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      formatApiError(
        new Error(`NIFTY sheet stream failed (${response.status}): ${text}`),
        "NIFTY sheet stream failed",
      ),
    );
  }

  if (!response.body) {
    throw new Error("NIFTY sheet stream missing body");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remainder = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const parsed = parseSseChunk(decoder.decode(value, { stream: true }), remainder);
      remainder = parsed.remainder;
      for (const frame of parsed.frames) {
        if (!frame.data?.trim()) continue;
        try {
          const payload = JSON.parse(frame.data) as NiftySheetStreamPayload;
          if (payload.error) throw new Error(payload.error);
          onFrame(payload);
        } catch {
          // Ignore malformed keepalive / partial frames.
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
