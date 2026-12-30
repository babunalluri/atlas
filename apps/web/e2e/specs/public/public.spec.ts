/**
 * Public surfaces: a published team or flow an admin opened to the public answers
 * anonymous chat by the organization's and its own slug (closed, unknown and agent
 * slugs are "not found"); a guest's conversation is theirs alone, can be stopped and
 * reconnected to, and can be tied to a verified email with a code sent by email. Each
 * guest and each address has its own limits. The team and flow embed pages are for
 * signed-in members (the workspace embed with host-verified sign-in is in
 * ORGANIZATIONS, the agent embed's "not found" in AGENTS). The A2A and AG-UI
 * interfaces run only what the caller may run, as the caller. Public errors name only
 * the kind of failure.
 *
 * Every public request names its own client address (`x-e2e-client-ip`, honoured only
 * with stand-ins on), so one test's flood never uses up another's limits.
 */
import type { APIRequestContext, APIResponse } from "@playwright/test";

import type { Api } from "../../support/api";
import {
  addPerson,
  answerOf,
  parseEvents,
  publishedAgent,
  publishedFlow,
  publishedTeam,
  unique,
  wing,
  workspaceOfOne,
  type Made,
  type RunEvent,
} from "../../support/build";
import { PASSWORD } from "../../support/accounts";
import { API_URL, at, expect, expectRendered, pathOf, test } from "../../support/fixtures";

type Kind = "teams" | "workflows";

function freshIp(): string {
  const byte = () => 1 + Math.floor(Math.random() * 253);
  return `198.18.${byte()}.${byte()}`;
}

function guestId(): string {
  return `g${unique("guest").replace(/[^a-zA-Z0-9_-]/g, "")}`.slice(0, 40);
}

/** A visitor of the public chat: one address, one guest id. */
function visitor(request: APIRequestContext, slug: string, ip = freshIp(), guest = guestId()) {
  const headers = { "x-e2e-client-ip": ip, "x-guest-id": guest };
  const url = (path: string) => `${API_URL}/public/t/${slug}${path}`;
  return {
    ip,
    guest,
    headers,
    surface: (kind: Kind | "agents", target: string) => request.get(url(`/${kind}/${target}`), { headers }),
    run: (kind: Kind | "agents", target: string, message: string, sessionId: string = crypto.randomUUID()) =>
      request.post(url(`/${kind}/${target}/runs`), { headers, multipart: { message, session_id: sessionId, stream: "true", background: "true" } }),
    /** A run read as it streams, to stop it or drop it mid-way. */
    async open(kind: Kind, target: string, message: string, sessionId: string = crypto.randomUUID()) {
      const form = new FormData();
      form.set("message", message);
      form.set("session_id", sessionId);
      const response = await fetch(url(`/${kind}/${target}/runs`), { method: "POST", headers, body: form });
      expect(response.status, response.ok ? "" : await response.text()).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      return {
        sessionId,
        async until(done: (events: RunEvent[]) => boolean): Promise<RunEvent[]> {
          while (!done(parseEvents(text))) {
            const { value, done: ended } = await reader.read();
            if (ended) break;
            text += decoder.decode(value, { stream: true });
          }
          return parseEvents(text);
        },
        async rest(): Promise<RunEvent[]> {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            text += decoder.decode(value, { stream: true });
          }
          return parseEvents(text);
        },
        drop: () => reader.cancel(),
      };
    },
    control: (kind: Kind, target: string, runId: string, action: "cancel" | "resume", sessionId: string) =>
      request.post(url(`/${kind}/${target}/runs/${runId}/${action}`), { headers, multipart: { session_id: sessionId } }),
    challenge: (email: string, sessionId: string) => request.post(url("/identity/challenge"), { headers, data: { email, session_id: sessionId } }),
    verify: (email: string, code: string, sessionId: string) => request.post(url("/identity/verify"), { headers, data: { email, code, session_id: sessionId } }),
    status: (sessionId: string) => request.get(url(`/identity/status?session_id=${encodeURIComponent(sessionId)}`), { headers }),
  };
}

async function detail(response: APIResponse): Promise<string> {
  return ((await response.json()) as { detail: string }).detail;
}

