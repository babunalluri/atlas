/**
 * Billing and credits. An organization's wallet pays the platform for every run; each
 * person's wallet pays the organization. Platform admins set the platform's plans and
 * add credits to an organization; its admins set the plans their people are charged
 * by, grant their people credits, and buy credits or a plan for the organization
 * through checkout. Checkouts are Razorpay payment links (the stand-in sends the payer
 * straight back); credits arrive with Razorpay's signed webhook, once per payment and
 * only for what was paid. Runs stop when either wallet is empty.
 */
import { createHmac } from "node:crypto";

import type { APIRequestContext } from "@playwright/test";

import type { Api, OutboxEntry } from "../../support/api";
import { addPerson, publishedAgent, publishedTeam, runTeam, unique, wing, workspaceOfOne } from "../../support/build";
import { RAZORPAY_WEBHOOK_SECRET } from "../../support/env";
import { API_URL, at, expect, expectRendered, test } from "../../support/fixtures";

type Wallet = {
  id: string;
  owner_type: "tenant" | "user";
  owner_id: string;
  balance_credits: number;
  allowance_remaining: number;
  available_credits: number;
  plan_id: string | null;
  subscription_status: string;
};
type Plan = {
  id: string;
  scope: "platform" | "tenant";
  slug: string;
  name: string;
  monthly_price_cents: number;
  included_credits_monthly: number;
  credit_pack_credits: number;
  credit_pack_price_cents: number;
  is_active: boolean;
};
type LedgerEntry = { entry_type: string; amount_credits: number; description: string; reference_type: string | null; reference_id: string | null };
type Checkout = { checkout_id: string; checkout_url: string | null; status: "completed" | "pending"; provider: string; wallet: Wallet };
type PlatformWallet = { tenant_id: string; balance_credits: number; available_credits: number; plan_id: string | null };

const BILLING = "/admin/billing";
const ME = "/api/me/billing";

function plan(slug: string, values: Partial<Plan> = {}) {
  return {
    slug,
    name: values.name ?? `Plan ${slug}`,
    description: "",
    monthly_price_cents: values.monthly_price_cents ?? 0,
    included_credits_monthly: values.included_credits_monthly ?? 0,
    credits_per_1k_input_tokens: 10,
    credits_per_1k_output_tokens: 30,
    credit_pack_credits: values.credit_pack_credits ?? 1000,
    credit_pack_price_cents: values.credit_pack_price_cents ?? 1000,
    is_active: values.is_active ?? true,
  };
}

/** The platform's default plan (other plans come and go with tests). */
async function defaultPlatformPlan(platform: Api): Promise<Plan> {
  return (await platform.get<Plan[]>("/admin/platform/billing/plans")).find((p) => p.slug === "platform-starter" && p.is_active)!;
}

/** A workspace, a member Mia with a team given to her, and an org plan she is charged by. */
async function setUp(standins: Parameters<typeof workspaceOfOne>[0], apiAs: Parameters<typeof workspaceOfOne>[1]) {
  const ws = await workspaceOfOne(standins, apiAs);
  const tag = unique("b").slice(-6).replace(/-/g, "");
  const agent = await publishedAgent(ws.api, `Clerk ${tag}`);
  const team = await publishedTeam(ws.api, agent.id, `Desk ${tag}`);
  const mia = await addPerson(ws.api, apiAs, "end_user", "Mia");
  await wing(ws.api, { members: [{ target_type: "team", config_id: team.id }], users: [mia.id] });
  return { ws, tag, team, mia };
}

/** The payment links the stand-in Razorpay made for a wallet, oldest first. */
async function links(standins: Parameters<typeof workspaceOfOne>[0], walletId: string): Promise<OutboxEntry[]> {
  return (await standins.outbox("razorpay")).filter((e) => e.note === "payment_link" && JSON.stringify(e.body).includes(walletId));
}

function notesOf(entry: OutboxEntry): Record<string, string> {
  return (entry.body as { notes: Record<string, string> }).notes;
}

