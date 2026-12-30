"""Razorpay payments are credited once, for what was actually paid."""

import pytest

from app.billing.razorpay_client import webhook_amount_paid, webhook_dedupe_key
from app.billing.service import BillingService
from app.db.models import BillingPlan


def _payment(pay_id="pay_1", amount=1000, status="captured", notes=None):
    return {
        "entity": "event",
        "account_id": "acc_1",
        "event": "payment.captured",
        "contains": ["payment"],
        "created_at": 1700000000,
        "payload": {
            "payment": {
                "entity": {
                    "id": pay_id,
                    "amount": amount,
                    "currency": "INR",
                    "status": status,
                    "notes": notes or {},
                }
            }
        },
    }


def test_dedupe_key_is_the_payment_then_the_event_header():
    assert webhook_dedupe_key(_payment("pay_A"), None) == "razorpay:payment:pay_A"
    # Two packs bought in the same second are two payments, not one.
    assert webhook_dedupe_key(_payment("pay_A"), "evt") != webhook_dedupe_key(
        _payment("pay_B"), "evt"
    )
    # payment_link.paid for the same payment counts once with payment.captured.
    link = _payment("pay_A")
    link["event"] = "payment_link.paid"
    link["payload"]["payment_link"] = {"entity": {"id": "plink_1", "status": "paid"}}
    assert webhook_dedupe_key(link, "other-event") == "razorpay:payment:pay_A"
    activated = {"event": "subscription.activated", "payload": {"subscription": {"entity": {}}}}
    assert webhook_dedupe_key(activated, "evt_9") == "razorpay:event:evt_9"
    assert webhook_dedupe_key(activated, None) is None


def test_amount_paid():
    assert webhook_amount_paid(_payment(amount=500)) == 500
    assert webhook_amount_paid(_payment(status="failed")) is None


async def _pack(session, tenant_a):
    billing = BillingService(session, tenant_a)
    await billing.provision_tenant_wallets(tenant_a.tenant_id)
    wallet = await billing.provision_user_wallet(tenant_a.tenant_id, "buyer")
    plan = await billing._resolve_pack_plan(wallet, None, tenant_a.tenant_id, "user")
    return billing, wallet, plan


@pytest.mark.asyncio
async def test_pack_is_credited_once_and_only_when_paid_in_full(session, tenant_a):
    billing, wallet, plan = await _pack(session, tenant_a)
    before = wallet.balance_credits

    async def fulfill(key, *, credits=plan.credit_pack_credits, paid=plan.credit_pack_price_cents):
        return await billing.fulfill_provider_checkout(
            tenant_id=tenant_a.tenant_id,
            wallet_id=wallet.id,
            kind="credit_pack",
            checkout_id=key,
            pack_credits=credits,
            amount_paid=paid,
        )

    # Underpaid, or more credits than the plan's pack: nothing.
    await fulfill("razorpay:payment:cheap", paid=1)
    await fulfill("razorpay:payment:greedy", credits=plan.credit_pack_credits * 100)
    await fulfill("razorpay:payment:unknown-amount", paid=None)
    assert wallet.balance_credits == before
    # Paid in full: credited once, however often Razorpay redelivers.
    await fulfill("razorpay:payment:pay_1")
    await fulfill("razorpay:payment:pay_1")
    assert wallet.balance_credits == before + plan.credit_pack_credits
    # A second pack in the same second is its own payment.
    await fulfill("razorpay:payment:pay_2")
    assert wallet.balance_credits == before + 2 * plan.credit_pack_credits


@pytest.mark.asyncio
async def test_subscription_redelivery_does_not_reset_the_allowance(session, tenant_a):
    billing = BillingService(session, tenant_a)
    wallet = await billing.provision_tenant_wallets(tenant_a.tenant_id)
    assert wallet.plan_id is not None

    async def charged():
        return await billing.fulfill_provider_checkout(
            tenant_id=tenant_a.tenant_id,
            wallet_id=wallet.id,
            kind="subscription",
            checkout_id="razorpay:payment:sub_pay_1",
            amount_paid=plan.monthly_price_cents,
        )

    plan = await session.get(BillingPlan, wallet.plan_id)
    renewed = await charged()
    assert any(
        e.entry_type == "subscription_payment"
        for e in await billing.list_ledger(tenant_id=tenant_a.tenant_id, wallet_id=wallet.id)
    )
    renewed.allowance_remaining -= 10  # some use since
    used = renewed.allowance_remaining
    again = await charged()
    assert again.allowance_remaining == used


