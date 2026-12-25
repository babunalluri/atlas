# Multi-Tenant Agent SaaS

A branded platform for configuring and operating tenant-isolated Agno agents. The runtime uses AgentOS over FastAPI, Postgres/pgvector for durable state, Atlas's own sign-in (email + password, Google, Microsoft) for staff identity, and a Vite + React single-page app for the admin and customer experiences.

## Architecture

- One AgentOS service uses tenant-aware factories to build a fresh Agno `Agent` / `Team` from verified claims on each run.
- Every customer-owned application row has a non-null `tenant_id`. Repository filters and PostgreSQL row-level security provide independent isolation layers.
- Draft configurations are available only to tenant/platform admins. Publishing creates an immutable version; conversations pin that version.
- Credentials support platform defaults and tenant BYOK. Encrypted values never reach the browser or agent prompt.
- Mutating tools pause for approval and can be resolved only by tenant/platform admins.
- Atlas schedules run a team or flow's current published version through the same tenant-aware factories as interactive runs, for the workspace, chosen people or everyone who holds the task.

See [docs/architecture.md](docs/architecture.md), [docs/auth.md](docs/auth.md), [docs/aws-deployment.md](docs/aws-deployment.md), [docs/oci-deployment.md](docs/oci-deployment.md), and [docs/oci-free-tier-pilot.md](docs/oci-free-tier-pilot.md) (non-prod $0 OCI pilot).

## Repository layout

```text
apps/backend   Python AgentOS API, factories, RLS, admin routes
apps/web       Vite + React SPA: admin + branded customer chat
packages/contracts  Shared / generated OpenAPI types
docker-compose.yml  Postgres (pgvector) + backend + web
```

## Local setup

1. Copy the environment template:
   ```sh
   cp .env.example .env
   ```
2. Default local auth is Atlas's own sign-in (`AUTH_DISABLED=false`, `VITE_DEV_AUTH=false`): the API holds the accounts and serves `/auth/*`, so there is no separate identity server. Put secrets in `.env` (the web app holds none). For a no-sign-in bypass only, set both auth flags to `true` (never in shared environments).
3. Start the stack:
   ```sh
   docker compose up --build
   ```
4. Open:
   - App: http://localhost:3000
   - Admin agents: http://localhost:3000/admin/agents
   - Admin schedules: http://localhost:3000/admin/schedules
   - Demo chat: http://localhost:3000/t/acme/chat/support
   - API docs: http://localhost:7777/docs

Seed tenants: `acme` and `globex`. Demo accounts (created by `seed-dev` on startup): `admin@atlas.local` / `atlas-admin` (platform admin), `ops@acme.atlas.local` / `atlas-acme` (Acme admin).

## Useful commands

```sh
# Backend unit/integration tests
cd apps/backend && python -m pip install -e ".[dev]" && pytest -q

# Frontend tests + typecheck
npm run test:web
npm run typecheck:web

# Refresh OpenAPI artifact used by packages/contracts
npm run generate:contracts

# End-to-end suite (Playwright + Chrome, every outside service a stand-in);
# needs a local Postgres. See apps/web/e2e/README.md.
cd apps/web && npm run test:e2e
```

## Custom Python tools

Platform developers can add reviewed Python API integrations under
`apps/backend/src/app/tools/custom/`. Definitions select only an explicit
registry key; arbitrary source, import paths, packages, and commands are never
accepted from tenants. See [docs/custom-python-tools.md](docs/custom-python-tools.md)
for the implementation template and security requirements.

## Staff authentication

See [docs/auth.md](docs/auth.md). Atlas is its own identity provider: accounts
(Argon2id password hashes), sessions and RS256 signing keys live in Postgres.
The web app signs in through the API (`/auth/*`): a short-lived access token
in memory and a rotating refresh token in an httpOnly cookie. Google and
Microsoft sign-in work once their client id and secret are set. Every request
checks that its session is still live, so sign-out and disabling a user apply
at once. Manage accounts in **Users** or with `python -m app.auth.cli`.

Atlas access tokens carry:

```json
{
  "org_id": "org_demo_acme",
  "org_role": "org:admin",
  "scopes": ["agents:read", "agents:run", "sessions:read"],
  "platform_admin": true
}
```

Do not accept tenant, role, scopes, or user identity from request bodies.
Internal operators are platform admins (`create-user --platform-admin`); the
flag is read from the account on every request. That user will see **Platform → Super
admin**, where they can provision or suspend tenants and open a tenant
workspace. Workspace selection is sent as a dedicated header; the backend
accepts it only after checking the account is a platform admin, then continues to
use the selected tenant's normal RLS context.

## Scheduler

Agno 2.7.4's native schedule records and routes are global and its HTTP executor forwards only an internal bearer token, so `AgentOS(scheduler=True)` is intentionally not enabled in this shared-runtime deployment. Atlas owns `schedules` and `schedule_runs`, both protected by tenant RLS and composite foreign keys.

**What a schedule is.** A team or flow (optionally inside a wing), task instructions, a timing, and an audience:

- *Timing*: every X minutes (5 or more) or hours, daily, weekly on chosen days, monthly on a day (short months use their last day), or one time. Times are wall-clock times in the schedule's time zone, so "daily at 09:00" stays at 09:00 across daylight saving. Admins can also use a 5-field cron, and schedules from before these options keep their cron.
- *Audience*: run once as the schedule itself, once per selected user, or once per person who holds the task (in the wing, if one is set). A schedule for several people repeats at most once an hour.
- *Personal schedules*: any member can schedule a team or flow they can run, for themselves, from their workspace settings (`/api/me/schedules`): up to 20 each, at most every 15 minutes, no cron. Admins see them under **User schedules** and can pause or delete them, but not edit or run them, since they run as their owner.

**How it runs.** An in-process worker ticks every `SCHEDULER_POLL_SECONDS` (default 15) on the Redis leader only:

1. For each active tenant it opens one RLS-scoped transaction and claims due schedules with a compare-and-set on `next_run_at`. Occurrences missed while Atlas was down fire once; they are not replayed.
2. Each firing becomes one `queued` run per person in the audience (a whole-org firing queues at most `SCHEDULER_MAX_AUDIENCE`, default 500).
3. Queued runs start up to `SCHEDULER_MAX_CONCURRENCY` (default 4) at a time, each in its own transaction, so a slow run never holds up the clock. *Run now* queues runs and wakes the worker straight away.
4. Every run checks again, as the person it is for, that they are an active member who may still run the task, that the wing is active and that the task is still published. If not, the run is `skipped` with the reason. A run stops after `SCHEDULER_RUN_TIMEOUT_SECONDS`; runs left behind by a stopped worker are marked as interrupted.

