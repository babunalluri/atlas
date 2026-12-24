"""Matching the people who write to a Slack binding to the organization's members.

Each binding chooses who its Slack users are (``external_config["people"]``):

- ``guests`` (the default): everyone is an anonymous guest, as before.
- ``match``: in a direct message, a Slack user whose confirmed email belongs to an active
  member who may run the bound team or flow runs as that member: their history, memory,
  connected apps and traces. Everyone else, and every message in a shared channel, stays
  a guest (replies in a channel are seen by others, so nobody's own data goes there).
- ``members``: like ``match``, but only members who may run the team or flow get an
  answer; anyone else is told it is for members.

Slack is asked for the email once a day (``users.info``, which needs the ``users:read``
and ``users:read.email`` scopes). Only that answer is kept. Whether the email is an
active member's, and whether they may run the team or flow, is checked on every message,
so turning someone off or taking a team away stops them at once.

A run as a member never carries admin rights: Slack is not an Atlas sign-in, so the
member runs with member rights and needs the team or flow assigned to them.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

import httpx
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_runtime.run_access import require_run_access
from app.core.logging import get_logger
from app.db.models import AuthUser, ChannelIdentity, Membership, Role, Tenant
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id

logger = get_logger(__name__)

PeopleMode = Literal["guests", "match", "members"]
PEOPLE_MODES: tuple[str, ...] = ("guests", "match", "members")
# How long Slack's answer about a user is kept: a found email, and a problem.
FOUND_FOR = timedelta(hours=24)
PROBLEM_FOR = timedelta(minutes=15)
SLACK_API = "https://slack.com/api"
MEMBERS_ONLY = (
    "This assistant answers members of this organization only. If you are one, ask an "
    "admin to check that your Atlas account uses the same email as Slack."
)

# Tests put an httpx.MockTransport here: nothing in the tests reaches Slack.
_transport: httpx.AsyncBaseTransport | None = None


def people_mode(external_config: dict[str, Any] | None) -> PeopleMode:
    value = str((external_config or {}).get("people") or "guests")
    return value if value in PEOPLE_MODES else "guests"  # type: ignore[return-value]


@dataclass(frozen=True)
class SlackProfile:
    email: str | None
    name: str = ""
    problem: str | None = None


@dataclass(frozen=True)
class Member:
    user_id: str
    email: str
    name: str


@dataclass(frozen=True)
class Decision:
    """Who a Slack message runs as: a member, a guest, or nobody (``refuse``)."""

    member: Member | None = None
    refuse: bool = False


async def fetch_profile(bot_token: str, slack_user: str, workspace: str) -> SlackProfile:
    """Ask Slack for one user's confirmed email. Never raises."""
    if not bot_token.startswith("xoxb-"):
        return SlackProfile(None, problem="no_bot_token")
    try:
        async with httpx.AsyncClient(timeout=10.0, transport=_transport) as client:
            response = await client.get(
                f"{SLACK_API}/users.info",
                params={"user": slack_user},
                headers={"Authorization": f"Bearer {bot_token}"},
            )
        data = response.json()
    except (httpx.HTTPError, ValueError):
        return SlackProfile(None, problem="slack_unreachable")
    if not isinstance(data, dict) or not data.get("ok"):
        error = str((data or {}).get("error") or "slack_error") if isinstance(data, dict) else ""
        return SlackProfile(None, problem=(error or "slack_error")[:64])
    raw_user = data.get("user")
    user: dict[str, Any] = raw_user if isinstance(raw_user, dict) else {}
    raw_profile = user.get("profile")
    profile: dict[str, Any] = raw_profile if isinstance(raw_profile, dict) else {}
    name = str(profile.get("real_name") or user.get("real_name") or user.get("name") or "")[:255]
    if user.get("deleted"):
        return SlackProfile(None, name, "deactivated")
    if user.get("is_bot") or user.get("is_app_user") or user.get("id") == "USLACKBOT":
        return SlackProfile(None, name, "bot")
    # Someone from another company in a shared (Slack Connect) channel, or a workspace
    # the binding wasn't set up for: their email says nothing about this organization.
    if not workspace or str(user.get("team_id") or "") != workspace:
        return SlackProfile(None, name, "other_workspace")
    if user.get("is_email_confirmed") is not True:
        return SlackProfile(None, name, "unconfirmed_email")
    email = str(profile.get("email") or "").strip().lower()
    if "@" not in email or len(email) > 320:
        return SlackProfile(None, name, "no_email")
    return SlackProfile(email, name)


