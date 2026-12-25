/** The harness itself: the API is in E2E mode, sealed off, and its stand-ins behave. */
import { ACCOUNTS, ORGS, PASSWORD, type RoleKey } from "../../support/accounts";
import { API_URL } from "../../support/env";
import { expect, test } from "../../support/fixtures";

// These tests share the outbox and the model queue: run them one at a time.
test.describe.configure({ mode: "serial" });

async function probe(request: import("@playwright/test").APIRequestContext, data: Record<string, unknown>) {
  const response = await request.post(`${API_URL}/e2e/probe`, { data });
  expect(response.status()).toBe(200);
  return (await response.json()) as {
    ok?: boolean;
    status?: number;
    body?: unknown;
    error?: string;
    connected?: boolean;
  };
}

function chat(prompt: string, extra: Record<string, unknown> = {}) {
  return {
    url: "https://api.openai.com/v1/chat/completions",
    method: "POST",
    json: { model: "gpt-4.1-mini", messages: [{ role: "user", content: prompt }], ...extra },
  };
}

test("[HARNESS-001] every seeded account signs in and has its role", async ({ apiAs }) => {
  for (const role of Object.keys(ACCOUNTS) as RoleKey[]) {
    const account = ACCOUNTS[role];
    const api = await apiAs(role);
    const workspace = await api.get<{ slug: string; role: string }>("/admin/workspace");
    expect(workspace.slug, role).toBe(ORGS[account.org].slug);
    if (account.role) expect(workspace.role, role).toBe(account.role);
    else expect(workspace.role, role).toBe("platform_admin");
  }
});

test("[HARNESS-002] a wrong password is refused", async ({ request }) => {
  const response = await request.post(`${API_URL}/e2e/sign-in`, {
    data: { email: ACCOUNTS.member.email, password: `${PASSWORD}-wrong` },
  });
  expect(response.status()).toBe(401);
});

test("[HARNESS-003] the API can't reach the network", async ({ request, standins }) => {
  await request.post(`${API_URL}/e2e/reset`);
  const blocked = await probe(request, { url: "https://www.example.org/" });
  expect(blocked.ok).toBe(false);
  expect(blocked.error).toContain("no stand-in");
  const [entry] = await standins.outbox("blocked");
  expect(entry.host).toBe("www.example.org");
  const socket = await probe(request, { connect: "1.1.1.1:443" });
  expect(socket.connected).toBe(false);
  expect(socket.error).toContain("not allowed");
  const resolved = await probe(request, { connect: "one.one.one.one:443" });
  expect(resolved.connected).toBe(false);
});

test("[HARNESS-004] the scripted model answers like OpenAI", async ({ request, standins }) => {
  await request.post(`${API_URL}/e2e/reset`);
  type Completion = { choices: { message: { content: string | null; tool_calls?: { function: { name: string; arguments: string } }[] }; finish_reason: string }[]; usage: { total_tokens: number } };

  const plain = (await probe(request, chat("hello there"))).body as Completion;
  expect(plain.choices[0].message.content).toBe("E2E model reply: hello there");
  expect(plain.usage.total_tokens).toBeGreaterThan(0);

  const scripted = (await probe(request, chat("please #reply Exactly this."))).body as Completion;
  expect(scripted.choices[0].message.content).toBe("Exactly this.");

  const call = (await probe(request, chat('#tool lookup_order {"order_id": "A-1"}'))).body as Completion;
  expect(call.choices[0].finish_reason).toBe("tool_calls");
  expect(call.choices[0].message.tool_calls?.[0].function.name).toBe("lookup_order");
  expect(JSON.parse(call.choices[0].message.tool_calls![0].function.arguments)).toEqual({ order_id: "A-1" });

  const afterTool = (await probe(request, {
    ...chat(""),
    json: {
      model: "gpt-4.1-mini",
      messages: [
        { role: "user", content: '#tool lookup_order {"order_id": "A-1"}' },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "lookup_order", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "shipped" },
      ],
    },
  })).body as Completion;
  expect(afterTool.choices[0].message.content).toBe("Tool lookup_order said: shipped");

  await standins.queueModel([{ text: "first" }, { tool: "second_tool", arguments: { n: 2 } }]);
  expect(((await probe(request, chat("anything"))).body as Completion).choices[0].message.content).toBe("first");
  expect(((await probe(request, chat("anything"))).body as Completion).choices[0].message.tool_calls?.[0].function.name).toBe("second_tool");
  expect(((await probe(request, chat("anything"))).body as Completion).choices[0].message.content).toBe("E2E model reply: anything");

  const schema = {
    type: "object",
    properties: { title: { type: "string" }, steps: { type: "array", items: { type: "string" } }, level: { enum: ["low", "high"] } },
    required: ["title", "steps", "level"],
  };
  const structured = (await probe(request, chat("draft it", { response_format: { type: "json_schema", json_schema: { name: "x", schema } } }))).body as Completion;
  expect(JSON.parse(structured.choices[0].message.content!)).toEqual({ title: "e2e", steps: ["e2e"], level: "low" });

  const streamed = await probe(request, chat("#reply streamed words", { stream: true, stream_options: { include_usage: true } }));
  expect(String(streamed.body)).toContain('"content": "streamed "');
  expect(String(streamed.body)).toContain('"usage"');
  expect(String(streamed.body).trim().endsWith("data: [DONE]")).toBe(true);

  const embedded = (await probe(request, {
    url: "https://api.openai.com/v1/embeddings",
    method: "POST",
    json: { model: "text-embedding-3-small", input: ["refund window", "refund policy", "rocket launch"], dimensions: 64 },
  })).body as { data: { embedding: number[] }[] };
  const [a, b, c] = embedded.data.map((d) => d.embedding);
  const dot = (x: number[], y: number[]) => x.reduce((sum, v, i) => sum + v * y[i], 0);
  expect(a).toHaveLength(64);
  expect(dot(a, b)).toBeGreaterThan(dot(a, c));

  const recorded = await standins.outbox("model");
  expect(recorded.map((e) => (e.body as { last_user: string }).last_user)).toContain("hello there");
});