Runs act as their person, so they count against that person's credits, use their memory, appear in their traces and in **Activities** under the *Scheduled* channel. Unexpected failures are recorded as "The run failed"; the detail stays in the activity, which only admins and the owner can open. The person a run was for gets a notification when it finishes or fails; a schedule that runs as itself notifies its creator only when it fails.

## Notifications

Notifications appear in each person's bell (polled every minute and when the tab regains focus). They also arrive as a **Web Push** on every browser where the person turned on *Notifications on this device* in the bell, so they get them while Atlas is closed.

- **Admins** (`/admin/notifications`) send to one person or everyone, with a type (general, announcement, wing message, greeting, reminder, alert). Titles are capped at 80 characters and messages at 240, so they fit a lock screen. When sent to one person, a notification can point at one of *that person's own* activities, and opening it opens the activity. Admins can also browse, filter and delete notifications, and see or remove devices.
- **Atlas sends its own** (`source = system`):
  - A personal or audience schedule run finishes or fails.
  - A new ticket reaches the L1 desk, an escalation reaches L2, and a resolved ticket reaches its requester and whoever raised it.
  - A tool call waiting for approval reaches the workspace admins.

  Only active members are notified. A notification that can't be stored never undoes the change that caused it.
- **Opening one**: an explicit in-app link wins (for example `/admin/approvals`). Otherwise an activity opens in **Activities** on the admin console, or in the member's own traces in the workspace (`/t/<slug>/chat?activity=<id>` for links from a push).

**Web Push** follows RFC 8291 (`aes128gcm`, via `http-ece`) with a VAPID (RFC 8292) key that Atlas creates on first use. The key is stored in `web_push_keys` with its private half encrypted by the credential cipher, and only the public half is ever sent out. Pushes go out only after the transaction commits, so rolled-back work notifies no one.

- Subscriptions are only accepted for the browser push services: Google FCM, Mozilla, Apple and Windows. This means a subscription can't make Atlas call an arbitrary URL.
- A browser belongs to whoever signed in on it last, and each person can register up to 10 devices.
- Endpoints the push service reports as gone (404/410) are deleted, and endpoints that fail 5 times in a row are dropped.
- The service worker (`apps/web/public/atlas-push-sw.js`) only shows the notification and opens Atlas paths; it caches nothing.

Set `WEB_PUSH_ENABLED=false` to keep notifications in the bell only. Push needs HTTPS in production (browsers allow `localhost` for development), and the VAPID contact is `APP_PUBLIC_URL` when that URL is https.

## Alerts

Low-credit alerts (`/admin/alerts`) warn a workspace before its credits run out. They watch the workspace wallet's *available* credits: the balance plus what's left of this period's allowance.

- **Thresholds.** The defaults are an early heads-up at 5,000 credits, a warning at 1,000, and exhaustion at 0, when runs are blocked. Admins can add up to 10 thresholds of their own, switch each one on or off, or pause all alerts for the workspace.
- **Firing.** After each run is charged, every enabled threshold the balance has reached fires once. Saving thresholds also checks right away, so a workspace already below a new threshold hears about it immediately.
  - The workspace admins and the platform list in `ALERT_EMAILS` (comma separated) each get their own email. The exhaustion alert uses its own "out of credits, runs are blocked" message.
  - Admins also get the alert in their bell and as a push.
  - Emails go out after commit, through Resend. Without `RESEND_API_KEY`, only the bell and push are used.
- **Re-arm.** A threshold fires at most once per cycle, and every top-up starts a new cycle: a grant, a credit pack, or a new subscription period. The cycle is the number of top-ups recorded in the billing ledger, so nothing has to remember to re-arm alerts.
- **No duplicates.** A unique key on (threshold, cycle) means two runs finishing at the same moment still send one alert.

The page shows the remaining credits, the alerts fired this cycle, the re-arm mode, the active thresholds, how many people receive alerts, and recent alerts. The platform list is shown as a count only, never as addresses.

## Integrations

Integrations (`/admin/integrations`, **Connected apps** tab) let each person link their own Gmail, Outlook or LinkedIn account so agents can work with it for them. The page's other tabs are the Agno toolkit catalogue and the messaging channels.

- **Catalogue.** It lives in code (`app/integrations/catalog.py`), so endpoints and API hosts are fixed and no setting can point a token at another host.
  - Gmail: search, read, send.
  - Outlook (Microsoft Graph): mail, calendar events, OneDrive files.
  - LinkedIn: profile, posts as the person or a company page.
- **Turning an app on.** Admins switch each app on per workspace. People see only the apps that are on. Turning an app on adds a managed tool (`integration-<key>`, kind `integration`) that agents can be given. Turning it off takes those tools away from agents without breaking them. The managed tool can't be edited, cloned or deleted in Tools.
- **Scoped connections.** Up to 10 per app. Each has its own permissions (scopes, with presets) and, optionally, the workspace's own OAuth client id and secret. The secret is stored encrypted and never shown again. People pick one when they connect.
- **Shared apps.** Without a scoped connection, the shared platform apps are used:
  - Google and Microsoft reuse `AUTH_GOOGLE_*` and `AUTH_MICROSOFT_*`. Outlook signs in through `INTEGRATIONS_MICROSOFT_TENANT`, default `common`.
  - LinkedIn uses `INTEGRATIONS_LINKEDIN_CLIENT_ID` and `INTEGRATIONS_LINKEDIN_CLIENT_SECRET`.
  - Register `{API_PUBLIC_URL}/api/integrations/callback` as the redirect URI in each app. **Connect settings** shows it.
- **Connecting** (Settings → Connected apps) is an authorization code flow, with PKCE for Google and Microsoft.
  1. Atlas records the flow and answers a one-time start link on the API.
  2. Opening the link sets an HttpOnly, SameSite=Lax cookie and redirects to the provider.
  3. The callback is found by its `state`. It is used once and counts only in the same browser (the cookie must match), so nobody can slip their account into someone else's session.
  4. Flows expire after 10 minutes. Only hashes of the start link, state and cookie are stored.
  5. Failures come back as a short reason code, never details.
  6. People return to the Atlas app, or to an origin listed under **Allowed redirect origins** (scheme and host, https except localhost). Any other return address is ignored.
- **Tokens.** Access and refresh tokens are stored encrypted and never returned by any API, to admins either.
  - Tools fetch a token when they run, with the running person's own connection, and refresh it just before it expires.
  - If the provider refuses a refresh, or rejects a token even after a refresh, the connection is marked *needs reconnect* and the agent is told to ask the person to reconnect.
  - Sending email, creating events and posting always ask for approval, whatever the tool's own setting.
- **Disconnecting.** People disconnect their own connections, and admins can disconnect anyone's under **People**. The tokens are deleted, then Google and LinkedIn are asked to revoke them after commit. Microsoft has no revocation endpoint. Every enable, scoped-connection change, connect and disconnect is audited.

