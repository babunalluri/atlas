/**
 * The bridge between a wing dashboard and Atlas.
 *
 * A dashboard is admin-written HTML that runs in an iframe with
 * `sandbox="allow-scripts"` and no `allow-same-origin`, so it gets an opaque
 * origin: no access to this page, its cookies, storage or the access token.
 * It reaches Atlas only by posting requests to the host page. The host checks
 * each request against the dashboard's allowlist and makes the call with the
 * signed-in user's token; the server checks again.
 */
import type { DashboardTarget, DashboardTargetType } from "@/lib/api/wings";
import { DASHBOARD_REACT_PATH } from "@/lib/wings/dashboard-react";

export const BRIDGE_TAG = 1;
export const MAX_MESSAGE_CHARS = 32_000;
export const MAX_IN_FLIGHT = 4;

export type BridgeMethod =
  | "context"
  | "runTeam"
  | "runWorkflow"
  | "runAgent"
  | "callTool"
  | "describeTool";

export interface BridgeRequest {
  __atlas: typeof BRIDGE_TAG;
  id: string;
  method: BridgeMethod;
  params?: Record<string, unknown>;
}

export interface BridgeResponse {
  __atlas: typeof BRIDGE_TAG;
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

/** What the dashboard learns about where it runs. */
export interface BridgeContext {
  wing: { id: string; slug: string; name: string };
  dashboard: { id: string | null; name: string; version: number | null };
  targets: Array<{ type: DashboardTargetType; slug: string; name: string }>;
  preview: boolean;
}

export interface BridgeDeps {
  context: BridgeContext;
  targets: DashboardTarget[];
  run: (
    kind: "team" | "workflow" | "agent",
    target: DashboardTarget,
    message: string,
    sessionId: string | undefined,
  ) => Promise<unknown>;
  callTool: (target: DashboardTarget, fn: string, args: Record<string, unknown>) => Promise<unknown>;
  describeTool: (target: DashboardTarget) => Promise<unknown>;
}

const METHODS = new Set<BridgeMethod>([
  "context",
  "runTeam",
  "runWorkflow",
  "runAgent",
  "callTool",
  "describeTool",
]);

/** The SDK the dashboard sees as `window.atlas`. */
export const BRIDGE_SDK = `(function () {
  var pending = {};
  var seq = 0;
  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || data.__atlas !== 1 || !data.id || !pending[data.id]) return;
    var entry = pending[data.id];
    delete pending[data.id];
    if (data.ok) entry.resolve(data.result);
    else entry.reject(new Error(data.error || "Request failed"));
  });
  function call(method, params) {
    return new Promise(function (resolve, reject) {
      var id = "r" + ++seq + "-" + Date.now();
      pending[id] = { resolve: resolve, reject: reject };
      window.parent.postMessage({ __atlas: 1, id: id, method: method, params: params || {} }, "*");
    });
  }
  function run(method) {
    return function (ref, message, options) {
      return call(method, { ref: ref, message: message, sessionId: options && options.sessionId });
    };
  }
  window.atlas = Object.freeze({
    context: function () { return call("context"); },
    runTeam: run("runTeam"),
    runWorkflow: run("runWorkflow"),
    runAgent: run("runAgent"),
    callTool: function (ref, fn, args) {
      return call("callTool", { ref: ref, function: fn, arguments: args || {} });
    },
    describeTool: function (ref) { return call("describeTool", { ref: ref }); }
  });
})();`;

/**
 * What a dashboard may load. Its scripts, styles, fonts and pictures may come from a
 * CDN, and Atlas's own React (DASHBOARD_REACT_PATH) from this app; it may not fetch,
 * open sockets, post forms or nest frames, so data the bridge hands it doesn't leave
 * by those routes. Calls to Atlas go through the bridge. (`'unsafe-eval'` lets a
 * dashboard compile JSX in the browser.) The dashboard's origin is opaque, so this
 * app's React is named by its full address, and that one file only.
 */
export function dashboardCsp(appOrigin: string): string {
  const react = /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(appOrigin) ? ` ${appOrigin}${DASHBOARD_REACT_PATH}` : "";
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' https:${react}`,
    "style-src 'unsafe-inline' https:",
    "img-src data: blob: https:",
    "font-src data: https:",
    "media-src data: blob: https:",
    "connect-src 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "base-uri 'none'",
  ].join("; ");
}

const LEADING_DOCTYPE = /^\s*<!doctype[^>]*>/i;

/**
 * The dashboard HTML behind its policy and the SDK. Both come before anything the
 * dashboard wrote, so none of its own markup runs first: a script placed ahead of its
 * `<head>` would otherwise run before the policy exists. The browser files them into
 * the head and merges the dashboard's own `<html>` and `<head>` tags. A fresh doctype
 * goes first so the page does not drop into quirks mode.
 */
