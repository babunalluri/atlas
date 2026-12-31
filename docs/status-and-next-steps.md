# Status and next steps

Where the `feat/command-wings` branch stopped, and what is left to do. Last updated 2026-12-31.

## Where it stopped

The branch has two finished pieces of work:

1. **Command parity.** Atlas now has every module of the Ozonetel Command Admin feature document, in the document's order: Dashboard, Wings, Tasks (folded into Teams and Flows), Agents, Tools, LLMs, Activities, Support Tickets, Schedules, Notifications, Alerts, Integrations, Training, Knowledge Bases, Impressions, Storages, Memory, Users, API Keys, Secrets & Variables, Organizations, Platform Secrets, AgentMail, Support Mode and Onboarding. Slack Apps was skipped by decision: per-organization Slack bindings already cover it. A whole-branch security review was done, and every finding was fixed with a regression test (see "Security review fixes" in the README).
2. **The end-to-end suite** (`apps/web/e2e`, see its README). There is a Playwright spec for every module in `e2e/catalogue`, and every catalogue module is marked `done: true`. The last module written was **isolation** (commit `ff457bb`).

The last full run, on 2026-12-30:
- **Tests:** 913 passed and 5 failed. All 5 passed when rerun alone (see [Known flaky tests](#known-flaky-tests)).
- **Coverage guard:** all 80 pages and 492 of 499 API routes are covered.
- **Backend unit tests:** 766 pass.

Nothing has been deployed. Every check has run on a local machine only.

### Bugs the suite found and fixed

Each fix has its own commit and a regression test:
- **A2A and AG-UI interfaces:** any member could run any published agent or team, with no access or credit check. AG-UI also always answered 503. Atlas now runs AG-UI itself, as the signed-in person.
- **`GET /public/agents/{slug}`:** now limited to builders.
- **Embed sign-in:** signing in from an `/embed/` page now returns to that page.
- **Free credits:**
  - The test payment provider worked outside development.
  - Organization admins could add credits or a plan to their own organization's wallet without paying.
  - A payment of any amount started a plan.
- **Person wallets:** an admin could read, grant to, subscribe or check out a wallet for any user id, including people outside their organization. Those ids now get 404.

Earlier modules fixed more: approvals crashing, duplicate slugs causing 500s, members getting 404 on team pages, a refresh race, cross-organization workspace URLs, inactive organizations, approved tool calls failing on continuation, and others. See `git log`.

## Where to continue

In order:

1. **Answer the open product questions** below. Two of them change code.
2. **Review and merge** `feat/command-wings` into `master`. The branch is large: about 150 commits across roughly 1,000 files. Review it with the E2E suite green.
3. **Do the follow-ups** listed below, in whatever order the product needs.
4. **Plan the first deployment.** Read [Not verified against real services](#not-verified-against-real-services) first: those checks belong in staging.

## Open product questions

- **Workspace chat sessions are kept only in the browser.** The "×" in the session list never calls `DELETE /api/sessions`, so the session stays on the server. Reopening an old session shows the welcome text, not the conversation. Decide whether the list should come from the server and the "×" should delete there.
- **A2A and AG-UI runs leave no trace or activity.** Runs through these interfaces don't appear in Activities. Decide whether they should, as chat, API and wing runs do.

## Follow-ups

### API routes no test covers yet (7)

These are listed in `apps/web/e2e/coverage/pending-api.json`:

| Route | Why it has no test |
| --- | --- |
| `GET /docs`, `GET /docs/oauth2-redirect`, `GET /redoc`, `GET /openapi.json` | FastAPI's generated docs. Either cover them with a smoke test, or turn them off outside development. |
| `GET /public/t/{tenant_slug}/agents/{agent_slug}` and `POST …/runs` | Stub routes that always answer 404. Remove them, or build public agents. |
| `POST /admin/channels/{binding_id}/telegram-webhook` | Registering a webhook needs a public https URL, which the local suite doesn't have. |

### Left out on purpose (build these if they are wanted)

- **Tools:**
  - stdio MCP servers, because they run host commands;
  - custom tools with more than one file, which needs sandbox changes;
  - version history for tools other than Python;
  - `{{pv.NAME}}` templating in HTTP tool headers.
- **LLMs:** Bedrock and Vertex providers, the Coding Agent flag, and price lookup. Base URLs must be allowlisted HTTPS, so a local Ollama endpoint over http doesn't work.
- **Activities:** run artifacts and an Outcome column, because nothing stores run files or evaluates runs yet.
- **Support:** a support chat page, and notifications for new or escalated tickets.
- **Schedules:** Command's "sensitive task" rule.
- **Integrations:** Command's MCP OAuth provider token injection, and the Relay webhook URL.
- **Memory:** memory approvers who are not admins.
- **Users:** Command's Department Admin role.
- **Built-in platform tools** don't read platform variables yet.
- **Supply chain:** `pip install --require-hashes`. Computing the hashes needs downloads from PyPI.

### Not verified against real services

The suite uses stand-ins and never reaches an outside service. Check each of these once in a staging environment with real accounts:
- real LLM calls and OpenAI embeddings: training analysis, impressions, memory extraction and knowledge embeddings;
- Google and Microsoft sign-in, organization SAML and OIDC identity providers, and an embed host's verify URL;
- Gmail, Outlook and LinkedIn connections;
- Slack, Telegram, WhatsApp (Meta) and AgentMail;
- Razorpay payments and webhooks;
- delivery of web push notifications and email (Resend);
- a website crawl;
- Python tools in a real Docker sandbox, including `self.storage`.

### Known flaky tests

These fail sometimes in the full parallel run, when the machine is under load, and pass alone:
- `access/pages-by-role` (page timeouts);
- `training`;
- TEAMS-010.

Before relying on the suite in CI, give them more time or fewer parallel workers.

## How to resume locally

The commands are in `apps/web/e2e/README.md`. In short, from `apps/web`:

```bash
# Postgres 17 with pgvector, on any port; this setup used 55433
E2E_PG_HOSTPORT=localhost:55433 E2E_PG_SUPERPASS= E2E_PG_APP_PASSWORD=<app password> \
ATLAS_PYTHON=python3.11 npm run test:e2e          # whole suite + coverage guard, about 17 minutes
```

- Use Node 20 or later.
- Backend unit tests: from `apps/backend`, run `python3.11 -m pytest -q`.
- When a module gains a page or route, cover it in a spec. The coverage guard fails the run until something exercises it.
