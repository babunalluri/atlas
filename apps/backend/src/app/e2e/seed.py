"""Seed the fixed accounts the end-to-end suite signs in with.

    python -m app.e2e.seed

Run once against a freshly migrated, empty database. It refuses to run unless
E2E mode is on (development and test only). The same names and passwords are
in apps/web/e2e/support/accounts.ts.
"""

from __future__ import annotations

import asyncio
import uuid
from dataclasses import dataclass

from sqlalchemy import select

from app.auth import accounts
from app.billing.service import BillingService
from app.core.settings import get_settings
from app.db import session as db_session
from app.db.models import Membership, Role, Tenant

PASSWORD = "E2e-Atlas-pass-2026"  # noqa: S105 - published test password, E2E mode only
CREDITS = 1_000_000


@dataclass(frozen=True)
class Org:
    auth_org_id: str
    slug: str
    name: str


@dataclass(frozen=True)
class Person:
    email: str
    name: str
    org: Org
    role: Role | None  # None: platform admin with no membership


# The first migration creates these two organizations; the seed reuses them.
ACME = Org("org_demo_acme", "acme", "Acme Corp")
GLOBEX = Org("org_demo_globex", "globex", "Globex Inc")

PEOPLE = (
    Person("platform@atlas.example.com", "Platform Admin", ACME, None),
    Person("admin@acme.example.com", "Acme Admin", ACME, Role.tenant_admin),
    Person("builder@acme.example.com", "Acme Builder", ACME, Role.builder),
    Person("l1@acme.example.com", "Acme Support L1", ACME, Role.support_l1),
    Person("l2@acme.example.com", "Acme Support L2", ACME, Role.support_l2),
    Person("member@acme.example.com", "Acme Member", ACME, Role.end_user),
    Person("member2@acme.example.com", "Acme Member Two", ACME, Role.end_user),
    Person("admin@globex.example.com", "Globex Admin", GLOBEX, Role.tenant_admin),
    Person("member@globex.example.com", "Globex Member", GLOBEX, Role.end_user),
    # One account per sign-in test that changes the account (lockout, password,
    # devices, disabling), so those tests never disturb anyone else's.
    Person("auth.lockout@acme.example.com", "Lockout Tester", ACME, Role.end_user),
    Person("auth.reset@acme.example.com", "Reset Tester", ACME, Role.end_user),
    Person("auth.password@acme.example.com", "Password Tester", ACME, Role.end_user),
    Person("auth.devices@acme.example.com", "Devices Tester", ACME, Role.end_user),
    Person("auth.disable@acme.example.com", "Disable Tester", ACME, Role.end_user),
    Person("auth.signout@acme.example.com", "Sign-out Tester", ACME, Role.end_user),
    Person("auth.google@acme.example.com", "Google Tester", ACME, Role.end_user),
    Person("auth.microsoft@acme.example.com", "Microsoft Tester", ACME, Role.end_user),
    Person("auth.callback@acme.example.com", "Callback Tester", ACME, Role.tenant_admin),
    # Giving a person teams replaces their whole list, so that test has its own person.
    Person("teams.member@acme.example.com", "Teams Tester", ACME, Role.end_user),
)


async def _tenant(db: object, org: Org) -> Tenant:
    existing = await db.scalar(select(Tenant).where(Tenant.slug == org.slug))  # type: ignore[attr-defined]
    if existing is not None:
        return existing
    tenant = Tenant(
        id=uuid.uuid4(),
        auth_org_id=org.auth_org_id,
        slug=org.slug,
        name=org.name,
        branding={},
        timezone="UTC",
        is_active=True,
    )
    db.add(tenant)  # type: ignore[attr-defined]
    await db.flush()  # type: ignore[attr-defined]
    return tenant


async def seed() -> None:
    if not get_settings().e2e_standins:
        raise SystemExit("Refusing to seed: E2E_STANDINS is not on")
    async with db_session.SessionFactory() as db:
        tenants = {org.slug: await _tenant(db, org) for org in (ACME, GLOBEX)}
        await db.commit()
    for tenant in tenants.values():
        async with db_session.SessionFactory() as db:
            await db_session.apply_tenant_guc(db, tenant.id)
            billing = BillingService(db)
            await billing.provision_tenant_wallets(tenant.id)
            await billing.grant_credits(
                tenant_id=tenant.id,
                owner_type="tenant",
                owner_id=str(tenant.id),
                credits=CREDITS,
                created_by="e2e-seed",
                description="E2E credits",
            )
            await db.commit()
    for person in PEOPLE:
        async with db_session.SessionFactory() as db:
            user = await accounts.create_user(
                db,
                email=person.email,
                display_name=person.name,
                password=PASSWORD,
                org_id=person.org.auth_org_id,
                platform_admin=person.role is None,
            )
            if person.role is not None:
                tenant = tenants[person.org.slug]
                await db_session.apply_tenant_guc(db, tenant.id)
                db.add(
                    Membership(
                        tenant_id=tenant.id,
                        user_id=str(user.id),
                        display_name=person.name,
                        email=person.email,
                        role=person.role,
                        is_active=True,
                    )
                )
            await db.commit()
    print(f"seeded {len(PEOPLE)} accounts in {len(tenants)} organizations")


if __name__ == "__main__":
    asyncio.run(seed())
