/** Support tickets: members ask for help on a conversation; L1 works and escalates; L2 resolves; admins see all. */
import type { Page } from "@playwright/test";

import type { Api } from "../../support/api";
import { publishedAgent, publishedTeam, runTeam, unique, userIds, wing, type Made } from "../../support/build";
import { at, expect, expectRendered, pathOf, test } from "../../support/fixtures";

type Ticket = {
  id: string;
  number: number;
  status: string;
  level: number;
  message: string | null;
  requester_id: string;
  requester_label: string;
  created_by_label: string;
  assignee_id: string | null;
  assignee_label: string | null;
  activity: { id: string; name: string; channel: string; target_type: string; target_name: string | null };
  actions: string[];
};
type TicketDetail = Ticket & { resolution: string | null; escalated_by_label: string | null; events: { kind: string; actor_label: string; note: string | null }[] };
type TicketPage = { items: Ticket[]; total: number; counts: Record<string, number> };
type RequesterTicket = { id: string; number: number; status: string; message: string | null; resolution: string | null; history: { kind: string }[] };
type Notification = { title: string; body: string; type: string; link: string | null; activity_id: string | null };
type Activity = { id: string; session_id: string; runs: { message: string; reply: string | null }[] };

const TICKET_PATH = /\/admin\/support-tickets\/([0-9a-f-]{36})$/;
const NOT_ALLOWED = "You can't do that on this ticket";

/** A published team the seeded member can chat with (through a wing they're in). */
async function memberTeam(admin: Api): Promise<Made> {
  const agent = await publishedAgent(admin, "Help Agent");
  const team = await publishedTeam(admin, agent.id, "Help Team");
  const [memberId] = await userIds(admin, "member");
  await wing(admin, { status: "active", members: [{ target_type: "team", config_id: team.id }], users: [memberId] });
  return team;
}

/** The member has a conversation and asks support about it. */
async function raised(admin: Api, member: Api, tag: string, message = `Please look at this ${tag}`): Promise<{ ticket: TicketDetail; session: string }> {
  const team = await memberTeam(admin);
  const run = await runTeam(member, team.id, `#reply the team answered ${tag}`);
  expect(run.status, run.body).toBe(200);
  const mine = await member.post<RequesterTicket>(`/api/sessions/${run.sessionId}/tickets`, { message }, 201);
  return { ticket: await admin.get<TicketDetail>(`/admin/support-tickets/${mine.id}`), session: run.sessionId };
}

async function ticket(api: Api, id: string): Promise<TicketDetail> {
  return api.get<TicketDetail>(`/admin/support-tickets/${id}`);
}

async function notified(api: Api, title: string): Promise<Notification> {
  let found: Notification | undefined;
  await expect.poll(async () => {
    found = (await api.get<Notification[]>("/api/me/notifications")).find((n) => n.title === title);
    return Boolean(found);
  }).toBe(true);
  return found!;
}

async function openTicket(page: Page, id: string): Promise<void> {
  await page.goto(at(`/admin/support-tickets/${id}`));
  await expectRendered(page);
}

