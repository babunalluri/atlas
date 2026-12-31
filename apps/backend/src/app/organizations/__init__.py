"""Organizations (platform admins): member counts, and who may sign themselves up.

User Signup lets people join an organization through Google or Microsoft sign-in.
Unlike Command, Atlas asks for the email domains allowed to join and refuses public
mail domains: an open sign-up would let anyone with a Google account into the org.
Each domain can belong to one organization's sign-up only, so a sign-in never has to
guess which organization a person meant.
"""

from __future__ import annotations

import re
import uuid
from collections.abc import Iterable, Sequence

from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import Membership, Role, Tenant
from app.db.session import apply_tenant_guc

SIGNUP_ROLES = (Role.end_user, Role.builder)
MAX_SIGNUP_DOMAINS = 20
_DOMAIN_RE = re.compile(r"^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$")
# Anyone can get an address on these, so they can't decide who joins an organization.
PUBLIC_MAIL_DOMAINS = frozenset(
    {
        "gmail.com",
        "googlemail.com",
        "outlook.com",
        "hotmail.com",
        "live.com",
        "msn.com",
        "yahoo.com",
        "ymail.com",
        "icloud.com",
        "me.com",
        "mac.com",
        "aol.com",
        "proton.me",
        "protonmail.com",
        "gmx.com",
        "zoho.com",
        "yandex.com",
        "mail.com",
        "rediffmail.com",
        "qq.com",
        "163.com",
    }
)


class OrganizationError(ValueError):
    """A request the caller can fix (shown to them as is)."""


def clean_domains(raw: Iterable[str]) -> list[str]:
    domains: list[str] = []
    for item in raw:
        domain = item.strip().lower().lstrip("@")
        if not domain or domain in domains:
            continue
        if not _DOMAIN_RE.match(domain):
            raise OrganizationError(f"{domain} is not an email domain")
        if domain in PUBLIC_MAIL_DOMAINS:
            raise OrganizationError(
                f"{domain} is a public mail domain: anyone could join. Use your own domain."
            )
        domains.append(domain)
    if len(domains) > MAX_SIGNUP_DOMAINS:
        raise OrganizationError(f"Up to {MAX_SIGNUP_DOMAINS} domains")
    return domains


def email_domain(email: str) -> str:
    return email.strip().lower().rsplit("@", 1)[-1]


async def domain_owners(
    session: AsyncSession, domains: Sequence[str], *, except_tenant: uuid.UUID | None = None
) -> dict[str, str]:
    """Which other organization already signs up each of these domains (domain → org name)."""
    wanted = set(domains)
    owners: dict[str, str] = {}
    rows = await session.scalars(select(Tenant).where(Tenant.signup_enabled.is_(True)))
    for tenant in rows:
        if tenant.id == except_tenant:
            continue
        for domain in tenant.signup_domains or []:
            if domain in wanted:
                owners[domain] = tenant.name
    return owners


async def signup_tenant_for(session: AsyncSession, email: str) -> Tenant | None:
    """The one active organization whose sign-up takes this email's domain."""
    domain = email_domain(email)
    matches = [
        tenant
        for tenant in await session.scalars(
            select(Tenant).where(Tenant.signup_enabled.is_(True), Tenant.is_active.is_(True))
        )
        if domain in (tenant.signup_domains or [])
    ]
    return matches[0] if len(matches) == 1 else None


async def member_counts(
    session: AsyncSession, tenant_ids: Sequence[uuid.UUID]
) -> dict[uuid.UUID, int]:
    """Members per organization. Row-level security means one tenant at a time."""
    counts: dict[uuid.UUID, int] = {}
    current = session.info.get("tenant_id")
    try:
        for tenant_id in tenant_ids:
            await apply_tenant_guc(session, tenant_id)
            counts[tenant_id] = int(
                await session.scalar(
                    select(func.count())
                    .select_from(Membership)
                    .where(Membership.tenant_id == tenant_id)
                )
                or 0
            )
    finally:
        if current is not None:
            await apply_tenant_guc(session, current)
        else:
            if session.bind and session.bind.dialect.name == "postgresql":
                await session.execute(text("SELECT set_config('app.tenant_id', '', true)"))
            session.info.pop("tenant_id", None)
    return counts