async function answered(response: APIResponse): Promise<string> {
  expect(response.status(), await (response.ok() ? Promise.resolve("") : response.text())).toBe(200);
  return answerOf(parseEvents(await response.text()));
}

/** A workspace with a published team and flow opened to the public, and a published team kept closed. */
async function setUp(standins: Parameters<typeof workspaceOfOne>[0], apiAs: Parameters<typeof workspaceOfOne>[1]) {
  const ws = await workspaceOfOne(standins, apiAs);
  const tag = unique("pu").slice(-6).replace(/-/g, "");
  const agent = await publishedAgent(ws.api, `Clerk ${tag}`);
  const team = await publishedTeam(ws.api, agent.id, `Front ${tag}`);
  const flow = await publishedFlow(ws.api, agent.id, `Intake ${tag}`);
  const closed = await publishedTeam(ws.api, agent.id, `Inside ${tag}`);
  await ws.api.patch(`/admin/teams/${team.id}`, { public_access: true });
  await ws.api.patch(`/admin/workflows/${flow.id}`, { public_access: true });
  return { ws, tag, agent, team, flow, closed };
}

test.describe("public chat", () => {
  test("[PUBLIC-001] a team or flow opened to the public answers anyone; closed, unknown and agent slugs are not found", async ({ request, standins, apiAs }) => {
    const { ws, tag, agent, team, flow, closed } = await setUp(standins, apiAs);
    const ada = visitor(request, ws.slug);

    // The page's surface: branding and the published team, nothing about how it's built.
    const surface = await ada.surface("teams", team.slug);
    expect(surface.status()).toBe(200);
    const body = (await surface.json()) as { tenant: Record<string, unknown>; team: Record<string, unknown> };
    expect(body.tenant).toMatchObject({ name: ws.name, slug: ws.slug });
    expect(body.team).toMatchObject({ id: team.id, name: team.name, slug: team.slug, welcomeMessage: `Hi, we're ${team.name}. How can our specialists help?` });
    expect(JSON.stringify(body)).not.toMatch(/instructions|model_id|credential/);
    const flowSurface = await ada.surface("workflows", flow.slug);
    expect(flowSurface.status()).toBe(200);
    expect(((await flowSurface.json()) as { workflow: Record<string, unknown> }).workflow).toMatchObject({ id: flow.id, name: flow.name, teams: [] });

    // A team that isn't open, a slug that doesn't exist, another org's slug and agents are all "not found".
    for (const response of [
      await ada.surface("teams", closed.slug),
      await ada.surface("teams", `nothing-${tag}`),
      await ada.surface("agents", agent.slug),
      await request.get(`${API_URL}/public/t/acme/teams/${team.slug}`, { headers: ada.headers }),
      await request.get(`${API_URL}/public/t/no-such-org-${tag}/teams/${team.slug}`, { headers: ada.headers }),
    ]) {
      expect(response.status()).toBe(404);
    }

    // The team answers; the same guest goes on in the same conversation.
    const sessionId = crypto.randomUUID();
    const first = await ada.run("teams", team.slug, `#reply Public ${tag} one`, sessionId);
    expect(first.headers()["x-session-id"]).toBe(sessionId);
    expect(await answered(first)).toBe(`Public ${tag} one`);
    expect(await answered(await ada.run("teams", team.slug, `#reply Public ${tag} two`, sessionId))).toBe(`Public ${tag} two`);
    // The flow answers too.
    expect(await answered(await ada.run("workflows", flow.slug, `#reply Flow ${tag} public`))).toContain(`Flow ${tag} public`);

    // Another guest can't go on in it, even from the same address.
    const bob = visitor(request, ws.slug, ada.ip);
    const taken = await bob.run("teams", team.slug, "#reply mine now", sessionId);
    expect(taken.status()).toBe(403);
    expect(await detail(taken)).toBe("Not allowed");
    // A guest can't pose as one of Atlas's own channels.
    const posing = visitor(request, ws.slug, freshIp(), "slack_T123_U456");
    expect((await posing.run("teams", team.slug, "#reply hi")).status()).toBe(400);
    // Closed teams and agents never run; an empty message is refused.
    expect((await ada.run("teams", closed.slug, "#reply hi")).status()).toBe(404);
    expect((await ada.run("agents", agent.slug, "#reply hi")).status()).toBe(404);
    expect((await ada.run("teams", team.slug, "   ")).status()).toBe(400);

    // The organization's admins see the conversation among its activities.
    await expect
      .poll(async () => (await ws.api.get<{ items: { session_id: string; status: string }[] }>(`/admin/activities?q=${encodeURIComponent(`Public ${tag} one`)}`)).items.map((i) => i.session_id), { timeout: 15_000 })
      .toContain(sessionId);

    // Closing it again: it stops answering at once.
    await ws.api.patch(`/admin/teams/${team.id}`, { public_access: false });
    expect((await ada.surface("teams", team.slug)).status()).toBe(404);
    expect((await ada.run("teams", team.slug, "#reply still?", sessionId)).status()).toBe(404);
  });

  test("[PUBLIC-001] a guest stops their own run and reconnects to one still running; nobody else can", async ({ request, standins, apiAs }) => {
    const { ws, tag, team, flow } = await setUp(standins, apiAs);
    const ada = visitor(request, ws.slug);
    const bob = visitor(request, ws.slug);

    // Stopping a team's run.
    const slow = await ada.open("teams", team.slug, `#slow 20 #reply too slow ${tag}`);
    const runId = (await slow.until((events) => events.some((e) => e.run_id))).find((e) => e.run_id)!.run_id!;
    const theirs = await bob.control("teams", team.slug, runId, "cancel", slow.sessionId);
    expect(theirs.status()).toBe(403);
    const stopped = await ada.control("teams", team.slug, runId, "cancel", slow.sessionId);
    expect(stopped.status()).toBe(200);
    expect(await stopped.json()).toMatchObject({ ok: true, run_id: runId, status: "cancelled" });
    const events = await slow.rest();
    expect(events.map((e) => e.event)).toContain("RunCancelled");
    expect(answerOf(events)).not.toBe(`too slow ${tag}`);
    expect((await ada.control("teams", team.slug, runId, "cancel", crypto.randomUUID())).status()).toBe(404);

    // Reconnecting to a team's run after the page lost it.
    const away = await ada.open("teams", team.slug, `#slow 3 #reply worth the wait ${tag}`);
    const teamRun = (await away.until((events) => events.some((e) => e.event === "RunContent"))).find((e) => e.run_id)!.run_id!;
    await away.drop();
    expect((await bob.control("teams", team.slug, teamRun, "resume", away.sessionId)).status()).toBe(403);
    const back = await ada.control("teams", team.slug, teamRun, "resume", away.sessionId);
    expect(back.status()).toBe(200);
    const rest = parseEvents(await back.text());
    expect(rest[0].event).toBe("catch_up");
    expect(rest.some((e) => /RunCompleted$/.test(e.event ?? "") && e.content === `worth the wait ${tag}`)).toBe(true);

    // The same for a flow: reconnect, then stop another.
    const flowAway = await ada.open("workflows", flow.slug, `#slow 3 #reply flow wait ${tag}`);
    const flowRun = (await flowAway.until((events) => events.some((e) => e.event === "RunContent"))).find((e) => e.run_id)!.run_id!;
    await flowAway.drop();
    expect((await bob.control("workflows", flow.slug, flowRun, "resume", flowAway.sessionId)).status()).toBe(403);
    const flowBack = await ada.control("workflows", flow.slug, flowRun, "resume", flowAway.sessionId);
    expect(flowBack.status()).toBe(200);
    expect(parseEvents(await flowBack.text()).some((e) => e.event === "RunCompleted" && e.run_id === flowRun)).toBe(true);

    const flowSlow = await ada.open("workflows", flow.slug, `#slow 20 #reply flow too slow ${tag}`);
    const slowFlowRun = (await flowSlow.until((events) => events.some((e) => e.run_id))).find((e) => e.run_id)!.run_id!;
    expect((await bob.control("workflows", flow.slug, slowFlowRun, "cancel", flowSlow.sessionId)).status()).toBe(403);
    const flowStopped = await ada.control("workflows", flow.slug, slowFlowRun, "cancel", flowSlow.sessionId);
    expect(flowStopped.status()).toBe(200);
    expect((await flowSlow.rest()).map((e) => e.event)).toContain("RunCancelled");
  });

  test("[PUBLIC-002] a guest proves an email with a code sent to it; wrong codes are counted and the code is theirs alone", async ({ request, standins, apiAs }) => {
    const { ws, tag, team } = await setUp(standins, apiAs);
    const ada = visitor(request, ws.slug);
    const email = `ada-${tag}@customer.e2e.example`;
    const sessionId = crypto.randomUUID();
    const codeSentTo = async (to: string) => {
      const sent = await standins.waitFor("resend", (e) => JSON.stringify(e.body).includes(to) && JSON.stringify(e.body).includes("verification code"));
      return /verification code is (\d{6})/.exec(JSON.stringify(sent.body))![1];
    };

    expect(await (await ada.status(sessionId)).json()).toEqual({ verified: false, end_user_id: null, email: null, display_name: null, metadata: null });
    // Not an email, or no code asked for yet.
    expect((await ada.challenge("not-an-email", sessionId)).status()).toBe(400);
    expect((await ada.verify(email, "123456", sessionId)).status()).toBe(404);

    // A code is sent by email; a wrong one is refused, the right one verifies.
    const asked = await ada.challenge(email, sessionId);
    expect(asked.status()).toBe(200);
    expect(await asked.json()).toMatchObject({ email });
    const code = await codeSentTo(email);
    const wrong = code === "000000" ? "111111" : "000000";
    const refused = await ada.verify(email, wrong, sessionId);
    expect(refused.status()).toBe(400);
    expect(await detail(refused)).toBe("Invalid verification code");
    // Someone else with the code still can't use it for this conversation.
    const bob = visitor(request, ws.slug);
    expect((await bob.verify(email, code, sessionId)).status()).toBe(403);
    const verified = await ada.verify(email, code, sessionId);
    expect(verified.status()).toBe(200);
    const who = (await verified.json()) as { verified: boolean; end_user_id: string; email: string };
    expect(who).toMatchObject({ verified: true, email });
    expect(await (await ada.status(sessionId)).json()).toMatchObject({ verified: true, end_user_id: who.end_user_id, email });
    expect(await (await bob.status(sessionId)).json()).toMatchObject({ verified: false });

    // Their conversation goes on as the verified customer, whom the admins now see.
    expect(await answered(await ada.run("teams", team.slug, `#reply Verified ${tag}`, sessionId))).toBe(`Verified ${tag}`);
    const customers = await ws.api.get<{ id: string; email: string; email_verified_at: string | null }[]>("/admin/customers");
    expect(customers.find((c) => c.email === email)).toMatchObject({ id: who.end_user_id });

    // Five wrong codes and even the right one is refused until a new code is asked for.
    const other = crypto.randomUUID();
    const otherEmail = `cy-${tag}@customer.e2e.example`;
    expect((await ada.challenge(otherEmail, other)).status()).toBe(200);
    const otherCode = await codeSentTo(otherEmail);
    const bad = otherCode === "000000" ? "111111" : "000000";
    for (let n = 0; n < 5; n++) expect((await ada.verify(otherEmail, bad, other)).status()).toBe(400);
    const locked = await ada.verify(otherEmail, otherCode, other);
    expect(locked.status()).toBe(400);
    expect(await detail(locked)).toBe("Too many attempts — request a new code");
    expect(await (await ada.status(other)).json()).toMatchObject({ verified: false });
  });

  test("[PUBLIC-003] each guest and each address has its own limits, so a flood can't take the organization's runs", async ({ request, standins, apiAs }) => {
    const { ws, tag, team, closed } = await setUp(standins, apiAs);
    const ip = freshIp();
    // A guest may start 20 runs a minute (refused ones count: the limit comes first).
    const one = visitor(request, ws.slug, ip);
    for (let n = 0; n < 20; n++) expect((await one.run("teams", closed.slug, "#reply hi")).status()).toBe(404);
    const flooded = await one.run("teams", closed.slug, "#reply hi");
    expect(flooded.status()).toBe(429);
    expect(await detail(flooded)).toBe("Rate limit exceeded");
    // Other guests at that address go on, up to the address's 60 a minute.
    for (let g = 0; g < 2; g++) {
      const next = visitor(request, ws.slug, ip);
      for (let n = 0; n < 20; n++) expect((await next.run("teams", closed.slug, "#reply hi")).status()).toBe(404);
    }
    expect((await visitor(request, ws.slug, ip).run("teams", closed.slug, "#reply hi")).status()).toBe(429);
    // Anyone at another address is still answered.
    expect(await answered(await visitor(request, ws.slug).run("teams", team.slug, `#reply Elsewhere ${tag}`))).toBe(`Elsewhere ${tag}`);

    // One address may have only 4 runs going at a time.
    const busy = freshIp();
    const going = [];
    for (let n = 0; n < 4; n++) going.push(await visitor(request, ws.slug, busy).open("teams", team.slug, `#slow 15 #reply busy ${n}`));
    const fifth = await visitor(request, ws.slug, busy).run("teams", team.slug, "#reply one more");
    expect(fifth.status()).toBe(429);
    expect(await detail(fifth)).toBe("Tenant concurrency limit exceeded");
    expect(await answered(await visitor(request, ws.slug).run("teams", team.slug, `#reply Not busy ${tag}`))).toBe(`Not busy ${tag}`);
    for (const run of going) await run.drop();
    // A run that ends gives its place back.
    await expect.poll(async () => (await visitor(request, ws.slug, busy).run("teams", closed.slug, "#reply hi")).status(), { timeout: 15_000 }).toBe(404);

    // Asking for codes has its own limit too.
    const asker = visitor(request, ws.slug);
    for (let n = 0; n < 20; n++) expect((await asker.verify(`x-${tag}@e2e.example`, "123456", crypto.randomUUID())).status()).toBe(404);
    expect((await asker.verify(`x-${tag}@e2e.example`, "123456", crypto.randomUUID())).status()).toBe(429);
  });

  test("[PUBLIC-006] public errors say only the kind of failure", async ({ request, standins, apiAs }) => {
    const { ws, team, flow, closed } = await setUp(standins, apiAs);
    const ada = visitor(request, ws.slug);
    const sessionId = crypto.randomUUID();
    await answered(await ada.run("teams", team.slug, "#reply started", sessionId));

    // A conversation can't move to another team or a flow: "not available", nothing about why.
    await ws.api.patch(`/admin/teams/${closed.id}`, { public_access: true });
    for (const response of [await ada.run("teams", closed.slug, "#reply move", sessionId), await ada.run("workflows", flow.slug, "#reply move", sessionId)]) {
      expect(response.status()).toBe(400);
      expect(await response.json()).toEqual({ detail: "This assistant is not available right now" });
    }
    // Someone else's conversation: "not allowed"; a closed or missing team: "not found".
    expect(await (await visitor(request, ws.slug).run("teams", team.slug, "#reply hi", sessionId)).json()).toEqual({ detail: "Not allowed" });
    await ws.api.patch(`/admin/teams/${closed.id}`, { public_access: false });
    expect(await (await ada.run("teams", closed.slug, "#reply hi")).json()).toEqual({ detail: "Not found" });
    // Reconnecting to a conversation that never was: "not found".
    expect(await (await ada.control("teams", team.slug, crypto.randomUUID(), "resume", crypto.randomUUID())).json()).toEqual({ detail: "Not found" });
  });
});