@pytest.mark.asyncio
async def test_a_plan_counts_only_when_it_is_paid_for_and_fits_the_wallet(session, tenant_a):
    """Notes naming a dear plan on a cheap payment never activate it."""
    billing = BillingService(session, tenant_a)
    await billing.provision_tenant_wallets(tenant_a.tenant_id)
    user_wallet = await billing.provision_user_wallet(tenant_a.tenant_id, "payer")
    dear = await billing.upsert_plan(
        {
            "scope": "tenant",
            "tenant_id": tenant_a.tenant_id,
            "slug": "dear",
            "name": "Dear",
            "monthly_price_cents": 500_000,
            "included_credits_monthly": 1_000_000,
        }
    )
    platform = await billing.ensure_default_platform_plan()

    async def pay(checkout_id, plan_id, **paid):
        return await billing.fulfill_provider_checkout(
            tenant_id=tenant_a.tenant_id,
            wallet_id=user_wallet.id,
            kind="subscription",
            checkout_id=checkout_id,
            plan_id=plan_id,
            **paid,
        )

    # Paid ₹1, or nothing said about the amount: not activated.
    await pay("razorpay:payment:cheap", dear.id, amount_paid=100)
    await pay("razorpay:event:unpaid", dear.id)
    assert user_wallet.plan_id != dear.id
    assert user_wallet.allowance_remaining < 1_000_000
    # Razorpay's own subscription to another Razorpay plan: not activated either.
    dear.razorpay_monthly_plan_id = "plan_dear"
    await session.flush()
    await pay("razorpay:event:other", dear.id, provider_plan_id="plan_cheap")
    assert user_wallet.plan_id != dear.id
    # A platform plan is never a person's, whatever was paid (and is no error).
    await pay("razorpay:payment:wrong_kind", platform.id, amount_paid=10_000_000)
    assert user_wallet.plan_id != platform.id
    # Paid in full, or Razorpay's subscription to this very plan: activated.
    await pay("razorpay:payment:full", dear.id, amount_paid=500_000)
    assert user_wallet.plan_id == dear.id
    assert user_wallet.allowance_remaining == 1_000_000
    user_wallet.plan_id = None
    await session.flush()
    await pay("razorpay:event:subscribed", dear.id, provider_plan_id="plan_dear")
    assert user_wallet.plan_id == dear.id


@pytest.mark.asyncio
async def test_a_pack_or_plan_is_bought_only_from_a_plan_for_that_wallet(session, tenant_a):
    """An organization's own plan, which its admins price, never sells credits for the
    organization's platform wallet (nor another organization's plan for a person)."""
    billing = BillingService(session, tenant_a)
    await billing.provision_tenant_wallets(tenant_a.tenant_id)
    free = await billing.upsert_plan(
        {
            "scope": "tenant",
            "tenant_id": tenant_a.tenant_id,
            "slug": "free-pack",
            "name": "Free pack",
            "credit_pack_credits": 10_000_000,
            "credit_pack_price_cents": 0,
        }
    )
    platform = await billing.ensure_default_platform_plan()
    common = {
        "tenant_id": tenant_a.tenant_id,
        "created_by": "admin",
        "success_url": "http://localhost/billing",
        "cancel_url": "http://localhost/billing",
    }
    with pytest.raises(ValueError, match="platform plan"):
        await billing.purchase_credit_pack(
            owner_type="tenant", owner_id=str(tenant_a.tenant_id), plan_id=free.id, **common
        )
    with pytest.raises(ValueError, match="platform plan"):
        await billing.start_subscription_checkout(
            owner_type="tenant", owner_id=str(tenant_a.tenant_id), plan_id=free.id, **common
        )
    with pytest.raises(ValueError, match="tenant plan"):
        await billing.purchase_credit_pack(
            owner_type="user", owner_id="buyer", plan_id=platform.id, **common
        )
    # Each wallet's own plan still sells: a person's the org's, the org's the platform's.
    wallet, _ = await billing.purchase_credit_pack(
        owner_type="user", owner_id="buyer", plan_id=free.id, **common
    )
    assert wallet.balance_credits >= 10_000_000
    org, _ = await billing.purchase_credit_pack(
        owner_type="tenant", owner_id=str(tenant_a.tenant_id), plan_id=platform.id, **common
    )
    assert org.owner_type == "tenant"