export function withBridge(html: string, appOrigin: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${dashboardCsp(appOrigin)}">`;
  return `<!doctype html>${meta}<script>${BRIDGE_SDK}</script>${html.replace(LEADING_DOCTYPE, "")}`;
}

export function isBridgeRequest(data: unknown): data is BridgeRequest {
  if (!data || typeof data !== "object") return false;
  const value = data as Record<string, unknown>;
  return (
    value.__atlas === BRIDGE_TAG &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    value.id.length <= 100 &&
    typeof value.method === "string" &&
    METHODS.has(value.method as BridgeMethod)
  );
}

export class BridgeError extends Error {}

/** The allowed target a request names by slug or id, of the given type. */
export function findTarget(
  targets: DashboardTarget[],
  type: DashboardTargetType,
  ref: unknown,
): DashboardTarget {
  if (typeof ref !== "string" || !ref.trim()) {
    throw new BridgeError(`Name the ${type} to use, by slug or id`);
  }
  const target = targets.find((t) => t.type === type && (t.slug === ref || t.id === ref));
  if (!target) {
    throw new BridgeError(`This dashboard may not use the ${type} "${ref}"`);
  }
  return target;
}

function requireMessage(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new BridgeError("A message is required");
  }
  if (value.length > MAX_MESSAGE_CHARS) {
    throw new BridgeError(`The message is longer than ${MAX_MESSAGE_CHARS} characters`);
  }
  return value;
}

function optionalSession(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > 200) {
    throw new BridgeError("sessionId must be a string");
  }
  return value;
}

/** Check one request and carry it out. Throws BridgeError for a bad request. */
export async function handleBridgeRequest(
  request: BridgeRequest,
  deps: BridgeDeps,
): Promise<unknown> {
  const params = request.params ?? {};
  switch (request.method) {
    case "context":
      return deps.context;
    case "runTeam":
    case "runWorkflow":
    case "runAgent": {
      const kind =
        request.method === "runTeam" ? "team" : request.method === "runWorkflow" ? "workflow" : "agent";
      const target = findTarget(deps.targets, kind, params.ref);
      return deps.run(kind, target, requireMessage(params.message), optionalSession(params.sessionId));
    }
    case "callTool": {
      const target = findTarget(deps.targets, "tool", params.ref);
      const fn = params.function;
      if (typeof fn !== "string" || !fn.trim() || fn.length > 200) {
        throw new BridgeError("Name the tool function to call");
      }
      const args = params.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args)) {
        throw new BridgeError("Tool arguments must be an object");
      }
      return deps.callTool(target, fn, args as Record<string, unknown>);
    }
    case "describeTool":
      return deps.describeTool(findTarget(deps.targets, "tool", params.ref));
  }
}

export function errorText(reason: unknown): string {
  if (reason instanceof Error) {
    const detail = (reason as Error & { detail?: string }).detail;
    return detail || reason.message;
  }
  return "Request failed";
}

/** The starter page offered when a new dashboard is created. */
export const STARTER_DASHBOARD = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <script src="${DASHBOARD_REACT_PATH}"></script>
    <style>
      body { font: 14px/1.5 system-ui, sans-serif; margin: 0; padding: 24px; color: #0f172a; }
      textarea { width: 100%; min-height: 80px; font: inherit; padding: 8px; box-sizing: border-box; }
      button { margin-top: 8px; padding: 6px 14px; font: inherit; cursor: pointer; }
      pre { white-space: pre-wrap; background: #f1f5f9; padding: 12px; border-radius: 8px; }
    </style>
  </head>
  <body>
    <div id="root"></div>
    <script>
      const h = React.createElement;

      function App() {
        const [ctx, setCtx] = React.useState(null);
        const [message, setMessage] = React.useState("");
        const [reply, setReply] = React.useState("");
        const [busy, setBusy] = React.useState(false);

        React.useEffect(() => { atlas.context().then(setCtx); }, []);

        const team = ctx && ctx.targets.find((t) => t.type === "team");

        async function ask() {
          setBusy(true);
          try {
            const run = await atlas.runTeam(team.slug, message);
            setReply(run.content || run.error || run.status);
          } catch (error) {
            setReply("Error: " + error.message);
          } finally {
            setBusy(false);
          }
        }

        if (!ctx) return h("p", null, "Loading…");
        return h("div", null,
          h("h2", null, ctx.wing.name),
          team
            ? h("div", null,
                h("textarea", { value: message, onChange: (e) => setMessage(e.target.value),
                                placeholder: "Ask " + team.name }),
                h("button", { onClick: ask, disabled: busy || !message.trim() },
                  busy ? "Working…" : "Ask"),
                reply ? h("pre", null, reply) : null)
            : h("p", null, "Allow a team for this dashboard to ask it questions here."));
      }

      ReactDOM.createRoot(document.getElementById("root")).render(h(App));
    </script>
  </body>
</html>
`;
