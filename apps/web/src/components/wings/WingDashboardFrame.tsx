import { useEffect, useMemo, useRef } from "react";

import { apiFetch } from "@/lib/agentos/client";
import {
  callDashboardTool,
  runAgentOnce,
  runWingTarget,
  type DashboardTarget,
} from "@/lib/api/wings";
import { useAgentOsToken } from "@/lib/auth/token";
import {
  BRIDGE_TAG,
  BridgeError,
  MAX_IN_FLIGHT,
  errorText,
  handleBridgeRequest,
  isBridgeRequest,
  withBridge,
  type BridgeContext,
  type BridgeDeps,
  type BridgeResponse,
} from "@/lib/wings/bridge";
import { cn } from "@/lib/utils";

export interface FrameWing {
  id: string;
  slug: string;
  name: string;
}

export interface FrameDashboard {
  /** Null for an unsaved dashboard in the editor preview. */
  id: string | null;
  name: string;
  version: number | null;
}

/**
 * Shows a wing dashboard in a sandboxed frame and answers its `atlas.*` calls.
 *
 * The frame never sees the access token: requests arrive as messages, are
 * checked against `targets` (the dashboard's allowlist), and are made here.
 */
export function WingDashboardFrame({
  html,
  wing,
  dashboard,
  targets,
  preview = false,
  className,
}: {
  html: string;
  wing: FrameWing;
  dashboard: FrameDashboard;
  targets: DashboardTarget[];
  preview?: boolean;
  className?: string;
}) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const { getAccessToken } = useAgentOsToken();
  const srcDoc = useMemo(() => withBridge(html, window.location.origin), [html]);

  const deps = useMemo<BridgeDeps>(() => {
    const context: BridgeContext = {
      wing,
      dashboard,
      targets: targets.map((t) => ({ type: t.type, slug: t.slug, name: t.name })),
      preview,
    };
    return {
      context,
      targets,
      run: async (kind, target, message, sessionId) => {
        const token = await getAccessToken();
        if (kind === "agent") {
          return runAgentOnce(token, target.id, message, sessionId, {
            wingId: wing.id,
            dashboardId: dashboard.id,
          });
        }
        return runWingTarget(token, wing.id, kind, target.slug, message, sessionId);
      },
      callTool: async (target, fn, args) => {
        if (!dashboard.id) {
          throw new BridgeError("Save the dashboard before it calls tools");
        }
        return callDashboardTool(await getAccessToken(), wing.id, dashboard.id, target.id, fn, args);
      },
      describeTool: async (target) =>
        apiFetch<unknown>(
          `/v1/wings/${encodeURIComponent(wing.id)}/tools/${encodeURIComponent(target.id)}`,
          { accessToken: await getAccessToken() },
        ),
    };
    // wing/dashboard are small objects rebuilt by callers; key on their fields.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    wing.id,
    wing.slug,
    wing.name,
    dashboard.id,
    dashboard.name,
    dashboard.version,
    targets,
    preview,
    getAccessToken,
  ]);

  const depsRef = useRef(deps);
  useEffect(() => {
    depsRef.current = deps;
  }, [deps]);

  useEffect(() => {
    let inFlight = 0;
    function reply(target: Window, response: BridgeResponse) {
      // The frame has an opaque origin, so "*" is the only target that
      // reaches it; the reply goes to that one window and holds only what
      // the frame asked for.
      target.postMessage(response, "*");
    }
    function onMessage(event: MessageEvent) {
      const frameWindow = frameRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;
      if (!isBridgeRequest(event.data)) return;
      const request = event.data;
      if (inFlight >= MAX_IN_FLIGHT) {
        reply(frameWindow, {
          __atlas: BRIDGE_TAG,
          id: request.id,
          ok: false,
          error: `At most ${MAX_IN_FLIGHT} requests may run at once`,
        });
        return;
      }
      inFlight += 1;
      void handleBridgeRequest(request, depsRef.current)
        .then(
          (result) => reply(frameWindow, { __atlas: BRIDGE_TAG, id: request.id, ok: true, result }),
          (reason: unknown) =>
            reply(frameWindow, {
              __atlas: BRIDGE_TAG,
              id: request.id,
              ok: false,
              error: errorText(reason),
            }),
        )
        .finally(() => {
          inFlight -= 1;
        });
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  return (
    <iframe
      ref={frameRef}
      title={dashboard.name}
      // Scripts only: no forms, dialogs, popups, top navigation or same-origin access.
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      srcDoc={srcDoc}
      className={cn("h-full w-full border-0 bg-white", className)}
    />
  );
}
