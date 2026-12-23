"""Sign-in emails: password reset and invitation links."""

from __future__ import annotations

from typing import Literal

import httpx

from app.core.logging import get_logger
from app.core.settings import Settings
from app.email.resend import ResendError, send_resend_email

logger = get_logger(__name__)

_COPY = {
    "reset": (
        "Reset your Atlas password",
        "Someone asked to reset the password for this Atlas account.\n\n"
        "Set a new password here (the link works once, for 30 minutes):\n{url}\n\n"
        "If this wasn't you, ignore this email; your password stays the same.",
    ),
    "invite": (
        "You're invited to Atlas",
        "You have been added to an Atlas workspace.\n\n"
        "Choose your password here (the link works once, for 7 days):\n{url}",
    ),
}


async def send_link_email(
    settings: Settings, to: str, url: str, kind: Literal["reset", "invite"]
) -> bool:
    """Send the link. Without email set up, development logs it instead.

    Returns whether an email went out.
    """
    subject, template = _COPY[kind]
    api_key = settings.resend_api_key.get_secret_value().strip()
    if not api_key:
        if settings.is_development:
            # Local only: there is no mailbox, so the link goes to the server log.
            logger.info("auth_link_dev", kind=kind, to=to, url=url)
        else:
            logger.warning("auth_link_not_sent", kind=kind, reason="email not configured")
        return False
    domain = (settings.email_inbound_domain or "").strip() or "localhost"
    try:
        await send_resend_email(
            api_key,
            from_address=f"noreply@{domain}",
            to_address=to,
            subject=subject,
            text=template.format(url=url),
        )
    except (ResendError, httpx.HTTPError):
        logger.warning("auth_link_send_failed", kind=kind)
        return False
    return True
