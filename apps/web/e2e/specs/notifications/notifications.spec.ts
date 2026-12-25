/** Notifications: admins send them, people read them in the bell, and browsers get them as pushes. */
import type { Locator, Page } from "@playwright/test";

import { PASSWORD } from "../../support/accounts";
import type { Api, OutboxEntry, Standins } from "../../support/api";
import { freshWorkspace, publishedAgent, publishedTeam, runTeam, unique, userIds, wing, type Made } from "../../support/build";
import { API_URL } from "../../support/env";
import { at, expect, expectRendered, test } from "../../support/fixtures";
import { allowPush, browserKeys, decryptPush, subscription, type BrowserKeys } from "../../support/push";

type Note = {
  id: string;
  batch_id: string;
  title: string;
  body: string;
  audience: "user" | "all";
  type: string;
  source: string;
  activity_id: string | null;
  link: string | null;
  created_by: string;
  read_at: string | null;
  created_at: string;
};
type AdminNote = Note & { user_id: string; user_name: string | null };
type NotePage = { items: AdminNote[]; total: number; counts: Record<string, number> };
type Sent = { batch_id: string; audience: "user" | "all"; recipient_count: number; devices: number; title: string };
type Batch = { batch_id: string; title: string; body: string; audience: "user" | "all"; created_by: string; recipient_count: number };
type Device = { id: string; user_id: string; user_name: string | null; label: string; push_service: string; last_sent_at: string | null; failures: number };
type Activity = { id: string; name: string };

const ADMIN = "/admin/notifications";
const ME = "/api/me/notifications";

/** A published team the seeded member can use, and one of their conversations with it. */
async function memberActivity(admin: Api, member: Api, tag: string): Promise<{ team: Made; activityId: string; sessionId: string }> {
  const agent = await publishedAgent(admin, "Notice Agent");
  const team = await publishedTeam(admin, agent.id, "Notice Team");
  const [memberId] = await userIds(admin, "member");
  await wing(admin, { members: [{ target_type: "team", config_id: team.id }], users: [memberId] });
  const run = await runTeam(member, team.id, `#reply about ${tag}`);
  expect(run.status, run.body).toBe(200);
  let activityId = "";
  await expect
    .poll(async () => {
      const page = await admin.get<{ items: Activity[] }>(`/admin/activities?q=${encodeURIComponent(tag)}`);
      activityId = page.items[0]?.id ?? "";
      return activityId;
    })
    .not.toBe("");
  return { team, activityId, sessionId: run.sessionId };
}

/** A new workspace whose only person is an admin with a password: every count is exact. */
async function workspaceOfOne(standins: Standins, apiAs: (who: { email: string }) => Promise<Api>) {
  const fresh = await freshWorkspace(standins, apiAs);
  const email = `notify-${fresh.person.tag}@e2e.example`;
  const made = await fresh.api.post<{ user_id: string }>(
    "/admin/users",
    { email, display_name: `Notify ${fresh.person.tag}`, role: "tenant_admin", password: PASSWORD, password_confirm: PASSWORD },
    201,
  );
  return { ...fresh, person: { email }, api: await apiAs({ email }), id: made.user_id };
}

async function inbox(api: Api, title: string): Promise<Note> {
  let found: Note | undefined;
  await expect
    .poll(async () => {
      found = (await api.get<Note[]>(ME)).find((note) => note.title === title);
      return Boolean(found);
    })
    .toBe(true);
  return found!;
}

async function pushTo(standins: { waitFor: (s: string, m: (e: OutboxEntry) => boolean, t?: number) => Promise<OutboxEntry> }, keys: BrowserKeys, title: string) {
  const path = new URL(keys.endpoint).pathname;
  let message: ReturnType<typeof decryptPush> | undefined;
  await standins.waitFor("push", (entry) => {
    if (entry.path !== path) return false;
    const read = decryptPush(entry, keys);
    if (read.title !== title) return false;
    message = read;
    return true;
  });
  return message!;
}

function bell(page: Page): Locator {
  return page.getByRole("button", { name: /^Notifications(, \d+ unread)?$/ });
}

async function openInbox(page: Page): Promise<Locator> {
  await bell(page).click();
  const panel = page.getByRole("dialog", { name: "Inbox" });
  await expect(panel).toBeVisible();
  return panel;
}

function inboxItem(panel: Locator, title: string): Locator {
  return panel.getByRole("listitem").filter({ has: panel.page().getByText(title, { exact: true }) });
}