test.describe("embed pages", () => {
  test("[PUBLIC-004] a team or flow embed is for signed-in members given it; others sign in first, closed ones aren't there", async ({ page, pageAs, standins, apiAs }) => {
    const { ws, tag, team, flow, closed } = await setUp(standins, apiAs);
    const mia = await addPerson(ws.api, apiAs, "end_user", "Mia");
    await wing(ws.api, { members: [{ target_type: "team", config_id: team.id }, { target_type: "workflow", config_id: flow.id }], users: [mia.id] });

    // Someone not signed in is asked to sign in, and comes back here after.
    await page.setExtraHTTPHeaders({ "x-forwarded-for": freshIp(), "x-e2e-client-ip": freshIp() });
    await page.goto(at(`/embed/${ws.slug}/team/${team.slug}`));
    await expect(page.getByLabel("Username or email")).toBeVisible({ timeout: 20_000 });
    await page.getByLabel("Username or email").fill(mia.email);
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).last().click();
    await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at(`/embed/${ws.slug}/team/${team.slug}`));

    const embedded = await pageAs({ email: mia.email });
    // A team not opened to the public has no embed.
    await embedded.goto(at(`/embed/${ws.slug}/team/${closed.slug}`));
    await expect(embedded.getByText("This page does not exist.")).toBeVisible();

    // Hers: a compact chat, with no list of conversations, that answers.
    const chat = async (kind: "team" | "workflow", target: Made, text: string, reply: string) => {
      await embedded.goto(at(`/embed/${ws.slug}/${kind}/${target.slug}`));
      await expectRendered(embedded);
      const box = embedded.getByPlaceholder(`Message ${target.name}…`);
      await expect(box).toBeEnabled({ timeout: 20_000 });
      await expect(embedded.getByRole("button", { name: "+ New" })).toHaveCount(0);
      await box.fill(text);
      await embedded.getByRole("button", { name: "Send", exact: true }).click();
      await expect(embedded.getByText(reply, { exact: true })).toBeVisible({ timeout: 30_000 });
    };
    await chat("team", team, `#reply Embedded ${tag}`, `Embedded ${tag}`);
    await chat("workflow", flow, `#reply Embedded flow ${tag}`, `Embedded flow ${tag}`);
  });
});

