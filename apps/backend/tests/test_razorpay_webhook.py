"""Razorpay payments are credited once, for what was actually paid."""

import pytest

from app.billing.razorpay_client import webhook_amount_paid, webhook_dedupe_key
from app.billing.service import BillingService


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
        )

    renewed = await charged()
    renewed.allowance_remaining -= 10  # some use since
    used = renewed.allowance_remaining
    again = await charged()
    assert again.allowance_remaining == used
