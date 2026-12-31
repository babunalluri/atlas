/**
 * Channels: a published team or flow answers people on Slack, Telegram, WhatsApp and
 * email. Each webhook proves where it came from (Slack's signing secret, Telegram's
 * per-binding secret header, Meta's X-Hub-Signature-256, Resend's Svix signature) and
 * is refused otherwise; each event is taken once; bodies over 1 MB are refused. Slack
 * people may run as the organization's member with the same confirmed email, and an
 * email sender whose mail passed DMARC becomes a verified customer. Slack, Telegram,
 * Meta and Resend are the stand-ins; how the bindings are made in the admin app is in
 * INTEGRATIONS-007.
 */
import { createHmac } from "node:crypto";

import type { APIRequestContext } from "@playwright/test";

import type { Api, OutboxEntry, Standins } from "../../support/api";
import { addPerson, publishedAgent, publishedFlow, publishedTeam, unique, wing, workspaceOfOne } from "../../support/build";
import { INBOUND_DOMAIN, RESEND_WEBHOOK_SECRET, TRUSTED_MAIL_SERVER } from "../../support/env";
import { API_URL, expect, test } from "../../support/fixtures";

type Binding = { id: string; provider: string; webhook_url: string; active: boolean; external_config: Record<string, unknown> };
type ChannelPerson = { slack_user: string; name: string | null; email: string | null; status: string; member_name: string | null };
type Customer = { id: string; email: string; display_name: string; email_verified_at: string | null; is_active: boolean };
type Answer = { status: number; body: Record<string, unknown> | null };

const MEMBERS_ONLY = "This assistant answers members of this organization only. If you are one, ask an admin to check that your Atlas account uses the same email as Slack.";

/** A workspace with a published team (and flow) open to the public, and a way to bind them. */
async function setUp(standins: Standins, apiAs: Parameters<typeof workspaceOfOne>[1]) {
  const ws = await workspaceOfOne(standins, apiAs);
  const tag = unique("c").slice(-6).replace(/-/g, "");
  const agent = await publishedAgent(ws.api, `Desk ${tag}`);
  const team = await publishedTeam(ws.api, agent.id, `Front ${tag}`);
  await ws.api.patch(`/admin/teams/${team.id}`, { public_access: true });
  const credential = async (provider: string, value: string) =>
    (await ws.api.post<{ id: string }>("/admin/credentials", { name: `${provider} ${unique("cr").slice(-6)}`, provider, value }, 201)).id;
  const bind = async (provider: string, value: string, external_config: Record<string, unknown> = {}, target: { type: "team" | "workflow"; id: string } = { type: "team", id: team.id }) =>
    ws.api.post<Binding>("/admin/channels", { provider, credential_id: await credential(provider, value), target_type: target.type, target_config_id: target.id, external_config }, 201);
  return { ws, tag, agent, team, bind };
}

async function post(request: APIRequestContext, url: string, body: string, headers: Record<string, string> = {}): Promise<Answer> {
  const response = await request.post(url, { data: body, headers: { "content-type": "application/json", ...headers } });
  const text = await response.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = null;
  }
  return { status: response.status(), body: parsed };
}

function slackHeaders(secret: string, body: string, at = Math.floor(Date.now() / 1000)): Record<string, string> {
  const digest = createHmac("sha256", secret).update(`v0:${at}:${body}`).digest("hex");
  return { "x-slack-request-timestamp": String(at), "x-slack-signature": `v0=${digest}` };
}

function telegramSecret(botToken: string, bindingId: string): string {
  return createHmac("sha256", botToken).update(`atlas-telegram-webhook:${bindingId}`).digest("hex");
}

function metaSignature(appSecret: string, body: string): string {
  return `sha256=${createHmac("sha256", appSecret).update(body).digest("hex")}`;
}

function svixHeaders(secret: string, body: string): Record<string, string> {
  const id = `msg_${unique("s")}`;
  const at = String(Math.floor(Date.now() / 1000));
  const digest = createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64")).update(`${id}.${at}.${body}`).digest("base64");
  return { "svix-id": id, "svix-timestamp": at, "svix-signature": `v1,${digest}` };
}

