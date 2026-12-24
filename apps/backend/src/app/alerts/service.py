"""Low-credit alerts: warn a workspace before it runs out of credits.

Each workspace has thresholds (in credits) on its own wallet: by default an
early heads-up, a warning and one at zero, when runs are blocked. When a run
brings the available credits (balance plus this period's allowance) down to a
threshold, that threshold fires once: an email to the workspace admins and the
platform alert list (``ALERT_EMAILS``), plus a notification in their bell.

A threshold fires at most once per *cycle*. A cycle starts at every top-up
(any credit added to the workspace wallet: a grant, a credit pack or a new
subscription period), so alerts re-arm by themselves. The cycle is the number
of top-ups in the billing ledger, so nothing else has to remember to re-arm
them, and a
unique key on (threshold, cycle) means two runs finishing at once can't send
the same alert twice.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from typing import Any, Literal

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.after_commit import run_after_commit
from app.core.logging import get_logger
from app.core.settings import Settings, get_settings
from app.db.models import (
    AuditEvent,
    BillingLedgerEntry,
    BillingWallet,
    CreditAlertEvent,
    CreditAlertSettings,
    Membership,
    Role,
    Tenant,
)
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id

logger = get_logger(__name__)

Severity = Literal["low", "warning", "high"]
SEVERITIES: tuple[Severity, ...] = ("low", "warning", "high")
MAX_THRESHOLDS = 10
MAX_CREDITS = 1_000_000_000
RE_ARM_MODE = "Every top-up"

# Fixed ids: a workspace that never saved its settings must see the same thresholds on
# every check, or each would look new and fire again.
DEFAULT_THRESHOLDS: tuple[dict[str, Any], ...] = (
    {
        "id": "00000000-0000-4000-8000-00000000a1e1",
        "severity": "low",
        "threshold": 5_000,
        "label": "Early heads-up",
    },
    {
        "id": "00000000-0000-4000-8000-00000000a1e2",
        "severity": "warning",
        "threshold": 1_000,
        "label": "Critical — top up soon",
    },
    {
        "id": "00000000-0000-4000-8000-00000000a1e3",
        "severity": "high",
        "threshold": 0,
        "label": "Credits exhausted — runs are blocked",
    },
)


class AlertError(ValueError):
    pass


def default_thresholds() -> list[dict[str, Any]]:
    return [{**row, "enabled": True} for row in DEFAULT_THRESHOLDS]


def clean_thresholds(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Validate an edited list; keep known ids so history still points at its threshold."""
    if len(rows) > MAX_THRESHOLDS:
        raise AlertError(f"At most {MAX_THRESHOLDS} thresholds")
    cleaned: list[dict[str, Any]] = []
    seen: set[int] = set()
    for row in rows:
        severity = row.get("severity")
        if severity not in SEVERITIES:
            raise AlertError("Severity must be low, warning or high")
        try:
            threshold = int(row.get("threshold"))  # type: ignore[arg-type]
        except (TypeError, ValueError) as exc:
            raise AlertError("Each threshold needs a number of credits") from exc
        if not 0 <= threshold <= MAX_CREDITS:
            raise AlertError("Thresholds are between 0 and 1,000,000,000 credits")
        if threshold in seen:
            raise AlertError(f"Two thresholds at {threshold:,} credits")
        seen.add(threshold)
        label = str(row.get("label") or "").strip()[:120]
        raw_id = str(row.get("id") or "")
        try:
            row_id = str(uuid.UUID(raw_id))
        except ValueError:
            row_id = str(uuid.uuid4())
        cleaned.append(
            {
                "id": row_id,
                "severity": severity,
                "threshold": threshold,
                "label": label or _default_label(severity),
                "enabled": bool(row.get("enabled", True)),
            }
        )
    cleaned.sort(key=lambda item: -item["threshold"])
    return cleaned


def _default_label(severity: str) -> str:
    return {"low": "Heads-up", "warning": "Top up soon", "high": "Credits exhausted"}[severity]


def available_credits(wallet: BillingWallet) -> int:
    return max(0, wallet.balance_credits) + max(0, wallet.allowance_remaining)


@dataclass(frozen=True)
class Cycle:
    key: str
    started_at: Any


