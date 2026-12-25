/** Schedules: run a team or flow on a timer, for the workspace, for chosen people, or for oneself. */
import type { Locator, Page } from "@playwright/test";

import type { Api } from "../../support/api";
import { freshWorkspace, publishedAgent, publishedFlow, publishedTeam, unique, userIds, wing, type Made } from "../../support/build";
import { at, expect, expectRendered, test } from "../../support/fixtures";

type Timing = { kind: string; every?: number; time?: string; days?: number[]; day?: number; run_at?: string; cron?: string };
type Schedule = {
  id: string;
  name: string;
  scope: "org" | "user";
  owner: { user_id: string; name: string } | null;
  wing: { id: string; name: string } | null;
  target: { type: "team" | "workflow"; id: string; name: string };
  audience: "self" | "users" | "org";
  audience_user_ids: string[];
  audience_label: string;
  timing: Timing;
  timing_label: string;
  timezone: string;
  message: string;
  enabled: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
};
type Run = {
  id: string;
  trigger: "manual" | "cron";
  status: "queued" | "running" | "completed" | "error" | "skipped";
  user: { user_id: string; name: string } | null;
  activity_id: string | null;
  error: string | null;
  reply: string | null;
  scheduled_for: string | null;
  completed_at: string | null;
};
type Preview = { valid: boolean; error: string | null; label: string | null; next_runs: string[] };
type Catalog = { wings: { id: string; name: string; status: string }[]; targets: { target_type: string; target_id: string; name: string; wing_ids: string[] }[] };
type Eligible = { user_id: string; name: string; email: string | null };
type Notification = { title: string; body: string; type: string; link: string | null; activity_id: string | null };
type Activity = { id: string; name: string; channel: string; user_id: string; target_name: string | null; runs: { name: string; message: string; reply: string | null }[] };

const ADMIN = "/api/admin/schedules";
const ME = "/api/me/schedules";
const PERSONAL_ONLY = "A personal schedule can only be paused or deleted";
const DAILY = { kind: "daily", time: "09:00" };

function body(target: Made, kind: "team" | "workflow", extra: Record<string, unknown> = {}) {
  return { name: unique("sched"), target_type: kind, target_id: target.id, timing: DAILY, timezone: "UTC", message: "#reply scheduled hello", ...extra };
}

/** A published team and flow, and a wing that holds both and is assigned to the member. */
async function tasks(admin: Api) {
  const agent = await publishedAgent(admin, "Timer Agent");
  const team = await publishedTeam(admin, agent.id, "Timer Team");
  const flow = await publishedFlow(admin, agent.id, "Timer Flow");
  const [memberId, member2Id] = await userIds(admin, "member", "member2");
  const held = await wing(admin, {
    members: [
      { target_type: "team", config_id: team.id },
      { target_type: "workflow", config_id: flow.id },
    ],
    users: [memberId],
  });
  return { agent, team, flow, wing: held, memberId, member2Id };
}

