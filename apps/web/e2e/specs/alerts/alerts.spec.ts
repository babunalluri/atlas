/** Alerts: warn a workspace's admins (and the platform team) when its credits run low. */
import type { Api, OutboxEntry, Standins } from "../../support/api";
import { workspaceOfOne } from "../../support/build";
import { at, expect, expectRendered, test } from "../../support/fixtures";

type Threshold = { id: string | null; severity: "low" | "warning" | "high"; threshold: number; label: string; enabled: boolean };
type AlertEvent = { id: string; threshold_id: string; severity: string; threshold: number; label: string; available: number; recipients: number };
type State = {
  enabled: boolean;
  thresholds: Threshold[];
  defaults: Threshold[];
  status: { available: number | null; fired_threshold_ids: string[]; fired_this_cycle: number; re_arm_mode: string; active_thresholds: number };
  recipients: { admins: number; admins_with_email: number; platform: number; email_configured: boolean };
  recent: AlertEvent[];
};
type Note = { title: string; body: string; type: string; source: string; link: string | null };

const ALERTS = "/admin/alerts";
const PLATFORM_LIST = "platform-alerts@e2e.example";
const DEFAULT_IDS = ["00000000-0000-4000-8000-00000000a1e1", "00000000-0000-4000-8000-00000000a1e2", "00000000-0000-4000-8000-00000000a1e3"];

/** A workspace of its own (alerts are workspace-wide), with a known number of credits. */
async function workspace(standins: Standins, apiAs: (who: { email: string }) => Promise<Api>, credits = 10_000) {
  const one = await workspaceOfOne(standins, apiAs);
  const tenant = (await one.owner.get<{ id: string; slug: string }[]>("/admin/platform/tenants")).find((t) => t.slug === one.slug)!;
  const grant = async (amount: number) =>
    one.owner.post<{ available_credits: number }>(`/admin/platform/billing/tenants/${tenant.id}/grant`, { credits: amount, description: "E2E top-up" });
  const granted = await grant(credits);
  return { ...one, tenantId: tenant.id, grant, available: granted.available_credits };
}

function threshold(severity: Threshold["severity"], value: number, label = "", id: string | null = null, enabled = true): Threshold {
  return { id, severity, threshold: value, label, enabled };
}

async function emailsTo(standins: Standins, subject: string): Promise<OutboxEntry[]> {
  return (await standins.outbox("resend")).filter((e) => (e.body as { subject?: string } | null)?.subject === subject);
}