test.describe("A2A and AG-UI", () => {
  type A2AAnswer = { jsonrpc: string; id: string; result: { kind: string; role: string; parts: { kind: string; text: string }[]; contextId: string } };

  const a2a = (api: Api, kind: "agent" | "team", slug: string, text: string, sessionId: string = crypto.randomUUID()) =>
    api.raw("POST", `/interfaces/a2a/${kind}/${slug}`, {
      data: { jsonrpc: "2.0", id: "1", method: "message/send", sessionId, params: { message: { role: "user", messageId: crypto.randomUUID(), parts: [{ kind: "text", text }] } } },
    });

  const agui = (api: Api, kind: "agent" | "team", slug: string, text: string, threadId: string, extra: Record<string, unknown> = {}) =>
    api.raw("POST", `/interfaces/agui/${kind}/${slug}`, {
      data: { threadId, runId: crypto.randomUUID(), state: {}, messages: [{ id: crypto.randomUUID(), role: "user", content: text }], tools: [], context: [], forwardedProps: {}, ...extra },
    });

  function aguiText(body: string): { types: string[]; text: string } {
    const events = parseEvents(body) as unknown as { type: string; delta?: string }[];
    return { types: events.map((e) => e.type), text: events.filter((e) => e.type === "TEXT_MESSAGE_CONTENT").map((e) => e.delta ?? "").join("") };
  }

  test("[PUBLIC-005] the A2A card and runs, and AG-UI runs, for what the caller may run, as the caller", async ({ request, standins, apiAs }) => {
    const { ws, tag, agent, team, closed } = await setUp(standins, apiAs);
    const mia = await addPerson(ws.api, apiAs, "end_user", "Mia");
    await wing(ws.api, { members: [{ target_type: "team", config_id: team.id }], users: [mia.id] });

    // Signed-in only.
    for (const path of ["/interfaces/a2a/status", "/interfaces/agui/status", `/interfaces/a2a/team/${team.slug}/.well-known/agent-card.json`]) {
      expect((await request.get(`${API_URL}${path}`)).status()).toBe(401);
    }
    expect(await ws.api.get("/interfaces/a2a/status")).toEqual({ status: "available", protocol: "a2a" });
    expect(await ws.api.get("/interfaces/agui/status")).toEqual({ status: "available", protocol: "ag-ui" });

    // The card describes a published team or agent and where to send messages.
    const card = await ws.api.get<{ name: string; url: string; skills: { id: string }[] }>(`/interfaces/a2a/team/${team.slug}/.well-known/agent-card.json`);
    expect(card).toMatchObject({ name: team.name, skills: [expect.objectContaining({ id: "chat" })] });
    expect(card.url).toMatch(new RegExp(`/interfaces/a2a/team/${team.slug}$`));
    expect((await ws.api.get<{ name: string }>(`/interfaces/a2a/agent/${agent.slug}/.well-known/agent-card.json`)).name).toBe(agent.name);
    await ws.api.refused("GET", `/interfaces/a2a/team/nothing-${tag}/.well-known/agent-card.json`, 404);

    // A2A: a message in, the answer out.
    const sent = await a2a(ws.api, "team", team.slug, `#reply A2A ${tag}`);
    expect(sent.status()).toBe(200);
    const answer = (await sent.json()) as A2AAnswer;
    expect(answer).toMatchObject({ jsonrpc: "2.0", id: "1", result: { kind: "message", role: "agent" } });
    expect(answer.result.parts[0].text).toBe(`A2A ${tag}`);
    expect((await a2a(ws.api, "agent", agent.slug, `#reply Agent ${tag}`)).status()).toBe(200);
    expect((await ws.api.raw("POST", `/interfaces/a2a/team/${team.slug}`, { data: { params: { message: { parts: [] } } } })).status()).toBe(400);

    // How a published agent is built (its instructions and model) is for builders only.
    expect(await ws.api.get(`/public/agents/${agent.slug}`)).toMatchObject({ id: agent.id, slug: agent.slug, published: expect.objectContaining({ instructions: expect.any(String) }) });
    await mia.api.refused("GET", `/public/agents/${agent.slug}`, 403);

    // A member: the team given to her, and nothing else; never an agent on its own.
    expect(((await (await a2a(mia.api, "team", team.slug, `#reply Mia ${tag}`)).json()) as A2AAnswer).result.parts[0].text).toBe(`Mia ${tag}`);
    await mia.api.refused("GET", `/interfaces/a2a/team/${closed.slug}/.well-known/agent-card.json`, 403);
    expect((await a2a(mia.api, "team", closed.slug, "#reply let me in")).status()).toBe(403);
    expect((await a2a(mia.api, "agent", agent.slug, "#reply let me in")).status()).toBe(403);
    expect((await agui(mia.api, "team", closed.slug, "#reply let me in", crypto.randomUUID())).status()).toBe(403);
    expect((await agui(mia.api, "agent", agent.slug, "#reply let me in", crypto.randomUUID())).status()).toBe(403);
    // Nor someone else's conversation.
    const adminThread = crypto.randomUUID();
    expect((await a2a(ws.api, "team", team.slug, `#reply Admin thread ${tag}`, adminThread)).status()).toBe(200);
    expect((await a2a(mia.api, "team", team.slug, "#reply read it", adminThread)).status()).toBe(403);

    // AG-UI: the run streams as AG-UI events, as the signed-in person whatever the request claims.
    const thread = crypto.randomUUID();
    const streamed = await agui(mia.api, "team", team.slug, `#reply AGUI ${tag}`, thread, { forwardedProps: { user_id: ws.id } });
    expect(streamed.status()).toBe(200);
    expect(streamed.headers()["x-session-id"]).toBe(thread);
    const { types, text } = aguiText(await streamed.text());
    expect(types[0]).toBe("RUN_STARTED");
    expect(types).toContain("RUN_FINISHED");
    expect(text).toBe(`AGUI ${tag}`);
    const session = await mia.api.get<{ user_id: string; target_type: string }>(`/api/sessions/${thread}`);
    expect(session).toMatchObject({ user_id: mia.id, target_type: "team" });
    expect(aguiText(await (await agui(ws.api, "agent", agent.slug, `#reply Agent AGUI ${tag}`, crypto.randomUUID())).text()).text).toBe(`Agent AGUI ${tag}`);

    // No credits left: no runs.
    await standins.emptyCredits(ws.tenantId);
    expect((await a2a(ws.api, "team", team.slug, "#reply on credit")).status()).toBe(402);
    expect((await agui(ws.api, "team", team.slug, "#reply on credit", crypto.randomUUID())).status()).toBe(402);
  });
});
