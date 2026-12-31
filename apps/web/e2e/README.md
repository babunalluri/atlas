# Atlas end-to-end suite

Playwright tests that drive the real web app and the real API in the installed Google Chrome.

The suite never reaches a real outside service. The API runs in **E2E mode**, where every outside call is answered on your machine by a stand-in, and the process can't open a connection to anything but itself. Chrome is sealed off the same way (see [The browser](#the-browser)).

## Run it

You need:
- a local Postgres with pgvector;
- the backend's Python with its dependencies;
- Google Chrome.

Then, from `apps/web`:

```bash
E2E_PG_HOSTPORT=localhost:5432 E2E_PG_SUPERUSER=agent_saas E2E_PG_SUPERPASS=agent_saas_dev \
E2E_PG_APP_PASSWORD=<agent_saas_app's password> ATLAS_PYTHON=python3.11 \
npm run test:e2e
```

That command runs everything: the whole suite, then the coverage guard. Don't add `--reporter`, because it replaces the guard. To run one file without the guard:

```bash
npx playwright test -c e2e/playwright.config.ts e2e/specs/access/pages-by-role.spec.ts
```

Each run does the following:
1. Recreates the `atlas_e2e` database. The script refuses any other database name.
2. Migrates it and seeds the fixed accounts.
3. Starts the API on port 7810 and a production build of the web app on 3110.
4. Runs the `harness` project first, then everything else, with `E2E_WORKERS` workers (default 4).

If you already started the two servers yourself, set `E2E_REUSE_SERVERS=1`.

### Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `E2E_PG_HOSTPORT` | `localhost:5432` | Postgres host and port |
| `E2E_PG_SUPERUSER` / `E2E_PG_SUPERPASS` | `agent_saas` / `agent_saas_dev` | Superuser; it creates the database and runs migrations |
| `E2E_PG_APP_PASSWORD` | the superuser's password | Password of `agent_saas_app`. The role belongs to the whole server, so use the password it already has |
| `ATLAS_PYTHON` | `python3` | Python with the backend installed (its locked versions: the API refuses to start with `mcp` 2.x). It also runs the sandbox manager and Python tools |
| `E2E_API_PORT` / `E2E_WEB_PORT` / `E2E_SANDBOX_PORT` | `7810` / `3110` / `7830` | Ports |
| `E2E_WORKERS` | `4` | Parallel browsers |
| `E2E_HEADED` | – | `1` shows the browser |
| `E2E_STRICT` | – | `1` fails while anything is still pending (see below) |

## What E2E mode does

E2E mode is `E2E_STANDINS=true` in the API. Settings refuse it outside development and test.

- **Stand-ins** (`apps/backend/src/app/e2e/standins.py`):
  - a scripted OpenAI-compatible model (chat, streaming, tools, JSON schemas, embeddings);
  - Slack, Telegram, Meta (WhatsApp), AgentMail, Resend, web push and Razorpay;
  - a small test website at `*.e2e.example`: pages, `/api/echo` (answers with what it was sent), an MCP server at `/mcp` (tools `lookup_order` and `cancel_order`), and redirects a test sets with the `site_redirects` fixture;
  - a Google and Microsoft sign-in provider (`app/e2e/idp.py`): the token exchange checks the code, client, redirect URI and PKCE verifier, and the ID tokens are signed with the stand-in's own key.
- **Python tools without Docker.** The suite starts the real sandbox manager (`services/sandbox-manager`, `e2e/scripts/sandbox.sh`) with `e2e/scripts/fake-docker.sh` in place of the docker CLI: `docker run` starts the sandbox's own runner as a local process, over the same protocol. There is no isolation, so it only ever runs the suite's own tool code.
- **Outbox.** Every outside call lands in the outbox, without secrets.
- **Closed network.** A host with no stand-in fails as if offline, and is recorded as `blocked`. Raw sockets reach loopback only, and name lookups resolve only stand-in hosts. `httpx` and `urllib` both go through the stand-ins.
- **Test endpoints**, mounted only in this mode:

  | Endpoint | Use |
  | --- | --- |
  | `/e2e/sign-in` | the real password check, without the per-account rate limit |
  | `/e2e/outbox` | read the recorded outside calls |
  | `/e2e/model/answers` | queue answers for the scripted model |
  | `/e2e/fixtures` | Slack profiles, received emails, AgentMail messages, web pages |
  | `/e2e/probe` | make one outside call from inside the API |
  | `/e2e/routes` | list every API route |
  | `/e2e/reset` | empty the outbox, fixtures and model queue |
  | `/e2e/accounts/new` | a new person in a new organization with no workspace yet (onboarding); `platform_admin` to let them create it |
  | `/e2e/accounts/restore` | put one seeded account back as seeded (password, active, no lockout, no linked provider, no sessions) |
  | `/e2e/idp/authorize` | the stand-in provider's sign-in page: answers where the browser goes back to |

## The browser