async def current_cycle(session: AsyncSession, wallet: BillingWallet) -> Cycle:
    """Which top-up cycle the wallet is in: the number of top-ups so far.

    A count only ever grows, so it can't be confused by two top-ups that share a timestamp.
    """
    count, last = (
        await session.execute(
            select(func.count(), func.max(BillingLedgerEntry.created_at)).where(
                BillingLedgerEntry.tenant_id == wallet.tenant_id,
                BillingLedgerEntry.wallet_id == wallet.id,
                BillingLedgerEntry.amount_credits > 0,
            )
        )
    ).one()
    return Cycle(key=f"{wallet.id}:{int(count or 0)}", started_at=last or wallet.created_at)


async def tenant_wallet(session: AsyncSession, tenant_id: uuid.UUID) -> BillingWallet | None:
    return await session.scalar(
        select(BillingWallet).where(
            BillingWallet.tenant_id == tenant_id,
            BillingWallet.owner_type == "tenant",
            BillingWallet.owner_id == str(tenant_id),
        )
    )


class AlertSettingsRepository:
    def __init__(self, session: AsyncSession, tenant_id: uuid.UUID) -> None:
        self.session = session
        self.tenant_id = tenant_id

    async def get(self) -> CreditAlertSettings | None:
        return await self.session.scalar(
            select(CreditAlertSettings).where(CreditAlertSettings.tenant_id == self.tenant_id)
        )

    async def get_or_default(self) -> CreditAlertSettings:
        """The saved settings, or (unsaved) defaults for a workspace that never changed them."""
        row = await self.get()
        if row is not None:
            return row
        return CreditAlertSettings(
            id=new_id(), tenant_id=self.tenant_id, enabled=True, thresholds=default_thresholds()
        )

    async def save(
        self, *, enabled: bool, thresholds: list[dict[str, Any]], actor: str
    ) -> CreditAlertSettings:
        cleaned = clean_thresholds(thresholds)
        row = await self.get()
        if row is None:
            row = CreditAlertSettings(id=new_id(), tenant_id=self.tenant_id)
            self.session.add(row)
        row.enabled = enabled
        row.thresholds = cleaned
        row.updated_by = actor
        self.session.add(
            AuditEvent(
                id=new_id(),
                tenant_id=self.tenant_id,
                actor_id=actor,
                action="alerts.update",
                resource_type="credit_alert_settings",
                resource_id=str(row.id),
                details={"enabled": enabled, "thresholds": [t["threshold"] for t in cleaned]},
            )
        )
        await self.session.flush()
        await self.session.refresh(row)
        return row

    async def events(self, limit: int = 20) -> list[CreditAlertEvent]:
        rows = await self.session.scalars(
            select(CreditAlertEvent)
            .where(CreditAlertEvent.tenant_id == self.tenant_id)
            .order_by(CreditAlertEvent.created_at.desc())
            .limit(limit)
        )
        return list(rows.all())

    async def fired_this_cycle(self, cycle: Cycle) -> list[CreditAlertEvent]:
        rows = await self.session.scalars(
            select(CreditAlertEvent).where(
                CreditAlertEvent.tenant_id == self.tenant_id,
                CreditAlertEvent.cycle_key == cycle.key,
            )
        )
        return list(rows.all())


async def admin_recipients(session: AsyncSession, tenant_id: uuid.UUID) -> list[tuple[str, str]]:
    """(user_id, email) of each active workspace admin."""
    rows = await session.execute(
        select(Membership.user_id, Membership.email).where(
            Membership.tenant_id == tenant_id,
            Membership.is_active.is_(True),
            Membership.role == Role.tenant_admin,
            Membership.user_id.not_like("invite:%"),
        )
    )
    return [(user_id, (email or "").strip().lower()) for user_id, email in rows.all()]


async def check_wallet(
    session: AsyncSession, wallet: BillingWallet, *, auth_org_id: str = ""
) -> list[CreditAlertEvent]:
    """Fire every enabled threshold the workspace wallet has reached this cycle.

    Called after the wallet changes, inside the caller's transaction. Never raises.
    """
    if wallet.owner_type != "tenant":
        return []
    try:
        return await _check(session, wallet, auth_org_id)
    except Exception as exc:
        logger.warning("credit_alert_check_failed", error=str(exc)[:300])
        return []