### Slack people

A Slack binding (**Channels** tab) can match the people who message it to the organization's members. Each binding sets **Slack people** (`external_config.people`):

| Mode | Direct message, member with access | Direct message, anyone else | Shared channel |
| --- | --- | --- | --- |
| `guests` (default) | guest | guest | guest |
| `match` | runs as the member | guest | guest |
| `members` | runs as the member | told it is for members | members answered as guests; everyone else is told it is for members |

- **Matching.** Atlas asks Slack `users.info` with the bot token. That call needs the `users:read` and `users:read.email` scopes. The Slack user must:
  - have a confirmed email;
  - not be deleted or a bot;
  - belong to the workspace the event came from, and to `external_config.team_id` when it is set. People from other companies in a Slack Connect channel never match.

  The email must belong to an active Atlas account whose home organization is this one, with an active membership.
- **Running as a member.** The member runs with member rights only, even if they are an admin: Slack is not an Atlas sign-in. The team or flow must be assigned to them, directly or through a wing. Their history, memory, connected apps, rate limits and traces are their own. Their Slack conversation is kept apart from what they wrote as a guest.
- **Shared channels.** Replies in a shared channel are seen by everyone there, so a member's own data never goes into one: messages in a channel always run as guests.
- **Caching and turning people off.** Only Slack's answer (the email, or why there is none) is kept, in `channel_identities` (row-level security). It is kept for 24 hours, or 15 minutes after a problem. Membership and access are checked again on every message, so turning a member off or taking a team away takes effect at once.
- **Admin view.** **People** on a Slack binding lists who wrote to it and who each one runs as today: *runs as member*, *member without access*, *not a member*, or why Slack gave no email (for example, the bot lacks `users:read.email`).
- **Delivery.** Slack events are acknowledged at once and answered in the background, so Slack doesn't retry slow answers. Each `event_id` is handled once, even when Slack retries it (`channel_events`, kept 7 days). Edits, deletions and other message subtypes are ignored.

### Channel webhooks

Each binding on the **Channels** tab shows its webhook address: `{API_PUBLIC_URL}/public/webhooks/<provider>?tenant=<org>&binding_id=<id>`. A call is answered only when it proves it came from the provider. Anything else gets a 401 before any team runs or any reply is sent.