Chrome starts with host-resolver rules that make every name but `localhost` fail to resolve, so nothing reaches the internet, not even through a redirect. On top of that, every page the fixtures open aborts outside requests, and fails its test if it tried one (web fonts are left out quietly).

To stand in for an outside page, answer the local request that leads there. `standInProvider(context, account)` (`support/idp.ts`) does this for Google and Microsoft sign-in: it takes the API's answer to `/auth/oidc/start` and sends the browser straight back to the callback, as the provider would after the person picked an account.

### Scripting the model

The model reads the newest user message:
- `#reply TEXT` answers exactly TEXT;
- `#tool NAME {"arg": 1}` calls tool NAME with those arguments, then reports what the tool returned;
- `#slow N` before either streams the answer over N seconds (at most 30), so a run stays in progress long enough to stop it;
- anything else gets `E2E model reply: <message>`;
- a request for JSON gets the smallest value that fits its schema.

A test can also queue exact answers with `standins.queueModel([...])`: `{ text }` or `{ tool, arguments }`. The queue is shared by every test running at the same time, so give an answer `when: "<unique text>"` and put that text in the message it is for; only that message gets it. Use this where `#reply` can't reach, such as the AI helpers, whose prompts wrap your text.

## Accounts

The seed (`app/e2e/seed.py`) creates these accounts; `support/accounts.ts` mirrors them. They all use the password `E2e-Atlas-pass-2026`.

| Key | Who |
| --- | --- |
| `platformAdmin` | platform admin |
| `tenantAdmin` | Acme admin |
| `builder` | Acme builder |
| `supportL1`, `supportL2` | Acme support desk |
| `member`, `member2` | Acme members |
| `otherOrgAdmin`, `otherOrgMember` | Globex, a second organization, for isolation checks |
| `authLockout`, `authReset`, `authPassword`, `authDevices`, `authDisable`, `authSignOut`, `authGoogle`, `authMicrosoft`, `authCallback` | one per sign-in test that changes its account; each test restores its account before and after |
| `teamsMember` | Acme member for the team-assignment test: giving a person teams replaces their whole list |

A test that changes an account (its password, lockout, sessions, linked providers) uses an account of its own and calls `/e2e/accounts/restore` before and after, so the suite can run again against the same servers.

## Writing tests

Import `test` and the helpers from `support/fixtures.ts`:

| Helper | What it gives you |
| --- | --- |
| `pageAs(who)` | a signed-in browser page, as a seeded role or `{ email }` |
| `apiAs(who)` | the API as that person |
| `anonApi` | the API with no one signed in |
| `standins` | the outbox, the model queue, stand-in fixtures, and `newPerson()` |
| `expectRendered(page)` | asserts the page rendered and counts it as covered |
| `expectRedirect(page, from, to)` | asserts a page forwarded somewhere and counts `from` as covered |
| `expectAlwaysNotFound(page)` | only for a page whose code is just `notFound()`: asserts the 404 screen and counts it as covered |
| `expectSignIn(page)` | asserts the visitor was sent to sign in |

To make things to test with, use `support/build.ts`: `publishedAgent`, `publishedTeam`, `publishedFlow`, `echoTool` (an HTTP tool on the stand-in test site) and `wing`, each with a unique name. Runs answer from the scripted model, so `#reply TEXT` comes back as TEXT. `runTeam(api, teamId, message)` and `runFlow(api, flowId, message)` run a team or a flow the way the workspace chat does and return its events; `answerOf(events)` is what it answered. To act on a run while it's going (stop it, reconnect to it), `openRun(api, kind, configId, message)` starts one and reads its events as they come: `until(condition)`, `rest()`, or `drop()` to hang up. A flow streams its steps' events too, each with its own `run_id` and a `step_name`; the first event's `run_id` is the flow's.

Name the use case in the title: `test("[WINGS-003] a member opens a dashboard", ...)`.

The outbox and the model queue are shared by every test. Find your own entries by data unique to your test; don't reset them outside the harness project.

## The coverage guard

At the end of `npm run test:e2e`, `support/guard.ts` fails the run when any of the following happens:

1. **A case has no passing test.** This applies to every case in `catalogue/` whose module is `done: true`. A test names its case in the title.
2. **A test names an unknown case.** The id in its title isn't in the catalogue.
3. **A page or API route has no coverage and isn't pending.**
   - A page counts when a passing test asserted it rendered with real ids (`expectRendered` / `expectRedirect`, or `expectAlwaysNotFound` for a page that is only a 404).
   - An API route counts when it answered with 2xx or 3xx during the run.
4. **A pending entry is out of date.** It is covered now, or it no longer exists; take it off the list.

The pending lists are `coverage/pending-pages.json` and `coverage/pending-api.json`. They may only shrink, and each module's commit takes its entries off. With `E2E_STRICT=1`, anything still pending fails the run. Modules still marked `done: false` are reported as pending.

The page and route lists are read from the code (`src/routes/**/page.tsx` and the API's own route table). A new page or endpoint fails the guard until a test covers it or someone adds it to a pending list by hand, where it shows up in review.