async def _check(
    session: AsyncSession, wallet: BillingWallet, auth_org_id: str
) -> list[CreditAlertEvent]:
    tenant_id = wallet.tenant_id
    settings_row = await AlertSettingsRepository(session, tenant_id).get_or_default()
    if not settings_row.enabled:
        return []
    available = available_credits(wallet)
    reached = [
        row
        for row in settings_row.thresholds
        if row.get("enabled", True) and available <= int(row["threshold"])
    ]
    if not reached:
        return []
    cycle = await current_cycle(session, wallet)
    fired: list[CreditAlertEvent] = []
    for row in reached:
        event = CreditAlertEvent(
            id=new_id(),
            tenant_id=tenant_id,
            threshold_id=str(row["id"]),
            severity=str(row["severity"]),
            threshold=int(row["threshold"]),
            label=str(row["label"]),
            available=available,
            cycle_key=cycle.key,
        )
        try:
            async with session.begin_nested():
                session.add(event)
                await session.flush()
        except IntegrityError:
            continue  # already fired this cycle
        fired.append(event)
    if not fired:
        return []
    # One message per check, about the most severe threshold reached.
    worst = min(fired, key=lambda event: event.threshold)
    admins = await admin_recipients(session, tenant_id)
    platform = get_settings().alert_emails
    emails = sorted({email for _, email in admins if "@" in email} | set(platform))
    for event in fired:
        event.recipients = len(emails)
    tenant = await session.get(Tenant, tenant_id)
    tenant_name = tenant.name if tenant else "Your workspace"
    subject, body = alert_message(worst, tenant_name, get_settings())

    from app.notifications.service import notify

    context = TenantContext(tenant_id, "atlas", Role.tenant_admin, auth_org_id)
    await notify(
        session,
        context,
        [user_id for user_id, _ in admins],
        type="alert",
        title=subject[:80],
        body=body.split("\n\n")[0][:240],
        link="/admin/alerts",
    )
    session.add(
        AuditEvent(
            id=new_id(),
            tenant_id=tenant_id,
            actor_id="atlas",
            action="alerts.fire",
            resource_type="credit_alert_event",
            resource_id=str(worst.id),
            details={
                "thresholds": [event.threshold for event in fired],
                "available": available,
                "recipients": len(emails),
            },
        )
    )
    await session.flush()

    async def _send() -> None:
        await send_alert_emails(emails, subject, body)

    run_after_commit(session, _send, name="credit_alert_email")
    return fired


def alert_message(event: CreditAlertEvent, tenant_name: str, settings: Settings) -> tuple[str, str]:
    billing = f"{settings.app_public_url.rstrip('/')}/admin/billing"
    if event.severity == "high" and event.threshold == 0:
        subject = f"{tenant_name} is out of credits"
        body = (
            f"{tenant_name} has no credits left, so its teams, flows and agents can't run "
            "until credits are added.\n\n"
            f"Add credits: {billing}\n\n"
            f"You get this because you administer {tenant_name} in Atlas."
        )
        return subject, body
    subject = f"{event.label}: {event.available:,} credits left in {tenant_name}"
    body = (
        f"{tenant_name} has {event.available:,} credits left, at or below your "
        f"{event.threshold:,}-credit alert ({event.label}).\n\n"
        f"Add credits before runs are blocked: {billing}\n\n"
        "This alert fires once until the next top-up. Change thresholds under Alerts in the "
        "Atlas admin."
    )
    return subject, body


async def send_alert_emails(emails: list[str], subject: str, body: str) -> int:
    """Email each recipient on their own (no one sees the other addresses)."""
    import httpx

    from app.email.resend import ResendError, send_resend_email

    settings = get_settings()
    api_key = settings.resend_api_key.get_secret_value().strip()
    if not emails:
        return 0
    if not api_key:
        # Without email set up there's nothing to send; say so without logging addresses.
        logger.info("credit_alert_email_skipped", reason="email not configured",
                    recipients=len(emails), subject=subject)
        return 0
    domain = (settings.email_inbound_domain or "").strip() or "localhost"
    sent = 0
    for email in emails:
        try:
            await send_resend_email(
                api_key,
                from_address=f"alerts@{domain}",
                to_address=email,
                subject=subject,
                text=body,
            )
            sent += 1
        except (ResendError, httpx.HTTPError):
            logger.warning("credit_alert_email_failed")
    return sent