function textOf(entry: OutboxEntry): string {
  const body = entry.body as { text?: unknown } | null;
  return typeof body?.text === "string" ? body.text : JSON.stringify(entry.body);
}

async function quietly(ms = 1_500): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

test.describe("Slack", () => {
  test("[CHANNELS-001] a Slack event signed with the binding's secret is answered in its channel; anything else is refused or let be", async ({ standins, apiAs, request }) => {
    const { ws, tag, bind } = await setUp(standins, apiAs);
    const signing = `e2e-signing-${tag}`;
    const bot = `xoxb-e2e-${tag}`;
    const binding = await bind("slack", `${signing}|${bot}`, { team_id: `T${tag}` });
    expect(binding.webhook_url).toBe(`${API_URL}/public/webhooks/slack?tenant=${ws.slug}&binding_id=${binding.id}`);
    const event = (extra: Record<string, unknown> = {}, outer: Record<string, unknown> = {}) =>
      JSON.stringify({ type: "event_callback", team_id: `T${tag}`, api_app_id: `A${tag}`, event_id: `Ev${unique("e")}`, event: { type: "message", user: `U${tag}`, channel: `C${tag}`, channel_type: "channel", text: `Where are we? #reply Slack ${tag} answered.`, ...extra }, ...outer });

    // Slack's URL check is answered without a signature.
    expect(await post(request, binding.webhook_url, JSON.stringify({ type: "url_verification", challenge: `ch-${tag}` }))).toEqual({ status: 200, body: { challenge: `ch-${tag}` } });

    // Signed: answered in the channel, with the bot token.
    const body = event();
    expect(await post(request, binding.webhook_url, body, slackHeaders(signing, body))).toEqual({ status: 200, body: { ok: true, queued: true } });
    const posted = await standins.waitFor("slack", (e) => e.note === "chat.postMessage" && textOf(e) === `Slack ${tag} answered.`, 30_000);
    expect(posted.body).toEqual({ channel: `C${tag}`, text: `Slack ${tag} answered.` });
    expect(posted.authorization).toBe(true);
    // In guests mode nobody is looked up.
    expect((await standins.outbox("slack")).some((e) => e.query.user === `U${tag}`)).toBe(false);

    // Refused: no signature, a wrong one, a stale one, a changed body.
    const refused = event({ text: `#reply Refused ${tag}` });
    expect(await post(request, binding.webhook_url, refused)).toEqual({ status: 401, body: { detail: "Missing Slack signature headers" } });
    expect(await post(request, binding.webhook_url, refused, slackHeaders("not-the-secret", refused))).toEqual({ status: 401, body: { detail: "Invalid Slack signature" } });
    expect(await post(request, binding.webhook_url, refused, slackHeaders(signing, refused, Math.floor(Date.now() / 1000) - 600))).toEqual({ status: 401, body: { detail: "Stale Slack request" } });
    expect(await post(request, binding.webhook_url, refused.replace("Refused", "Changed"), slackHeaders(signing, refused))).toEqual({ status: 401, body: { detail: "Invalid Slack signature" } });

    // Taken in but not answered: the bot itself, edits, other events, nothing said, no one.
    for (const [extra, ignored] of [
      [{ bot_id: "B1" }, "bot"],
      [{ subtype: "message_changed" }, "bot"],
      [{ type: "reaction_added" }, "event"],
      [{ text: "   " }, "empty"],
      [{ user: "" }, "no_user"],
    ] as const) {
      const quiet = event({ ...extra, text: "text" in extra ? extra.text : `#reply Ignored ${tag}` });
      expect((await post(request, binding.webhook_url, quiet, slackHeaders(signing, quiet))).body).toEqual({ ok: true, ignored });
    }

    // Not this binding: turned off, unknown, another workspace's slug.
    const signed = event({ text: `#reply Nowhere ${tag}` });
    const headers = slackHeaders(signing, signed);
    expect((await post(request, `${API_URL}/public/webhooks/slack?tenant=${ws.slug}&binding_id=${crypto.randomUUID()}`, signed, headers)).status).toBe(404);
    expect((await post(request, `${API_URL}/public/webhooks/slack?tenant=acme&binding_id=${binding.id}`, signed, headers)).status).toBe(404);
    expect((await post(request, `${API_URL}/public/webhooks/slack?tenant=no-such-${tag}&binding_id=${binding.id}`, signed, headers))).toEqual({ status: 404, body: { detail: "Tenant not found" } });
    await ws.api.patch(`/admin/channels/${binding.id}`, { active: false });
    expect(await post(request, binding.webhook_url, signed, headers)).toEqual({ status: 404, body: { detail: "Channel binding not found" } });
    await quietly();
    const said = (await standins.outbox("slack")).filter((e) => e.note === "chat.postMessage").map(textOf);
    expect(said.filter((text) => text.includes(tag))).toEqual([`Slack ${tag} answered.`]);
  });

  test("[CHANNELS-002] Slack people: guests, members matched by confirmed email in direct messages, or members only", async ({ standins, apiAs, request }) => {
    const { ws, tag, team, bind } = await setUp(standins, apiAs);
    const mia = await addPerson(ws.api, apiAs, "end_user", "Mia");
    const signing = `e2e-signing-${tag}`;
    const workspace = `T${tag}`;
    const user = (id: string, email: string, extra: Record<string, unknown> = {}) => ({ id, team_id: workspace, is_email_confirmed: true, profile: { email, real_name: `Slack ${id}` }, ...extra });
    const ids = { admin: `UA${tag}`, mia: `UM${tag}`, stranger: `US${tag}`, other: `UO${tag}`, unconfirmed: `UU${tag}` };
    await standins.fixtures({
      slack_users: {
        [ids.admin]: user(ids.admin, ws.person.email.toUpperCase()),
        [ids.mia]: user(ids.mia, mia.email),
        [ids.stranger]: user(ids.stranger, `stranger-${tag}@e2e.example`),
        [ids.other]: user(ids.other, mia.email, { team_id: `TOTHER${tag}` }),
        [ids.unconfirmed]: user(ids.unconfirmed, mia.email, { is_email_confirmed: false }),
      },
    });
    const binding = await bind("slack", `${signing}|xoxb-e2e-${tag}`, { team_id: workspace, people: "match" });
    const seen = new Set<number>();
    let n = 0;
    async function say(from: string, direct: boolean, answer: string) {
      n += 1;
      const body = JSON.stringify({ type: "event_callback", team_id: workspace, api_app_id: `A${tag}`, event_id: `Ev${tag}${n}`, event: { type: "message", user: from, channel: `${direct ? "D" : "C"}${tag}${from}`, channel_type: direct ? "im" : "channel", text: `#reply ${answer}` } });
      expect((await post(request, binding.webhook_url, body, slackHeaders(signing, body))).body).toEqual({ ok: true, queued: true });
      return (await standins.waitFor("slack", (e) => e.note === "chat.postMessage" && (e.body as { channel?: string }).channel === `${direct ? "D" : "C"}${tag}${from}` && (textOf(e) === answer || textOf(e) === MEMBERS_ONLY) && !seen.has(e.id), 30_000));
    }
    const reply = async (from: string, direct: boolean, answer: string) => {
      const entry = await say(from, direct, answer);
      seen.add(entry.id);
      return textOf(entry);
    };
    const sessionsOf = async (api: Api) => (await api.get<unknown[]>(`/api/sessions?target_type=team&target_id=${team.id}`)).length;

    // Slack is not an Atlas sign-in: a matched person has member rights only, so even
    // the admin needs the team through a wing.
    await wing(ws.api, { members: [{ target_type: "team", config_id: team.id }], users: [ws.id] });
    // Match: a direct message from the admin (same email, any case) runs as the admin.
    expect(await reply(ids.admin, true, `As admin ${tag}`)).toBe(`As admin ${tag}`);
    expect(await sessionsOf(ws.api)).toBe(1);
    // In a channel others read the answer: it runs as a guest, and Slack isn't asked who it is.
    const lookups = (await standins.outbox("slack")).filter((e) => e.query.user === ids.admin).length;
    expect(await reply(ids.admin, false, `In channel ${tag}`)).toBe(`In channel ${tag}`);
    expect(await sessionsOf(ws.api)).toBe(1);
    expect((await standins.outbox("slack")).filter((e) => e.query.user === ids.admin)).toHaveLength(lookups);
    // A member who can't use the team, and a stranger: answered as guests.
    expect(await reply(ids.mia, true, `Mia as guest ${tag}`)).toBe(`Mia as guest ${tag}`);
    expect(await reply(ids.stranger, true, `Stranger as guest ${tag}`)).toBe(`Stranger as guest ${tag}`);
    expect(await sessionsOf(await apiAs({ email: mia.email }))).toBe(0);

    // Members only: strangers, people of another Slack workspace, unconfirmed emails and
    // members without access are turned away.
    await ws.api.patch(`/admin/channels/${binding.id}`, { external_config: { team_id: workspace, people: "members" } });
    for (const from of [ids.stranger, ids.other, ids.unconfirmed, ids.mia]) {
      expect(await reply(from, true, `Members only ${tag} ${from}`)).toBe(MEMBERS_ONLY);
    }
    // A member is answered in a channel too (as a guest there).
    expect(await reply(ids.admin, false, `Admin in channel ${tag}`)).toBe(`Admin in channel ${tag}`);
    // Given the team through a wing, Mia runs as herself.
    await wing(ws.api, { members: [{ target_type: "team", config_id: team.id }], users: [mia.id] });
    expect(await reply(ids.mia, true, `Mia as member ${tag}`)).toBe(`Mia as member ${tag}`);
    expect(await sessionsOf(await apiAs({ email: mia.email }))).toBe(1);

    // Who wrote, and who each one runs as now.
    const people = await ws.api.get<ChannelPerson[]>(`/admin/channels/${binding.id}/people`);
    const status = Object.fromEntries(people.map((p) => [p.slack_user, p.status]));
    expect(status).toEqual({ [ids.admin]: "member", [ids.mia]: "member", [ids.stranger]: "not_a_member", [ids.other]: "other_workspace", [ids.unconfirmed]: "unconfirmed_email" });
    expect(people.find((p) => p.slack_user === ids.mia)).toMatchObject({ email: mia.email, member_name: mia.name, name: `Slack ${ids.mia}` });
    // Turned off in Atlas, Mia is a member no more.
    await ws.api.patch(`/admin/users/${mia.membershipId}`, { is_active: false });
    expect((await ws.api.get<ChannelPerson[]>(`/admin/channels/${binding.id}/people`)).find((p) => p.slack_user === ids.mia)!.status).toBe("not_a_member");
    expect(await reply(ids.mia, true, `Mia turned off ${tag}`)).toBe(MEMBERS_ONLY);
    await ws.api.refused("GET", `/admin/channels/${crypto.randomUUID()}/people`, 404);
    await (await apiAs("tenantAdmin")).refused("GET", `/admin/channels/${binding.id}/people`, 404);
  });
});