| Provider | Credential | Proof checked |
| --- | --- | --- |
| Slack | `signing_secret\|xoxb-bot-token` | `X-Slack-Signature` (HMAC of timestamp and body, at most 5 minutes old) |
| Telegram | the bot token | `X-Telegram-Bot-Api-Secret-Token`. The secret is derived from the bot token and the binding, and registered by **Connect webhook**, so nobody types or sees it. |
| WhatsApp | `access_token\|app_secret` | `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with the Meta app secret) |

- **Telegram.** Press **Connect webhook** after adding the binding: Atlas calls `setWebhook` with the address, the secret and `allowed_updates: ["message"]`. Telegram only calls https addresses, so `API_PUBLIC_URL` must be the API's public https URL. A webhook set up by hand, without the secret, is refused.
- **WhatsApp.** Set `phone_number_id` and a `verify_token` of 16–200 characters in `external_config`, and give Meta the same verify token. Meta's verification call is answered only with that token, never with the access token. A credential without the app secret refuses every call. Messages to another number are ignored, and delivery receipts are skipped.
- **Delivery.** Calls are acknowledged at once and answered in the background. Each Slack event, Telegram update and WhatsApp message id is handled once (`channel_events`, kept 7 days), so a provider's retry never gets a second answer. Bodies over 1 MB are refused, and messages from bots are ignored.
- **Logs.** httpx's request log is off below WARNING, because Telegram puts the bot token in the request path.

## Training

Training (`/admin/training`, admins only) teaches agents and teams from their own conversations. An admin reviews what was learned, and the approved examples guide later runs on similar questions. Flows learn through their agents and teams.

- **Learn from activities.** Pick an agent or team, then one of its activities, and **Analyse** it.
  - The workspace's assistant model reads the conversation: messages, replies, tools used, errors, and thumbs up or down with comments.
  - It answers a summary, what went well, what to improve, and up to five draft examples. Each example is a question, a good answer and a line of why.
  - Where the conversation went wrong, the draft carries the corrected answer. Personal details are replaced with placeholders, and only facts from the conversation are used.
  - Analysis uses the workspace's credits like any assist. A model failure answers a plain 502, never the provider's message.
- **Review.** Drafts never guide a run. Admins edit, approve (one at a time or in bulk) or delete them, and can write examples by hand.
- **Guiding runs.** When an agent or team with approved examples starts a run, Atlas gives it an Agno `knowledge_retriever`.
  - Agno asks it with the person's message, and the closest approved examples (up to the workspace's setting, 1–10, default 3) are added to the message as references.
  - The agent's or team's knowledge bases keep working: both sources are asked and their results joined.
  - Matching is by meaning when the example has an embedding (pgvector, cosine 0.35 or more), else by keywords (a third of the message's terms or more).
  - Each use is counted. The page's switch turns guidance off for the whole workspace without deleting anything. Retrieval problems never fail a run; that run just gets no examples.
- **Embeddings.** Only the question is embedded, with the workspace's OpenAI credential (or `OPENAI_API_KEY`). Without one, examples are matched by keywords and **Embed pending** is refused. Changing a question drops its embedding.
- **Try a message** shows which examples a message would find, their scores, and which would guide that agent's or team's run.
- Examples, analyses and settings are tenant-scoped under RLS. Analyses, approvals, bulk changes, embeddings, deletions and settings changes are audited.

## Knowledge Bases

Knowledge Bases (`/admin/knowledge`, admins only) are the documents and websites agents and teams look things up in before they answer (retrieval-augmented generation).

- **A base** has a name (3–100 letters, numbers, `-` or `_`, unique in the workspace) and a description of what's inside (10–500 characters). Creating one is a form: visiting the page never creates anything.
- **Adding documents:**
  - **Upload** up to 20 files at once: PDF, Word (`.docx`, and old `.doc` best-effort), OpenDocument, RTF, CSV, JSON, Markdown, text and HTML. Each file is accepted, skipped as a duplicate (same bytes), or refused with a plain reason. Scanned PDFs without a text layer can't be read, and zip-based files that expand too far are refused.
  - **A web page**, or a linked PDF or document.
  - **A whole website**, crawled in the background up to 500 pages.
    - The crawl stays on the same site, honours robots.txt and skips binaries.
    - Crawling again updates pages that changed and leaves the rest alone.
    - The page shows progress and can stop it. A crawl whose server went away shows as interrupted.
    - One crawl runs per base and two per workspace.
  - A file already in the workspace's **document store**, or a **GitHub** file.
- **Safe fetching.** Every page, redirect and crawl request goes through one fetcher:
  - It allows only `http`/`https` on the standard ports, with no user name or password in the address.
  - It resolves the host and refuses private, loopback, link-local and metadata addresses, then connects to the address it checked, so DNS can't be swapped in between.
  - It caps size and redirects.
  - Store addresses must belong to the workspace.
- **Indexing.** Text is split into passages and stored in Postgres.
  - With an OpenAI credential (or `OPENAI_API_KEY`), passages also get embeddings and are found by meaning and keywords together: pgvector plus full-text search, fused by rank.
  - Without one they're still stored and found by keywords. **Embed now** adds embeddings later, and the page says how many passages are keyword-only.
- **Attaching.** An agent or team can search up to 10 bases (an agent's single `knowledge_base_id` still works). At run time Atlas gives it an Agno `knowledge_retriever` over all of them, joined with Training's examples, and the passages used are kept as references. The base page lists which agents and teams use it.
- **Test retrieval** shows which passages a question would find, and whether each matched by meaning or by keywords.
- Bases, documents, passages and crawls are tenant-scoped under RLS. Creating, editing, adding documents, crawling, stopping and deleting are audited.

## Impressions

Impressions (`/admin/impressions`, admins only) are what one agent or team has learned about one person, used the next time that person talks to it.

- **An impression** belongs to one agent or team and one workspace member, with at most one per pair. It holds:
  - the impression: how the person works and likes answers (up to 1,000 characters);
  - feedback: what they liked or didn't (up to 1,000 characters);
  - up to 30 facts of up to 500 characters each.
  - Each fact is marked learned or added by an admin, and a learned fact links to the activity it came from.
- **The switch.** Learning and use are off until **Impressions** is turned on in an agent's or team's settings. It applies from the published version. An impression for an agent or team with it off says so and links to its settings.
- **Learning.** After a run completes, a background job asks the workspace's lite model to update the impression from the last 10 runs of that conversation.
  - It learns on a conversation's first run, then every 3rd run, and whenever the person leaves feedback, at most once every 30 seconds per impression.
  - It adds up to 5 new facts per pass, skipping duplicates. It removes a fact it finds outdated only if that fact was learned, never one an admin added.
  - It skips sensitive data (health, finances, credentials and the like) and other people.
  - A team learns once per team run, not once per member.
  - Learning needs credits, never fails the run, and never runs for preview or scheduled runs.
  - **Learn impression** on an agent or team activity runs it on demand.
- **Who is remembered.** Only signed-in workspace members. Guests, embed visitors and service accounts are never remembered, and a run only ever sees the impression of the person it is running for.
- **Use.** At run time the impression and facts are given to the agent or team as context about the person, to tailor replies without reciting them. What the person says now wins over what was learned.
- **The person's own view.** Workspace **Settings → What agents remember about you** lists each impression about the person. They can make an agent forget everything or drop a single fact. Nobody else's impressions are reachable there.
- Impressions and facts are tenant-scoped under RLS, and deleting an impression removes its facts. Creating, editing, learning, fact changes, deletes and forgets are audited.

## Storages

Storages (`/admin/storages`, admins only) are small databases a workspace creates by name, for agents, teams and Python tools to keep records in. They live in Atlas's own Postgres as JSONB, so there is no extra database to run or licence. SurrealDB was considered and dropped because its BSL forbids offering it as a database service.

- **A storage** has a name (`crm`, `orders-2027`), a display name, a schema type for new tables (schemaless or schemafull), a quota (1–10,240 MB, 100 MB by default) and an Active switch. A workspace can have up to 50.
- **Tables** are created on first write in a schemaless storage. In a schemafull storage they must be defined first. Each table can have:
  - typed fields (`string`, `int`, `float`, `number`, `bool`, `datetime`, `object`, `array<…>`, `option<…>`, `any`) with defaults;
  - indexes, which can be unique;
  - up to 200 tables per storage, 100 fields and 20 indexes per table, and records of up to 1 MB.
- **Records** are JSON objects with an id like `leads:l1`. Admins can browse, add, edit and delete them on a table's **Data** tab.
- **Queries** use a small SurrealQL-like language:
  - `SELECT` (fields, `count()`, `VALUE`, `WHERE`, `ORDER BY`, `LIMIT`/`START`, `FROM table:id`), `CREATE`, `INSERT INTO`, `UPSERT`, `UPDATE … SET/+=/-=/MERGE/CONTENT`, `DELETE`;
  - `DEFINE`/`REMOVE` `TABLE`/`FIELD`/`INDEX`, and `INFO FOR DB/TABLE`;
  - operators `= != < <= > >= ~ !~ CONTAINS CONTAINSNOT CONTAINSALL CONTAINSANY IN NOT IN IS [NOT] NONE`;
  - `$params`, `time::now()` and `rand::uuid()`.
  - Query text is parsed and compiled to parameterised SQL scoped to the one storage. It is never sent to the database as written. Each run is capped at 10 seconds, and a bulk change at 10,000 records.
- **Agents and teams.** **Storage** in an agent's or team's settings is off by default. Once on:
  - it reaches every storage in the workspace, or only chosen ones (at most 10);
  - with **Can write** it can also save and delete records.
  - It gets `list_storages` and `query_storage`, plus `save_record` and `delete_record` with write.
  - Agents can't define or remove tables. They can't change or delete without an id or `WHERE`, and they see at most 100 rows a query.
- **Python tools** use storages directly through `self.storage` (or `ctx.storage`): `list()`, `query(storage, text, params)`, `get`, `save`, `delete`, `use(name)`.
  - Access is set on the tool itself (**Storage access**: none, read, or read and write; all storages or chosen ones). The default is read, all storages.
  - It works with no agent involved: direct tool calls (`POST /v1/wings/{wing}/tools/{tool}/call`), the Wing dashboard bridge, flow tool steps and **Test**.
  - The sandbox has no network. Calls go over the sandbox's IPC to an internal endpoint that checks the run's access.
- **Space.** Every write is charged against the quota atomically, and removing records or tables frees space. Unique indexes are enforced under a per-table advisory lock.
- Storages, tables and records are tenant-scoped under RLS, with a GIN index on record data. Admin changes and changing queries are audited. Workspace members get 403 from the admin API.

## Memory

Memory (`/admin/memory`, admins only) is what agents and teams learn from conversations and recall in later runs. It lives in Atlas's own Postgres with pgvector, so there is no graph database to run. Graphiti was considered and dropped because it needs Neo4j or FalkorDB, and FalkorDB is SSPL.

- **Groups.** A workspace can have up to 20 memory groups. **Workspace memory** is the default group and is created on first use; it can't be deleted. A group that agents or teams use can't be deleted either; the error names them. Each group has 10 settings; only the ones changed from the default are stored:
  - the extraction prompt (up to 12,000 characters);
  - temperature and max response tokens;
  - how much of a conversation is read: recent messages, characters per message, tool results per message, characters per tool result, and a total cap;
  - how much is recalled: facts per run and characters.
- **Facts** are short statements, such as a preference, correction, decision, procedure or outcome. A fact can link a subject and an object (people and things) with a relation.
  - A fact is either **shared**, for everyone using the group, or **personal**, for one person.
  - Outdated facts are kept as history and can be restored.
  - Admins can add, edit, mark outdated and delete facts, and filter them by person or by person or thing.
- **Learning** (**Memory learning** in an agent's or team's settings, off by default):
  - Runs after a completed run and after feedback, using the agent's model and the group's settings.
  - Reads only runs it hasn't learned from, at most every 30 seconds per conversation.
  - Skips previews, scheduled runs, guests, embed visitors and service accounts, and needs credits.
  - Tool output is marked as untrusted in what the model reads, and the prompt says not to keep secrets.
  - What it learns is always personal. A fact the model thinks is for everyone becomes a **share request**; it is shared only when an admin approves it, and then it replaces the shared fact it supersedes.
  - A conversation can mark as outdated only that person's own learned facts, never shared ones.
  - Admins can also run learning on one activity on demand.
- **Recall** (**Memory retrieval**) adds the most relevant facts to a run alongside knowledge bases and training. A run sees shared facts plus the person's own personal facts. Recall uses meaning (pgvector, once **Prepare recall by meaning** has embedded the facts with the workspace's OpenAI key) and falls back to keywords.
- **People** see what was learned about them under **Settings → Memory** and can forget any of it. They can only see and forget their own facts.
- The older per-person Agno memories are still available as the **Personal memories** tab.
- Groups, facts, people and things, and learning records are tenant-scoped under RLS. Admin changes, decisions and forgetting are audited; the **Audit** tab shows them. Workspace members get 403 from the admin API.

## Users

Users (`/admin/users`, admins only) lists the people in a workspace and the service accounts next to them.

- **Roles.** Member, Builder, Support · L1, Support · L2 and Admin.
  - A **Builder** gets the admin app with only the build pages: Wings, Teams, Flows, Agents, Tools, LLMs, Knowledge Bases, Storages and Credentials. Builders can also run previews and pick a memory group in agent and team settings.
  - Builders can't reach Users, wing people, flow assignments, department deletion, billing, alerts, secrets, keys, or the Memory, Training and Impressions pages. The API refuses those with 403; the web app only hides them.
  - Command's Department Admin is left out. Its Account/Org Admin is **Admin** here, and its Super Admin is the platform admin.
- **People** have a department and a designation, both optional. Deleting a department clears it from its people.
- **Counters** show total users, admins, everyone else, joined in the last 7 days, departments in use and active service accounts. The list filters by type, department, role and status (active, pending, disabled), searches name and email, and sorts by name, email or creation date.
- **Creating** someone either sends an invitation or sets a password now. Without email set up, Atlas shows the one-time link to share instead.
  - **Resend invitation** works only until they first sign in. **Send password reset** works only after that.
  - Both are refused while the user is disabled. A new link cancels the previous one.
- **Disabling** someone revokes their sessions. A disabled member is refused on every request with "Your access to this workspace is turned off". Before, they fell back to plain member access.
- **Removing** someone deletes:
  - their wing, team and flow assignments;
  - their personal memory facts and pending ones, and their impressions;
  - their connected apps, personal secrets and push subscriptions, and notifications addressed to them;
  - the schedules they own, and their place in other schedules' recipient lists;
  - their Agno memories, after the change is committed.
  Activities and shared facts stay. Removal is audited with what was deleted. The account itself is deleted only if this workspace is its home.
- **Self-protection.** Admins can't change their own role, disable themselves or remove themselves. Admins can't be disabled or removed from this page.
- The **user page** has:
  - a wing access table with search, an assigned/available filter, category, unassign all, and what each wing gives (teams, flows and tools);
  - **What is kept about them**, which shows counts only (memory facts, impressions, Agno memories, connected apps, personal secrets, schedules, last learned).
- A wing's **People** tab shows two lists, **Available users** and **Users with access**. Each has search, select all and bulk add or revoke. Builders don't see this tab.
- Service accounts are listed and created here too (see API keys below).

## API keys

API keys (`/admin/api-keys`, admins only) give programs access to the API.

- **Who a key acts as.** A **personal** key acts as the admin who made it, and stops when they leave the workspace. A **service account** key acts as that account and outlives people.
- **Service accounts** are made from **Users → Create user → Service account**: name (shown as `svc-<name>`), department, purpose, a role (Member, Builder or Admin) and wings.
  - They have no sign-in and are listed on the Users page.
  - Each has its own page with its details, wing access and keys.
  - Turning an account off stops all its keys at once. Deleting it deletes its keys and its wing, team and flow access; its activities stay.
- **Permissions.** A key's role can't be more than its owner holds, and platform admin is never offered.
  - The cap is checked again on every request: lower or disable the person or account and their keys drop with them.
  - Otherwise a key goes through the same role and assignment checks as its owner. Service accounts reach only the wings assigned to them; before, any service account with a wing scope reached every active wing.
- **Options:**
  - **Read only**: GET requests only.
  - **MCP access**: the only scopes a key carries.
  - **Expires in** a number of days; leave it empty for a key that never expires.
- **Keys can't manage keys.** A request made with a key can't create, change or delete keys or service accounts, and a service account has no `/api/me` space.
- **Storage.** The key is shown once; Atlas stores only its SHA-256 hash and a prefix (`agno_pat_…` plus 8 characters). It is tied to its workspace and checked under row-level security.
- **The page:**
  - counters (total, active, expiring within 7 days, expired);
  - search by description, prefix or who a key acts as, and a status filter;
  - row actions: Edit (description, permissions, read only, MCP, expiry date, status), Extend (days added to the current expiry, or to today if it has expired), Turn off/on, and Delete.
- **API Builder** makes a curl command for the Wing API: list or get wings, run a wing's team or flow, describe or call a wing's tool. It reads the key from `$ATLAS_API_KEY` and never puts the key in the command.
- Removing a person from the workspace deletes their personal keys; the user page counts them under "What is kept about them". Every change is audited.
- **Migration 0023** moves each live service account token to a key with the same hash, so old tokens keep working:
  - admin scopes become Admin, any other scopes become Member;
  - MCP scopes are kept;
  - wing scopes become access to every wing, which is what those tokens could reach before.
  Revoked tokens are not moved, and their accounts are turned off.

## Secrets & Variables

Secrets & Variables (`/admin/secrets-variables`, for admins and builders) are the org's values for its own Python tools.

- **Tabs.**
  - **Secrets:** name, a masked value, when it was last updated and by whom. The value is write-only: it is stored encrypted (the same cipher as credentials, local Fernet or AWS KMS) and the API never sends it back. Editing a secret means entering a new value.
  - **Variables:** the same columns, with the value shown.
  - **Platform:** values the platform shares with every org, listed by name, description and which tools use them. Their values are never shown. **Override in this org** saves the org's own value under the same name; deleting it brings back the platform's value.
- **Names** start with a letter or underscore and use only letters, numbers, underscores and hyphens, up to 64 characters.
  - A name can't differ from an existing one only by case.
  - `storage_access` is reserved.
  - An org keeps up to 200 values.
- **How tools read them.** An editable Python tool reads a value by name: `self.pv["NAME"]`, `ctx.pv["NAME"]` or `ctx.settings["NAME"]`.
  - A tool receives **only the values whose names appear in its code**, so a tool that returns its settings can't leak the org's other secrets. Write each name literally in the code.
  - Order, lowest first: the platform value (only if it is exposed to all tools) → the org's own value → the tool's settings (a blank setting doesn't hide the org's value) → its credential → the running person's own vault.
  - Platform values exposed to *platform tools only* never reach the org's code.
  - This applies wherever a tool is built: agent and team runs, the Test Tool panel and direct tool calls.
- **Isolation and audit.** Org values sit under row-level security, so one org can't read or write another's. Every create, change and delete is audited by name, never with the value.
- **Platform values** sit in a table shared by every org. Platform admins manage them on the Platform Secrets page (see below).
- Migration 0024 adds both tables.

## Organizations

Organizations (`/admin/organizations`, platform admins only) is where the platform manages its customer orgs. It replaces the old Platform → Tenants page, whose address now redirects here.

- **The list:**
  - counters (total, active, inactive, members);
  - search;
  - per row: manage, rename, open the org's workspace, and turn the org off or on (you can't turn off your own org);
  - the platform audit log.
- **New organization** asks for a name and an optional first owner. The slug comes from the name, and the org gets its wallets at once.
- **An org's page** has nine tabs:
  - **Members:** add, turn off or remove people, and **Bulk upload** from a CSV of up to 200 rows.
    - Columns: `username,email,department,designation,permissions,wings,send_email`; Command's `persona_ids` header also works for wings.
    - Wings are matched by id, slug or name.
    - Each row succeeds or fails on its own; repeated emails are reported.
    - With `send_email`, the person gets a sign-in link.
  - **Wings & Teams:** the org's wings, teams and flows, and an import from another org.
    - Copies arrive as drafts, with the agents, tools, knowledge and dashboards they need.
    - Credentials, model keys and documents stay behind, and nobody is given access.
  - **LLMs:** the org's models, and an import from another org. Keys are never copied; a model that had one comes over with a warning to add its key.
  - **SAML SSO:** the URLs to give the identity provider (metadata, ACS, single logout, sign-in link), then the provider's entity ID, sign-in URL, certificate and attribute names. **Test sign-in** checks the setup and signs nobody in.
  - **OIDC SSO:** issuer (discovered from `/.well-known/openid-configuration`), client ID, client secret, scopes, which claim identifies a person (`email` or `sub`), extra parameters, and whether to keep the provider's tokens. The secret is stored encrypted and never sent back.
  - **Embed:** see below.
  - **Wallet:** the org's balance, and a form to grant free credits.
  - **Features:** switch an area off and the org loses its pages, and its agents and tools stop using it, within half a minute.
  - **User Signup:** lets people at the listed email domains join by signing in with Google or Microsoft, with the role they join as.
    - Public mail domains are refused, and each domain belongs to one org.
    - SAML and OIDC have their own "let new people join" settings.
- **Signing in with an org's provider.** The sign-in dialog has **Single sign-on**: enter the org's slug and Atlas sends you to its provider. Direct links:
  - OIDC: `/auth/org/<slug>/oidc/start`;
  - SAML: `/auth/saml/<slug>/login`.
- **What an org's provider can and can't do.** It only ever signs in that org's own people. It never signs in a platform admin or someone from another org, and a turned-off person or org can't get in.
  - This is checked on every sign-in, also for people already linked to the provider.
  - Changing the IdP (OIDC issuer or SAML entity ID) or removing it forgets every link to the old one.
  - OIDC trusts an email only from the email claim it names, and only if the IdP doesn't say it is unverified. A `preferred_username` or `upn` that looks like an email counts only when `email_verified` is true. When the email identifies people (the default), an unverified email is refused.
- **SAML checks:**
  - At least one of the response or the assertion must be signed, by the certificate on file. Only a signature on the element itself counts, which blocks wrapping attacks.
  - Audience, recipient, issuer, validity window and `InResponseTo` are all checked, and each assertion is accepted once.
  - A sign-in Atlas starts is tied to the browser that started it, by a short-lived cookie, so a response can't be posted into someone else's browser.
  - Sign-ins started at the IdP (unasked responses) are refused unless the org turns on **Accept sign-ins started at the identity provider**, because anyone with an account at the IdP could post one into someone else's browser.
  - Requests go out by HTTP-Redirect. Encrypted assertions aren't supported.
  - Single logout ends the current browser's session, and only one this org's SAML sign-in started.
- **Embed** lets an org show its workspace inside its own app.
  - The app frames `/<locale>/embed/workspace/<slug>` from an allowed origin. Allowed origins are https only (http only for localhost), with no wildcards, up to 20.
  - The two pages talk by `postMessage`, and Atlas only ever posts to an allowed origin, never `*`:
    1. Atlas → app: `{ type: "atlas:ready", org }`
    2. app → Atlas: `{ type: "atlas:token", token, kind? }` (`kind` is `"token"` or `"id_token"`)
    3. Atlas → app: `{ type: "atlas:signed-in", org }` or `{ type: "atlas:error", reason }`
    4. When the session needs renewing, Atlas → app: `{ type: "atlas:token-request", org }`, and the app answers with a fresh `atlas:token`.
  - **App token:** Atlas calls the org's verify URL with the token and the saved headers, and reads the person's email from the answer, by a field or a template.
  - **OIDC ID token:** Atlas checks the token against the org's OIDC provider.
  - The verify URL and OIDC discovery can't reach private or internal addresses.
  - Embedded sessions last up to 8 hours and have no refresh cookie.
  - Removing embed, or clearing its origins, ends every embedded session for the org.
  - The embed page is the only page that may be framed: nginx sends `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN` everywhere else.
- **Isolation and audit.** SSO and embed settings sit in their own tables under row-level security. Every change made here is in the platform audit log, without secrets.
- Migration 0025 adds the tables.

## Platform Secrets

Platform Secrets (`/admin/platform-secrets`, platform admins only) are the secrets and variables the platform shares with every org.

- **Tabs:** Secrets and Variables.
- **Columns:**
  - name and description;
  - exposure;
  - tools;
  - **Overridden** (how many orgs keep their own value under the name);
  - last updated, and by whom;
  - edit and delete.
- **New platform secret / variable:**
  - Name, value and description. Names follow the org rule and can't differ from another only by case.
  - **Exposure:**
    - **Platform tools only:** only the platform's own tools receive it. Org code never sees it.
    - **All tools, including org custom code:** org Python tools that name it receive it too.
  - **Platform tools:** limit it to some of the platform's own tools; none ticked means all of them.
  - **Let an org's own value replace it for platform tools:** off by default.
- **Platform tools** are the source-controlled Python tools in `app/tools/custom` (today: Signed REST API). The registry is the list, so a stray entry such as `__pycache__` can't appear. A platform tool reads its values from `context.pv["NAME"]`, a read-only mapping that holds only the values in its scope.
- **Org values with the same name:**
  - The org's own code always reads the org's value.
  - Platform tools keep the platform's value unless the value allows org overrides. Otherwise an org could point a platform tool, and the platform secrets it sends along, at a server of its choosing.
  - The org's Platform tab shows which rule applies.
- **Secrets are write-only:** stored encrypted (local Fernet or AWS KMS) and never sent back. An edit that leaves the value empty keeps the current one.
- **Audit:** every change is in the platform audit log, by name and settings, never with the value.
- **Not done:** `{{pv.NAME}}` templating in HTTP tool headers. Tool configs refuse secret-bearing headers by design.
- Migration 0026 adds the override setting.

## AgentMail

AgentMail (`/admin/agent-mail`, platform admins only) gives an org's agents an email inbox on [AgentMail](https://agentmail.to).

- **Columns:**
  - Inbox ID, with the last mail received and any last error;
  - organization;
  - API Key (always "Set");
  - Webhook Secret ("Set" or —);
  - Answers with;
  - status;
  - actions: check the key, copy the webhook URL, edit, enable/disable, delete.
- **Add New Inbox:** organization, inbox ID (its email address), AgentMail API key, webhook secret (optional), and the team or flow that answers mail. The button is **Create Configuration**.
- **One org per inbox:** the same inbox can't be set up for two orgs.
- **What the org's agents get:** a managed tool, `agentmail-<inbox>`, with four functions: recent messages, read one, send, and reply.
  - Send and reply always wait for a person's approval. Incoming mail is untrusted, so an agent must not be able to send data out because an email told it to.
  - Read wraps the message as `untrusted_email`.
  - Org admins see the tool under Tools → Connected apps as "Managed by the platform". They can't edit, delete or create one.
  - Disabling or deleting the inbox deactivates the tool.
- **Incoming mail:**
  - Add a webhook in AgentMail for the event `message.received`, with the URL shown after you create the inbox: `{API_PUBLIC_URL}/public/webhooks/agentmail/{org-slug}/{inbox-id}`.
  - Save the webhook's signing secret (`whsec_…`) on the inbox. Every request is checked against it, Svix-style, within 5 minutes.
  - Each event is handled once.
  - Mail sent by the inbox itself, other event types, and mail for other inboxes are ignored.
  - The chosen published team or flow answers in the same thread. It runs after AgentMail gets its 200, with the public chat rate limits. Each sender and thread keeps one conversation.
- **Secrets are write-only:** the API key and webhook secret are stored encrypted and never sent back. An edit that leaves them empty keeps them. Every change is in the platform audit log, without them.
- **Differences from Command:**
  - No mail is taken in without a webhook secret.
  - No reply is sent without a team or flow.
- **Not verified:** the real AgentMail service. Tests and local checks use a mock, and the key check calls AgentMail only when you press it.
- Migration 0027 adds `agentmail_inboxes` (tenant-scoped, RLS), `agentmail_events`, and the `agentmail` tool kind.

## Support Mode

Support Mode (`/admin/support-mode`, platform admins only) lets a platform admin sign in as someone in an organization, to see what they see.

- **The form:**
  - **Select Organization:** each active org, with how many of its people can be chosen.
  - **Select User:** disabled until an org is picked.
  - **Target Application:** **User UI** (`/`, the default) or **Admin UI** (`/admin`). Admin UI is only offered for people whose role opens the admin console (admin, builder, support L1/L2).
  - **Reason:** required. It goes in the platform audit log and in the org's own audit log.
  - **Generate Login URL (for Incognito)** makes the link.
- **The link:**
  - Looks like `{APP_PUBLIC_URL}/support-sign-in#token=…`. The token is in the fragment, so it never reaches a server log.
  - Works once, for 10 minutes. Only its SHA-256 hash is stored.
  - The page asks before signing in. A link preview can't use it up, and the page warns that signing in replaces any sign-in in that window.