test.describe("asking for help", () => {
  test("[SUPPORT-001] a member asks for help on a conversation and follows the ticket", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const l1 = await apiAs("supportL1");
    const tag = unique("help").slice(-8);
    const team = await memberTeam(admin);

    const page = await pageAs("member");
    await page.goto(at(`/t/acme/teams/${team.slug}`));
    await expectRendered(page);
    const box = page.getByPlaceholder(`Message ${team.name}…`);
    await expect(box).toBeEnabled({ timeout: 20_000 });
    await box.fill(`#reply here is the answer ${tag}`);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByText(`here is the answer ${tag}`, { exact: true })).toBeVisible({ timeout: 30_000 });

    await page.getByRole("button", { name: "Get help" }).click();
    const dialog = page.getByRole("dialog", { name: "Get help with this conversation" });
    await expect(dialog.getByText("Support can read this conversation to help you.")).toBeVisible();
    await dialog.getByLabel("What went wrong?").fill(`The answer was wrong ${tag}`);
    await dialog.getByRole("button", { name: "Send to support" }).click();
    const yours = dialog.getByRole("list", { name: "Your tickets" });
    await expect(yours).toContainText("Waiting for support");
    await expect(yours).toContainText("Created ·");
    // One open ticket at a time: the form goes away while it's open.
    await expect(dialog.getByRole("button", { name: "Send to support" })).toHaveCount(0);
    const number = Number((await yours.locator("li").first().locator("span.font-mono").textContent())!.replace("#", ""));
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(page.getByRole("button", { name: `Help requested #${number}` })).toBeVisible();

    // What the desk sees.
    const listed = await admin.get<TicketPage>(`/admin/support-tickets?q=${number}`);
    const made = listed.items.find((t) => t.number === number)!;
    expect(made).toMatchObject({ status: "open", level: 1, message: `The answer was wrong ${tag}`, requester_label: "Acme Member", created_by_label: "Acme Member", assignee_id: null, activity: { channel: "chat", target_type: "team", target_name: team.name, name: `#reply here is the answer ${tag}` } });
    const created = await ticket(admin, made.id);
    expect(created.events.map((e) => [e.kind, e.actor_label, e.note])).toEqual([["created", "Acme Member", `The answer was wrong ${tag}`]]);
    // L1 hears about it.
    const heard = await notified(l1, `New ticket #${number}`);
    expect(heard).toMatchObject({ type: "support", body: `The answer was wrong ${tag}`, link: `/admin/support-tickets/${made.id}` });

    // The member's own view of it, and its rules.
    const session = (await admin.get<Activity>(`/admin/activities/${made.activity.id}`)).session_id;
    const mine = await member.get<RequesterTicket[]>(`/api/sessions/${session}/tickets`);
    expect(mine).toEqual([expect.objectContaining({ id: made.id, number, status: "open", message: `The answer was wrong ${tag}`, resolution: null, history: [expect.objectContaining({ kind: "created" })] })]);
    const again = await member.raw("POST", `/api/sessions/${session}/tickets`, { data: { message: "Again" } });
    expect(again.status()).toBe(409);
    expect(await again.json()).toEqual({ detail: `This activity already has an open ticket (#${number})` });
    // Only the person who had the conversation can raise or read tickets on it here.
    for (const other of [await apiAs("member2"), admin]) {
      await other.refused("GET", `/api/sessions/${session}/tickets`, 404);
      await other.refused("POST", `/api/sessions/${session}/tickets`, 404, {});
    }
    await member.refused("POST", `/api/sessions/${session}/tickets`, 422, { message: "x".repeat(2001) });
    await member.refused("GET", `/api/sessions/${crypto.randomUUID()}/tickets`, 404);
    // Without a message is fine too (on another conversation).
    const run = await runTeam(member, team.id, `#reply second conversation ${tag}`);
    const bare = await member.post<RequesterTicket>(`/api/sessions/${run.sessionId}/tickets`, {}, 201);
    expect(bare).toMatchObject({ status: "open", message: null });
    await notified(l1, `New ticket #${bare.number}`);
  });
});