test.describe("Telegram and WhatsApp", () => {
  test("[CHANNELS-003] Telegram: only calls carrying the binding's secret are taken, and answered in the chat", async ({ standins, apiAs, request }) => {
    const { ws, tag, agent, bind } = await setUp(standins, apiAs);
    const botToken = `12345${tag.length}:e2e-bot-${tag}`;
    const flow = await publishedFlow(ws.api, agent.id, `Intake ${tag}`);
    const binding = await bind("telegram", botToken, {}, { type: "workflow", id: flow.id });
    const other = await bind("telegram", `9999:other-bot-${tag}`);
    const secret = telegramSecret(botToken, binding.id);
    const update = (message: Record<string, unknown>, id = Math.floor(Math.random() * 1e9)) => JSON.stringify({ update_id: id, message: { message_id: 1, from: { id: 4242, is_bot: false }, chat: { id: 4242 }, text: `#reply Telegram ${tag} answered.`, ...message } });

    // Connecting the webhook tells Telegram the secret; it needs the API's public https address.
    const connect = await ws.api.raw("POST", `/admin/channels/${binding.id}/telegram-webhook`);
    expect(connect.status()).toBe(400);
    expect((await connect.json()).detail).toBe("Telegram only calls https addresses: set API_PUBLIC_URL to the API's public https URL");
    const notABot = await bind("telegram", "no-colon-here");
    expect((await (await ws.api.raw("POST", `/admin/channels/${notABot.id}/telegram-webhook`)).json()).detail).toBe("The credential doesn't look like a Telegram bot token");
    const slack = await bind("slack", `s|xoxb-${tag}`);
    await ws.api.refused("POST", `/admin/channels/${slack.id}/telegram-webhook`, 404);
    await (await apiAs("tenantAdmin")).refused("POST", `/admin/channels/${binding.id}/telegram-webhook`, 404);

    // With the secret: answered in the chat, by the flow.
    const id = Math.floor(Math.random() * 1e9);
    const body = update({}, id);
    expect(await post(request, binding.webhook_url, body, { "x-telegram-bot-api-secret-token": secret })).toEqual({ status: 200, body: { ok: true, queued: true } });
    const sent = await standins.waitFor("telegram", (e) => e.note === "sendMessage" && textOf(e) === `Telegram ${tag} answered.`, 30_000);
    expect(sent.body).toEqual({ chat_id: "4242", text: `Telegram ${tag} answered.` });
    // The outbox never keeps the bot token.
    expect(sent.path).toBe("/bot<token>/sendMessage");
    // The same update again is taken once.
    expect((await post(request, binding.webhook_url, body, { "x-telegram-bot-api-secret-token": secret })).body).toEqual({ ok: true, duplicate: true });

    // Without the secret, or with another binding's.
    const refused = update({ text: `#reply Refused ${tag}` });
    expect(await post(request, binding.webhook_url, refused)).toEqual({ status: 401, body: { detail: "Invalid Telegram secret" } });
    expect((await post(request, binding.webhook_url, refused, { "x-telegram-bot-api-secret-token": telegramSecret(`9999:other-bot-${tag}`, other.id) })).status).toBe(401);
    expect((await post(request, other.webhook_url, refused, { "x-telegram-bot-api-secret-token": secret })).status).toBe(401);
    // Taken in but not answered.
    for (const [message, ignored] of [
      [{ text: "" }, "empty"],
      [{ from: { id: 1, is_bot: true } }, "bot"],
      [{ chat: {}, from: {} }, "no_chat"],
    ] as const) {
      expect((await post(request, binding.webhook_url, update(message), { "x-telegram-bot-api-secret-token": secret })).body).toEqual({ ok: true, ignored });
    }
    await quietly();
    expect((await standins.outbox("telegram")).filter((e) => e.note === "sendMessage" && textOf(e).includes(tag)).map(textOf)).toEqual([`Telegram ${tag} answered.`]);
  });

  test("[CHANNELS-004] WhatsApp: Meta's verification needs the binding's verify token, and messages need Meta's signature", async ({ standins, apiAs, request }) => {
    const { tag, bind } = await setUp(standins, apiAs);
    const appSecret = `e2e-app-secret-${tag}`;
    const phone = `1555${Math.floor(Math.random() * 1e6)}`;
    const verifyToken = `e2e-verify-${tag}-token`;
    const binding = await bind("whatsapp", `e2e-access-${tag}|${appSecret}`, { phone_number_id: phone, verify_token: verifyToken });
    const noSecret = await bind("whatsapp", `e2e-access-only-${tag}`, { phone_number_id: `${phone}9` });

    // Verification.
    const verify = (query: string) => request.get(`${binding.webhook_url}&${query}`);
    const challenged = await verify(`hub.mode=subscribe&hub.verify_token=${verifyToken}&hub.challenge=chal-${tag}`);
    expect(challenged.status()).toBe(200);
    expect(await challenged.text()).toBe(`chal-${tag}`);
    expect((await verify(`hub.mode=subscribe&hub.verify_token=wrong-token-${tag}&hub.challenge=1`)).status()).toBe(403);
    expect((await verify(`hub.mode=unsubscribe&hub.verify_token=${verifyToken}&hub.challenge=1`)).status()).toBe(400);
    expect((await verify(`hub.mode=subscribe&hub.verify_token=${verifyToken}`)).status()).toBe(400);
    // A binding without a verify token can't be verified.
    expect((await request.get(`${noSecret.webhook_url}&hub.mode=subscribe&hub.verify_token=${verifyToken}&hub.challenge=1`)).status()).toBe(403);

    const message = (text: string, extra: Record<string, unknown> = {}, phoneId = phone) =>
      JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "WABA", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: phoneId }, messages: [{ from: "919800000001", id: `wamid.${unique("w")}`, type: "text", text: { body: text }, ...extra }] } }] }] });
    const body = message(`Hello #reply WhatsApp ${tag} answered.`);
    expect(await post(request, binding.webhook_url, body, { "x-hub-signature-256": metaSignature(appSecret, body) })).toEqual({ status: 200, body: { ok: true, queued: 1 } });
    const sent = await standins.waitFor("meta", (e) => JSON.stringify(e.body).includes(`WhatsApp ${tag} answered.`), 30_000);
    expect(sent.path).toBe(`/v19.0/${phone}/messages`);
    expect(sent.authorization).toBe(true);
    expect(sent.body).toEqual({ messaging_product: "whatsapp", to: "919800000001", type: "text", text: { body: `WhatsApp ${tag} answered.` } });
    // Taken once.
    expect((await post(request, binding.webhook_url, body, { "x-hub-signature-256": metaSignature(appSecret, body) })).body).toEqual({ ok: true, ignored: "no_message" });

    // Refused: unsigned, wrongly signed, changed, or a binding with no app secret at all.
    const refused = message(`#reply Refused ${tag}`);
    expect(await post(request, binding.webhook_url, refused)).toEqual({ status: 401, body: { detail: "Invalid WhatsApp signature" } });
    expect((await post(request, binding.webhook_url, refused, { "x-hub-signature-256": metaSignature("wrong", refused) })).status).toBe(401);
    expect((await post(request, binding.webhook_url, refused.replace("Refused", "Changed"), { "x-hub-signature-256": metaSignature(appSecret, refused) })).status).toBe(401);
    const forNoSecret = message(`#reply No secret ${tag}`, {}, `${phone}9`);
    expect((await post(request, noSecret.webhook_url, forNoSecret, { "x-hub-signature-256": metaSignature("", forNoSecret) })).status).toBe(401);
    // Not for this number, not text: let be.
    for (const quiet of [message(`#reply Other number ${tag}`, {}, "1999"), message("", { type: "image", image: { id: "1" } })]) {
      expect((await post(request, binding.webhook_url, quiet, { "x-hub-signature-256": metaSignature(appSecret, quiet) })).body).toEqual({ ok: true, ignored: "no_message" });
    }
    await quietly();
    expect((await standins.outbox("meta")).filter((e) => JSON.stringify(e.body).includes(tag)).map((e) => (e.body as { text: { body: string } }).text.body)).toEqual([`WhatsApp ${tag} answered.`]);
  });
});

