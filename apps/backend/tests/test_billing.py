"""Prepaid billing: wallets, debit, hard-stop."""

import pytest
from fastapi import HTTPException

from app.billing.enforcement import require_credits_for_run
from app.billing.service import BillingError, BillingService, wallet_available
from app.db.models import Role
from app.tenancy.context import TenantContext


@pytest.mark.asyncio
async def test_provision_tenant_wallet_with_allowance(session, tenant_a):
    billing = BillingService(session, tenant_a)
    wallet = await billing.provision_tenant_wallets(tenant_a.tenant_id)
    assert wallet.owner_type == "tenant"
    assert wallet_available(wallet) > 0
    assert wallet.allowance_remaining > 0


@pytest.mark.asyncio
async def test_grant_and_debit_user_wallet(session, tenant_a):
    billing = BillingService(session, tenant_a)
    user_ctx = TenantContext(
        tenant_id=tenant_a.tenant_id,
        user_id="user_billing",
        role=Role.end_user,
        auth_org_id=tenant_a.auth_org_id,
    )
    await billing.provision_tenant_wallets(tenant_a.tenant_id)
    wallet = await billing.provision_user_wallet(tenant_a.tenant_id, user_ctx.user_id)
    before = wallet_available(wallet)
    await billing.record_run_usage(
        tenant_id=tenant_a.tenant_id,
        user_id=user_ctx.user_id,
        run_id="run-1",
        payload={
            "metrics": {"input_tokens": 500, "output_tokens": 500},
        },
    )
    wallet = await billing.get_wallet(
        tenant_id=tenant_a.tenant_id,
        owner_type="user",
        owner_id=user_ctx.user_id,
    )
    assert wallet is not None
    assert wallet_available(wallet) < before


@pytest.mark.asyncio
async def test_hard_stop_when_no_credits(session, tenant_a):
    billing = BillingService(session, tenant_a)
    user_ctx = TenantContext(
        tenant_id=tenant_a.tenant_id,
        user_id="user_empty",
        role=Role.end_user,
        auth_org_id=tenant_a.auth_org_id,
    )
    tenant_wallet = await billing.provision_tenant_wallets(tenant_a.tenant_id)
    tenant_wallet.balance_credits = 0
    tenant_wallet.allowance_remaining = 0
    user_wallet = await billing.provision_user_wallet(tenant_a.tenant_id, user_ctx.user_id)
    user_wallet.balance_credits = 0
    user_wallet.allowance_remaining = 0
    await session.flush()

    with pytest.raises(BillingError):
        await billing.assert_can_run(
            tenant_id=tenant_a.tenant_id,
            user_id=user_ctx.user_id,
        )


@pytest.mark.asyncio
async def test_require_credits_raises_http_402(session, tenant_a):
    billing = BillingService(session, tenant_a)
    user_ctx = TenantContext(
        tenant_id=tenant_a.tenant_id,
        user_id="user_http",
        role=Role.end_user,
        auth_org_id=tenant_a.auth_org_id,
    )
    tenant_wallet = await billing.provision_tenant_wallets(tenant_a.tenant_id)
    tenant_wallet.balance_credits = 0
    tenant_wallet.allowance_remaining = 0
    user_wallet = await billing.provision_user_wallet(tenant_a.tenant_id, user_ctx.user_id)
    user_wallet.balance_credits = 0
    user_wallet.allowance_remaining = 0
    await session.flush()

    with pytest.raises(HTTPException) as exc:
        await require_credits_for_run(session, user_ctx)
    assert exc.value.status_code == 402


@pytest.mark.asyncio
async def test_dummy_credit_pack_purchase(session, tenant_a):
    billing = BillingService(session, tenant_a)
    await billing.provision_tenant_wallets(tenant_a.tenant_id)
    wallet = await billing.provision_user_wallet(tenant_a.tenant_id, "buyer")
    before = wallet.balance_credits
    updated, checkout = await billing.purchase_credit_pack(
        tenant_id=tenant_a.tenant_id,
        owner_type="user",
        owner_id="buyer",
        plan_id=None,
        created_by=tenant_a.user_id,
        success_url="http://localhost/billing",
        cancel_url="http://localhost/billing",
    )
    assert checkout.status == "completed"
    assert updated.balance_credits > before


@pytest.mark.asyncio
async def test_org_admin_grants_user_credits(session, tenant_a):
    billing = BillingService(session, tenant_a)
    await billing.provision_tenant_wallets(tenant_a.tenant_id)
    wallet = await billing.grant_credits(
        tenant_id=tenant_a.tenant_id,
        owner_type="user",
        owner_id="user_grantee",
        credits=2500,
        created_by=tenant_a.user_id,
        description="Org admin credit grant",
    )
    assert wallet.balance_credits >= 2500
    assert wallet.owner_type == "user"
    assert wallet.owner_id == "user_grantee"


@pytest.mark.asyncio
async def test_platform_grants_tenant_org_credits(session, tenant_a):
    billing = BillingService(session)
    wallet = await billing.grant_credits(
        tenant_id=tenant_a.tenant_id,
        owner_type="tenant",
        owner_id=str(tenant_a.tenant_id),
        credits=10_000,
        created_by="platform-owner",
        description="Platform credit grant",
    )
    assert wallet.balance_credits >= 10_000
    assert wallet.owner_type == "tenant"