test.describe("credit alerts", () => {
  test("[ALERTS-001] an admin sets credit thresholds and sees who gets them", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspace(standins, apiAs);
    const admin = ws.api;

    // Out of the box: three thresholds, and who'd hear.
    const start = await admin.get<State>(ALERTS);
    expect(start.enabled).toBe(true);
    expect(start.thresholds.map((t) => [t.id, t.severity, t.threshold, t.label, t.enabled])).toEqual([
      [DEFAULT_IDS[0], "low", 5000, "Early heads-up", true],
      [DEFAULT_IDS[1], "warning", 1000, "Critical — top up soon", true],
      [DEFAULT_IDS[2], "high", 0, "Credits exhausted — runs are blocked", true],
    ]);
    expect(start.defaults).toEqual(start.thresholds);
    expect(start.status).toMatchObject({ available: ws.available, fired_threshold_ids: [], fired_this_cycle: 0, re_arm_mode: "Every top-up", active_thresholds: 3 });
    expect(start.recipients).toEqual({ admins: 1, admins_with_email: 1, platform: 1, email_configured: true });
    expect(start.recent).toEqual([]);

    // Edit: kept high to low; ids kept; blank labels named by severity; one switched off.
    const saved = await admin.put<State>(ALERTS, {
      enabled: true,
      thresholds: [threshold("high", 0, ""), threshold("low", 2000, "Heads-up for finance", DEFAULT_IDS[0]), threshold("warning", 500, ""), threshold("low", 800, "Muted", null, false)],
    });
    expect(saved.thresholds.map((t) => [t.severity, t.threshold, t.label, t.enabled])).toEqual([
      ["low", 2000, "Heads-up for finance", true],
      ["low", 800, "Muted", false],
      ["warning", 500, "Top up soon", true],
      ["high", 0, "Credits exhausted", true],
    ]);
    expect(saved.thresholds[0].id).toBe(DEFAULT_IDS[0]);
    for (const row of saved.thresholds) expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(saved.status).toMatchObject({ active_thresholds: 3, fired_this_cycle: 0 });
    expect(await admin.get<State>(ALERTS)).toMatchObject({ thresholds: saved.thresholds });
    // Switched off for the whole workspace.
    expect((await admin.put<State>(ALERTS, { enabled: false, thresholds: saved.thresholds })).enabled).toBe(false);

    // What isn't accepted.
    const refusals: [unknown[], string | null][] = [
      [[threshold("low", 100), threshold("warning", 100)], "Two thresholds at 100 credits"],
      [[{ severity: "urgent", threshold: 100 }], "Severity must be low, warning or high"],
      [[threshold("low", -1)], null],
      [[threshold("low", 1_000_000_001)], null],
      [Array.from({ length: 11 }, (_, i) => threshold("low", i * 10)), null],
      [[{ severity: "low", threshold: "lots" }], null],
    ];
    for (const [thresholds, detail] of refusals) {
      const response = await admin.raw("PUT", ALERTS, { data: { enabled: true, thresholds } });
      expect(response.status(), await response.text()).toBe(422);
      if (detail) expect((await response.json()).detail).toBe(detail);
    }
    await admin.refused("PUT", ALERTS, 422, { thresholds: [] });
    // Admins only, and only their own workspace's.
    for (const who of ["member", "builder", "supportL1"] as const) {
      const someone = await apiAs(who);
      await someone.refused("GET", ALERTS, 403);
      await someone.refused("PUT", ALERTS, 403, { enabled: true, thresholds: [] });
    }
    const acme = await apiAs("tenantAdmin");
    expect((await acme.get<State>(ALERTS)).thresholds.some((t) => t.label === "Heads-up for finance")).toBe(false);

    // The page.
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/alerts"));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "Alerts", level: 1 })).toBeVisible();
    await expect(page.getByRole("status")).toHaveText("Alerts are paused for this organization. Nobody is warned when credits run low.");
    await expect(page.getByRole("button", { name: "Add alert" })).toBeDisabled();
    await page.getByRole("switch", { name: "Credit alerts" }).click();
    await expect(page.getByRole("status")).toHaveCount(0);
    await expect(page.getByText("Workspace admins: 1")).toBeVisible();
    await expect(page.getByText("Platform alert list: 1 address")).toBeVisible();
    await expect(page.getByText("No alerts have fired yet.")).toBeVisible();
    await expect(page.getByText("4/10 thresholds", { exact: false })).toBeVisible();
    await expect(page.getByLabel("Label 1")).toHaveValue("Heads-up for finance");
    // Add one (a suggested amount), change it, and catch a clash before saving.
    await page.getByRole("button", { name: "Add alert" }).click();
    await expect(page.getByLabel("Credits 5")).toHaveValue("10000");
    await page.getByLabel("Credits 5").fill("500");
    await expect(page.getByText("Two thresholds at 500 credits")).toBeVisible();
    await expect(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
    await page.getByLabel("Credits 5").fill("1500");
    await page.getByLabel("Severity 5").selectOption({ label: "Warning" });
    await page.getByLabel("Label 5").fill("Mid-month check");
    await page.getByRole("button", { name: "Delete threshold 2" }).click();
    await page.getByRole("switch", { name: "Threshold 1 on" }).click();
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("status")).toHaveText("Saved.");
    const afterUi = await admin.get<State>(ALERTS);
    expect(afterUi.enabled).toBe(true);
    expect(afterUi.thresholds.map((t) => [t.severity, t.threshold, t.label, t.enabled])).toEqual([
      ["low", 2000, "Heads-up for finance", false],
      ["warning", 1500, "Mid-month check", true],
      ["warning", 500, "Top up soon", true],
      ["high", 0, "Credits exhausted", true],
    ]);
    await expect(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
    // Back to the defaults.
    await page.getByRole("button", { name: "Reset to defaults" }).click();
    await expect(page.getByRole("status")).toHaveText("Defaults restored. Save to keep them.");
    await expect(page.getByLabel("Label 1")).toHaveValue("Early heads-up");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("status")).toHaveText("Saved.");
    expect((await admin.get<State>(ALERTS)).thresholds.map((t) => t.id)).toEqual(DEFAULT_IDS);
    // Removing all of them.
    for (let i = 3; i >= 1; i -= 1) await page.getByRole("button", { name: `Delete threshold ${i}` }).click();
    await expect(page.getByText("No thresholds. Add one, or reset to the defaults.")).toBeVisible();
    // "Saved." is still showing from before, so wait for this save itself.
    const emptied = page.waitForResponse((r) => r.request().method() === "PUT" && new URL(r.url()).pathname === ALERTS);
    await page.getByRole("button", { name: "Save changes" }).click();
    expect((await emptied).status()).toBe(200);
    await expect(page.getByRole("status")).toHaveText("Saved.");
    expect((await admin.get<State>(ALERTS)).status.active_thresholds).toBe(0);
  });

  test("[ALERTS-002] falling to a threshold emails the admins and the platform list, and tells admins in the bell, once", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspace(standins, apiAs);
    const admin = ws.api;
    const above = ws.available + 1000;
    const wellAbove = ws.available + 5000;

    // Saved while already below two thresholds: both fire now; one message, about the nearer one.
    const fired = await admin.put<State>(ALERTS, {
      enabled: true,
      thresholds: [threshold("low", wellAbove, "Early warning"), threshold("warning", above, "Running low"), threshold("high", 0)],
    });
    expect(fired.status.fired_this_cycle).toBe(2);
    expect(fired.status.fired_threshold_ids.sort()).toEqual(fired.thresholds.filter((t) => t.threshold > 0).map((t) => t.id!).sort());
    expect(fired.recent.map((e) => [e.severity, e.threshold, e.label, e.available, e.recipients]).sort()).toEqual([
      ["low", wellAbove, "Early warning", ws.available, 2],
      ["warning", above, "Running low", ws.available, 2],
    ]);
    const amount = ws.available.toLocaleString("en-US");
    const subject = `Running low: ${amount} credits left in ${ws.name}`;
    let emails: OutboxEntry[] = [];
    await expect.poll(async () => (emails = await emailsTo(standins, subject)).length).toBe(2);
    expect(emails.map((e) => (e.body as { to: string | string[] }).to).flat().sort()).toEqual([ws.person.email, PLATFORM_LIST].sort());
    const mail = emails[0].body as { from: string; text: string };
    expect(mail.from).toMatch(/^alerts@/);
    expect(mail.text).toContain(`${ws.name} has ${amount} credits left, at or below your ${above.toLocaleString("en-US")}-credit alert (Running low).`);
    expect(mail.text).toContain("/admin/billing");
    expect((await emailsTo(standins, `Early warning: ${amount} credits left in ${ws.name}`)).length).toBe(0);
    const bell = (await admin.get<Note[]>("/api/me/notifications")).find((n) => n.title === subject.slice(0, 80));
    expect(bell).toMatchObject({ type: "alert", source: "system", link: "/admin/alerts" });
    expect(bell!.body).toBe(`${ws.name} has ${amount} credits left, at or below your ${above.toLocaleString("en-US")}-credit alert (Running low).`);

    // Once per cycle: saving or using credits again sends nothing new.
    const again = await admin.put<State>(ALERTS, { enabled: true, thresholds: fired.thresholds });
    expect(again.status.fired_this_cycle).toBe(2);
    expect(again.recent).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect((await emailsTo(standins, subject)).length).toBe(2);

    // Paused alerts don't fire, even below a new threshold.
    const quiet = await freshAndQuiet(standins, apiAs);
    expect(quiet.status.fired_this_cycle).toBe(0);
    expect(quiet.recent).toEqual([]);

    // In the page: what fired, and the bell.
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/alerts"));
    await expectRendered(page);
    await expect(page.getByText("Fired", { exact: true })).toHaveCount(2);
    const recent = page.getByRole("listitem").filter({ hasText: "Running low" }).filter({ hasText: "credits left" });
    await expect(recent).toContainText(`${amount} credits left (alert at ${above.toLocaleString("en-US")}) · 2 recipients`);
    await expect(recent).toContainText("Warning");
    // A new threshold the workspace is already under goes out on save, and the page says so.
    await page.getByRole("button", { name: "Add alert" }).click();
    await page.getByLabel("Credits 4").fill(String(ws.available + 3000));
    await page.getByLabel("Label 4").fill("Added late");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("status")).toHaveText("Saved. Credits are already at or below one threshold, so that alert went out now.");
    await expect.poll(async () => (await emailsTo(standins, `Added late: ${amount} credits left in ${ws.name}`)).length).toBe(2);
    await page.getByRole("button", { name: /^Notifications, \d+ unread$/ }).click();
    const inbox = page.getByRole("dialog", { name: "Inbox" });
    await inbox.getByRole("button", { name: new RegExp(`^Added late: ${amount}`) }).click();
    await expect(page).toHaveURL(/\/admin\/alerts$/);
  });

  test("[ALERTS-003] adding credits re-arms the alerts", async ({ pageAs, apiAs, standins }) => {
    const ws = await workspace(standins, apiAs);
    const admin = ws.api;
    const high = 1_000_000_000;
    const first = await admin.put<State>(ALERTS, { enabled: true, thresholds: [threshold("warning", high, "Always low")] });
    expect(first.status.fired_this_cycle).toBe(1);
    const id = first.thresholds[0].id!;

    // A top-up starts a new cycle: nothing has fired in it yet.
    const topped = await ws.grant(2_500);
    expect(topped.available_credits).toBe(ws.available + 2_500);
    const rearmed = await admin.get<State>(ALERTS);
    expect(rearmed.status).toMatchObject({ available: ws.available + 2_500, fired_this_cycle: 0, fired_threshold_ids: [] });
    expect(rearmed.recent).toHaveLength(1);

    // So the next check fires it again, once.
    const second = await admin.put<State>(ALERTS, { enabled: true, thresholds: rearmed.thresholds });
    expect(second.status).toMatchObject({ fired_this_cycle: 1, fired_threshold_ids: [id] });
    expect(second.recent.map((e) => [e.threshold_id, e.available])).toEqual([
      [id, ws.available + 2_500],
      [id, ws.available],
    ]);
    const subject = `Always low: ${(ws.available + 2_500).toLocaleString("en-US")} credits left in ${ws.name}`;
    await expect.poll(async () => (await emailsTo(standins, subject)).length).toBe(2);
    expect((await admin.put<State>(ALERTS, { enabled: true, thresholds: second.thresholds })).recent).toHaveLength(2);

    // The page shows the cycle.
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/alerts"));
    await expectRendered(page);
    await expect(page.getByText("Every top-up")).toBeVisible();
    await expect(page.getByText("Alerts fire again after credits are added")).toBeVisible();
    await expect(page.getByText("Fired", { exact: true })).toHaveCount(1);
    await ws.grant(100);
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByText("Fired", { exact: true })).toHaveCount(0);
  });
});

/** A paused workspace below a threshold: saving fires nothing. */
async function freshAndQuiet(standins: Standins, apiAs: (who: { email: string }) => Promise<Api>): Promise<State> {
  const ws = await workspace(standins, apiAs);
  return ws.api.put<State>(ALERTS, { enabled: false, thresholds: [threshold("warning", ws.available + 1000, "Quiet")] });
}
