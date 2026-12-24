/**
 * API Builder: a ready-to-run curl command for an endpoint of the Wing API.
 *
 * The key never goes into the command: it reads $ATLAS_API_KEY, so the command can be
 * shared or pasted into a ticket without leaking anything. Atlas never has the key
 * after it was shown once.
 */

export type BuilderParam = {
  name: string;
  label: string;
  in: "path" | "body";
  required: boolean;
  kind: "wing" | "team" | "workflow" | "tool" | "text" | "json" | "boolean";
  hint?: string;
};

export type BuilderEndpoint = {
  id: string;
  label: string;
  method: "GET" | "POST";
  path: string;
  description: string;
  params: BuilderParam[];
};

const WING: BuilderParam = { name: "wing", label: "Wing", in: "path", required: true, kind: "wing" };

export const BUILDER_ENDPOINTS: BuilderEndpoint[] = [
  {
    id: "list-wings",
    label: "List wings",
    method: "GET",
    path: "/v1/wings",
    description: "The wings this key can use, with their teams, flows and tools.",
    params: [],
  },
  {
    id: "get-wing",
    label: "Get a wing",
    method: "GET",
    path: "/v1/wings/{wing}",
    description: "One wing and what it offers.",
    params: [WING],
  },
  {
    id: "run-team",
    label: "Run a team",
    method: "POST",
    path: "/v1/wings/{wing}/teams/{team}/runs",
    description: "Send a message to one of the wing's teams.",
    params: [
      WING,
      { name: "team", label: "Team", in: "path", required: true, kind: "team" },
      { name: "message", label: "Message", in: "body", required: true, kind: "text" },
      {
        name: "session_id",
        label: "Session ID",
        in: "body",
        required: false,
        kind: "text",
        hint: "Continue a conversation. Leave empty to start a new one.",
      },
      { name: "stream", label: "Stream", in: "body", required: false, kind: "boolean", hint: "Server-sent events." },
    ],
  },
  {
    id: "run-flow",
    label: "Run a flow",
    method: "POST",
    path: "/v1/wings/{wing}/workflows/{workflow}/runs",
    description: "Start one of the wing's flows.",
    params: [
      WING,
      { name: "workflow", label: "Flow", in: "path", required: true, kind: "workflow" },
      { name: "message", label: "Message", in: "body", required: true, kind: "text" },
      {
        name: "session_id",
        label: "Session ID",
        in: "body",
        required: false,
        kind: "text",
        hint: "Continue a conversation. Leave empty to start a new one.",
      },
      { name: "stream", label: "Stream", in: "body", required: false, kind: "boolean", hint: "Server-sent events." },
    ],
  },
  {
    id: "describe-tool",
    label: "Describe a tool",
    method: "GET",
    path: "/v1/wings/{wing}/tools/{tool}",
    description: "The functions a wing's tool offers and their arguments.",
    params: [WING, { name: "tool", label: "Tool", in: "path", required: true, kind: "tool" }],
  },
  {
    id: "call-tool",
    label: "Call a tool",
    method: "POST",
    path: "/v1/wings/{wing}/tools/{tool}/call",
    description: "Call a tool's function directly, with no agent in between.",
    params: [
      WING,
      { name: "tool", label: "Tool", in: "path", required: true, kind: "tool" },
      { name: "function", label: "Function", in: "body", required: true, kind: "text" },
      {
        name: "arguments",
        label: "Arguments",
        in: "body",
        required: false,
        kind: "json",
        hint: 'A JSON object, e.g. {"a": 1}.',
      },
    ],
  },
];

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export type BuildResult = { command: string; missing: string[]; error: string | null };

/** The curl command for ``endpoint`` with ``values``, or what is still missing. */
export function buildCurl(
  base: string,
  endpoint: BuilderEndpoint,
  values: Record<string, string>,
  keyNote?: string,
): BuildResult {
  const missing = endpoint.params
    .filter((param) => param.required && !(values[param.name] ?? "").trim())
    .map((param) => param.label);
  let path = endpoint.path;
  for (const param of endpoint.params.filter((item) => item.in === "path")) {
    const value = (values[param.name] ?? "").trim();
    path = path.replace(`{${param.name}}`, value ? encodeURIComponent(value) : `{${param.name}}`);
  }
  const body: Record<string, unknown> = {};
  let error: string | null = null;
  for (const param of endpoint.params.filter((item) => item.in === "body")) {
    const raw = (values[param.name] ?? "").trim();
    if (!raw) continue;
    if (param.kind === "boolean") {
      if (raw === "true") body[param.name] = true;
    } else if (param.kind === "json") {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          error = `${param.label} must be a JSON object`;
        } else {
          body[param.name] = parsed;
        }
      } catch {
        error = `${param.label} is not valid JSON`;
      }
    } else {
      body[param.name] = raw;
    }
  }
  const url = `${base.replace(/\/+$/, "")}${path}`;
  const lines: string[] = [];
  if (keyNote) lines.push(`# ATLAS_API_KEY: ${keyNote}`);
  const stream = body.stream === true;
  lines.push(`curl ${stream ? "-N " : ""}-X ${endpoint.method} ${shellQuote(url)} \\`);
  lines.push(`  -H "Authorization: Bearer $ATLAS_API_KEY"${endpoint.method === "POST" ? " \\" : ""}`);
  if (endpoint.method === "POST") {
    lines.push(`  -H 'Content-Type: application/json' \\`);
    lines.push(`  -d ${shellQuote(JSON.stringify(body))}`);
  }
  return { command: lines.join("\n"), missing, error };
}