test.describe("the support desk", () => {
  test("[SUPPORT-002] L1 sees new tickets, starts work, and escalates one to L2; or resolves it", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const l1 = await apiAs("supportL1");
    const l2 = await apiAs("supportL2");
    const tag = unique("l1").slice(-8);
    const { ticket: made } = await raised(admin, member, tag);
    expect((await ticket(l1, made.id)).actions).toEqual(["start_work"]);
    // L1 can't skip ahead: resolving or escalating needs the ticket claimed first.
    for (const action of ["resolve", "escalate"]) {
      const refused = await l1.raw("POST", `/admin/support-tickets/${made.id}/${action}`, { data: {} });
      expect(refused.status()).toBe(403);
      expect(await refused.json()).toEqual({ detail: NOT_ALLOWED });
    }
    // L2 doesn't see level-1 tickets.
    await l2.refused("GET", `/admin/support-tickets/${made.id}`, 404);
    expect((await l2.get<TicketPage>(`/admin/support-tickets?q=${made.number}`)).items.map((t) => t.id)).not.toContain(made.id);

    const page = await pageAs("supportL1");
    await page.goto(at("/admin/support-tickets"));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "Support Tickets" })).toBeVisible();
    await expect(page.getByText("Level 1 tickets. Start work to claim one, then resolve it or escalate it to L2.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Create ticket" })).toHaveCount(0);
    // The desk's only page in the menu.
    const nav = page.getByRole("navigation");
    await expect(nav.getByRole("link")).toHaveText(["Support Tickets"]);
    await page.getByLabel("Search tickets").fill(`#${made.number}`);
    await expect(page.getByText("1 ticket", { exact: true })).toBeVisible();
    const row = page.getByRole("listitem").filter({ hasText: `Please look at this ${tag}` });
    await expect(row).toContainText("Unassigned");
    await expect(row).toContainText("Acme Member");
    await row.getByRole("button", { name: "Start work" }).click();
    await expect.poll(() => pathOf(page)).toBe(at(`/admin/support-tickets/${made.id}`));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: `Ticket #${made.number}` })).toBeVisible();
    await expect(page.getByText("In progress", { exact: true })).toBeVisible();
    const aside = page.getByRole("complementary").last();
    await expect(aside).toContainText("Assigned to");
    await expect(aside).toContainText("Acme Support L1");
    await expect(page.getByRole("list", { name: "Ticket history" })).toContainText("Work started");
    // The conversation, through the ticket; no way into Activities.
    const activity = page.getByRole("region", { name: "Activity" });
    await expect(activity).toContainText(`the team answered ${tag}`);
    await expect(page.getByRole("link", { name: /Open in Activities/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Start work" })).toHaveCount(0);

    // Escalating.
    await page.getByRole("button", { name: "Escalate to L2" }).click();
    const dialog = page.getByRole("dialog", { name: "Escalate to L2" });
    await dialog.getByLabel("What should L2 know?").fill(`Needs a refund decision ${tag}`);
    await dialog.getByRole("button", { name: "Escalate" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Escalated to L2").first()).toBeVisible();
    await expect(page.getByText("Level 2")).toBeVisible();
    await expect(aside).toContainText("Escalated by");
    await expect(page.getByRole("list", { name: "Ticket history" })).toContainText(`Needs a refund decision ${tag}`);
    // L1 keeps sight of it but can't act on it any more.
    await expect(page.getByRole("button", { name: "Resolve" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Escalate to L2" })).toHaveCount(0);
    const escalated = await ticket(l1, made.id);
    expect(escalated).toMatchObject({ status: "escalated", level: 2, assignee_id: null, escalated_by_label: "Acme Support L1", actions: [] });
    expect(escalated.events.map((e) => e.kind)).toEqual(["created", "work_started", "escalated"]);
    await l1.refused("POST", `/admin/support-tickets/${made.id}/work`, 403);
    // L2 hears about it and now sees it.
    const heard = await notified(l2, `Ticket #${made.number} escalated`);
    expect(heard.link).toBe(`/admin/support-tickets/${made.id}`);
    expect((await ticket(l2, made.id)).actions).toEqual(["start_work"]);

    // Another ticket L1 resolves directly.
    const { ticket: second } = await raised(admin, member, `${tag}-b`);
    await l1.post(`/admin/support-tickets/${second.id}/work`, undefined, 200);
    expect((await ticket(l1, second.id)).actions).toEqual(["escalate", "resolve"]);
    await openTicket(page, second.id);
    await page.getByRole("button", { name: "Resolve" }).click();
    const resolveDialog = page.getByRole("dialog", { name: "Resolve ticket" });
    await resolveDialog.getByLabel("Resolution (the person who raised the ticket sees this)").fill(`Answer corrected ${tag}`);
    await resolveDialog.getByRole("button", { name: "Resolve" }).click();
    await expect(resolveDialog).toHaveCount(0);
    await expect(page.getByText("Closed", { exact: true }).first()).toBeVisible();
    await expect(aside).toContainText(`Answer corrected ${tag}`);
    expect(await ticket(l1, second.id)).toMatchObject({ status: "resolved", resolution: `Answer corrected ${tag}`, actions: [] });
    // Nothing more to do on a closed ticket.
    for (const action of ["work", "escalate", "resolve"]) await l1.refused("POST", `/admin/support-tickets/${second.id}/${action}`, 403, {});
    // The member is told, with the resolution.
    const told = await notified(member, `Ticket #${second.number} resolved`);
    expect(told).toMatchObject({ body: `Answer corrected ${tag}`, activity_id: second.activity.id });
  });

  test("[SUPPORT-003] L2 sees escalated tickets, works them and resolves them", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const l1 = await apiAs("supportL1");
    const l2 = await apiAs("supportL2");
    const tag = unique("l2").slice(-8);
    const { ticket: made, session } = await raised(admin, member, tag);
    await l1.post(`/admin/support-tickets/${made.id}/work`, undefined, 200);
    await l1.post(`/admin/support-tickets/${made.id}/escalate`, { note: `Over to you ${tag}` }, 200);

    const page = await pageAs("supportL2");
    await page.goto(at("/admin/support-tickets"));
    await expectRendered(page);
    await expect(page.getByText("Tickets escalated to Level 2, and those you are working on.")).toBeVisible();
    await page.getByRole("tab", { name: "Escalated" }).click();
    await expect(page.getByRole("tab", { name: "Escalated" })).toHaveAttribute("aria-selected", "true");
    await page.getByLabel("Search tickets").fill(tag);
    await expect(page.getByText("1 ticket", { exact: true })).toBeVisible();
    const row = page.getByRole("listitem").filter({ hasText: `Please look at this ${tag}` });
    await expect(row).toContainText("Escalated to L2");
    await row.getByRole("button", { name: "Start work" }).click();
    await expect.poll(() => pathOf(page)).toMatch(TICKET_PATH);
    await expectRendered(page);
    await expect(page.getByText("In progress · L2")).toBeVisible();
    // L2 resolves; there's nowhere higher to escalate to.
    await expect(page.getByRole("button", { name: "Escalate to L2" })).toHaveCount(0);
    expect((await ticket(l2, made.id)).actions).toEqual(["resolve"]);
    await l2.refused("POST", `/admin/support-tickets/${made.id}/escalate`, 403, {});
    // L1 still sees it (they escalated it) but it isn't theirs.
    expect((await ticket(l1, made.id)).actions).toEqual([]);
    await l1.refused("POST", `/admin/support-tickets/${made.id}/resolve`, 403, {});

    await page.getByRole("button", { name: "Resolve" }).click();
    const dialog = page.getByRole("dialog", { name: "Resolve ticket" });
    // Cancelling keeps it open.
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    expect((await ticket(l2, made.id)).status).toBe("in_progress");
    await page.getByRole("button", { name: "Resolve" }).click();
    await dialog.getByLabel(/Resolution/).fill(`Refund approved ${tag}`);
    await dialog.getByRole("button", { name: "Resolve" }).click();
    await expect(page.getByText("Closed", { exact: true }).first()).toBeVisible();
    const done = await ticket(l2, made.id);
    expect(done).toMatchObject({ status: "resolved", level: 2, resolution: `Refund approved ${tag}`, assignee_label: "Acme Support L2" });
    expect(done.events.map((e) => [e.kind, e.actor_label])).toEqual([
      ["created", "Acme Member"],
      ["work_started", "Acme Support L1"],
      ["escalated", "Acme Support L1"],
      ["work_started", "Acme Support L2"],
      ["resolved", "Acme Support L2"],
    ]);
    // Closed tab.
    await page.goto(at("/admin/support-tickets"));
    await expectRendered(page);
    await page.getByRole("tab", { name: "Closed" }).click();
    await page.getByLabel("Search tickets").fill(tag);
    await expect(page.getByRole("listitem").filter({ hasText: tag })).toContainText("Closed");

    // The member sees the outcome; support's notes stay internal.
    const mine = await member.get<RequesterTicket[]>(`/api/sessions/${session}/tickets`);
    expect(mine[0]).toMatchObject({ status: "resolved", resolution: `Refund approved ${tag}` });
    expect(mine[0].history.map((h) => h.kind)).toEqual(["created", "work_started", "escalated", "work_started", "resolved"]);
    expect(JSON.stringify(mine)).not.toContain(`Over to you ${tag}`);
    await notified(member, `Ticket #${made.number} resolved`);
    // After resolution a new ticket can be raised on the same conversation.
    const next = await member.post<RequesterTicket>(`/api/sessions/${session}/tickets`, { message: "Still wrong" }, 201);
    expect(next.number).toBeGreaterThan(made.number);
  });
});

test.describe("what support can read", () => {
  test("[SUPPORT-004] support users read a conversation only through a ticket they can see", async ({ apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const l1 = await apiAs("supportL1");
    const l2 = await apiAs("supportL2");
    const tag = unique("read").slice(-8);
    const { ticket: made } = await raised(admin, member, tag);

    const through = await l1.get<Activity>(`/admin/support-tickets/${made.id}/activity`);
    expect(through.id).toBe(made.activity.id);
    expect(through.runs[0]).toMatchObject({ message: `#reply the team answered ${tag}`, reply: `the team answered ${tag}` });
    // Not through Activities, and not for a ticket they can't see.
    await l1.refused("GET", `/admin/activities/${made.activity.id}`, 403);
    await l1.refused("GET", "/admin/activities", 403);
    await l2.refused("GET", `/admin/support-tickets/${made.id}/activity`, 404);
    await l1.refused("GET", `/admin/support-tickets/${crypto.randomUUID()}/activity`, 404);
    // Escalated, L2 can read it too.
    await l1.post(`/admin/support-tickets/${made.id}/work`, undefined, 200);
    await l1.post(`/admin/support-tickets/${made.id}/escalate`, {}, 200);
    expect((await l2.get<Activity>(`/admin/support-tickets/${made.id}/activity`)).id).toBe(made.activity.id);
    // Another organization can't reach the ticket or its conversation.
    const other = await apiAs("otherOrgAdmin");
    for (const path of [`/admin/support-tickets/${made.id}`, `/admin/support-tickets/${made.id}/activity`]) await other.refused("GET", path, 404);
    for (const action of ["work", "escalate", "resolve"]) await other.refused("POST", `/admin/support-tickets/${made.id}/${action}`, 404, {});
    expect((await other.get<TicketPage>(`/admin/support-tickets?q=${tag}`)).total).toBe(0);
  });
});

test.describe("admins", () => {
  test("[SUPPORT-005] admins see every ticket, raise tickets on any activity, and can act at any step", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const tag = unique("adm").slice(-8);
    const team = await memberTeam(admin);
    const run = await runTeam(member, team.id, `#reply needs a look ${tag}`);
    expect(run.status).toBe(200);
    let activityId = "";
    await expect.poll(async () => {
      activityId = (await admin.get<{ items: { id: string }[] }>(`/admin/activities?q=${encodeURIComponent(`needs a look ${tag}`)}`)).items[0]?.id ?? "";
      return activityId;
    }).not.toBe("");

    // Raising a ticket from the desk: pick the activity, add a message.
    const page = await pageAs("tenantAdmin");
    await page.goto(at("/admin/support-tickets"));
    await expectRendered(page);
    await expect(page.getByText("Every ticket in this workspace. L1 support claims and escalates; L2 handles escalations.")).toBeVisible();
    await page.getByRole("button", { name: "Create ticket" }).click();
    const dialog = page.getByRole("dialog", { name: "Create Support Ticket" });
    await expect(dialog.getByRole("button", { name: "Create ticket" })).toBeDisabled();
    await dialog.locator("#ticket-activity").fill(`nothing matches ${tag}`);
    await expect(dialog.getByText("No activities match.")).toBeVisible();
    await dialog.locator("#ticket-activity").fill(`needs a look ${tag}`);
    await dialog.getByRole("list", { name: "Matching activities" }).getByRole("button").first().click();
    await expect(dialog.getByRole("button", { name: "Change" })).toBeVisible();
    await dialog.locator("#ticket-message").fill(`Admin noticed ${tag}`);
    await dialog.getByRole("button", { name: "Create ticket" }).click();
    await expect.poll(() => pathOf(page)).toMatch(TICKET_PATH);
    await expectRendered(page);
    const id = TICKET_PATH.exec(pathOf(page))![1];
    const made = await ticket(admin, id);
    expect(made).toMatchObject({ status: "open", message: `Admin noticed ${tag}`, created_by_label: "Acme Admin", requester_label: "Acme Member", actions: ["start_work", "escalate", "resolve"] });
    await expect(page.getByText(`Raised by Acme Admin`)).toBeVisible();
    // Admins can go to the whole activity.
    await expect(page.getByRole("link", { name: /Open in Activities/ })).toHaveAttribute("href", at(`/admin/activities/${activityId}`));
    // A second open ticket on the same activity is refused.
    const twice = await admin.raw("POST", "/admin/support-tickets", { data: { activity_id: activityId } });
    expect(twice.status()).toBe(409);
    expect(await twice.json()).toEqual({ detail: `This activity already has an open ticket (#${made.number})` });
    await admin.refused("POST", "/admin/support-tickets", 404, { activity_id: crypto.randomUUID() });
    await admin.refused("POST", "/admin/support-tickets", 422, { activity_id: activityId, message: "x".repeat(2001) });

    // An admin escalates straight from open, then resolves an escalated ticket without claiming it.
    await page.getByRole("button", { name: "Escalate to L2" }).click();
    await page.getByRole("dialog", { name: "Escalate to L2" }).getByRole("button", { name: "Escalate" }).click();
    await expect(page.getByText("Escalated to L2").first()).toBeVisible();
    expect((await ticket(admin, id)).actions).toEqual(["start_work", "resolve"]);
    await page.getByRole("button", { name: "Resolve" }).click();
    await page.getByRole("dialog", { name: "Resolve ticket" }).getByRole("button", { name: "Resolve" }).click();
    await expect(page.getByText("Closed", { exact: true }).first()).toBeVisible();
    const closed = await ticket(admin, id);
    expect(closed).toMatchObject({ status: "resolved", resolution: null, assignee_label: "Acme Admin" });
    // The member who had the conversation is told (the admin resolved it themselves).
    await notified(member, `Ticket #${made.number} resolved`);

    // From the activity's own page: the Support tickets tab lists it and raises another.
    await page.goto(at(`/admin/activities/${activityId}`));
    await expectRendered(page);
    await page.getByRole("tab", { name: "Support tickets" }).click();
    const tab = page.getByRole("region", { name: "Support tickets" });
    await expect(tab.getByRole("link", { name: `#${made.number}` })).toBeVisible();
    await expect(tab).toContainText("Assigned to Acme Admin");
    await tab.getByLabel("Message for support").fill(`Second look ${tag}`);
    await tab.getByRole("button", { name: "Create support ticket" }).click();
    await expect(tab).toContainText(`Second look ${tag}`);
    await expect(tab).toContainText("Not assigned");
    await expect(tab.getByRole("button", { name: "Create support ticket" })).toHaveCount(0);
    const onActivity = await admin.get<TicketPage>(`/admin/support-tickets?activity_id=${activityId}`);
    expect(onActivity.total).toBe(2);
    expect(onActivity.counts).toMatchObject({ total: 2, unassigned: 1, closed: 1, assigned: 0, escalated: 0 });

    // Tabs, search and counts.
    const byTab = async (tabName: string) => (await admin.get<TicketPage>(`/admin/support-tickets?activity_id=${activityId}&tab=${tabName}`)).items.map((t) => t.status);
    expect(await byTab("unassigned")).toEqual(["open"]);
    expect(await byTab("closed")).toEqual(["resolved"]);
    expect(await byTab("assigned")).toEqual([]);
    expect(await byTab("escalated")).toEqual([]);
    await admin.refused("GET", "/admin/support-tickets?tab=sleeping", 422);
    await admin.refused("GET", "/admin/support-tickets?page_size=101", 422);
    for (const q of [`#${made.number}`, `needs a look ${tag}`, team.name, "Acme Member", `Second look ${tag}`]) {
      const found = (await admin.get<TicketPage>(`/admin/support-tickets?q=${encodeURIComponent(q)}&activity_id=${activityId}`)).items;
      expect(found.length, q).toBeGreaterThan(0);
    }
    await page.goto(at("/admin/support-tickets"));
    await expectRendered(page);
    await page.getByLabel("Search tickets").fill(`no ticket has this ${tag}`);
    await expect(page.getByText("No tickets match your search.")).toBeVisible();
    await page.getByLabel("Search tickets").fill(`Second look ${tag}`);
    await expect(page.getByText("1 ticket", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: /^Unassigned\s*\d+$/ }).click();
    await expect(page.getByRole("tab", { name: "Unassigned" })).toHaveAttribute("aria-selected", "true");
    await page.getByRole("listitem").filter({ hasText: `Second look ${tag}` }).getByRole("button", { name: "Start work" }).click();
    await expect.poll(() => pathOf(page)).toMatch(TICKET_PATH);
    await page.getByRole("link", { name: "Back to support tickets" }).click();
    await expect.poll(() => pathOf(page)).toBe(at("/admin/support-tickets"));
  });
});

test.describe("support users' reach", () => {
  test("[SUPPORT-006] support users can't open other admin pages or APIs, or raise tickets; others can't use the desk", async ({ pageAs, apiAs }) => {
    for (const who of ["supportL1", "supportL2"] as const) {
      const api = await apiAs(who);
      for (const path of ["/admin/agents", "/admin/teams", "/admin/tools", "/admin/activities", "/admin/users", "/admin/llms", "/admin/wings", "/admin/api-keys"]) {
        await api.refused("GET", path, 403);
      }
      const refused = await api.raw("POST", "/admin/support-tickets", { data: { activity_id: crypto.randomUUID() } });
      expect(refused.status()).toBe(403);
      expect(await refused.json()).toEqual({ detail: "Only workspace admins can raise tickets here" });
    }
    for (const who of ["builder", "member"] as const) {
      const api = await apiAs(who);
      await api.refused("GET", "/admin/support-tickets", 403);
      await api.refused("POST", "/admin/support-tickets", 403, { activity_id: crypto.randomUUID() });
    }
    // Any other admin page sends a support user back to the desk.
    const page = await pageAs("supportL2");
    for (const path of ["/admin/agents", "/admin/activities"]) {
      await page.goto(at(path));
      await expect.poll(() => pathOf(page), { timeout: 20_000 }).toBe(at("/admin/support-tickets"));
    }
    await expectRendered(page);
    await expect(page.getByRole("button", { name: "Create ticket" })).toHaveCount(0);
  });
});