test.describe("sending", () => {
  test("[NOTIFY-001] an admin sends a notification to one person or everyone, seeing who it reaches", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const tag = unique("note").slice(-8);
    const [memberId, member2Id, adminId] = await userIds(admin, "member", "member2", "tenantAdmin");
    const { activityId } = await memberActivity(admin, member, tag);

    // Who a send reaches: one person, or every active member.
    const one = await admin.get<{ recipients: number; devices: number }>(`${ADMIN}/estimate?user_id=${memberId}`);
    expect(one.recipients).toBe(1);
    const all = await admin.get<{ recipients: number; devices: number }>(`${ADMIN}/estimate`);
    expect(all.recipients).toBeGreaterThan(5);
    await admin.refused("GET", `${ADMIN}/estimate?user_id=nobody-${tag}`, 404);

    // To one person, about one of their activities.
    const title = `Reminder ${tag}`;
    const sent = await admin.post<Sent>(ADMIN, { title, body: `Please check this ${tag}`, type: "reminder", user_id: memberId, activity_id: activityId });
    expect(sent).toMatchObject({ audience: "user", recipient_count: 1, title });
    const got = await inbox(member, title);
    expect(got).toMatchObject({ body: `Please check this ${tag}`, type: "reminder", source: "admin", audience: "user", activity_id: activityId, link: null, created_by: adminId, read_at: null, batch_id: sent.batch_id });
    expect((await apiAs("member2").then((m2) => m2.get<Note[]>(ME))).some((n) => n.title === title)).toBe(false);

    // To everyone: one each, in one batch.
    const everyone = await admin.post<Sent>(ADMIN, { title: `Everyone ${tag}`, body: "Maintenance tonight", type: "announcement" });
    expect(everyone).toMatchObject({ audience: "all", recipient_count: all.recipients });
    expect((await inbox(member, `Everyone ${tag}`)).audience).toBe("all");
    expect((await inbox(await apiAs("member2"), `Everyone ${tag}`)).batch_id).toBe(everyone.batch_id);

    // What can't be sent.
    const refused: [Record<string, unknown>, number, string?][] = [
      [{ title, body: "x", activity_id: activityId }, 400, "Pick one person to attach an activity"],
      [{ title, body: "x", user_id: member2Id, activity_id: activityId }, 404, "Activity not found for this person"],
      [{ title, body: "x", user_id: memberId, activity_id: crypto.randomUUID() }, 404, "Activity not found for this person"],
      [{ title, body: "x", user_id: `nobody-${tag}` }, 404, "Active user not found"],
      [{ title, body: "x", user_id: "invite:someone@acme.example.com" }, 404, "Active user not found"],
      [{ title, body: "x", type: "schedule" }, 422],
      [{ title, body: "x", type: "approval_request" }, 422],
      [{ title, body: "x", type: "made-up" }, 422],
      [{ title: "   ", body: "x" }, 422],
      [{ title, body: "" }, 422],
      [{ title: "t".repeat(81), body: "x" }, 422],
      [{ title, body: "b".repeat(241) }, 422],
    ];
    for (const [data, status, detail] of refused) {
      const response = await admin.raw("POST", ADMIN, { data });
      expect(response.status(), `${JSON.stringify(data)}: ${await response.text()}`).toBe(status);
      if (detail) expect((await response.json()).detail).toBe(detail);
    }
    await member.refused("POST", ADMIN, 403, { title, body: "x" });
    await member.refused("GET", `${ADMIN}/estimate`, 403);
    // Another organization's admin can't reach our people.
    const other = await apiAs("otherOrgAdmin");
    await other.refused("POST", ADMIN, 404, { title, body: "x", user_id: memberId });

    // The same in the page.
    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/notifications"));
    await expectRendered(page);
    await page.getByRole("tab", { name: "Send" }).click();
    await expect(page.getByRole("button", { name: /^Everyone \(\d+\)$/ })).toBeVisible();
    await expect(page.getByText(/Reaches \d+ people in their bell\./)).toBeVisible();
    await page.getByRole("button", { name: "Send notification" }).click();
    await expect(page.getByText("Add a title and a message.")).toBeVisible();
    await page.getByRole("button", { name: "One person" }).click();
    await expect(page.getByText("Pick who gets it to see who it reaches.")).toBeVisible();
    await expect(page.getByText("Pick a person first.")).toBeVisible();
    const uiTitle = `Desk note ${tag}`;
    await page.getByLabel("Title").fill(uiTitle);
    await page.getByLabel("Message").fill(`Lock screen body ${tag}`);
    await page.getByRole("button", { name: "Send notification" }).click();
    await expect(page.getByText("Pick a person.")).toBeVisible();
    // The lock screen preview follows the text.
    await expect(page.getByText(uiTitle, { exact: true })).toBeVisible();
    const person = page.locator("#notify-user");
    await person.click();
    await person.fill("member@acme");
    await page.getByRole("option", { name: "Acme Member · member@acme.example.com" }).click();
    await expect(page.getByText(/Reaches 1 person in their bell\. \d+ devices? also get a push\./)).toBeVisible();
    const activity = page.getByLabel("Activity");
    await expect(activity.locator("option", { hasText: `#reply about ${tag}` })).toHaveCount(1);
    await activity.selectOption({ value: activityId });
    await expect(page.getByText("Opening the notification opens this activity.")).toBeVisible();
    await page.getByRole("radiogroup", { name: "Type" }).getByRole("radio", { name: "Reminder" }).click();
    await expect(page.getByRole("radio", { name: "Reminder" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("radio", { name: "Schedule" })).toHaveCount(0);
    await page.getByRole("button", { name: "Send notification" }).click();
    await expect(page.getByText(/^Sent to 1 person/)).toBeVisible();
    // Back to the list, which has it.
    await expect(page.getByRole("tab", { name: "Notifications" })).toHaveAttribute("aria-selected", "true");
    await page.getByLabel("Search notifications").fill(uiTitle);
    const row = page.getByRole("listitem").filter({ hasText: uiTitle });
    await expect(row).toContainText("Acme Member");
    await expect(row).toContainText("Reminder");
    await expect(row).toContainText("Unread");
    await expect(row.getByRole("link", { name: "Activity" })).toHaveAttribute("href", new RegExp(`/admin/activities/${activityId}$`));
    expect(await inbox(member, uiTitle)).toMatchObject({ type: "reminder", activity_id: activityId, body: `Lock screen body ${tag}` });

    // From a person's page: the form opens on them.
    await page.goto(at(`/admin/notifications?userId=${memberId}`));
    await expectRendered(page);
    await expect(page.getByRole("tab", { name: "Send" })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("button", { name: "One person" })).toBeVisible();
    await expect(page.locator("#notify-user")).toHaveValue("Acme Member · member@acme.example.com");
  });
});

test.describe("the bell", () => {
  test("[NOTIFY-002] the bell shows what's unread; open one, read all, copy and delete", async ({ pageAs, apiAs, standins }) => {
    // A workspace of one, so every count is exact.
    const fresh = await workspaceOfOne(standins, apiAs);
    const me = fresh.id;
    for (const [title, body] of [["First notice", "Body one"], ["Second notice", "Body two"], ["Third notice", "Body three"]]) {
      await fresh.api.post(ADMIN, { title, body, type: "general", user_id: me });
    }
    expect(await fresh.api.get(`${ME}/unread-count`)).toEqual({ count: 3 });
    const mine = await fresh.api.get<Note[]>(ME);
    expect(mine.map((n) => n.title)).toEqual(["Third notice", "Second notice", "First notice"]);
    expect(await fresh.api.get<Note[]>(`${ME}?limit=1`)).toHaveLength(1);
    await fresh.api.refused("GET", `${ME}?limit=0`, 422);

    const page = await pageAs(fresh.person);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto(at("/admin/notifications"));
    await expectRendered(page);
    await expect(page.getByRole("button", { name: "Notifications, 3 unread" })).toBeVisible();
    const panel = await openInbox(page);
    await expect(panel.getByRole("listitem")).toHaveCount(3);
    await expect(inboxItem(panel, "First notice")).toContainText("Body one");
    await expect(inboxItem(panel, "First notice")).toContainText("General");
    // Opening one reads it; with nowhere to go, the inbox stays open.
    await inboxItem(panel, "First notice").getByRole("button", { name: /First notice/ }).click();
    await expect(page.getByRole("button", { name: "Notifications, 2 unread" })).toBeVisible();
    await expect(panel).toBeVisible();
    expect((await fresh.api.get<Note[]>(`${ME}?unread_only=true`)).map((n) => n.title)).toEqual(["Third notice", "Second notice"]);
    // Copy puts the message on the clipboard.
    await inboxItem(panel, "Third notice").getByRole("button", { name: "Copy" }).click();
    await expect(inboxItem(panel, "Third notice").getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Body three");
    // Read all.
    await panel.getByRole("button", { name: "Mark all read" }).click();
    await expect(page.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Mark all read" })).toHaveCount(0);
    expect(await fresh.api.get(`${ME}/unread-count`)).toEqual({ count: 0 });
    // Delete one.
    await inboxItem(panel, "Second notice").getByRole("button", { name: "Delete" }).click();
    await expect(inboxItem(panel, "Second notice")).toHaveCount(0);
    expect((await fresh.api.get<Note[]>(ME)).map((n) => n.title)).toEqual(["Third notice", "First notice"]);
    // Escape closes it; a new one shows on the bell after a reload.
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await fresh.api.post(ADMIN, { title: "Fourth notice", body: "Body four", user_id: me });
    await page.reload();
    await expect(page.getByRole("button", { name: "Notifications, 1 unread" })).toBeVisible();
    const again = await openInbox(page);
    await inboxItem(again, "Third notice").getByRole("button", { name: "Delete" }).click();
    await inboxItem(again, "First notice").getByRole("button", { name: "Delete" }).click();
    await inboxItem(again, "Fourth notice").getByRole("button", { name: "Delete" }).click();
    await expect(again.getByText("No notifications yet.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Notifications", exact: true })).toBeVisible();

    // The API, one by one: read, read all, delete; only one's own.
    const a = await fresh.api.post<Sent>(ADMIN, { title: "API one", body: "x", user_id: me });
    await fresh.api.post(ADMIN, { title: "API two", body: "y", user_id: me });
    const first = await inbox(fresh.api, "API one");
    expect(a.recipient_count).toBe(1);
    const read = await fresh.api.post<Note>(`${ME}/${first.id}/read`);
    expect(read.read_at).toBeTruthy();
    expect((await fresh.api.post<Note>(`${ME}/${first.id}/read`)).read_at).toBe(read.read_at);
    expect(await fresh.api.post(`${ME}/read-all`)).toEqual({ updated: 1 });
    expect(await fresh.api.post(`${ME}/read-all`)).toEqual({ updated: 0 });
    const member = await apiAs("member");
    await member.refused("POST", `${ME}/${first.id}/read`, 404);
    await member.refused("DELETE", `${ME}/${first.id}`, 404);
    await fresh.api.refused("POST", `${ME}/${crypto.randomUUID()}/read`, 404);
    await fresh.api.delete(`${ME}/${first.id}`, 204);
    await fresh.api.refused("DELETE", `${ME}/${first.id}`, 404);
    await fresh.api.refused("POST", `${ME}/not-an-id/read`, 422);

    // Members have a bell too, in the workspace.
    const memberPage = await pageAs("member");
    await memberPage.goto(at("/t/acme/chat"));
    await expectRendered(memberPage);
    await expect(bell(memberPage)).toBeVisible();
  });
});

test.describe("Atlas's own notices", () => {
  test("[NOTIFY-003] Atlas tells people about schedules, support tickets, failures and approvals", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const l1 = await apiAs("supportL1");
    const tag = unique("sys").slice(-8);
    const [memberId] = await userIds(admin, "member");
    const { team, sessionId } = await memberActivity(admin, member, tag);

    // The types, and which an admin may send by hand.
    const types = await admin.get<{ value: string; label: string; can_send: boolean }[]>(`${ADMIN}/types`);
    expect(Object.fromEntries(types.map((t) => [t.value, t.can_send]))).toEqual({
      general: true, announcement: true, persona_message: true, greeting: true, reminder: true, alert: true,
      schedule: false, support: false, approval_request: false, platform: false,
    });
    expect(types.find((t) => t.value === "approval_request")?.label).toBe("Approval request");

    // A schedule that ran for the member: "finished", about the run's activity.
    const schedule = await admin.post<{ id: string; name: string }>("/api/admin/schedules", { name: `Digest ${tag}`, target_type: "team", target_id: team.id, audience: "users", audience_user_ids: [memberId], timing: { kind: "daily", time: "09:00" }, timezone: "UTC", message: "#reply digest ready" }, 201);
    await admin.post(`/api/admin/schedules/${schedule.id}/run`, undefined, 202);
    const finished = await inbox(member, `Digest ${tag} finished`);
    expect(finished).toMatchObject({ type: "schedule", source: "system", body: "Your scheduled task ran. Open it to see the result.", link: null });
    expect(finished.activity_id).toBeTruthy();

    // A support ticket: the desk hears of it, and the person hears how it ended.
    const ticket = await member.post<{ id: string; number: number }>(`/api/sessions/${sessionId}/tickets`, { message: `Help ${tag}` }, 201);
    const desk = await inbox(l1, `New ticket #${ticket.number}`);
    expect(desk).toMatchObject({ type: "support", source: "system", link: `/admin/support-tickets/${ticket.id}` });
    await l1.post(`/admin/support-tickets/${ticket.id}/work`);
    await l1.post(`/admin/support-tickets/${ticket.id}/resolve`, { note: `Fixed ${tag}` });
    const resolved = (await member.get<Note[]>(ME)).find((n) => n.type === "support" && n.body.includes(`Fixed ${tag}`));
    expect(resolved).toBeTruthy();
    expect(resolved!.source).toBe("system");

    // A tool call waiting for approval: every workspace admin hears of it.
    const fn = `poster_${tag.replace(/-/g, "_")}`;
    const poster = await admin.post<Made>("/admin/tools", { name: `Poster ${tag}`, slug: `poster-${tag}`, kind: "http", config: { base_url: "https://api.e2e.example", method: "POST", path: "/api/echo", request_schema: { type: "object", properties: { q: { type: "string" } } } } }, 201);
    const agent = await admin.post<Made>("/admin/agents", { slug: unique("asker"), name: `Asker ${tag}`, instructions: "Use your tool.", tools: [{ tool_definition_id: poster.id }] }, 201);
    await admin.post(`/admin/agents/${agent.id}/publish`, undefined, 200);
    const run = await admin.raw("POST", "/v1/agents/tenant-agent/runs", { multipart: { message: `#tool ${fn} {"q": "approve ${tag}"}`, session_id: crypto.randomUUID(), agent_config_id: agent.id, stream: "true", background: "true", preview: "false" } });
    expect(run.status()).toBe(200);
    const approval = await inbox(admin, `Approval needed: ${fn}`);
    expect(approval).toMatchObject({ type: "approval_request", source: "system", body: "A run is waiting for someone to approve a tool call." });
    expect(approval.link).toMatch(/^\/admin\/approvals\?approval=[0-9a-f-]{36}$/);

    // A failed scheduled run: an alert for whoever made the schedule.
    const away = await admin.post<{ model_id: string }>("/admin/llms", { nickname: `Unreachable ${tag}`, provider: "anthropic", model_name: "claude-e2e", api_key: "sk-ant-e2e-standin" }, 201);
    const broken = await admin.post<Made>("/admin/teams", { slug: unique("broken"), name: `Broken ${tag}`, member_config_ids: [agent.id], model_id: away.model_id }, 201);
    await admin.post(`/admin/teams/${broken.id}/publish`, undefined, 200);
    const failing = await admin.post<{ id: string }>("/api/admin/schedules", { name: `Failing ${tag}`, target_type: "team", target_id: broken.id, timing: { kind: "daily", time: "09:00" }, timezone: "UTC", message: "this fails" }, 201);
    await admin.post(`/api/admin/schedules/${failing.id}/run`, undefined, 202);
    const alert = await inbox(admin, `Failing ${tag} failed`);
    expect(alert).toMatchObject({ type: "alert", source: "system", link: `/admin/schedules?schedule=${failing.id}` });

    // The admin list tells Atlas's own apart, by type.
    const approvals = await admin.get<NotePage>(`${ADMIN}?type=approval_request&q=${encodeURIComponent(fn)}`);
    expect(approvals.items.length).toBeGreaterThan(0);
    expect(approvals.items.every((n) => n.type === "approval_request" && n.source === "system")).toBe(true);
    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/notifications"));
    await expectRendered(page);
    await page.getByLabel("Filter by type").selectOption({ label: "Schedule" });
    await page.getByLabel("Search notifications").fill(`Digest ${tag}`);
    const row = page.getByRole("listitem").filter({ hasText: `Digest ${tag} finished` });
    await expect(row).toContainText("Atlas");
    await expect(row).toContainText("Acme Member");
    await expect(row.getByRole("link", { name: "Activity" })).toBeVisible();
    // In the bell: the type and where it leads.
    const memberPage = await pageAs("member");
    await memberPage.goto(at("/t/acme/chat"));
    await expectRendered(memberPage);
    const panel = await openInbox(memberPage);
    const item = inboxItem(panel, `Digest ${tag} finished`);
    await expect(item).toContainText("Schedule");
    await expect(item).toContainText("Open activity →");
    const support = panel.getByRole("listitem").filter({ hasText: `Fixed ${tag}` });
    await expect(support).toContainText("Support");
  });
});

test.describe("push", () => {
  test("[NOTIFY-004] web push: turn it on in a browser, get pushes there, turn it off", async ({ pageAs, apiAs, standins }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const member2 = await apiAs("member2");
    const tag = unique("push").slice(-8);
    const [memberId] = await userIds(admin, "member");

    const config = await member.get<{ enabled: boolean; public_key: string }>(`${ME}/push`);
    expect(config.enabled).toBe(true);
    expect(Buffer.from(config.public_key, "base64url")).toHaveLength(65);

    // The member turns it on from the bell.
    const keys = browserKeys(`e2e-${tag}`);
    const page = await pageAs("member");
    await allowPush(page, keys);
    await page.goto(at("/t/acme/chat"));
    await expectRendered(page);
    let panel = await openInbox(page);
    const toggle = panel.getByRole("switch", { name: "Notifications on this device" });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(panel.getByText("Off: turn on to get a push when Atlas is closed.")).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect(panel.getByText("On: you'll get a push even when Atlas is closed.")).toBeVisible();
    let device: Device | undefined;
    await expect.poll(async () => {
      device = (await member.get<Device[]>(`${ME}/push/devices`)).find((d) => d.push_service === "Chrome / Edge (Google)" && d.label.startsWith("Chrome"));
      return Boolean(device);
    }).toBe(true);
    expect(device).toMatchObject({ user_id: memberId, failures: 0, last_sent_at: null });

    // A notification is pushed there, encrypted for this browser, and signed by Atlas.
    const sent = await admin.post<Sent>(ADMIN, { title: `Pushed ${tag}`, body: `To your device ${tag}`, user_id: memberId });
    expect(sent.devices).toBeGreaterThanOrEqual(1);
    const message = await pushTo(standins, keys, `Pushed ${tag}`);
    expect(message).toMatchObject({ body: `To your device ${tag}`, url: "/t/acme/chat" });
    const note = await inbox(member, `Pushed ${tag}`);
    expect(message.id).toBe(note.id);
    const raw = (await standins.outbox("push")).find((e) => e.path === new URL(keys.endpoint).pathname)!;
    expect(raw).toMatchObject({ host: "fcm.googleapis.com", method: "POST", status: 201, headers: { ttl: "86400" }, body: { content_encoding: "aes128gcm", vapid: true } });
    await expect.poll(async () => (await member.get<Device[]>(`${ME}/push/devices`)).find((d) => d.id === device!.id)?.last_sent_at ?? null).not.toBeNull();
    // About an activity, the push opens it in the workspace.
    const { activityId } = await memberActivity(admin, member, tag);
    await admin.post(ADMIN, { title: `Look ${tag}`, body: "At this", user_id: memberId, activity_id: activityId });
    expect((await pushTo(standins, keys, `Look ${tag}`)).url).toBe(`/t/acme/chat?activity=${activityId}`);
    // An admin's pushes open the admin console.
    const adminKeys = browserKeys(`e2e-admin-${tag}`);
    await admin.post(`${ME}/push/subscription`, subscription(adminKeys, "Admin laptop"));
    const [adminId] = await userIds(admin, "tenantAdmin");
    await admin.post(ADMIN, { title: `For admin ${tag}`, body: "Hi", user_id: adminId });
    expect((await pushTo(standins, adminKeys, `For admin ${tag}`)).url).toBe("/admin");
    await admin.post(`${ME}/push/unsubscribe`, { endpoint: adminKeys.endpoint }, 204);

    // Still on after a reload; then off again, and the device is gone.
    await page.reload();
    panel = await openInbox(page);
    await expect(panel.getByRole("switch", { name: "Notifications on this device" })).toHaveAttribute("aria-checked", "true");
    await panel.getByRole("switch", { name: "Notifications on this device" }).click();
    await expect(panel.getByRole("switch", { name: "Notifications on this device" })).toHaveAttribute("aria-checked", "false");
    await expect.poll(async () => (await member.get<Device[]>(`${ME}/push/devices`)).some((d) => d.id === device!.id)).toBe(false);

    // Through the API: only real push services, keys of the right size.
    const strange = await member.raw("POST", `${ME}/push/subscription`, { data: { ...subscription(browserKeys("x")), endpoint: "https://push.e2e.example/send/x" } });
    expect(strange.status()).toBe(400);
    expect((await strange.json()).detail).toBe("This browser's push service isn't supported");
    for (const endpoint of ["http://fcm.googleapis.com/fcm/send/x", "https://fcm.googleapis.com:8443/fcm/send/x", "https://user:pw@fcm.googleapis.com/fcm/send/x", "https://fcm.googleapis.com.evil.example/x"]) {
      await member.refused("POST", `${ME}/push/subscription`, 400, { ...subscription(browserKeys("x")), endpoint });
    }
    await member.refused("POST", `${ME}/push/subscription`, 422, { endpoint: keys.endpoint, keys: { p256dh: "short", auth: keys.auth } });
    await member.refused("POST", `${ME}/push/subscription`, 422, { endpoint: keys.endpoint, keys: { p256dh: keys.p256dh, auth: "tiny" } });
    for (const [endpoint, service] of [
      [`https://updates.push.services.mozilla.com/wpush/v2/e2e-${tag}`, "Firefox"],
      [`https://web.push.apple.com/e2e-${tag}`, "Safari"],
      [`https://wns2-par02p.notify.windows.com/w/?token=e2e-${tag}`, "Windows"],
    ]) {
      const made = await member.post<Device>(`${ME}/push/subscription`, { ...subscription(browserKeys("x")), endpoint, label: "Other browser" });
      expect(made.push_service).toBe(service);
      await member.post(`${ME}/push/unsubscribe`, { endpoint }, 204);
    }

    // A browser belongs to whoever signed in on it last.
    const shared = browserKeys(`e2e-shared-${tag}`);
    const mine = await member.post<Device>(`${ME}/push/subscription`, subscription(shared, "Shared PC"));
    expect(mine.label).toBe("Shared PC");
    await member2.refused("DELETE", `${ME}/push/devices/${mine.id}`, 404);
    const theirs = await member2.post<Device>(`${ME}/push/subscription`, subscription(shared, "Shared PC"));
    expect(theirs.id).toBe(mine.id);
    expect((await member.get<Device[]>(`${ME}/push/devices`)).some((d) => d.id === mine.id)).toBe(false);
    await member2.delete(`${ME}/push/devices/${mine.id}`, 204);
    await member2.refused("DELETE", `${ME}/push/devices/${mine.id}`, 404);

    // A push service that says the browser is gone: the device goes. One that fails: counted.
    const gone = browserKeys(`e2e-gone-${tag}`);
    const down = browserKeys(`e2e-down-${tag}`);
    const goneDevice = await member.post<Device>(`${ME}/push/subscription`, subscription(gone, "Old phone"));
    const downDevice = await member.post<Device>(`${ME}/push/subscription`, subscription(down, "Flaky tablet"));
    await admin.post(ADMIN, { title: `Reach ${tag}`, body: "Anyone there?", user_id: memberId });
    await standins.waitFor("push", (e) => e.path === new URL(gone.endpoint).pathname && e.status === 410);
    await standins.waitFor("push", (e) => e.path === new URL(down.endpoint).pathname && e.status === 500);
    await expect.poll(async () => {
      const devices = await member.get<Device[]>(`${ME}/push/devices`);
      return [devices.some((d) => d.id === goneDevice.id), devices.find((d) => d.id === downDevice.id)?.failures];
    }).toEqual([false, 1]);
    await member.delete(`${ME}/push/devices/${downDevice.id}`, 204);

    // Up to 10 browsers each: the oldest makes way.
    const fresh = await freshWorkspace(standins, apiAs);
    const first = await fresh.api.post<Device>(`${ME}/push/subscription`, subscription(browserKeys(`e2e-many-0-${tag}`), "Browser 0"));
    for (let i = 1; i <= 10; i += 1) {
      await fresh.api.post(`${ME}/push/subscription`, subscription(browserKeys(`e2e-many-${i}-${tag}`), `Browser ${i}`));
    }
    const many = await fresh.api.get<Device[]>(`${ME}/push/devices`);
    expect(many).toHaveLength(10);
    expect(many.some((d) => d.id === first.id)).toBe(false);
  });
});

test.describe("managing", () => {
  test("[NOTIFY-005] admins list what was sent and the devices, filter, and delete", async ({ pageAs, apiAs, standins }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const tag = unique("mgmt").slice(-8);
    const [memberId] = await userIds(admin, "member");

    // Batches: one per send, with how many it reached.
    const fresh = await workspaceOfOne(standins, apiAs);
    const freshId = fresh.id;
    const toAll = await fresh.api.post<Sent>(ADMIN, { title: "To all", body: "Everyone hears", type: "announcement" });
    const toOne = await fresh.api.post<Sent>(ADMIN, { title: "To one", body: "Just you", user_id: freshId });
    const batches = await fresh.api.get<Batch[]>(`${ADMIN}/batches`);
    expect(batches.map((b) => [b.batch_id, b.title, b.audience, b.recipient_count])).toEqual([
      [toOne.batch_id, "To one", "user", 1],
      [toAll.batch_id, "To all", "all", 1],
    ]);
    expect(batches[0]).toMatchObject({ body: "Just you", created_by: freshId });
    expect(await fresh.api.get<Batch[]>(`${ADMIN}/batches?limit=1`)).toHaveLength(1);
    await fresh.api.refused("GET", `${ADMIN}/batches?limit=0`, 422);
    // The list, filtered and counted.
    const everything = await fresh.api.get<NotePage>(ADMIN);
    expect(everything.total).toBe(2);
    expect(everything.counts).toMatchObject({ total: 2, unread: 2, devices: 0 });
    await fresh.api.post(`${ME}/read-all`);
    expect((await fresh.api.get<NotePage>(`${ADMIN}?state=read`)).total).toBe(2);
    expect((await fresh.api.get<NotePage>(`${ADMIN}?state=unread`)).total).toBe(0);
    expect((await fresh.api.get<NotePage>(`${ADMIN}?type=announcement`)).items.map((n) => n.title)).toEqual(["To all"]);
    expect((await fresh.api.get<NotePage>(`${ADMIN}?q=just%20you`)).items.map((n) => n.title)).toEqual(["To one"]);
    expect((await fresh.api.get<NotePage>(`${ADMIN}?user_id=${freshId}&limit=1&offset=1`)).items).toHaveLength(1);
    await fresh.api.refused("GET", `${ADMIN}?state=maybe`, 422);
    await fresh.api.refused("GET", `${ADMIN}?limit=101`, 422);

    // Deleting a notification takes it from the person's bell.
    const sent = await admin.post<Sent>(ADMIN, { title: `Oops ${tag}`, body: "Sent by mistake", user_id: memberId });
    const note = await inbox(member, `Oops ${tag}`);
    const listed = (await admin.get<NotePage>(`${ADMIN}?q=${encodeURIComponent(`Oops ${tag}`)}`)).items;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: note.id, batch_id: sent.batch_id, user_id: memberId, user_name: "Acme Member", read_at: null });
    await admin.delete(`${ADMIN}/${note.id}`, 204);
    expect((await member.get<Note[]>(ME)).some((n) => n.id === note.id)).toBe(false);
    await admin.refused("DELETE", `${ADMIN}/${note.id}`, 404);
    const other = await apiAs("otherOrgAdmin");
    const kept = await admin.post<Sent>(ADMIN, { title: `Keep ${tag}`, body: "Stays", user_id: memberId });
    expect(kept.recipient_count).toBe(1);
    const keptNote = await inbox(member, `Keep ${tag}`);
    await other.refused("DELETE", `${ADMIN}/${keptNote.id}`, 404);
    expect((await other.get<NotePage>(`${ADMIN}?q=${encodeURIComponent(`Keep ${tag}`)}`)).total).toBe(0);
    await member.refused("GET", ADMIN, 403);
    await member.refused("DELETE", `${ADMIN}/${keptNote.id}`, 403);

    // Devices: everyone's, or one person's; an admin can stop pushes to one.
    const keys = browserKeys(`e2e-mgmt-${tag}`);
    const device = await member.post<Device>(`${ME}/push/subscription`, subscription(keys, `Phone ${tag}`));
    const devices = await admin.get<Device[]>(`${ADMIN}/devices`);
    expect(devices.find((d) => d.id === device.id)).toMatchObject({ user_id: memberId, user_name: "Acme Member", label: `Phone ${tag}`, push_service: "Chrome / Edge (Google)" });
    expect((await admin.get<Device[]>(`${ADMIN}/devices?user_id=${memberId}`)).every((d) => d.user_id === memberId)).toBe(true);
    expect((await other.get<Device[]>(`${ADMIN}/devices`)).some((d) => d.id === device.id)).toBe(false);
    await other.refused("DELETE", `${ADMIN}/devices/${device.id}`, 404);
    await member.refused("GET", `${ADMIN}/devices`, 403);
    await admin.delete(`${ADMIN}/devices/${device.id}`, 204);
    await admin.refused("DELETE", `${ADMIN}/devices/${device.id}`, 404);
    expect((await member.get<Device[]>(`${ME}/push/devices`)).some((d) => d.id === device.id)).toBe(false);

    // The same in the page.
    const uiKeys = browserKeys(`e2e-ui-${tag}`);
    const uiDevice = await member.post<Device>(`${ME}/push/subscription`, subscription(uiKeys, `Tablet ${tag}`));
    await admin.post(ADMIN, { title: `Listed ${tag}`, body: "In the table", type: "greeting", user_id: memberId });
    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/notifications"));
    await expectRendered(page);
    await expect(page.getByText("Devices with push")).toBeVisible();
    await page.getByLabel("Search notifications").fill(`Listed ${tag}`);
    const row = page.getByRole("listitem").filter({ hasText: `Listed ${tag}` });
    await expect(row).toContainText("Greeting");
    await expect(row).toContainText("Unread");
    await page.getByLabel("Filter by type").selectOption({ label: "Reminder" });
    await expect(page.getByText("No notifications match.")).toBeVisible();
    await page.getByLabel("Filter by type").selectOption({ label: "Greeting" });
    await expect(row).toBeVisible();
    await page.getByRole("button", { name: "read", exact: true }).click();
    await expect(row).toHaveCount(0);
    await page.getByRole("button", { name: "unread", exact: true }).click();
    await expect(row).toBeVisible();
    page.once("dialog", (d) => {
      expect(d.message()).toBe("Delete this notification? The person won't see it any more.");
      void d.dismiss();
    });
    await row.getByRole("button", { name: `Delete Listed ${tag}` }).click();
    await expect(row).toBeVisible();
    page.once("dialog", (d) => void d.accept());
    await row.getByRole("button", { name: `Delete Listed ${tag}` }).click();
    await expect(row).toHaveCount(0);
    expect((await member.get<Note[]>(ME)).some((n) => n.title === `Listed ${tag}`)).toBe(false);

    await page.getByRole("tab", { name: "Devices" }).click();
    const deviceRow = page.getByRole("listitem").filter({ hasText: `Tablet ${tag}` });
    await expect(deviceRow).toContainText("Acme Member");
    await expect(deviceRow).toContainText("Chrome / Edge (Google)");
    await expect(deviceRow).toContainText("OK");
    page.once("dialog", (d) => {
      expect(d.message()).toBe(`Stop pushing to Tablet ${tag}?`);
      void d.accept();
    });
    await deviceRow.getByRole("button", { name: `Remove Tablet ${tag}` }).click();
    await expect(deviceRow).toHaveCount(0);
    expect((await member.get<Device[]>(`${ME}/push/devices`)).some((d) => d.id === uiDevice.id)).toBe(false);
    // An empty workspace says so.
    const freshPage = await pageAs(fresh.person);
    await freshPage.goto(at("/admin/notifications"));
    await expectRendered(freshPage);
    await freshPage.getByRole("tab", { name: "Devices" }).click();
    await expect(freshPage.getByText("No devices yet.", { exact: false })).toBeVisible();
  });
});

