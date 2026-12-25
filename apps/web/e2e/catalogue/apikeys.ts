import { defineModule } from "./types";

export default defineModule({
  key: "apikeys",
  title: "API keys, public API and MCP",
  done: false,
  cases: [
    { id: "APIKEYS-001", title: "Create a personal and a service-account key; the key is shown once" },
    { id: "APIKEYS-002", title: "Extend, revoke and delete keys; a revoked key stops working at once" },
    { id: "APIKEYS-003", title: "A key's role is capped by its person's current role; read-only keys allow GET only" },
    { id: "APIKEYS-004", title: "Keys can't manage keys or service accounts" },
    { id: "APIKEYS-005", title: "Public API page shows the endpoints; a key runs a team / flow through the API" },
    { id: "APIKEYS-006", title: "MCP server: turn on; a client lists, runs and cancels its own runs with the right scopes" },
  ],
});