test.describe("email", () => {
  test("[CHANNELS-005] inbound email to a team's address: a DMARC-authenticated sender becomes a verified customer, anyone else is a guest", async ({ standins, apiAs, request }) => {
    const { ws, tag, team } = await setUp(standins, apiAs);
    const address = `team-${ws.slug}.${team.slug}@${INBOUND_DOMAIN}`;
    expect(await (await request.get(`${API_URL}/public/email/address?tenant_slug=${ws.slug}&kind=team&resource_slug=${team.slug}`)).json()).toEqual({ address, inbound_domain: INBOUND_DOMAIN });
    expect((await request.get(`${API_URL}/public/email/address?tenant_slug=${ws.slug}&kind=agent&resource_slug=x`)).status()).toBe(400);
    const verified = `ada-${tag}@ada.e2e.example`;
    const guest = `bo-${tag}@bo.e2e.example`;
    const dmarc = (sender: string, result = "pass", server = TRUSTED_MAIL_SERVER) => ({ "Authentication-Results": `${server}; spf=pass smtp.mailfrom=${sender.split("@")[1]}; dmarc=${result} header.from=${sender.split("@")[1]}` });
    const mail = (from: string, text: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ type: "email.received", data: { email_id: `em_${unique("m")}`, from, to: [address], subject: `Question ${tag}`, message_id: `<q-${unique("q")}@mail.e2e.example>`, text, headers: dmarc(from), ...extra } });
    const send = (body: string) => post(request, `${API_URL}/public/webhooks/resend`, body, svixHeaders(RESEND_WEBHOOK_SECRET, body));
    const reply = (text: string) => standins.waitFor("resend", (e) => e.note === "send" && textOf(e) === text, 30_000);

    // Authenticated: answered by email, in the thread, and the sender is now a verified customer.
    const first = mail(verified, `Hello #reply Email ${tag} answered.`);
    expect(await send(first)).toEqual({ status: 200, body: { ok: true, kind: "team", tenant: ws.slug, resource: team.slug, paused: false } });
    const answered = await reply(`Email ${tag} answered.`);
    const messageId = (JSON.parse(first) as { data: { message_id: string } }).data.message_id;
    expect(answered.body).toMatchObject({ to: [verified], subject: `Re: Question ${tag}`, headers: { "In-Reply-To": messageId, References: messageId }, from: `noreply@${INBOUND_DOMAIN}` });
    // Taken once.
    expect((await send(first)).body).toEqual({ ok: true, duplicate: true });
    const customers = await ws.api.get<Customer[]>("/admin/customers");
    const ada = customers.find((c) => c.email === verified)!;
    expect(ada.email_verified_at).not.toBeNull();
    expect(await ws.api.get<Customer>(`/admin/customers/${ada.id}`)).toMatchObject({ email: verified, is_active: true });
    expect((await ws.api.patch<Customer>(`/admin/customers/${ada.id}`, { display_name: `Ada ${tag}` })).display_name).toBe(`Ada ${tag}`);
    await ws.api.refused("GET", `/admin/customers/${crypto.randomUUID()}`, 404);
    await (await apiAs("tenantAdmin")).refused("GET", `/admin/customers/${ada.id}`, 404);
    await (await addPerson(ws.api, apiAs, "end_user", "Cy")).api.refused("GET", "/admin/customers", 403);

    // Not authenticated: DMARC failed, an untrusted mail server, or a From line for
    // another domain: answered as a guest, never made a customer.
    for (const [from, headers, n] of [
      [guest, dmarc(guest, "fail"), 1],
      [guest, dmarc(guest, "pass", "mx.elsewhere.example"), 2],
      [guest, { "Authentication-Results": `${TRUSTED_MAIL_SERVER}; dmarc=pass header.from=ada.e2e.example` }, 3],
    ] as const) {
      expect((await send(mail(from, `#reply Guest ${tag} ${n}`, { headers }))).status).toBe(200);
      await reply(`Guest ${tag} ${n}`);
    }
    expect((await ws.api.get<Customer[]>("/admin/customers")).map((c) => c.email)).not.toContain(guest);

    // Quoted history isn't the question; with no text, the stored email is fetched; with
    // none there either, the sender hears so.
    await send(mail(guest, `#reply Newest ${tag}\n\nOn Mon, someone wrote:\n> #reply Old ${tag}`));
    await reply(`Newest ${tag}`);
    const bareId = `em_${unique("m")}`;
    const emptyId = `em_${unique("m")}`;
    await standins.fixtures({ resend_received: { [bareId]: { text: `#reply Fetched ${tag}`, headers: dmarc(guest, "fail") }, [emptyId]: { text: "" } } });
    expect((await send(mail(guest, "", { email_id: bareId, headers: undefined }))).status).toBe(200);
    await reply(`Fetched ${tag}`);
    expect((await send(mail(guest, "", { email_id: emptyId, headers: undefined }))).body).toEqual({ ok: true, empty_body: true });
    await standins.waitFor("resend", (e) => e.note === "send" && textOf(e) === "We received your email but could not find any text to process." && JSON.stringify(e.body).includes(guest));

    // Not for us, other events, bad signatures.
    expect((await send(mail(guest, "#reply x", { to: [`someone@${INBOUND_DOMAIN}`] }))).body).toEqual({ ok: true, ignored: "unmatched_address" });
    expect((await send(JSON.stringify({ type: "email.sent", data: { email_id: "x" } }))).body).toEqual({ ok: true, ignored: "email.sent" });
    expect((await send(JSON.stringify({ type: "email.received", data: {} }))).status).toBe(400);
    const unsigned = mail(guest, `#reply Unsigned ${tag}`);
    expect((await post(request, `${API_URL}/public/webhooks/resend`, unsigned)).status).toBe(401);
    expect((await post(request, `${API_URL}/public/webhooks/resend`, unsigned, svixHeaders("whsec_d3JvbmctZTJlLXNlY3JldC1rZXk=", unsigned))).status).toBe(401);
    // A team that isn't open to the public doesn't answer email.
    await ws.api.patch(`/admin/teams/${team.id}`, { public_access: false });
    expect((await send(mail(guest, `#reply Closed ${tag}`))).status).toBe(404);
    await quietly();
    const said = (await standins.outbox("resend")).filter((e) => e.note === "send").map(textOf);
    expect(said.some((text) => text.includes(`Unsigned ${tag}`) || text.includes(`Closed ${tag}`) || text.includes(`Old ${tag}`))).toBe(false);
  });
});