test("[HARNESS-005] the outside services answer and are recorded", async ({ request, standins }) => {
  await request.post(`${API_URL}/e2e/reset`);
  await standins.fixtures({
    slack_users: { U1: { id: "U1", profile: { email: "member@acme.example.com" } } },
    resend_received: { "rcv-1": { id: "rcv-1", text: "Hi" } },
  });
  const slack = await probe(request, { url: "https://slack.com/api/chat.postMessage", method: "POST", json: { channel: "C1", text: "hi" } });
  expect(slack.body).toMatchObject({ ok: true, channel: "C1" });
  const slackUser = await probe(request, { url: "https://slack.com/api/users.info?user=U1" });
  expect(slackUser.body).toMatchObject({ ok: true, user: { id: "U1" } });
  const unknownUser = await probe(request, { url: "https://slack.com/api/users.info?user=U9" });
  expect(unknownUser.body).toMatchObject({ ok: false, error: "user_not_found" });
  const telegram = await probe(request, { url: "https://api.telegram.org/bot123:SECRET/sendMessage", method: "POST", json: { chat_id: 1, text: "hi" } });
  expect(telegram.body).toMatchObject({ ok: true });
  const meta = await probe(request, { url: "https://graph.facebook.com/v19.0/555/messages", method: "POST", json: { to: "1" } });
  expect((meta.body as { messages: unknown[] }).messages).toHaveLength(1);
  const mail = await probe(request, { url: "https://api.agentmail.to/v0/inboxes/box@agentmail.to/messages/send", method: "POST", json: { to: ["a@b.c"] } });
  expect(mail.body).toMatchObject({ thread_id: "thr_box@agentmail.to" });
  const sent = await probe(request, { url: "https://api.resend.com/emails", method: "POST", json: { to: ["a@b.c"], subject: "S" } });
  expect((sent.body as { id: string }).id).toMatch(/^e2e-email-/);
  const received = await probe(request, { url: "https://api.resend.com/emails/receiving/rcv-1" });
  expect(received.body).toMatchObject({ id: "rcv-1" });
  const push = await probe(request, { url: "https://fcm.googleapis.com/fcm/send/abc", method: "POST", json: {} });
  expect(push.status).toBe(201);
  const order = await probe(request, { url: "https://api.razorpay.com/v1/orders", method: "POST", json: { amount: 100, currency: "INR" } });
  expect(order.body).toMatchObject({ amount: 100, status: "created" });
  const site = await probe(request, { url: "https://site.e2e.example/guide" });
  expect(String(site.body)).toContain("thirty days");

  const telegramEntry = (await standins.outbox("telegram"))[0];
  expect(telegramEntry.path).toBe("/bot<token>/sendMessage");
  expect(JSON.stringify(await standins.outbox())).not.toContain("SECRET");
  for (const service of ["slack", "telegram", "meta", "agentmail", "resend", "push", "razorpay", "site"]) {
    expect((await standins.outbox(service)).length, service).toBeGreaterThan(0);
  }
});

test("[HARNESS-006] reset empties the outbox and the model queue", async ({ request, standins }) => {
  await standins.queueModel([{ text: "left over" }]);
  await probe(request, { url: "https://slack.com/api/chat.postMessage", method: "POST", json: {} });
  expect((await standins.outbox()).length).toBeGreaterThan(0);
  await request.post(`${API_URL}/e2e/reset`);
  expect(await standins.outbox()).toEqual([]);
  const answer = (await probe(request, chat("fresh"))).body as { choices: { message: { content: string } }[] };
  expect(answer.choices[0].message.content).toBe("E2E model reply: fresh");
});

test("[HARNESS-007] the browser can't reach the network, not even through a redirect", async ({ browser }) => {
  // A bare context, without the suite's routes: only Chrome's own launch flags stand guard.
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const failed: string[] = [];
    page.on("requestfailed", (r) => failed.push(`${new URL(r.url()).hostname} ${r.failure()?.errorText}`));
    // The API sends the browser on to Google's sign-in page.
    const navigation = page.goto(`${API_URL}/auth/oidc/start?provider=google&return_to=%2F`);
    await expect(navigation).rejects.toThrow(/ERR_NAME_NOT_RESOLVED/);
    expect(failed).toEqual(["accounts.google.com net::ERR_NAME_NOT_RESOLVED"]);
    await expect(page.goto("https://www.example.org/")).rejects.toThrow(/ERR_NAME_NOT_RESOLVED/);
  } finally {
    await context.close();
  }
});