/** The runs once none is waiting or running (and at least `count` exist). */
async function settled(api: Api, base: string, id: string, count = 1): Promise<Run[]> {
  let runs: Run[] = [];
  await expect
    .poll(
      async () => {
        runs = await api.get<Run[]>(`${base}/${id}/runs`);
        return runs.length >= count && runs.every((run) => run.status !== "queued" && run.status !== "running");
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  return runs;
}

async function notified(api: Api, title: string): Promise<Notification> {
  let found: Notification | undefined;
  await expect
    .poll(async () => {
      found = (await api.get<Notification[]>("/api/me/notifications")).find((n) => n.title === title);
      return Boolean(found);
    })
    .toBe(true);
  return found!;
}

/** `YYYY-MM-DDTHH:MM` in UTC, `minutes` from now (or the one after if that minute is about to start). */
function utcMinute(minutes: number, now = new Date()): string {
  const at = new Date(now.getTime() + minutes * 60_000);
  if (minutes === 1 && 60 - now.getUTCSeconds() < 20) at.setUTCMinutes(at.getUTCMinutes() + 1);
  return at.toISOString().slice(0, 16);
}

/** One row of the admin list, found by its schedule name. */
function row(page: Page, name: string): Locator {
  return page.getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
}

async function pickTimezone(scope: Locator, page: Page, id: string, zone: string): Promise<void> {
  const box = scope.locator(`#${id}`);
  await box.click();
  await box.fill(zone);
  await page.getByRole("option", { name: zone, exact: true }).click();
  await expect(box).toHaveValue(zone);
}

async function openSchedules(page: Page): Promise<void> {
  await page.goto(at("/admin/schedules"));
  await expectRendered(page);
  await expect(page.getByRole("heading", { name: "Schedules", level: 1 })).toBeVisible();
}

test.describe("org schedules", () => {
  test("[SCHEDULES-001] create a schedule for a team or flow at every frequency; cron is for admins", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const { agent, team, flow, wing: held } = await tasks(admin);

    // Every frequency, through the API, with the label people read.
    const kinds: [Timing, string][] = [
      [{ kind: "minutes", every: 30 }, "Every 30 minutes"],
      [{ kind: "hours", every: 2 }, "Every 2 hours"],
      [{ kind: "daily", time: "07:30" }, "Daily at 07:30"],
      [{ kind: "weekly", time: "09:00", days: [0, 2] }, "Weekly on Mon, Wed at 09:00"],
      [{ kind: "monthly", time: "18:15", day: 31 }, "Monthly on day 31 at 18:15"],
      [{ kind: "once", run_at: "2031-01-31T09:00" }, "Once at 2031-01-31 09:00"],
      [{ kind: "cron", cron: "0 9 * * 1-5" }, "Cron 0 9 * * 1-5"],
    ];
    for (const [index, [timing, label]] of kinds.entries()) {
      const kind = index % 2 ? "workflow" : "team";
      const made = await admin.post<Schedule>(ADMIN, body(kind === "team" ? team : flow, kind, { timing, timezone: "Asia/Kolkata" }), 201);
      expect(made).toMatchObject({ scope: "org", owner: null, audience: "self", audience_label: "Runs as the schedule", timing_label: label, timezone: "Asia/Kolkata", enabled: true, last_status: null });
      expect(made.target).toEqual({ type: kind, id: kind === "team" ? team.id : flow.id, name: kind === "team" ? team.name : flow.name });
      expect(Date.parse(made.next_run_at!)).toBeGreaterThan(Date.now());
      expect(await admin.get<Schedule>(`${ADMIN}/${made.id}`)).toMatchObject({ id: made.id, timing_label: label });
    }
    // A one-time schedule fires at its local time in its own zone: 09:00 in Kolkata is 03:30 UTC.
    const once = await admin.post<Schedule>(ADMIN, body(team, "team", { timing: { kind: "once", run_at: "2031-01-31T09:00" }, timezone: "Asia/Kolkata" }), 201);
    expect(once.next_run_at).toMatch(/^2031-01-31T03:30:00/);

    // Created paused: no next run until it is resumed.
    const paused = await admin.post<Schedule>(ADMIN, body(team, "team", { enabled: false }), 201);
    expect(paused).toMatchObject({ enabled: false, next_run_at: null });

    // In a wing: only a team or flow that wing holds.
    const inWing = await admin.post<Schedule>(ADMIN, body(flow, "workflow", { wing_id: held.id }), 201);
    expect(inWing.wing).toEqual({ id: held.id, name: held.name });
    const elsewhere = await publishedTeam(admin, agent.id, "Outside Team");
    const refused: [Record<string, unknown>, number, string][] = [
      [body(elsewhere, "team", { wing_id: held.id }), 400, "That team or flow isn't part of this wing"],
      [{ ...body(team, "team"), timing: { kind: "minutes", every: 2 } }, 400, "Every X minutes needs a number from 5 to 1440"],
      [{ ...body(team, "team"), timing: { kind: "hours", every: 721 } }, 400, "Every X hours needs a number from 1 to 720"],
      [{ ...body(team, "team"), timing: { kind: "hours", every: 0 } }, 400, "Input should be greater than or equal to 1"],
      [{ ...body(team, "team"), timing: { kind: "weekly", time: "09:00", days: [] } }, 400, "Pick at least one day of the week"],
      [{ ...body(team, "team"), timing: { kind: "daily", time: "9am" } }, 400, "Time must be HH:MM (24-hour)"],
      [{ ...body(team, "team"), timing: { kind: "once", run_at: "2020-01-01T09:00" } }, 400, "Pick a time in the future for a one-time schedule"],
      [{ ...body(team, "team"), timing: { kind: "cron", cron: "every day" } }, 400, "Invalid cron expression; use a standard 5-field cron"],
      [{ ...body(team, "team"), timezone: "Mars/Olympus" }, 400, "Unknown timezone"],
    ];
    for (const [data, status, detail] of refused) {
      const response = await admin.raw("POST", ADMIN, { data });
      expect(response.status(), await response.text()).toBe(status);
      expect((await response.json()).detail).toBe(detail);
    }
    // Only a published team or flow, of this workspace.
    const draft = await admin.post<Made>("/admin/teams", { slug: unique("draft"), name: `Draft ${unique("t").slice(-6)}`, member_config_ids: [agent.id] }, 201);
    const unpublished = await admin.raw("POST", ADMIN, { data: body(draft, "team") });
    expect(unpublished.status()).toBe(400);
    expect((await unpublished.json()).detail).toBe("Pick a published team or flow");
    expect((await admin.raw("POST", ADMIN, { data: body({ ...team, id: crypto.randomUUID() }, "team") })).status()).toBe(400);
    const other = await apiAs("otherOrgAdmin");
    expect((await other.raw("POST", ADMIN, { data: body(team, "team") })).status()).toBe(400);
    await other.refused("GET", `${ADMIN}/${once.id}`, 404);
    // Names are unique; the request has to be whole.
    const named = body(team, "team");
    await admin.post(ADMIN, named, 201);
    const twice = await admin.raw("POST", ADMIN, { data: named });
    expect(twice.status()).toBe(409);
    expect((await twice.json()).detail).toBe("A schedule with this name already exists");
    await admin.refused("POST", ADMIN, 422, { name: "No target", timing: DAILY, message: "hi" });
    await admin.refused("POST", ADMIN, 422, { ...body(team, "team"), message: "" });
    await admin.refused("GET", `${ADMIN}/${crypto.randomUUID()}`, 404);

    // Edit: rename, change the timing, move into a wing and out again.
    const edited = await admin.patch<Schedule>(`${ADMIN}/${paused.id}`, { name: `${paused.name} edited`, timing: { kind: "hours", every: 6 }, wing_id: held.id });
    expect(edited).toMatchObject({ name: `${paused.name} edited`, timing_label: "Every 6 hours", wing: { id: held.id }, enabled: false, next_run_at: null });
    expect((await admin.patch<Schedule>(`${ADMIN}/${paused.id}`, { wing_id: null })).wing).toBeNull();
    await admin.refused("PATCH", `${ADMIN}/${paused.id}`, 400, { timing: { kind: "cron", cron: "nope" } });
    await admin.refused("PATCH", `${ADMIN}/${paused.id}`, 409, { name: named.name });

    // The catalog the editor offers: published teams and flows, and the wings that hold them.
    const catalog = await admin.get<Catalog>(`${ADMIN}/targets/catalog`);
    expect(catalog.targets.find((t) => t.target_id === team.id)).toMatchObject({ target_type: "team", name: team.name, wing_ids: [held.id] });
    expect(catalog.targets.find((t) => t.target_id === flow.id)).toMatchObject({ target_type: "workflow", wing_ids: [held.id] });
    expect(catalog.targets.some((t) => t.target_id === draft.id)).toBe(false);
    expect(catalog.wings.find((w) => w.id === held.id)).toMatchObject({ name: held.name, status: "active" });

    // The same in the page: a weekly team schedule in a wing, then a cron one for a flow.
    const page = await pageAs("tenantAdmin");
    await openSchedules(page);
    await page.getByRole("button", { name: "New schedule" }).click();
    let dialog = page.getByRole("dialog", { name: "New schedule" });
    await dialog.getByRole("button", { name: "Create schedule" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Name, task and instructions are required.");
    const weekly = unique("Weekly UI");
    await dialog.getByLabel("Schedule name").fill(weekly);
    await dialog.locator("#schedule-wing").selectOption({ label: held.name });
    // The wing narrows the task list to what it holds.
    await expect(dialog.locator("#schedule-task option", { hasText: elsewhere.name })).toHaveCount(0);
    await dialog.locator("#schedule-task").selectOption({ label: `${team.name} · Team` });
    await dialog.locator("#schedule-kind").selectOption("weekly");
    await dialog.getByRole("button", { name: "Wed", exact: true }).click();
    await dialog.getByRole("button", { name: "Fri", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Wed", exact: true })).toHaveAttribute("aria-pressed", "true");
    await dialog.locator("#schedule-time").fill("08:45");
    await pickTimezone(dialog, page, "schedule-timezone", "UTC");
    await expect(dialog.getByText("Weekly on Mon, Wed, Fri at 08:45")).toBeVisible();
    await dialog.getByLabel("Task instructions").fill("#reply weekly digest");
    await dialog.getByRole("button", { name: "Create schedule" }).click();
    await expect(dialog).toBeHidden();
    let shown = row(page, weekly);
    await expect(shown).toContainText(`${team.name} · Team · ${held.name}`);
    await expect(shown).toContainText("Runs as the schedule");
    await expect(shown).toContainText("Weekly on Mon, Wed, Fri at 08:45 · UTC");
    await expect(shown).toContainText("Enabled");
    const weeklyMade = (await admin.get<Schedule[]>(ADMIN)).find((s) => s.name === weekly)!;
    expect(weeklyMade).toMatchObject({ timing: { kind: "weekly", time: "08:45", days: [0, 2, 4] }, timezone: "UTC", message: "#reply weekly digest", wing: { id: held.id } });

    await page.getByRole("button", { name: "New schedule" }).click();
    dialog = page.getByRole("dialog", { name: "New schedule" });
    const cron = unique("Cron UI");
    await dialog.getByLabel("Schedule name").fill(cron);
    await dialog.locator("#schedule-task").selectOption({ label: `${flow.name} · Flow` });
    await dialog.locator("#schedule-kind").selectOption({ label: "Cron (advanced)" });
    await dialog.locator("#schedule-cron").fill("30 6 1 * *");
    await pickTimezone(dialog, page, "schedule-timezone", "UTC");
    await expect(dialog.getByText("Cron 30 6 1 * *")).toBeVisible();
    await dialog.getByLabel("Task instructions").fill("#reply monthly report");
    await dialog.getByLabel("Enable immediately").uncheck();
    await dialog.getByRole("button", { name: "Create schedule" }).click();
    await expect(dialog).toBeHidden();
    shown = row(page, cron);
    await expect(shown).toContainText(`${flow.name} · Flow`);
    await expect(shown).toContainText("Paused");

    // A one-time schedule, then edit it from the row.
    await page.getByRole("button", { name: "New schedule" }).click();
    dialog = page.getByRole("dialog", { name: "New schedule" });
    const oneTime = unique("Once UI");
    await dialog.getByLabel("Schedule name").fill(oneTime);
    await dialog.locator("#schedule-task").selectOption({ label: `${team.name} · Team` });
    await dialog.getByRole("radio", { name: "One time" }).click();
    await dialog.locator("#schedule-run-at").fill("2031-03-04T10:20");
    await pickTimezone(dialog, page, "schedule-timezone", "UTC");
    await expect(dialog.getByText("Once on 2031-03-04 10:20")).toBeVisible();
    await dialog.getByLabel("Task instructions").fill("#reply once");
    await dialog.getByRole("button", { name: "Create schedule" }).click();
    await expect(dialog).toBeHidden();
    await expect(row(page, oneTime)).toContainText("Once at 2031-03-04 10:20 · UTC");
    await row(page, oneTime).getByRole("button", { name: "Edit" }).click();
    dialog = page.getByRole("dialog", { name: "Edit schedule" });
    await expect(dialog.getByLabel("Schedule name")).toHaveValue(oneTime);
    await expect(dialog.getByLabel("Enable immediately")).toHaveCount(0);
    await dialog.getByRole("radio", { name: "Recurring" }).click();
    await dialog.locator("#schedule-kind").selectOption({ label: "Monthly" });
    await dialog.locator("#schedule-day").fill("15");
    await dialog.getByLabel("Schedule name").fill(`${oneTime} monthly`);
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(dialog).toBeHidden();
    await expect(row(page, `${oneTime} monthly`)).toContainText("Monthly on day 15 at 09:00 · UTC");
    // A taken name is refused in the editor.
    await row(page, `${oneTime} monthly`).getByRole("button", { name: "Edit" }).click();
    dialog = page.getByRole("dialog", { name: "Edit schedule" });
    await dialog.getByLabel("Schedule name").fill(weekly);
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(dialog.getByRole("alert")).toContainText("A schedule with this name already exists");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
  });

  test("[SCHEDULES-002] preview the next run times before saving", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");

    const daily = await admin.post<Preview>(`${ADMIN}/preview`, { timing: { kind: "daily", time: "09:00" }, timezone: "UTC" });
    expect(daily).toMatchObject({ valid: true, error: null, label: "Daily at 09:00" });
    expect(daily.next_runs).toHaveLength(5);
    const times = daily.next_runs.map((iso) => Date.parse(iso));
    expect(times[0]).toBeGreaterThan(Date.now());
    for (let i = 1; i < times.length; i += 1) expect(times[i] - times[i - 1]).toBe(24 * 3600_000);
    for (const iso of daily.next_runs) expect(new Date(iso).toISOString().slice(11, 16)).toBe("09:00");

    // In its own zone: 09:00 in New York is 13:00 or 14:00 UTC.
    const ny = await admin.post<Preview>(`${ADMIN}/preview`, { timing: { kind: "daily", time: "09:00" }, timezone: "America/New_York" });
    for (const iso of ny.next_runs) expect(["13:00", "14:00"]).toContain(new Date(iso).toISOString().slice(11, 16));
    // A day 31 in a short month runs on its last day.
    const monthly = await admin.post<Preview>(`${ADMIN}/preview`, { timing: { kind: "monthly", time: "09:00", day: 31 }, timezone: "UTC" });
    for (const iso of monthly.next_runs) {
      const day = new Date(iso);
      const last = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate();
      expect(day.getUTCDate()).toBe(Math.min(31, last));
    }
    const every = await admin.post<Preview>(`${ADMIN}/preview`, { timing: { kind: "minutes", every: 15 }, timezone: "UTC" });
    expect(every.label).toBe("Every 15 minutes");
    expect(Date.parse(every.next_runs[1]) - Date.parse(every.next_runs[0])).toBe(15 * 60_000);
    const once = await admin.post<Preview>(`${ADMIN}/preview`, { timing: { kind: "once", run_at: "2031-01-31T09:00" }, timezone: "UTC" });
    expect(once).toMatchObject({ valid: true, label: "Once at 2031-01-31 09:00", next_runs: [expect.stringMatching(/^2031-01-31T09:00:00/)] });
    const cron = await admin.post<Preview>(`${ADMIN}/preview`, { timing: { kind: "cron", cron: "0 9 * * 1-5" }, timezone: "UTC" });
    expect(cron.label).toBe("Cron 0 9 * * 1-5");
    for (const iso of cron.next_runs) expect([1, 2, 3, 4, 5]).toContain(new Date(iso).getUTCDay());

    // A bad timing is answered, not refused.
    for (const [timing, timezone, error] of [
      [{ kind: "cron", cron: "61 * * * *" }, "UTC", "Invalid cron expression; use a standard 5-field cron"],
      [{ kind: "once", run_at: "2020-01-01T09:00" }, "UTC", "Pick a time in the future for a one-time schedule"],
      [{ kind: "once", run_at: "tomorrow" }, "UTC", "Run at must be a date and time like 2027-01-31T09:00"],
      [{ kind: "daily", time: "09:00" }, "Nowhere/City", "Unknown timezone"],
    ] as const) {
      expect(await admin.post<Preview>(`${ADMIN}/preview`, { timing, timezone })).toEqual({ valid: false, error, label: null, next_runs: [] });
    }
    await admin.refused("POST", `${ADMIN}/preview`, 422, { timing: { kind: "yearly" } });

    // Members preview their own; the admin preview is for admins.
    expect((await member.post<Preview>(`${ME}/preview`, { timing: { kind: "hours", every: 3 }, timezone: "UTC" })).label).toBe("Every 3 hours");
    await member.refused("POST", `${ADMIN}/preview`, 403, { timing: DAILY, timezone: "UTC" });

    // The editor shows the server's preview as the timing changes.
    const page = await pageAs("tenantAdmin");
    await openSchedules(page);
    await page.getByRole("button", { name: "New schedule" }).click();
    const dialog = page.getByRole("dialog", { name: "New schedule" });
    await pickTimezone(dialog, page, "schedule-timezone", "UTC");
    const preview = dialog.locator("[aria-live=polite]");
    await expect(preview).toContainText("Daily at 09:00");
    await expect(preview).toContainText("Next runs (UTC):");
    await dialog.locator("#schedule-kind").selectOption({ label: "Every X hours" });
    await dialog.locator("#schedule-every").fill("4");
    await expect(preview).toContainText("Every 4 hours");
    await dialog.locator("#schedule-kind").selectOption({ label: "Every X minutes" });
    await dialog.locator("#schedule-every").fill("3");
    await expect(preview).toHaveText("Every X minutes needs a number from 5 to 1440");
    await dialog.locator("#schedule-kind").selectOption({ label: "Cron (advanced)" });
    await dialog.locator("#schedule-cron").fill("not a cron");
    await expect(preview).toHaveText("Invalid cron expression; use a standard 5-field cron");
    await dialog.locator("#schedule-cron").fill("15 8 * * 6");
    await expect(preview).toContainText("Cron 15 8 * * 6");
    await expect(preview).toContainText(/Next runs \(UTC\): Sat/);
    await dialog.getByRole("radio", { name: "One time" }).click();
    await dialog.locator("#schedule-run-at").fill("2021-05-05T05:05");
    await expect(preview).toHaveText("Pick a time in the future for a one-time schedule");
    await pickTimezone(dialog, page, "schedule-timezone", "Asia/Tokyo");
    await dialog.locator("#schedule-run-at").fill("2031-05-05T05:05");
    await expect(preview).toContainText("Once on 2031-05-05 05:05");
    await expect(preview).toContainText("Next runs (Asia/Tokyo):");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
  });

  test("[SCHEDULES-003] audience: run once, for selected users, or for everyone who holds the task", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const { team, flow, wing: held, memberId, member2Id } = await tasks(admin);

    // Who can a schedule run for: the people who hold the task (here, through the wing).
    const eligible = await admin.get<Eligible[]>(`${ADMIN}/eligible-users?target_type=team&target_id=${team.id}&wing_id=${held.id}`);
    expect(eligible.map((u) => u.user_id)).toEqual([memberId]);
    expect(eligible[0]).toMatchObject({ name: "Acme Member", email: "member@acme.example.com" });
    const anyWing = await admin.get<Eligible[]>(`${ADMIN}/eligible-users?target_type=workflow&target_id=${flow.id}`);
    expect(anyWing.map((u) => u.user_id)).toContain(memberId);
    expect(anyWing.map((u) => u.user_id)).not.toContain(member2Id);
    // A wing that doesn't hold the task holds no one for it.
    const empty = await wing(admin, { users: [member2Id] });
    expect(await admin.get<Eligible[]>(`${ADMIN}/eligible-users?target_type=team&target_id=${team.id}&wing_id=${empty.id}`)).toEqual([]);
    await admin.refused("GET", `${ADMIN}/eligible-users?target_type=agent&target_id=${team.id}`, 422);
    await member.refused("GET", `${ADMIN}/eligible-users?target_type=team&target_id=${team.id}`, 403);

    // Selected users: only people who hold it, at most hourly.
    const chosen = await admin.post<Schedule>(ADMIN, body(team, "team", { wing_id: held.id, audience: "users", audience_user_ids: [memberId], message: "#reply for you" }), 201);
    expect(chosen).toMatchObject({ audience: "users", audience_user_ids: [memberId], audience_label: "1 selected user" });
    for (const [extra, detail] of [
      [{ audience: "users", audience_user_ids: [] }, "Pick at least one user"],
      [{ audience: "users", audience_user_ids: [memberId, member2Id] }, "Some of the selected users can't run this task"],
      [{ audience: "users", audience_user_ids: [memberId], timing: { kind: "minutes", every: 30 } }, "A schedule for several users can run at most once an hour"],
      [{ audience: "org", timing: { kind: "minutes", every: 59 } }, "A schedule for several users can run at most once an hour"],
    ] as const) {
      const response = await admin.raw("POST", ADMIN, { data: body(team, "team", { wing_id: held.id, ...extra }) });
      expect(response.status()).toBe(400);
      expect((await response.json()).detail).toBe(detail);
    }
    const hourly = await admin.post<Schedule>(ADMIN, body(team, "team", { audience: "org", timing: { kind: "hours", every: 1 } }), 201);
    expect(hourly.audience_label).toBe("Everyone who holds the task");
    // Back to running once: the picks are dropped.
    expect(await admin.patch<Schedule>(`${ADMIN}/${chosen.id}`, { audience: "self" })).toMatchObject({ audience: "self", audience_user_ids: [] });
    await admin.patch(`${ADMIN}/${chosen.id}`, { audience: "users", audience_user_ids: [memberId] });

    // A run for each person, as that person.
    const queued = await admin.post<Run[]>(`${ADMIN}/${chosen.id}/run`, undefined, 202);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ trigger: "manual", user: { user_id: memberId, name: "Acme Member" } });
    const [forMember] = await settled(admin, ADMIN, chosen.id);
    expect(forMember).toMatchObject({ status: "completed", reply: "for you", user: { name: "Acme Member" } });
    const everyone = await admin.post<Schedule>(ADMIN, body(flow, "workflow", { wing_id: held.id, audience: "org", message: "#reply for all of you" }), 201);
    const fanned = await admin.post<Run[]>(`${ADMIN}/${everyone.id}/run`, undefined, 202);
    expect(fanned.map((r) => r.user?.user_id)).toEqual([memberId]);
    expect((await settled(admin, ADMIN, everyone.id))[0]).toMatchObject({ status: "completed", reply: "for all of you" });
    // Nobody holds it: nothing to run.
    const nobody = await admin.post<Schedule>(ADMIN, body(team, "team", { wing_id: held.id, audience: "org" }), 201);
    await admin.put(`/admin/wings/${held.id}/users`, { user_ids: [] });
    const none = await admin.raw("POST", `${ADMIN}/${nobody.id}/run`);
    expect(none.status()).toBe(400);
    expect((await none.json()).detail).toBe("Nobody in the audience can run this task");
    await admin.put(`/admin/wings/${held.id}/users`, { user_ids: [memberId] });

    // The editor lists who holds the task and keeps the picks.
    const page = await pageAs("tenantAdmin");
    await openSchedules(page);
    await page.getByRole("button", { name: "New schedule" }).click();
    const dialog = page.getByRole("dialog", { name: "New schedule" });
    const name = unique("Picked UI");
    await dialog.getByLabel("Schedule name").fill(name);
    await dialog.getByRole("radio", { name: /^Selected users/ }).click();
    await expect(dialog.getByText("Pick a task first.")).toBeVisible();
    await expect(dialog.getByText("Runs for several people can repeat at most once an hour.", { exact: false })).toBeVisible();
    await dialog.locator("#schedule-wing").selectOption({ label: held.name });
    await dialog.locator("#schedule-task").selectOption({ label: `${team.name} · Team` });
    const people = dialog.getByRole("checkbox");
    await expect(people).toHaveCount(1);
    await dialog.getByLabel("Search users").fill("nobody-matches");
    await expect(dialog.getByText("No users match.")).toBeVisible();
    await dialog.getByLabel("Search users").fill("member");
    await dialog.getByRole("checkbox", { name: /Acme Member/ }).check();
    await expect(dialog.getByText("1 selected")).toBeVisible();
    await dialog.getByLabel("Task instructions").fill("#reply picked");
    await dialog.getByRole("button", { name: "Create schedule" }).click();
    await expect(dialog).toBeHidden();
    await expect(row(page, name)).toContainText("1 selected user");
    const pickedMade = (await admin.get<Schedule[]>(ADMIN)).find((s) => s.name === name)!;
    expect(pickedMade.audience_user_ids).toEqual([memberId]);
    // No one picked: the editor says so before saving. A wing nobody holds the task in says so too.
    await page.getByRole("button", { name: "New schedule" }).click();
    await dialog.getByLabel("Schedule name").fill(unique("Unpicked"));
    await dialog.locator("#schedule-task").selectOption({ label: `${team.name} · Team` });
    await dialog.getByRole("radio", { name: /^Selected users/ }).click();
    await dialog.getByLabel("Task instructions").fill("hi");
    await dialog.getByRole("button", { name: "Create schedule" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Pick at least one user.");
    await dialog.getByRole("radio", { name: /^Whole org/ }).click();
    await expect(dialog.getByRole("checkbox")).toHaveCount(1); // "Enable immediately" only
    await dialog.getByRole("button", { name: "Cancel" }).click();
    const lonely = await publishedTeam(admin, (await publishedAgent(admin)).id, "Unheld Team");
    await page.reload();
    await page.getByRole("button", { name: "New schedule" }).click();
    await dialog.locator("#schedule-task").selectOption({ label: `${lonely.name} · Team` });
    await dialog.getByRole("radio", { name: /^Selected users/ }).click();
    await expect(dialog.getByText("Nobody holds this task yet.", { exact: false })).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();
  });

  test("[SCHEDULES-004] pause, resume, run now and delete; each run is listed with its result", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const { team, flow, wing: held } = await tasks(admin);

    // Pause and resume.
    const made = await admin.post<Schedule>(ADMIN, body(team, "team", { message: "#slow 4 #reply done slowly" }), 201);
    const paused = await admin.post<Schedule>(`${ADMIN}/${made.id}/state`, { enabled: false });
    expect(paused).toMatchObject({ enabled: false, next_run_at: null });
    const resumed = await admin.post<Schedule>(`${ADMIN}/${made.id}/state`, { enabled: true });
    expect(resumed.enabled).toBe(true);
    expect(Date.parse(resumed.next_run_at!)).toBeGreaterThan(Date.now());
    await admin.refused("POST", `${ADMIN}/${made.id}/state`, 422, {});

    // Run now: one at a time.
    const [queued] = await admin.post<Run[]>(`${ADMIN}/${made.id}/run`, undefined, 202);
    expect(queued).toMatchObject({ trigger: "manual", user: null });
    expect(["queued", "running"]).toContain(queued.status);
    const again = await admin.raw("POST", `${ADMIN}/${made.id}/run`);
    expect(again.status()).toBe(409);
    expect((await again.json()).detail).toBe("This schedule already has a run waiting or in progress");
    const [done] = await settled(admin, ADMIN, made.id);
    expect(done).toMatchObject({ id: queued.id, status: "completed", reply: "done slowly", error: null });
    expect(done.completed_at).toBeTruthy();
    expect(await admin.get<Schedule>(`${ADMIN}/${made.id}`)).toMatchObject({ last_status: "completed", last_error: null });
    // A paused schedule can still be run by hand.
    await admin.post(`${ADMIN}/${made.id}/state`, { enabled: false });
    await admin.post(`${ADMIN}/${made.id}/run`, undefined, 202);
    expect(await settled(admin, ADMIN, made.id, 2)).toHaveLength(2);
    expect((await admin.get<Run[]>(`${ADMIN}/${made.id}/runs?limit=1`)).length).toBe(1);
    await admin.refused("GET", `${ADMIN}/${made.id}/runs?limit=0`, 422);

    // A run that fails says so, and the person who made the schedule hears about it.
    const away = await admin.post<{ model_id: string }>("/admin/llms", { nickname: `Unreachable ${unique("m")}`, provider: "anthropic", model_name: "claude-e2e", api_key: "sk-ant-e2e-standin" }, 201);
    const failing = await admin.post<Made>("/admin/agents", { slug: unique("failing"), name: `Failing ${unique("a").slice(-6)}`, instructions: "Hi", model_id: away.model_id }, 201);
    await admin.post(`/admin/agents/${failing.id}/publish`, undefined, 200);
    // The team's own model is unreachable, so the run ends in an error.
    const brokenTeam = await admin.post<Made>("/admin/teams", { slug: unique("broken"), name: `Broken Team ${unique("b").slice(-6)}`, member_config_ids: [failing.id], model_id: away.model_id }, 201);
    await admin.post(`/admin/teams/${brokenTeam.id}/publish`, undefined, 200);
    const failingSchedule = await admin.post<Schedule>(ADMIN, body(brokenTeam, "team", { message: "this will fail" }), 201);
    await admin.post(`${ADMIN}/${failingSchedule.id}/run`, undefined, 202);
    const [failed] = await settled(admin, ADMIN, failingSchedule.id);
    expect(failed.status).toBe("error");
    expect(failed.error).toBeTruthy();
    expect(await admin.get<Schedule>(`${ADMIN}/${failingSchedule.id}`)).toMatchObject({ last_status: "error" });
    const alert = await notified(admin, `${failingSchedule.name} failed`);
    expect(alert).toMatchObject({ type: "alert", link: `/admin/schedules?schedule=${failingSchedule.id}` });

    // Delete: gone with its runs.
    await admin.delete(`${ADMIN}/${made.id}`, 204);
    await admin.refused("GET", `${ADMIN}/${made.id}`, 404);
    await admin.refused("GET", `${ADMIN}/${made.id}/runs`, 404);
    await admin.refused("POST", `${ADMIN}/${made.id}/run`, 404);
    await admin.refused("POST", `${ADMIN}/${made.id}/state`, 404, { enabled: true });
    await admin.refused("DELETE", `${ADMIN}/${made.id}`, 404);

    // The same in the page.
    const name = unique("Buttons");
    const ui = await admin.post<Schedule>(ADMIN, body(flow, "workflow", { name, wing_id: held.id, message: "#slow 3 #reply pressed run now" }), 201);
    const page = await pageAs("tenantAdmin");
    await openSchedules(page);
    const shown = row(page, name);
    await expect(shown).toContainText("Enabled");
    await shown.getByRole("button", { name: "Pause" }).click();
    await expect(shown).toContainText("Paused");
    await expect(shown.getByRole("button", { name: "Resume" })).toBeVisible();
    expect((await admin.get<Schedule>(`${ADMIN}/${ui.id}`)).enabled).toBe(false);
    // Filters: paused, enabled, by wing, by search.
    await page.getByRole("button", { name: "enabled", exact: true }).click();
    await expect(shown).toHaveCount(0);
    await page.getByRole("button", { name: "paused", exact: true }).click();
    await expect(shown).toBeVisible();
    await page.getByRole("button", { name: "all", exact: true }).click();
    await page.getByLabel("Filter by wing").selectOption({ label: held.name });
    await expect(shown).toBeVisible();
    await expect(page.getByRole("listitem").filter({ hasText: failingSchedule.name })).toHaveCount(0);
    await page.getByLabel("Filter by wing").selectOption({ label: "All wings" });
    await page.getByLabel("Search schedules").fill(held.name);
    await expect(shown).toBeVisible();
    await page.getByLabel("Search schedules").fill(`${name} nothing like it`);
    await expect(page.getByText("No schedules match these filters.")).toBeVisible();
    await page.getByLabel("Search schedules").fill(name);
    await shown.getByRole("button", { name: "Resume" }).click();
    await expect(shown).toContainText("Enabled");

    // Run now opens the runs, which follow the run to its end.
    await shown.getByRole("button", { name: "Show runs" }).click();
    await expect(shown.getByText("No runs yet.")).toBeVisible();
    await expect(shown.getByText("Instructions: #slow 3 #reply pressed run now")).toBeVisible();
    await shown.getByRole("button", { name: "Run now" }).click();
    await expect(shown.getByText(/^(queued|running)$/)).toBeVisible();
    await shown.getByRole("button", { name: "Run now" }).click();
    await expect(page.getByText("This schedule already has a run waiting or in progress")).toBeVisible();
    await expect(shown.getByText("completed", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(shown.getByText("pressed run now", { exact: true })).toBeVisible();
    await expect(shown).toContainText("Run now");
    await expect(shown).toContainText("Last: completed");
    await shown.getByRole("link", { name: "Activity" }).click();
    await expect(page).toHaveURL(/\/admin\/activities\/[0-9a-f-]{36}$/);
    await expectRendered(page);
    await expect(page.getByText("pressed run now").first()).toBeVisible();

    // Delete asks first.
    await openSchedules(page);
    await page.getByLabel("Search schedules").fill(name);
    page.once("dialog", (d) => {
      expect(d.message()).toBe(`Delete “${name}”? Its run history goes with it.`);
      void d.dismiss();
    });
    await shown.getByRole("button", { name: "Delete" }).click();
    await expect(shown).toBeVisible();
    page.once("dialog", (d) => void d.accept());
    await shown.getByRole("button", { name: "Delete" }).click();
    await expect(shown).toHaveCount(0);
    await admin.refused("GET", `${ADMIN}/${ui.id}`, 404);
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByText("No schedules match these filters.")).toBeVisible();
  });
});

test.describe("personal schedules", () => {
  test("[SCHEDULES-005] a member schedules a team they use from Settings; admins may only pause or delete it", async ({ pageAs, apiAs, standins }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const member2 = await apiAs("member2");
    const { agent, team, flow, wing: held, memberId } = await tasks(admin);
    const outside = await publishedTeam(admin, agent.id, "Not Yours Team");

    // What they can schedule: the teams and flows they can run.
    const targets = await member.get<{ target_type: string; target_id: string; name: string }[]>(`${ME}/targets`);
    expect(targets).toEqual(expect.arrayContaining([{ target_type: "team", target_id: team.id, name: team.name }, { target_type: "workflow", target_id: flow.id, name: flow.name }]));
    expect(targets.some((t) => t.target_id === outside.id)).toBe(false);

    // Personal rules: their own tasks, no cron, at most every 15 minutes, only for themselves.
    const mine = { name: unique("mine"), target_type: "team", target_id: team.id, timing: { kind: "minutes", every: 15 }, timezone: "UTC", message: "#reply personal hello" };
    const made = await member.post<Schedule>(ME, mine, 201);
    expect(made).toMatchObject({ scope: "user", owner: { user_id: memberId, name: "Acme Member" }, audience: "self", audience_label: "Owner", timing_label: "Every 15 minutes", wing: null });
    const refusals: [Record<string, unknown>, number, string][] = [
      [{ ...mine, name: unique("x"), target_id: outside.id }, 403, "You can't run this task"],
      [{ ...mine, name: unique("x"), timing: { kind: "cron", cron: "0 9 * * *" } }, 400, "Pick a frequency; cron is for admins"],
      [{ ...mine, name: unique("x"), timing: { kind: "minutes", every: 10 } }, 400, "A personal schedule can run at most every 15 minutes"],
      [{ ...mine }, 409, "A schedule with this name already exists"],
    ];
    for (const [data, status, detail] of refusals) {
      const response = await member.raw("POST", ME, { data });
      expect(response.status(), await response.text()).toBe(status);
      expect((await response.json()).detail).toBe(detail);
    }
    // An audience isn't theirs to pick: it stays themselves.
    const sneaky = await member.post<Schedule>(ME, { ...mine, name: unique("aud"), audience: "org", timing: DAILY }, 201);
    expect(sneaky.audience).toBe("self");
    await member.delete(`${ME}/${sneaky.id}`, 204);

    // Their list, editing, pausing and running.
    expect((await member.get<Schedule[]>(ME)).map((s) => s.id)).toContain(made.id);
    expect(await member.patch<Schedule>(`${ME}/${made.id}`, { timing: { kind: "hours", every: 1 }, target_type: "workflow", target_id: flow.id })).toMatchObject({ timing_label: "Every 1 hour", target: { type: "workflow", id: flow.id } });
    await member.refused("PATCH", `${ME}/${made.id}`, 403, { target_type: "team", target_id: outside.id });
    await member.refused("PATCH", `${ME}/${made.id}`, 400, { timing: { kind: "cron", cron: "0 9 * * *" } });
    expect(await member.post<Schedule>(`${ME}/${made.id}/state`, { enabled: false })).toMatchObject({ enabled: false, next_run_at: null });
    await member.post(`${ME}/${made.id}/state`, { enabled: true });
    const [queued] = await member.post<Run[]>(`${ME}/${made.id}/run`, undefined, 202);
    expect(queued.user).toEqual({ user_id: memberId, name: "Acme Member" });
    const [ran] = await settled(member, ME, made.id);
    expect(ran).toMatchObject({ status: "completed", reply: "personal hello" });
    expect(ran.activity_id).toBeTruthy();
    expect(await notified(member, `${made.name} finished`)).toMatchObject({ type: "schedule", activity_id: ran.activity_id, link: null });

    // Someone else's personal schedule isn't there for them.
    for (const [method, path, data] of [
      ["PATCH", `${ME}/${made.id}`, { name: "theirs" }],
      ["DELETE", `${ME}/${made.id}`, undefined],
      ["POST", `${ME}/${made.id}/state`, { enabled: false }],
      ["POST", `${ME}/${made.id}/run`, undefined],
      ["GET", `${ME}/${made.id}/runs`, undefined],
    ] as const) {
      await member2.refused(method, path, 404, data);
    }
    expect((await member2.get<Schedule[]>(ME)).some((s) => s.id === made.id)).toBe(false);
    await member.refused("GET", ADMIN, 403);
    await member.refused("POST", ADMIN, 403, body(team, "team"));
    // Losing access to the task: they can no longer run it by hand.
    await admin.put(`/admin/wings/${held.id}/users`, { user_ids: [] });
    const lost = await member.raw("POST", `${ME}/${made.id}/run`);
    expect(lost.status()).toBe(403);
    expect((await lost.json()).detail).toBe("You can't run this task");

    // Admins see personal schedules apart, and may only pause or delete them.
    const listed = (await admin.get<Schedule[]>(`${ADMIN}?scope=user`)).find((s) => s.id === made.id);
    expect(listed).toMatchObject({ scope: "user", owner: { name: "Acme Member" } });
    expect((await admin.get<Schedule[]>(ADMIN)).some((s) => s.id === made.id)).toBe(false);
    expect((await admin.get<Schedule>(`${ADMIN}/${made.id}`)).id).toBe(made.id);
    expect((await admin.get<Run[]>(`${ADMIN}/${made.id}/runs`)).length).toBe(1);
    for (const [method, path, data] of [
      ["PATCH", `${ADMIN}/${made.id}`, { name: "Taken over" }],
      ["POST", `${ADMIN}/${made.id}/run`, undefined],
    ] as const) {
      const response = await admin.raw(method, path, { data });
      expect(response.status()).toBe(403);
      expect((await response.json()).detail).toBe(PERSONAL_ONLY);
    }
    expect(await admin.post<Schedule>(`${ADMIN}/${made.id}/state`, { enabled: false })).toMatchObject({ enabled: false });
    const otherAdmin = await apiAs("otherOrgAdmin");
    await otherAdmin.refused("GET", `${ADMIN}/${made.id}`, 404);
    await otherAdmin.refused("DELETE", `${ADMIN}/${made.id}`, 404);
    expect((await otherAdmin.get<Schedule[]>(`${ADMIN}?scope=user`)).some((s) => s.id === made.id)).toBe(false);
    await admin.refused("GET", `${ADMIN}?scope=everyone`, 422);

    // The admin page: the "User schedules" tab, with no Run now or Edit.
    const adminPage = await pageAs("tenantAdmin");
    await openSchedules(adminPage);
    await adminPage.getByRole("tab", { name: "User schedules" }).click();
    await expect(adminPage.getByRole("tab", { name: "User schedules" })).toHaveAttribute("aria-selected", "true");
    await adminPage.getByLabel("Search schedules").fill(made.name);
    const theirs = row(adminPage, made.name);
    await expect(theirs).toContainText("Acme Member");
    await expect(theirs).toContainText("Paused");
    await expect(theirs.getByRole("button", { name: "Run now" })).toHaveCount(0);
    await expect(theirs.getByRole("button", { name: "Edit" })).toHaveCount(0);
    await theirs.getByRole("button", { name: "Resume" }).click();
    await expect(theirs).toContainText("Enabled");
    await theirs.getByRole("button", { name: "Show runs" }).click();
    await expect(theirs.getByText("personal hello")).toBeVisible();
    await expect(theirs.getByText("for Acme Member")).toBeVisible();
    adminPage.once("dialog", (d) => void d.accept());
    await theirs.getByRole("button", { name: "Delete" }).click();
    await expect(theirs).toHaveCount(0);
    await member.refused("PATCH", `${ME}/${made.id}`, 404, { name: "gone" });

    // The member's Settings page: create, edit, run, pause, delete.
    const { team: team2 } = await tasks(admin);
    const page = await pageAs("member");
    await page.goto(at("/t/acme/settings"));
    await expectRendered(page);
    const section = page.locator("section").filter({ has: page.getByRole("heading", { name: "Schedules" }) });
    await section.getByRole("button", { name: "New schedule" }).click();
    await section.getByRole("button", { name: "Create schedule" }).click();
    await expect(section.getByRole("alert")).toHaveText("Name, team or flow, and instructions are required.");
    const name = unique("My UI");
    await section.locator("#my-schedule-new-name").fill(name);
    await section.locator("#my-schedule-new-task").selectOption({ label: team2.name });
    await expect(section.locator("#my-schedule-new-kind option", { hasText: "Cron" })).toHaveCount(0);
    await section.locator("#my-schedule-new-kind").selectOption({ label: "Every X minutes" });
    await section.locator("#my-schedule-new-every").fill("5");
    await pickTimezone(section, page, "my-schedule-new-timezone", "UTC");
    await section.locator("#my-schedule-new-message").fill("#reply from my settings");
    await section.getByRole("button", { name: "Create schedule" }).click();
    await expect(section.getByRole("alert")).toContainText("A personal schedule can run at most every 15 minutes");
    await section.locator("#my-schedule-new-kind").selectOption({ label: "Daily" });
    await section.locator("#my-schedule-new-time").fill("06:00");
    await section.getByRole("button", { name: "Create schedule" }).click();
    const item = page.getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
    await expect(item).toContainText(`${team2.name} · Daily at 06:00`);
    await expect(item).toContainText("Next:");
    await item.getByRole("button", { name: "Run now" }).click();
    await expect(section.getByText("Queued. The result will appear in your traces.")).toBeVisible();
    const uiMade = (await member.get<Schedule[]>(ME)).find((s) => s.name === name)!;
    expect((await settled(member, ME, uiMade.id))[0]).toMatchObject({ status: "completed", reply: "from my settings" });
    await page.reload();
    await expect(item.getByText("Completed")).toBeVisible();
    await item.getByRole("button", { name: "Edit" }).click();
    await section.locator(`#my-schedule-${uiMade.id}-name`).fill(`${name} edited`);
    await section.locator(`#my-schedule-${uiMade.id}-kind`).selectOption({ label: "Weekly" });
    await section.getByRole("button", { name: "Tue", exact: true }).click();
    await section.getByRole("button", { name: "Save", exact: true }).click();
    const edited = page.getByRole("listitem").filter({ has: page.getByText(`${name} edited`, { exact: true }) });
    await expect(edited).toContainText("Weekly on Mon, Tue at 06:00");
    await edited.getByRole("button", { name: "Pause" }).click();
    await expect(edited).toContainText("Paused");
    await edited.getByRole("button", { name: "Resume" }).click();
    await expect(edited).toContainText("Next:");
    page.once("dialog", (d) => {
      expect(d.message()).toBe(`Delete “${name} edited”?`);
      void d.accept();
    });
    await edited.getByRole("button", { name: "Delete" }).click();
    await expect(edited).toHaveCount(0);
    expect((await member.get<Schedule[]>(ME)).some((s) => s.id === uiMade.id)).toBe(false);

    // Up to 20 each (in a workspace of its own, so no one else's count matters).
    const fresh = await freshWorkspace(standins, apiAs);
    const freshTeam = await publishedTeam(fresh.api, (await publishedAgent(fresh.api)).id);
    for (let i = 0; i < 20; i += 1) {
      await fresh.api.post(ME, { name: `Mine ${i}`, target_type: "team", target_id: freshTeam.id, timing: DAILY, timezone: "UTC", message: "hi" }, 201);
    }
    const over = await fresh.api.raw("POST", ME, { data: { name: "Mine 20", target_type: "team", target_id: freshTeam.id, timing: DAILY, timezone: "UTC", message: "hi" } });
    expect(over.status()).toBe(400);
    expect((await over.json()).detail).toBe("You can have up to 20 schedules");
    // Org schedules don't count against it.
    await fresh.api.post(ADMIN, body(freshTeam, "team"), 201);
  });
});

test.describe("running on time", () => {
  test("[SCHEDULES-006] a scheduled run checks the person's access again and records an activity", async ({ pageAs, apiAs }) => {
    const admin = await apiAs("tenantAdmin");
    const member = await apiAs("member");
    const { team, flow, wing: held, memberId } = await tasks(admin);

    // A run for the member: as them, in Activities, and they hear it finished.
    const made = await admin.post<Schedule>(ADMIN, body(team, "team", { wing_id: held.id, audience: "users", audience_user_ids: [memberId], message: "#reply checked and recorded" }), 201);
    await admin.post(`${ADMIN}/${made.id}/run`, undefined, 202);
    const [ran] = await settled(admin, ADMIN, made.id);
    expect(ran).toMatchObject({ status: "completed", reply: "checked and recorded" });
    const activity = await admin.get<Activity>(`/admin/activities/${ran.activity_id}`);
    // Named for its message like any activity; the run in it is named for the schedule.
    expect(activity).toMatchObject({ name: "#reply checked and recorded", channel: "scheduled", user_id: memberId, target_name: team.name });
    expect(activity.runs[0]).toMatchObject({ name: `Scheduled: ${made.name}`, message: "#reply checked and recorded", reply: "checked and recorded" });
    expect(await notified(member, `${made.name} finished`)).toMatchObject({ type: "schedule", body: "Your scheduled task ran. Open it to see the result.", activity_id: ran.activity_id });
    // A run as the schedule itself is recorded too.
    const self = await admin.post<Schedule>(ADMIN, body(flow, "workflow", { message: "#reply as the schedule" }), 201);
    await admin.post(`${ADMIN}/${self.id}/run`, undefined, 202);
    const [own] = await settled(admin, ADMIN, self.id);
    expect(own).toMatchObject({ status: "completed", reply: "as the schedule", user: null });
    expect(await admin.get<Activity>(`/admin/activities/${own.activity_id}`)).toMatchObject({ channel: "scheduled", name: "#reply as the schedule", target_name: flow.name, runs: [{ name: `Scheduled: ${self.name}` }] });

    // Taken out of the wing: the next run is skipped, not run as them.
    await admin.put(`/admin/wings/${held.id}/users`, { user_ids: [] });
    await admin.post(`${ADMIN}/${made.id}/run`, undefined, 202);
    const [skipped] = await settled(admin, ADMIN, made.id, 2);
    expect(skipped).toMatchObject({ status: "skipped", error: "The user can no longer run this task", activity_id: null });
    expect(await admin.get<Schedule>(`${ADMIN}/${made.id}`)).toMatchObject({ last_status: "skipped", last_error: "The user can no longer run this task" });
    // The wing switched off: every run in it is skipped (a person's, because the wing no longer gives them the task).
    await admin.put(`/admin/wings/${held.id}/users`, { user_ids: [memberId] });
    await admin.patch(`/admin/wings/${held.id}`, { status: "inactive" });
    await admin.post(`${ADMIN}/${made.id}/run`, undefined, 202);
    expect((await settled(admin, ADMIN, made.id, 3))[0]).toMatchObject({ status: "skipped", error: "The user can no longer run this task" });
    const inWing = await admin.post<Schedule>(ADMIN, body(team, "team", { wing_id: held.id }), 201);
    await admin.post(`${ADMIN}/${inWing.id}/run`, undefined, 202);
    expect((await settled(admin, ADMIN, inWing.id))[0]).toMatchObject({ status: "skipped", error: "The wing is not active" });
    // Back on: runs again.
    await admin.patch(`/admin/wings/${held.id}`, { status: "active" });
    await admin.post(`${ADMIN}/${made.id}/run`, undefined, 202);
    expect((await settled(admin, ADMIN, made.id, 4))[0]).toMatchObject({ status: "completed", user: { user_id: memberId } });

    // The activity page shows the scheduled run.
    const page = await pageAs("tenantAdmin");
    await page.goto(at(`/admin/activities/${ran.activity_id}`));
    await expectRendered(page);
    await expect(page.getByText("#reply checked and recorded").first()).toBeVisible();
    await expect(page.getByText("checked and recorded").first()).toBeVisible();
  });

  test("[SCHEDULES-007] a one-time schedule runs at its time, then switches itself off", async ({ pageAs, apiAs }) => {
    test.setTimeout(240_000);
    const admin = await apiAs("tenantAdmin");
    const { team } = await tasks(admin);

    const runAt = utcMinute(1);
    const made = await admin.post<Schedule>(ADMIN, body(team, "team", { timing: { kind: "once", run_at: runAt }, timezone: "UTC", message: "#reply on the dot" }), 201);
    expect(made.next_run_at).toMatch(new RegExp(`^${runAt}:00`));
    let fired: Schedule = made;
    await expect
      .poll(
        async () => {
          fired = await admin.get<Schedule>(`${ADMIN}/${made.id}`);
          return fired.last_status;
        },
        { timeout: 150_000, intervals: [2_000] },
      )
      .toBe("completed");
    expect(fired).toMatchObject({ enabled: false, next_run_at: null, last_error: null });
    const [run] = await admin.get<Run[]>(`${ADMIN}/${made.id}/runs`);
    expect(run).toMatchObject({ trigger: "cron", status: "completed", reply: "on the dot" });
    expect(run.scheduled_for).toMatch(new RegExp(`^${runAt}:00`));
    expect(Date.parse(run.completed_at!)).toBeGreaterThanOrEqual(Date.parse(`${runAt}:00Z`));

    // Done: it can't be resumed as it is, only given a new time.
    const resume = await admin.raw("POST", `${ADMIN}/${made.id}/state`, { data: { enabled: true } });
    expect(resume.status()).toBe(400);
    expect((await resume.json()).detail).toBe("This one-time schedule has already run. Pick a new time.");
    const page = await pageAs("tenantAdmin");
    await openSchedules(page);
    await page.getByLabel("Search schedules").fill(made.name);
    const shown = row(page, made.name);
    await expect(shown).toContainText("Done");
    await expect(shown).toContainText("Last: completed");
    await shown.getByRole("button", { name: "Show runs" }).click();
    await expect(shown.getByText("On schedule")).toBeVisible();
    await shown.getByRole("button", { name: "Resume" }).click();
    await expect(page.getByText("This one-time schedule has already run. Pick a new time.")).toBeVisible();
    const later = utcMinute(60 * 24);
    const again = await admin.patch<Schedule>(`${ADMIN}/${made.id}`, { timing: { kind: "once", run_at: later }, enabled: true });
    expect(again).toMatchObject({ enabled: true, next_run_at: expect.stringMatching(new RegExp(`^${later}:00`)) });
  });
});