test.describe("every channel", () => {
  test("[CHANNELS-006] bodies over 1 MB are refused before anything else, and each event is answered once", async ({ standins, apiAs, request }) => {
    const { tag, bind } = await setUp(standins, apiAs);
    const signing = `e2e-signing-${tag}`;
    const slack = await bind("slack", `${signing}|xoxb-e2e-${tag}`);
    const telegram = await bind("telegram", `777:e2e-${tag}`);
    const whatsapp = await bind("whatsapp", `e2e-access|e2e-secret-${tag}`, { phone_number_id: `1666${tag.length}` });
    const huge = JSON.stringify({ type: "event_callback", padding: "x".repeat(1_000_001) });
    for (const url of [slack.webhook_url, telegram.webhook_url, whatsapp.webhook_url]) {
      expect((await post(request, url, huge)).status).toBe(413);
    }
    // Just under the limit is read (and refused for its missing signature).
    const big = JSON.stringify({ type: "event_callback", padding: "x".repeat(999_000) });
    expect((await post(request, slack.webhook_url, big)).status).toBe(401);
    expect((await post(request, slack.webhook_url, "not json")).status).toBe(400);

    // Slack retries an event when the answer is slow: one answer.
    const body = JSON.stringify({ type: "event_callback", api_app_id: `A${tag}`, event_id: `EvOnce${tag}`, event: { type: "message", user: `U${tag}`, channel: `C${tag}`, text: `#reply Once ${tag}` } });
    const answers = await Promise.all([1, 2, 3].map(() => post(request, slack.webhook_url, body, slackHeaders(signing, body))));
    expect(answers.map((a) => a.body).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([{ ok: true, duplicate: true }, { ok: true, duplicate: true }, { ok: true, queued: true }]);
    await standins.waitFor("slack", (e) => e.note === "chat.postMessage" && textOf(e) === `Once ${tag}`, 30_000);
    await quietly();
    expect((await standins.outbox("slack")).filter((e) => textOf(e) === `Once ${tag}`)).toHaveLength(1);
    // The same event id from another Slack app is another event.
    const otherApp = body.replace(`A${tag}`, `B${tag}`).replace(`Once ${tag}`, `Other app ${tag}`);
    expect((await post(request, slack.webhook_url, otherApp, slackHeaders(signing, otherApp))).body).toEqual({ ok: true, queued: true });
    await standins.waitFor("slack", (e) => e.note === "chat.postMessage" && textOf(e) === `Other app ${tag}`, 30_000);
  });
});