async def _identity(
    session: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    binding_id: uuid.UUID,
    slack_user: str,
    workspace: str,
    bot_token: str,
) -> ChannelIdentity:
    """The kept answer about this Slack user, asking Slack again when it is old."""
    now = datetime.now(UTC)
    row = await session.scalar(
        select(ChannelIdentity).where(
            ChannelIdentity.tenant_id == tenant_id,
            ChannelIdentity.binding_id == binding_id,
            ChannelIdentity.external_user == slack_user,
        )
    )
    fresh = False
    if row is not None:
        checked = row.checked_at if row.checked_at.tzinfo else row.checked_at.replace(tzinfo=UTC)
        keep = PROBLEM_FOR if row.problem else FOUND_FOR
        fresh = row.workspace == workspace and now - checked < keep
    if row is None:
        row = ChannelIdentity(
            id=new_id(),
            tenant_id=tenant_id,
            binding_id=binding_id,
            external_user=slack_user,
            workspace=workspace,
            checked_at=now,
            last_seen_at=now,
        )
        session.add(row)
    if not fresh:
        found = await fetch_profile(bot_token, slack_user, workspace)
        row.workspace = workspace
        row.email = found.email
        row.display_name = found.name or row.display_name
        row.problem = found.problem
        row.checked_at = now
        if found.problem:
            logger.info("slack_people_lookup_problem", problem=found.problem)
    row.last_seen_at = now
    return row


async def member_for_email(session: AsyncSession, tenant: Tenant, email: str) -> Member | None:
    """The active member of this organization who signs in with this email, if any."""
    user = await session.scalar(
        select(AuthUser).where(
            func.lower(AuthUser.email) == email.lower(),
            AuthUser.is_active.is_(True),
            AuthUser.org_id == tenant.auth_org_id,
        )
    )
    if user is None:
        return None
    membership = await session.scalar(
        select(Membership).where(
            Membership.tenant_id == tenant.id,
            Membership.user_id == str(user.id),
            Membership.is_active.is_(True),
        )
    )
    if membership is None:
        return None
    return Member(str(user.id), user.email, membership.display_name or user.display_name)


def member_context(tenant: Tenant, member: Member) -> TenantContext:
    """Member rights only: Slack is not an Atlas sign-in, so no admin rights come with it."""
    return TenantContext(
        tenant_id=tenant.id,
        user_id=member.user_id,
        role=Role.end_user,
        auth_org_id=tenant.auth_org_id,
        principal_type="user",
        verified_email=member.email,
    )


async def decide(
    session: AsyncSession,
    *,
    tenant: Tenant,
    binding: Any,
    slack_user: str,
    workspace: str,
    direct: bool,
    bot_token: str,
) -> Decision:
    """Who this message runs as. ``session`` must already be scoped to ``tenant``."""
    mode = people_mode(binding.external_config)
    if mode == "guests":
        return Decision()
    expected = str((binding.external_config or {}).get("team_id") or "").strip()
    if expected and workspace != expected:
        workspace = ""  # a workspace this binding wasn't set up for: nobody matches
    # In "match" mode only direct messages can run as a member: skip asking Slack otherwise.
    if mode == "match" and not direct:
        return Decision()
    row = await _identity(
        session,
        tenant_id=tenant.id,
        binding_id=binding.id,
        slack_user=slack_user,
        workspace=workspace,
        bot_token=bot_token,
    )
    member = await member_for_email(session, tenant, row.email) if row.email else None
    if member is not None:
        try:
            await require_run_access(
                session, member_context(tenant, member), binding.target_type,
                binding.target_config_id,
            )
        except PermissionError:
            member = None
    await session.commit()
    if member is None:
        return Decision(refuse=mode == "members")
    # A member in a shared channel is answered, but as a guest: others read the reply.
    return Decision(member=member if direct else None)