/** Razorpay telling Atlas a payment link was paid. */
async function paid(
  request: APIRequestContext,
  notes: Record<string, string>,
  amount: number,
  options: { paymentId?: string; secret?: string; signature?: string | null; event?: string } = {},
) {
  const paymentId = options.paymentId ?? `pay_${unique("p").replace(/[^a-zA-Z0-9]/g, "")}`;
  const body = JSON.stringify({
    event: options.event ?? "payment_link.paid",
    payload: {
      payment_link: { entity: { id: `plink_${paymentId}`, status: "paid", amount_paid: amount, currency: "INR", notes } },
      payment: { entity: { id: paymentId, status: "captured", amount, currency: "INR", notes } },
    },
  });
  const signature = options.signature === undefined ? createHmac("sha256", options.secret ?? RAZORPAY_WEBHOOK_SECRET).update(body).digest("hex") : options.signature;
  const response = await request.post(`${API_URL}/api/billing/webhooks/razorpay`, {
    data: body,
    headers: { "content-type": "application/json", ...(signature === null ? {} : { "x-razorpay-signature": signature }) },
  });
  return { status: response.status(), body: (await response.json()) as Record<string, unknown>, paymentId };
}

test.describe("billing", () => {
  test("[BILLING-001] the organization's wallet and ledger; its admins grant their people credits, only platform admins the organization", async ({ pageAs, standins, apiAs }) => {
    const { ws, tag, mia } = await setUp(standins, apiAs);
    const platform = await apiAs("platformAdmin");

    // The admin's page: the organization's wallet, its ledger, and granting a person credits.
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/billing"));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "Billing & credits", level: 1 })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Organization wallet" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Organization ledger" })).toBeVisible();
    const before = (await mia.api.get<Wallet>(`${ME}/wallet`)).available_credits;
    await page.getByRole("combobox").first().fill("Mia");
    await page.getByRole("option", { name: new RegExp(mia.name) }).click();
    await page.getByLabel("Credits to add").fill("750");
    await page.getByLabel(/^Note/).fill(`Welcome ${tag}`);
    await page.getByRole("button", { name: "Grant credits" }).click();
    await expect(page.getByText(`Granted 750 credits to`)).toBeVisible();

    // Mia sees them in her wallet and ledger; the admin sees her wallet too.
    const mine = await mia.api.get<Wallet>(`${ME}/wallet`);
    expect(mine).toMatchObject({ owner_type: "user", owner_id: mia.id, available_credits: before + 750 });
    expect(await mia.api.get<LedgerEntry[]>(`${ME}/ledger`)).toContainEqual(expect.objectContaining({ entry_type: "grant", amount_credits: 750, description: `Welcome ${tag}` }));
    expect((await ws.api.get<Wallet>(`${BILLING}/wallets/users/${mia.id}`)).available_credits).toBe(before + 750);
    // Through the API, the same.
    expect((await ws.api.post<Wallet>(`${BILLING}/grant`, { owner_type: "user", owner_id: mia.id, credits: 250 }, 200)).available_credits).toBe(before + 1000);
    await ws.api.refused("POST", `${BILLING}/grant`, 422, { owner_type: "user", owner_id: mia.id, credits: 0 });

    // The organization's own wallet pays the platform: its admins can't add to it for free.
    const org = await ws.api.get<Wallet>(`${BILLING}/wallet`);
    expect(org.owner_type).toBe("tenant");
    await ws.api.refused("POST", `${BILLING}/grant`, 403, { owner_type: "tenant", owner_id: ws.tenantId, credits: 1_000_000 });
    const platformPlan = await defaultPlatformPlan(platform);
    await ws.api.refused("POST", `${BILLING}/subscribe`, 403, { owner_type: "tenant", plan_id: platformPlan.id });
    expect((await ws.api.get<Wallet>(`${BILLING}/wallet`)).available_credits).toBe(org.available_credits);
    // A platform admin can, and it shows in the organization's ledger.
    const granted = await platform.post<PlatformWallet>(`/admin/platform/billing/tenants/${ws.tenantId}/grant`, { credits: 5000, description: `Platform ${tag}` }, 200);
    expect(granted.available_credits).toBe(org.available_credits + 5000);
    expect((await platform.get<PlatformWallet>(`/admin/platform/billing/tenants/${ws.tenantId}/wallet`)).available_credits).toBe(org.available_credits + 5000);
    expect(await ws.api.get<LedgerEntry[]>(`${BILLING}/ledger`)).toContainEqual(expect.objectContaining({ entry_type: "grant", amount_credits: 5000, description: `Platform ${tag}` }));
    await page.reload();
    await expect(page.getByRole("listitem").filter({ hasText: `Platform ${tag}` })).toBeVisible();

    // Members and other organizations' admins reach none of it.
    for (const path of [`${BILLING}/wallet`, `${BILLING}/ledger`, `${BILLING}/plans`, `${BILLING}/wallets/users/${mia.id}`]) await mia.api.refused("GET", path, 403);
    await mia.api.refused("POST", `${BILLING}/grant`, 403, { owner_type: "user", owner_id: mia.id, credits: 100 });
    await ws.api.refused("GET", `/admin/platform/billing/tenants/${ws.tenantId}/wallet`, 403);
    await ws.api.refused("POST", `/admin/platform/billing/tenants/${ws.tenantId}/grant`, 403, { credits: 100 });
  });

  test("[BILLING-002] plans: the platform's for organizations, an organization's for its people; subscribing a person", async ({ pageAs, standins, apiAs }) => {
    const { ws, tag, mia } = await setUp(standins, apiAs);
    const platform = await apiAs("platformAdmin");

    // The organization's plans start with its default, editable on the billing page.
    const plans = await ws.api.get<Plan[]>(`${BILLING}/plans`);
    expect(plans.length).toBeGreaterThanOrEqual(1);
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/billing"));
    await expectRendered(page);
    await expect(page.getByRole("heading", { name: "End-user plan" })).toBeVisible();
    await page.getByLabel("Plan name").fill(`Members ${tag}`);
    await page.getByLabel("Monthly included credits").fill("1500");
    await page.getByLabel("Credit pack size").fill("2500");
    await page.getByRole("button", { name: "Save plan" }).click();
    await expect(page.getByText("Plan saved")).toBeVisible();
    expect((await ws.api.get<Plan[]>(`${BILLING}/plans`)).find((p) => p.id === plans[0].id)).toMatchObject({ name: `Members ${tag}`, included_credits_monthly: 1500, credit_pack_credits: 2500 });

    // Another plan, and one switched off: people see only the active ones.
    const gold = await ws.api.put<Plan>(`${BILLING}/plans/gold-${tag}`, plan(`gold-${tag}`, { name: `Gold ${tag}`, included_credits_monthly: 9000 }));
    expect(gold).toMatchObject({ scope: "tenant", slug: `gold-${tag}`, included_credits_monthly: 9000 });
    const retired = await ws.api.put<Plan>(`${BILLING}/plans/old-${tag}`, plan(`old-${tag}`, { is_active: false }));
    const offered = (await mia.api.get<Plan[]>(`${ME}/plans`)).map((p) => p.id);
    expect(offered).toContain(gold.id);
    expect(offered).not.toContain(retired.id);
    await ws.api.refused("PUT", `${BILLING}/plans/bad-${tag}`, 422, { ...plan(`bad-${tag}`), credits_per_1k_input_tokens: 0 });
    await mia.api.refused("PUT", `${BILLING}/plans/mine-${tag}`, 403, plan(`mine-${tag}`));

    // Subscribing Mia: her monthly allowance is the plan's.
    const subscribed = await ws.api.post<Wallet>(`${BILLING}/subscribe`, { owner_type: "user", owner_id: mia.id, plan_id: gold.id }, 200);
    expect(subscribed).toMatchObject({ plan_id: gold.id, subscription_status: "active", allowance_remaining: 9000 });
    expect(await mia.api.get<LedgerEntry[]>(`${ME}/ledger`)).toContainEqual(expect.objectContaining({ entry_type: "subscription_grant", amount_credits: 9000 }));
    // Not to a switched-off plan, a platform plan, or another organization's.
    await ws.api.refused("POST", `${BILLING}/subscribe`, 400, { owner_type: "user", owner_id: mia.id, plan_id: retired.id });
    await ws.api.refused("POST", `${BILLING}/subscribe`, 400, { owner_type: "user", owner_id: mia.id, plan_id: (await defaultPlatformPlan(platform)).id });
    const acmePlan = (await (await apiAs("tenantAdmin")).get<Plan[]>(`${BILLING}/plans`))[0];
    await ws.api.refused("POST", `${BILLING}/subscribe`, 400, { owner_type: "user", owner_id: mia.id, plan_id: acmePlan.id });

    // The platform's plans: only platform admins see and set them.
    const slug = `pro-${tag}`;
    const pro = await platform.put<Plan>(`/admin/platform/billing/plans/${slug}`, plan(slug, { name: `Pro ${tag}`, monthly_price_cents: 99_900, included_credits_monthly: 50_000 }));
    try {
      expect(pro).toMatchObject({ scope: "platform", slug, monthly_price_cents: 99_900 });
      expect((await platform.get<Plan[]>("/admin/platform/billing/plans")).map((p) => p.slug)).toContain(slug);
      await ws.api.refused("GET", "/admin/platform/billing/plans", 403);
      await ws.api.refused("PUT", `/admin/platform/billing/plans/${slug}`, 403, plan(slug));
      // A platform admin subscribes an organization to one.
      const orgOnPro = await platform.raw("POST", `${BILLING}/subscribe`, { data: { owner_type: "tenant", plan_id: pro.id } });
      expect(orgOnPro.status()).toBe(200);
    } finally {
      await platform.put(`/admin/platform/billing/plans/${slug}`, plan(slug, { is_active: false }));
    }
  });

  test("[BILLING-003] checkout for a credit pack or a plan is a Razorpay payment link for the plan's price; nothing is added until it is paid", async ({ pageAs, standins, apiAs }) => {
    const { ws, tag, mia } = await setUp(standins, apiAs);
    const platform = await apiAs("platformAdmin");
    const gold = await ws.api.put<Plan>(`${BILLING}/plans/gold-${tag}`, plan(`gold-${tag}`, { monthly_price_cents: 49_900, included_credits_monthly: 9000, credit_pack_credits: 3000, credit_pack_price_cents: 29_900 }));
    const freebie = await ws.api.put<Plan>(`${BILLING}/plans/free-${tag}`, plan(`free-${tag}`, { included_credits_monthly: 200 }));

    // Mia buys a pack of her plan: a payment link for its price, and her wallet unchanged.
    await ws.api.post(`${BILLING}/subscribe`, { owner_type: "user", owner_id: mia.id, plan_id: gold.id }, 200);
    const before = await mia.api.get<Wallet>(`${ME}/wallet`);
    const pack = await mia.api.post<Checkout>(`${ME}/checkout/credit-pack`, { success_url: "/chat", cancel_url: "/chat" }, 200);
    expect(pack).toMatchObject({ status: "pending", provider: "razorpay" });
    expect(pack.checkout_url).toMatch(/\/chat$/);
    expect(pack.wallet.available_credits).toBe(before.available_credits);
    const [link] = await links(standins, before.id);
    expect(link.body).toMatchObject({ amount: 29_900, currency: "INR", accept_partial: false, callback_url: expect.stringMatching(/\/chat$/) });
    expect(notesOf(link)).toMatchObject({ tenant_id: ws.tenantId, wallet_id: before.id, kind: "credit_pack", pack_credits: "3000" });

    // A plan with a price: a payment link for a month of it.
    const sub = await mia.api.post<Checkout>(`${ME}/checkout/subscription`, { plan_id: gold.id }, 200);
    expect(sub.status).toBe("pending");
    const subLink = (await links(standins, before.id)).find((e) => notesOf(e).kind === "subscription_payment")!;
    expect(subLink.body).toMatchObject({ amount: 49_900 });
    expect(notesOf(subLink)).toMatchObject({ plan_id: gold.id, wallet_id: before.id });
    // A free plan needs no payment.
    const free = await mia.api.post<Checkout>(`${ME}/checkout/subscription`, { plan_id: freebie.id }, 200);
    expect(free).toMatchObject({ status: "completed", wallet: { plan_id: freebie.id, allowance_remaining: 200 } });
    // A plan is required, and it must be one for her.
    await mia.api.refused("POST", `${ME}/checkout/subscription`, 400, {});
    const platformPlan = await defaultPlatformPlan(platform);
    await mia.api.refused("POST", `${ME}/checkout/subscription`, 400, { plan_id: platformPlan.id });
    await mia.api.refused("POST", `${ME}/checkout/credit-pack`, 400, { plan_id: platformPlan.id });

    // The organization buys a pack from the billing page: priced by the platform, never by its own plans.
    const org = await ws.api.get<Wallet>(`${BILLING}/wallet`);
    const page = await pageAs(ws.person);
    await page.goto(at("/admin/billing"));
    await expectRendered(page);
    await page.getByRole("button", { name: "Buy credit pack" }).click();
    await expect.poll(async () => (await links(standins, org.id)).length, { timeout: 15_000 }).toBe(1);
    await expect(page).toHaveURL(/\/admin\/billing/);
    const orgLink = (await links(standins, org.id))[0];
    const orgPlan = (await platform.get<Plan[]>("/admin/platform/billing/plans")).find((p) => p.id === org.plan_id) ?? platformPlan;
    expect(orgLink.body).toMatchObject({ amount: orgPlan.credit_pack_price_cents });
    expect(notesOf(orgLink)).toMatchObject({ kind: "credit_pack", pack_credits: String(orgPlan.credit_pack_credits) });
    expect((await ws.api.get<Wallet>(`${BILLING}/wallet`)).available_credits).toBe(org.available_credits);
    // Its admins can't price the organization's credits with their own plan.
    const cheap = await ws.api.put<Plan>(`${BILLING}/plans/cheap-${tag}`, plan(`cheap-${tag}`, { credit_pack_credits: 10_000_000, credit_pack_price_cents: 0 }));
    for (const path of ["checkout/credit-pack", "checkout/subscription"]) {
      await ws.api.refused("POST", `${BILLING}/${path}`, 400, { owner_type: "tenant", plan_id: cheap.id });
    }
    expect((await ws.api.get<Wallet>(`${BILLING}/wallet`)).available_credits).toBe(org.available_credits);
    // A month of a platform plan, for the organization.
    const orgSub = await ws.api.post<Checkout>(`${BILLING}/checkout/subscription`, { owner_type: "tenant", plan_id: platformPlan.id }, 200);
    expect(orgSub.wallet.owner_type).toBe("tenant");
  });

  test("[BILLING-004] Razorpay's signed webhook adds a paid pack or plan once, and only for what was paid", async ({ request, standins, apiAs }) => {
    const { ws, tag, mia } = await setUp(standins, apiAs);
    const gold = await ws.api.put<Plan>(`${BILLING}/plans/gold-${tag}`, plan(`gold-${tag}`, { monthly_price_cents: 49_900, included_credits_monthly: 9000, credit_pack_credits: 3000, credit_pack_price_cents: 29_900 }));
    await ws.api.post(`${BILLING}/subscribe`, { owner_type: "user", owner_id: mia.id, plan_id: gold.id }, 200);
    const wallet = await mia.api.get<Wallet>(`${ME}/wallet`);
    await mia.api.post(`${ME}/checkout/credit-pack`, {}, 200);
    const notes = notesOf((await links(standins, wallet.id))[0]);
    const balance = async () => (await mia.api.get<Wallet>(`${ME}/wallet`)).balance_credits;

    // Unsigned, wrongly signed or tampered: refused, nothing added.
    expect((await paid(request, notes, 29_900, { signature: null })).status).toBe(400);
    expect((await paid(request, notes, 29_900, { secret: "not-the-secret" })).status).toBe(400);
    expect((await paid(request, notes, 29_900, { signature: "0".repeat(64) })).status).toBe(400);
    expect(await balance()).toBe(wallet.balance_credits);
    // Other events are ignored.
    expect((await paid(request, notes, 29_900, { event: "payment.failed" })).body).toEqual({ status: "ignored" });

    // Paid less than the pack's price, or a bigger pack than the plan's: nothing.
    expect((await paid(request, notes, 100)).status).toBe(200);
    expect((await paid(request, { ...notes, pack_credits: "3000000" }, 29_900)).status).toBe(200);
    expect(await balance()).toBe(wallet.balance_credits);
    // Paid in full: the pack's credits, once however often Razorpay tells us.
    const full = await paid(request, notes, 29_900);
    expect(full).toMatchObject({ status: 200, body: { status: "ok" } });
    expect(await paid(request, notes, 29_900, { paymentId: full.paymentId })).toMatchObject({ status: 200 });
    expect(await balance()).toBe(wallet.balance_credits + 3000);
    expect(await mia.api.get<LedgerEntry[]>(`${ME}/ledger`)).toContainEqual(expect.objectContaining({ entry_type: "purchase", amount_credits: 3000, reference_id: `razorpay:payment:${full.paymentId}` }));

    // A month of a plan: only when paid in full.
    await mia.api.post(`${ME}/checkout/subscription`, { plan_id: gold.id }, 200);
    const subNotes = notesOf((await links(standins, wallet.id)).find((e) => notesOf(e).kind === "subscription_payment")!);
    const allowanceBefore = (await mia.api.get<Wallet>(`${ME}/wallet`)).allowance_remaining;
    // The plan now includes more, so a renewal shows.
    await ws.api.put(`${BILLING}/plans/gold-${tag}`, plan(`gold-${tag}`, { monthly_price_cents: 49_900, included_credits_monthly: 12_000, credit_pack_credits: 3000, credit_pack_price_cents: 29_900 }));
    expect((await paid(request, subNotes, 100)).status).toBe(200);
    expect((await mia.api.get<Wallet>(`${ME}/wallet`)).allowance_remaining).toBe(allowanceBefore);
    expect((await paid(request, subNotes, 49_900)).status).toBe(200);
    expect((await mia.api.get<Wallet>(`${ME}/wallet`)).allowance_remaining).toBe(12_000);

    // A wallet that isn't the organization's named: not found, nothing added.
    const elsewhere = await paid(request, { ...notes, tenant_id: crypto.randomUUID() }, 29_900);
    expect(elsewhere.status).toBe(404);
  });

  test("[BILLING-005] runs stop when the organization's or the person's wallet is empty, and go on once topped up", async ({ standins, apiAs }) => {
    const { ws, tag, team, mia } = await setUp(standins, apiAs);
    const platform = await apiAs("platformAdmin");
    expect((await runTeam(mia.api, team.id, `#reply Before ${tag}`)).status).toBe(200);

    // Mia's own wallet empty: she can't run; others can; a grant lets her go on.
    await standins.emptyCredits(ws.tenantId, mia.id);
    expect((await mia.api.get<Wallet>(`${ME}/wallet`)).available_credits).toBe(0);
    const refused = await runTeam(mia.api, team.id, "#reply no credits");
    expect(refused.status).toBe(402);
    expect(JSON.parse(refused.body)).toEqual({ detail: "You have no credits remaining" });
    expect((await runTeam(ws.api, team.id, `#reply Admin ${tag}`)).status).toBe(200);
    await ws.api.post(`${BILLING}/grant`, { owner_type: "user", owner_id: mia.id, credits: 500 }, 200);
    expect((await runTeam(mia.api, team.id, `#reply Topped up ${tag}`)).status).toBe(200);

    // The organization's wallet empty: nobody runs, admins included.
    await standins.emptyCredits(ws.tenantId);
    for (const api of [mia.api, ws.api]) {
      const refused = await runTeam(api, team.id, "#reply no credits");
      expect(refused.status).toBe(402);
      expect(JSON.parse(refused.body)).toEqual({ detail: "Organization has no credits remaining" });
    }
    await platform.post(`/admin/platform/billing/tenants/${ws.tenantId}/grant`, { credits: 10_000 }, 200);
    expect((await runTeam(mia.api, team.id, `#reply Back ${tag}`)).status).toBe(200);
  });
});