@pytest.mark.asyncio
async def test_scheduler_only_debits_tenant_wallet(session, tenant_a):
    billing = BillingService(session, tenant_a)
    await billing.provision_tenant_wallets(tenant_a.tenant_id)
    user_wallet = await billing.provision_user_wallet(tenant_a.tenant_id, "atlas-scheduler")
    user_before = wallet_available(user_wallet)
    tenant_wallet = await billing.get_wallet(
        tenant_id=tenant_a.tenant_id,
        owner_type="tenant",
        owner_id=str(tenant_a.tenant_id),
    )
    tenant_before = wallet_available(tenant_wallet)
    await billing.record_run_usage(
        tenant_id=tenant_a.tenant_id,
        user_id="atlas-scheduler",
        run_id="sched-1",
        payload={"metrics": {"input_tokens": 1000, "output_tokens": 1000}},
        scheduler=True,
    )
    user_wallet = await billing.get_wallet(
        tenant_id=tenant_a.tenant_id,
        owner_type="user",
        owner_id="atlas-scheduler",
    )
    tenant_wallet = await billing.get_wallet(
        tenant_id=tenant_a.tenant_id,
        owner_type="tenant",
        owner_id=str(tenant_a.tenant_id),
    )
    assert wallet_available(user_wallet) == user_before
    assert wallet_available(tenant_wallet) < tenant_before


@pytest.mark.asyncio
async def test_two_first_runs_at_once_share_one_wallet(session, tenant_a, monkeypatch):
    """Regression: a person's first two runs starting at the same moment both
    created their wallet (and their organization's plan); the second broke the
    unique constraint and the run failed with a server error."""
    billing = BillingService(session, tenant_a)
    plan = await billing.ensure_default_tenant_plan(tenant_a.tenant_id)
    wallet = await billing.provision_user_wallet(tenant_a.tenant_id, "user_racing")

    # The other request looked before the first one's rows were there.
    real_scalar = session.scalar
    missed = {"done": False}

    async def miss_once(statement, *args, **kwargs):
        if not missed["done"]:
            missed["done"] = True
            return None
        return await real_scalar(statement, *args, **kwargs)

    monkeypatch.setattr(session, "scalar", miss_once)
    assert (await billing.ensure_default_tenant_plan(tenant_a.tenant_id)).id == plan.id
    missed["done"] = False
    again = await billing.get_or_create_wallet(
        tenant_id=tenant_a.tenant_id, owner_type="user", owner_id="user_racing", plan=plan
    )
    assert again.id == wallet.id
    # The session is still usable afterwards.
    assert (
        await billing.get_wallet(
            tenant_id=tenant_a.tenant_id, owner_type="user", owner_id="user_racing"
        )
    ).id == wallet.id


@pytest.mark.asyncio
async def test_the_dummy_provider_never_completes_a_checkout_outside_development():
    """Without a real payment provider, a checkout anywhere but a developer's machine
    is refused: completing it would be free credits."""
    import uuid

    from app.billing.provider import DummyBillingProvider, get_billing_provider
    from app.core.settings import Settings

    pack = {
        "wallet_id": uuid.uuid4(),
        "tenant_id": uuid.uuid4(),
        "pack_credits": 1000,
        "pack_price_cents": 1000,
        "success_url": "https://app.example/billing",
        "cancel_url": "https://app.example/billing",
        "customer_id": None,
    }
    assert (await DummyBillingProvider().create_credit_pack_checkout(**pack)).status == "completed"
    refusing = DummyBillingProvider(allowed=False)
    with pytest.raises(ValueError, match="Payments are not set up"):
        await refusing.create_credit_pack_checkout(**pack)
    with pytest.raises(ValueError, match="Payments are not set up"):
        await refusing.create_subscription_checkout(
            wallet_id=uuid.uuid4(),
            tenant_id=uuid.uuid4(),
            plan_name="Pro",
            monthly_price_cents=1000,
            provider_plan_id=None,
            billing_plan_id=None,
            success_url="https://app.example/billing",
            cancel_url="https://app.example/billing",
            customer_id=None,
        )
    # Razorpay chosen but its keys missing falls back to the dummy, which then refuses.
    production = Settings.model_construct(
        billing_provider="razorpay", environment="production", razorpay_key_id=""
    )
    provider = get_billing_provider(production)
    assert isinstance(provider, DummyBillingProvider) and not provider.allowed


def test_only_platform_admins_add_to_an_organization_wallet_without_paying(tenant_a):
    from app.api.billing import _organization_wallet_is_the_platforms

    admin = TenantContext(tenant_a.tenant_id, "admin", Role.tenant_admin, tenant_a.auth_org_id)
    platform = TenantContext(tenant_a.tenant_id, "owner", Role.platform_admin, tenant_a.auth_org_id)
    _organization_wallet_is_the_platforms(admin, "user")
    _organization_wallet_is_the_platforms(platform, "tenant")
    with pytest.raises(HTTPException) as refused:
        _organization_wallet_is_the_platforms(admin, "tenant")
    assert refused.value.status_code == 403


@pytest.mark.asyncio
async def test_a_persons_wallet_is_only_for_this_organizations_people(session, tenant_a):
    import uuid

    from app.api.billing import _owner_is_ours
    from app.db.models import Membership

    session.info["tenant_id"] = tenant_a.tenant_id
    session.add(
        Membership(
            id=uuid.uuid4(),
            tenant_id=tenant_a.tenant_id,
            user_id="ours-1",
            display_name="Ours",
            role=Role.end_user,
        )
    )
    await session.flush()
    await _owner_is_ours(session, tenant_a, "user", "ours-1")
    await _owner_is_ours(session, tenant_a, "user", tenant_a.user_id)
    await _owner_is_ours(session, tenant_a, "tenant", str(tenant_a.tenant_id))
    with pytest.raises(HTTPException) as refused:
        await _owner_is_ours(session, tenant_a, "user", "someone-elsewhere")
    assert refused.value.status_code == 404
