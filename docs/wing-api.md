# Wing API

A wing is a business role (for example *Collections Officer*). It groups the
teams, workflows and tools that role uses. The Wing API lets a program run
those teams and workflows and call those tools over HTTP.

The wing decides what is reachable. A published team is not callable through
a wing unless it is a member of that wing. The same holds for workflows and
tools. Removing a member cuts off every client at once.

## Authentication

Send `Authorization: Bearer <token>` with one of the following tokens.

- **User token** (Atlas sign-in). The user must be assigned to the wing, and
  the wing must be active. Admins can reach every wing.
- **Service account token** (`/admin/service-accounts`). It reaches every active
  wing in its tenant. It needs these scopes:

| Scope         | Allows                                     |
|---------------|--------------------------------------------|
| `wings:read`  | list wings, describe tools                 |
| `wings:run`   | run a wing's teams and workflows           |
| `wings:tools` | call a wing's tools                        |

If a wing doesn't exist, or the caller may not use it, the API returns `404`.
It does not reveal whether such a wing exists.

## Endpoints

Every `{wing}`, `{team}`, `{workflow}` and `{tool}` accepts an id or a slug.

| Method | Path                                         | Purpose                               |
|--------|----------------------------------------------|---------------------------------------|
| GET    | `/v1/wings`                                  | Wings you can use, with their members |
| GET    | `/v1/wings/{wing}`                           | One wing                              |
| POST   | `/v1/wings/{wing}/teams/{team}/runs`         | Run a team                            |
| POST   | `/v1/wings/{wing}/workflows/{workflow}/runs` | Run a workflow                        |
| GET    | `/v1/wings/{wing}/tools/{tool}`              | A tool's functions and JSON schemas   |
| POST   | `/v1/wings/{wing}/tools/{tool}/call`         | Call one tool function                |

### Run a team or workflow

```http
POST /v1/wings/collections-officer/teams/collections-team/runs
Content-Type: application/json

{"message": "Summarise overdue accounts for today", "session_id": null, "stream": false}
```

```json
{
  "session_id": "wing-3f2c…",
  "run_id": "…",
  "status": "completed",
  "content": "…",
  "error": null,
  "approval_ids": []
}
```

- To continue a conversation, pass the `session_id` back. A session stays tied
  to the team or workflow it started with. Reusing it for a different team or
  workflow returns `409`.
- `status` is one of `completed`, `paused`, `cancelled` or `error`. When it is
  `paused`, a tool is waiting for human approval. `approval_ids` lists the
  pending approvals, which appear in the Approvals queue.
- With `"stream": true` the response is server-sent events. The first event is
  `{"event": "Session", "session_id": …}`. Events from the run follow, such as
  `RunContent` and `RunCompleted`.
- Runs use the published version and count against credits. Each run is traced
  with the `wing_id` and `wing_slug` in its metadata.

### Call a tool

```http
POST /v1/wings/collections-officer/tools/calculator/call
Content-Type: application/json

{"function": "add", "arguments": {"a": 2, "b": 3}}
```

```json
{"ok": true, "result": "{\"operation\": \"addition\", \"result\": 5}"}
```

- `GET /v1/wings/{wing}/tools/{tool}` lists each function with its JSON-schema
  `parameters`.
- A function that needs human approval is refused with `403`. Run it through a
  team so the approval flow applies.
- Limits: 64 KB of arguments, 60 s per call, 200,000 characters of result.
- Every call is written to the audit log as `wing.api.tool_call`, whether it
  succeeds or fails.

## Wing dashboards

Custom HTML dashboards on a wing use the same rules from inside the browser.
They run in a sandboxed iframe with no tokens. They reach teams, agents and
tools only through the host page, and only the targets the dashboard's
allowlist names. Teams, workflows and tools on that allowlist must be members
of the wing; agents can be any agent in the workspace. Every
saved change to a dashboard creates a new version. Any version can be opened
or restored. A restore also creates a new version, so history is never lost.

Admins write dashboards under **Admin → Wings → (wing) → Dashboards**, with a
live preview beside the HTML. People open them from **Your wings** in their
workspace (`/t/{tenant}/wings/{wing}`).

### The `window.atlas` SDK

Atlas adds this object to every dashboard before the dashboard's own scripts
run. Each call returns a promise. A target is named by its slug or its id, and
must be on the dashboard's allowlist; anything else is refused before any
request leaves the browser, and the server checks again.

| Call | Result |
| --- | --- |
| `atlas.context()` | `{ wing, dashboard, targets, preview }`: where the dashboard runs and what it may use |
| `atlas.runTeam(ref, message, { sessionId })` | `{ session_id, run_id, status, content, error, approval_ids }` |
| `atlas.runWorkflow(ref, message, { sessionId })` | Same as `runTeam` |
| `atlas.runAgent(ref, message, { sessionId })` | Same shape; runs a published agent once |
| `atlas.callTool(ref, functionName, args)` | What the tool function returned |
| `atlas.describeTool(ref)` | The tool's functions and their parameters |

Pass the `session_id` from one run as `sessionId` in the next to continue the
same conversation. At most 4 calls may be in flight at once, and a message may
be at most 32,000 characters.

A dashboard has no access to the Atlas page, its cookies, its storage or the
user's token. Atlas serves React for dashboards at `/vendor/react.js`: the same
React the app uses (19), as one script that sets the `React` and `ReactDOM`
globals. Use it rather than a CDN: nothing leaves for a third party, and the
version can't change underneath you. (`ReactDOM.render` is gone in React 19;
use `ReactDOM.createRoot`.) Scripts from an `https:` CDN still load.

```html
<script src="/vendor/react.js"></script>
<div id="root"></div>
<script>
  const h = React.createElement;
  function App() {
    const [reply, setReply] = React.useState("");
    const ask = async () => setReply((await atlas.runTeam("sales", "Summarise today's pipeline")).content);
    return h("div", null, h("button", { onClick: ask }, "Summarise"), h("pre", null, reply));
  }
  ReactDOM.createRoot(document.getElementById("root")).render(h(App));
</script>
```

In the editor preview, tool calls work only after the dashboard has been saved
once, because the server checks tool calls against the saved allowlist.