test.describe("links", () => {
  test("[NOTIFY-006] opening a notification goes only to a page inside Atlas", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const tag = unique("link").slice(-8);
    const [memberId] = await userIds(admin, "member");
    const { activityId } = await memberActivity(admin, member, tag);

    // An approval request opens the approval, in the admin console.
    const fn = `asker_${tag.replace(/-/g, "_")}`;
    const tool = await admin.post<Made>("/admin/tools", { name: `Asker ${tag}`, slug: `asker-${tag}`, kind: "http", config: { base_url: "https://api.e2e.example", method: "POST", path: "/api/echo", request_schema: { type: "object", properties: { q: { type: "string" } } } } }, 201);
    const agent = await admin.post<Made>("/admin/agents", { slug: unique("linker"), name: `Linker ${tag}`, instructions: "Use your tool.", tools: [{ tool_definition_id: tool.id }] }, 201);
    await admin.post(`/admin/agents/${agent.id}/publish`, undefined, 200);
    await admin.raw("POST", "/v1/agents/tenant-agent/runs", { multipart: { message: `#tool ${fn} {"q": "link ${tag}"}`, session_id: crypto.randomUUID(), agent_config_id: agent.id, stream: "true", background: "true", preview: "false" } });
    const approval = await inbox(admin, `Approval needed: ${fn}`);
    const adminPage = await pageAs("tenantAdmin");
    await adminPage.goto(at("/admin/notifications"));
    await expectRendered(adminPage);
    let panel = await openInbox(adminPage);
    const item = inboxItem(panel, `Approval needed: ${fn}`);
    await expect(item).toContainText("Open →");
    await item.getByRole("button", { name: new RegExp(`Approval needed: ${fn}`) }).click();
    await expect(adminPage).toHaveURL(new RegExp(`/admin/approvals\\?approval=${approval.link!.split("=")[1]}$`));
    await expectRendered(adminPage);
    // About an activity: the admin console opens the activity.
    const [adminId] = await userIds(admin, "tenantAdmin");
    const adminRun = await admin.raw("POST", "/v1/agents/tenant-agent/runs", { multipart: { message: `#reply admin talk ${tag}`, session_id: crypto.randomUUID(), agent_config_id: agent.id, stream: "true", background: "true", preview: "false" } });
    expect(adminRun.status()).toBe(200);
    let adminActivity = "";
    await expect.poll(async () => {
      adminActivity = (await admin.get<{ items: Activity[] }>(`/admin/activities?q=${encodeURIComponent(`admin talk ${tag}`)}`)).items[0]?.id ?? "";
      return adminActivity;
    }).not.toBe("");
    await admin.post(ADMIN, { title: `See activity ${tag}`, body: "Yours", user_id: adminId, activity_id: adminActivity });
    await adminPage.reload();
    panel = await openInbox(adminPage);
    await inboxItem(panel, `See activity ${tag}`).getByRole("button", { name: new RegExp(`See activity ${tag}`) }).click();
    await expect(adminPage).toHaveURL(new RegExp(`/admin/activities/${adminActivity}$`));

    // In the workspace, an activity opens in the member's own traces.
    await admin.post(ADMIN, { title: `Your run ${tag}`, body: "Have a look", user_id: memberId, activity_id: activityId });
    const page = await pageAs("member");
    await page.goto(at("/t/acme/chat"));
    await expectRendered(page);
    panel = await openInbox(page);
    await expect(inboxItem(panel, `Your run ${tag}`)).toContainText("Open activity →");
    await inboxItem(panel, `Your run ${tag}`).getByRole("button", { name: new RegExp(`Your run ${tag}`) }).click();
    await expect(panel).toBeHidden();
    await expect(page.getByText(`about ${tag}`).first()).toBeVisible();
    // A push link to it opens the same.
    await page.goto(at(`/t/acme/chat?activity=${activityId}`));
    await expectRendered(page);
    await expect(page.getByText(`about ${tag}`).first()).toBeVisible();
    await expect(page).toHaveURL(/\/t\/acme\/chat$/);

    // Nothing else: a link to another site does nothing, whatever it looks like.
    const now = new Date().toISOString();
    const hostile = ["https://evil.example/steal", "//evil.example/steal", "/\\evil.example/steal", "javascript:alert(1)"].map((link, index) => ({
      id: crypto.randomUUID(), batch_id: crypto.randomUUID(), title: `Hostile ${index} ${tag}`, body: link, audience: "user", type: "general",
      source: "admin", activity_id: null, link, created_by: "someone", read_at: now, created_at: now,
    }));
    await page.route((url) => url.href.startsWith(`${API_URL}${ME}?`), (route) => route.fulfill({ json: hostile }));
    await page.reload();
    await expectRendered(page);
    const start = page.url();
    for (const note of hostile) {
      panel = await openInbox(page);
      const row = inboxItem(panel, note.title);
      await expect(row).not.toContainText("Open →");
      await row.getByRole("button", { name: new RegExp(note.title) }).click();
      await page.keyboard.press("Escape");
      expect(page.url()).toBe(start);
    }
  });
});
