import { useEffect, useState } from "react";

import { WorkflowChooser } from "@/components/chat/WorkflowChooser";
import { getPublicTenantBranding } from "@/lib/api/admin";
import type { TenantBranding } from "@/lib/api/types";
import {
  embedSignIn,
  fetchEmbedConfig,
  startEmbeddedSession,
  type ApiSession,
  type EmbedConfig,
} from "@/lib/auth/session";
import { tellHost, tokenFromMessage, type HostToken } from "@/lib/embed-host";

const RENEW_WAIT_MS = 20_000;

type Phase =
  | { kind: "loading" }
  | { kind: "unavailable"; message: string }
  | { kind: "waiting" }
  | { kind: "signed-in"; tenant: TenantBranding };

/**
 * An organization's workspace inside another site's page. It signs in only with a token
 * the framing page hands over from an origin the organization allows; this browser's own
 * Atlas sign-in is never used here.
 */
export function EmbeddedWorkspace({ org }: { org: string }) {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    let config: EmbedConfig | null = null;
    let hostOrigin: string | null = null;
    const parent = window.parent;
    const waiters: Array<(token: HostToken | null) => void> = [];

    function nextToken(): Promise<HostToken | null> {
      return new Promise((resolve) => {
        const timer = window.setTimeout(() => resolve(null), RENEW_WAIT_MS);
        waiters.push((token) => {
          window.clearTimeout(timer);
          resolve(token);
        });
      });
    }

    async function renew(): Promise<ApiSession | null> {
      if (!config || !hostOrigin) return null;
      const pending = nextToken();
      tellHost(parent, [hostOrigin], { type: "atlas:token-request", org });
      const token = await pending;
      return token ? embedSignIn(org, token.token, token.kind) : null;
    }

    async function signIn(token: HostToken & { origin: string }) {
      try {
        const payload = await embedSignIn(org, token.token, token.kind);
        hostOrigin = token.origin;
        startEmbeddedSession(payload, renew);
        const tenant = await getPublicTenantBranding(org);
        if (cancelled) return;
        setPhase({ kind: "signed-in", tenant });
        tellHost(parent, [token.origin], { type: "atlas:signed-in", org });
      } catch {
        if (cancelled) return;
        setPhase({ kind: "unavailable", message: "This account can't open the workspace." });
        tellHost(parent, [token.origin], { type: "atlas:error", reason: "sign_in_failed" });
      }
    }

    function onMessage(event: MessageEvent) {
      if (!config) return;
      const token = tokenFromMessage(event, config.allowed_origins, parent);
      if (!token) return;
      if (token.kind === "token" && !config.token_signin) return;
      if (token.kind === "id_token" && !config.id_token_signin) return;
      const waiting = waiters.splice(0);
      if (waiting.length && hostOrigin === token.origin) {
        for (const resolve of waiting) resolve(token);
        return;
      }
      if (!hostOrigin) void signIn(token);
    }

    void (async () => {
      if (parent === window) {
        setPhase({ kind: "unavailable", message: "Open this workspace from your own app." });
        return;
      }
      config = await fetchEmbedConfig(org);
      if (cancelled) return;
      if (!config) {
        setPhase({ kind: "unavailable", message: "This workspace can't be embedded." });
        return;
      }
      window.addEventListener("message", onMessage);
      setPhase({ kind: "waiting" });
      tellHost(parent, config.allowed_origins, { type: "atlas:ready", org });
    })();

    return () => {
      cancelled = true;
      window.removeEventListener("message", onMessage);
      for (const resolve of waiters.splice(0)) resolve(null);
    };
  }, [org]);

  if (phase.kind === "signed-in") return <WorkflowChooser tenant={phase.tenant} />;
  return (
    <main className="grid min-h-screen place-items-center p-6 text-center">
      <p className="max-w-sm text-sm text-slate-muted" role="status">
        {phase.kind === "unavailable"
          ? phase.message
          : phase.kind === "waiting"
            ? "Signing you in…"
            : "Loading…"}
      </p>
    </main>
  );
}