- **The session:**
  - Lasts at most an hour. The person's last sign-in time is left alone.
  - A banner stays on screen with the person, the admin and the end time, plus **End support session**.
  - The person sees it among their signed-in devices ("Signed in as you by …") and can end it.
  - The admin can end it, or cancel an unused link, from **Support sessions** (the last 7 days).
- **Who can be chosen:** active members of an active org, in their home org. Never a platform admin (Support Mode can't give more power than the admin has), and not the admin themselves. The person is checked again when the link is used.
- **What a support session can't do:**
  - make anything that outlives it: API keys, service accounts, connected accounts, push devices;
  - change the person's own sign-in or secrets: password, personal vault, signing out their other devices.
  - These are refused on the server (`app.auth.support.SUPPORT_REFUSED_PREFIXES`). Everything else works as the person, with their permissions.
- **Audit:** `support.link`, `support.sign_in`, `support.ended` and `support.cancelled` are in the platform audit log. `support.sign_in` is also in the org's audit log, with the admin and the reason.
- **Differences from Command:**
  - The reason is required.
  - The link is one-time and short-lived.
  - The session is capped and shows a banner.
  - The guards above.
- Migration 0028 adds `auth_support_grants` and `auth_sessions.support_grant_id`. A downgrade ends open support sessions.

## Onboarding (setup guide)

The setup guide (`/admin/onboarding`, "Setup guide" at the top of the Build menu) walks admins and builders through setting up a workspace. It's full width, without the sidebar.

- **Steps on the left** follow Atlas's hierarchy:
  - **Wing**, and under it **Teams & Flows**, **Agent** and **Tool**;
  - then **LLMs**, **People & Access** and **Integrations**.
  - Each step shows a check mark when it looks done, and a progress bar counts the done steps.
- **On the right**, the current step lists the workspace's newest items (up to 8, with status), with its create buttons and previous/next arrows.
  - People shows counts: admins, everyone else, waiting to join.
  - Integrations shows apps turned on and channels.
- **When a step counts as done:**
  - a wing exists;
  - a team or flow is published;
  - an agent exists;
  - a tool is active;
  - an LLM is active;
  - someone besides the first admin was added;
  - an app or channel is on.
  - All of this is read from the workspace, so there's nothing to tick off or keep in sync.
- **Creating something** opens the usual page with **← Back to setup** in the header, which returns to the same step.
- **Builders** see the build steps. People & Access and Integrations show as admin steps. Members are sent to their workspace.
- **A new organization** lands on the guide right after creating its workspace.
- **API:** `GET /admin/setup` (admins and builders), one call for all steps.
- **Not in Command:** its Task step is Teams & Flows here.

## Isolation model

**Chosen default:** shared Postgres with `tenant_id` + RLS, one AgentOS deployment.

### Atlas MCP server

Tenant administrators can enable Atlas's outbound MCP surface at
`/admin/mcp`; compatible clients connect to `POST /mcp` with a staff OIDC token or,
preferably, a scoped Atlas service-account token. Machine clients need
`mcp:access` to connect plus `mcp:read`, `mcp:run`, and/or
`mcp:sessions:read` for the operations they use. The tenant ID is always
derived from verified claims and is not accepted in MCP tool arguments.

This is intentionally an Atlas-owned MCP gateway rather than Agno 2.7.4's
native `AgentOS(mcp_server=True)` surface. The native surface uses the
process-wide AgentOS registry and generic storage operations, which cannot be
proven tenant-safe in this shared-runtime deployment without a substantial
fork. Atlas exposes only tenant-filtered discovery, published resource runs,
and accessible session metadata. `atlas_cancel_run` (needs `mcp:run`) cancels
only a run in a session the caller owns; paused runs continue through the
existing approval API. Normal API rate and concurrency limits
apply. MCP client definitions under **Tools** are separate inbound connections
and are unaffected by this server setting.

| Approach | Pros | Cons |
| --- | --- | --- |
| Shared DB + RLS (this repo) | Cheap, simple ops, dynamic factories | Larger blast radius for bugs / noisy neighbors |
| Schema/DB per tenant | Stronger storage isolation | Heavier migrations and routing |
| Runtime per tenant | Strongest compute isolation | Highest cost and operational complexity |

## Security boundaries

This scaffold includes tenant filters, RLS policies, SSRF controls, bounded uploads, approval RBAC, and trace redaction. Before production, add malware scanning, distributed rate/concurrency enforcement, object retention jobs, key rotation, backup/restore exercises, and independent penetration testing. Raw chain-of-thought is intentionally neither stored nor exposed.

### Security review fixes (December 2026)

A whole-branch security review found the problems below; each is fixed and has a regression test.

- **Who may act**
  - A service account is never treated as a platform admin.
  - Agno's own AgentOS routes are not mounted; every run goes through Atlas's tenant-checked API.
  - A run, its cancellation and its approvals belong to the user who started it.
  - Teams and flows are public only when their **Public access** switch is on.
  - If a membership can't be read, the request stops with 503 instead of going on without it.
- **Accounts and sign-in**
  - Wrong passwords lock an account first only for the address they come from. The whole account locks only at ten times that limit.
  - A refresh token reused in its grace window can't start a second session chain.
  - Forgot-password does its lookup and mail after the response, so timing doesn't show whether an account exists.
  - An org admin can find, update, sync or set a password only for accounts of their own organization.
  - Embed ID-token sign-in needs the org's OIDC set up and turned on, and a token issued in the last 10 minutes.
  - Flows can be assigned only to the workspace's own people.
  - Wrong verification codes are counted, so a code can't be guessed.
  - No one can change sign-in details for themselves through the admin screens, or for anyone during Support Mode. Everyone can still change their own password.
  - An integration connect link opens only in the browser that asked for it.
- **Public channels**
  - An email's From line alone doesn't prove who sent it. Only a message whose `Authentication-Results` (from a server listed in `EMAIL_TRUSTED_AUTHSERV_IDS`) shows `dmarc=pass` for the sender's domain is treated as that person; anything else is answered as an anonymous guest.
  - Guest ids that start with `mail_`, `slack_`, `telegram_` or `whatsapp_` are refused from browsers; only the server's own channels use them.
  - One browser address (`PUBLIC_CHAT_IP_CONCURRENCY`) or one channel (`PUBLIC_CHANNEL_RATE_LIMIT_PER_MINUTE`, at most half the org's slots) can't take all of an org's runs. Behind a proxy, set `FORWARDED_ALLOW_IPS` so the real client address is used.
  - Anonymous callers get the kind of failure (not found, not allowed, not available), never its internal reason.
- **Outbound calls**
  - Web tools reach only the public internet. Tools that act wait for approval.
  - IPv6 forms that carry a private IPv4 address (NAT64, 6to4, Teredo, IPv4-mapped and -compatible) are refused.
  - MCP servers and workspace model servers can't redirect a call elsewhere.
  - `httpbin.org` is no longer allowed by default. CORS takes exact origins only, never `*` or a path.
  - Sandbox containers drop all Linux capabilities. The default sandbox token works only in development.
- **Browser**
  - Wing dashboards run in `sandbox="allow-scripts"` with a CSP that blocks every network call, form and frame. They reach Atlas only through the bridge.
  - Pictures in chat answers are shown as links, so a reply can't make the browser load a URL by itself.
  - Sign-in return paths with a backslash, tab or other control character are refused. The same rule applies to notification links.
  - Production builds publish no source maps. Dev sign-in works only on the dev server. nginx sends `frame-ancestors`, `object-src`, `base-uri` and `form-action` rules. The Caddy example sends HSTS.
  - The embed route can be framed by any site on purpose: nothing happens there until the host's token is checked against the org's allowed origins.
- **Data**
  - Each organization's learnings stay its own.
  - Personal vault values stay out of Agno's tables and can't change where a tool sends its call.
  - Tidying memories uses the workspace's own models and needs credits.
  - Storage and table caps hold under concurrent requests (a Postgres advisory lock).
  - A Razorpay payment adds credits only once.
- **Still to do:** pin Python dependencies with hashes (`pip --require-hashes`).

### Saving before responding

- **Request sessions commit before the response is sent.** Every `yield` database dependency is declared with `Depends(..., scope="function")`, so it closes and commits when the endpoint returns. FastAPI's default closes it only after the response is sent, and then a failed commit would reach the client as a 200 or 201.
- **One exception: AG-UI runs.** They stream their response, and the agent built from the session may still use it while streaming. They keep the default scope.
- **A test enforces this.** `tests/test_commit_before_response.py` fails when a new route uses a `yield` session without `scope="function"`.
- **Timestamps come back with the write.** The database sets `created_at` and `updated_at`. They are read back in the same INSERT or UPDATE (`eager_defaults`), so an endpoint can return a row it just updated.
