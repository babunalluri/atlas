"""AgentMail's webhook: incoming mail to an org's inbox, answered by its team or flow.

``POST /public/webhooks/agentmail/<org slug>/<inbox>``. A delivery counts only when its
Svix signature checks out with the inbox's own webhook secret, and each event id is handled
once (AgentMail retries with the same id). The answer runs after AgentMail has its 200,
and goes back as a reply in the same thread.
"""

from __future__ import annotations

import hashlib
import json
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, BackgroundTasks, HTTPException, Request
from fastapi.responses import JSONResponse
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError

from app import agentmail
from app.core.logging import get_logger
from app.core.rate_limit import limiter
from app.core.settings import get_settings
from app.db import session as db_session
from app.db.models import AgentMailEvent, AgentMailInbox, Tenant
from app.db.repositories import TeamRepository, WorkflowRepository
from app.db.session import apply_tenant_guc
from app.email.addressing import strip_quoted_reply
from app.email.authentication import sender_authenticated, trusted_authserv_ids
from app.email.resend import ResendError, verify_svix_signature
from app.variables import decrypt

logger = get_logger(__name__)
router = APIRouter(prefix="/public/webhooks/agentmail", tags=["public-agentmail"])

MAX_BODY = 2_000_000
EVENT_DAYS = 7
NOT_FOUND = HTTPException(status_code=404, detail="Not found")


def _session_id(sender: str, inbox: str, thread: str) -> str:
    digest = hashlib.sha256(f"{sender}|{inbox}|{thread}".encode()).hexdigest()[:40]
    return f"am_{digest}"


@router.post("/{org_slug}/{inbox_pk}")
async def agentmail_webhook(
    org_slug: str, inbox_pk: uuid.UUID, request: Request, background: BackgroundTasks
) -> JSONResponse:
    body = await request.body()
    if len(body) > MAX_BODY:
        raise HTTPException(status_code=413, detail="Too large")
    async with db_session.SessionFactory() as session:
        tenant = await session.scalar(
            select(Tenant).where(Tenant.slug == org_slug.lower(), Tenant.is_active.is_(True))
        )
        if tenant is None:
            raise NOT_FOUND
        await apply_tenant_guc(session, tenant.id)
        row = await session.scalar(
            select(AgentMailInbox).where(
                AgentMailInbox.id == inbox_pk, AgentMailInbox.tenant_id == tenant.id
            )
        )
        # Without a secret nothing can be trusted, so the inbox doesn't receive.
        if row is None or not row.enabled or not row.encrypted_webhook_secret:
            raise NOT_FOUND
        secret = await decrypt(row.encrypted_webhook_secret, row.webhook_key_version or "")
        headers = {key.lower(): value for key, value in request.headers.items()}
        try:
            verify_svix_signature(
                body=body,
                headers={
                    name: headers.get(name, "")
                    for name in ("svix-id", "svix-timestamp", "svix-signature")
                },
                secret=secret,
            )
        except ResendError as exc:
            logger.info("agentmail_signature_refused", inbox=str(row.id), reason=str(exc))
            raise HTTPException(status_code=401, detail="Signature refused") from exc

        try:
            envelope = json.loads(body)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid JSON") from exc
        if not isinstance(envelope, dict):
            raise HTTPException(status_code=400, detail="Invalid JSON")
        event_type = str(envelope.get("event_type") or "")
        if event_type != "message.received":
            return JSONResponse({"ok": True, "ignored": event_type or "unknown"})
        found = envelope.get("message")
        message: dict[str, Any] = found if isinstance(found, dict) else {}
        event_id = str(envelope.get("event_id") or "").strip()[:255]
        message_id = str(message.get("message_id") or "").strip()
        if not event_id or not message_id:
            raise HTTPException(status_code=400, detail="Missing event or message id")
        if str(message.get("inbox_id") or "").strip().lower() != row.inbox_id:
            return JSONResponse({"ok": True, "ignored": "other_inbox"})

        now = datetime.now(UTC)
        await session.execute(
            delete(AgentMailEvent).where(
                AgentMailEvent.received_at < now - timedelta(days=EVENT_DAYS)
            )
        )
        try:
            async with session.begin_nested():
                session.add(AgentMailEvent(event_id=event_id, tenant_id=tenant.id, received_at=now))
        except IntegrityError:
            await session.commit()
            return JSONResponse({"ok": True, "duplicate": True})

        sender = agentmail.sender_address(message.get("from"))
        row.last_event_at = now
        await session.commit()
        if not sender or sender == row.inbox_id:
            return JSONResponse({"ok": True, "ignored": "no_sender"})
        if not row.target_kind or not row.target_id:
            return JSONResponse({"ok": True, "ignored": "no_team_or_flow"})
        job: dict[str, Any] = {
            "org_slug": tenant.slug,
            "inbox_pk": row.id,
            "inbox_id": row.inbox_id,
            "target_kind": row.target_kind,
            "target_id": row.target_id,
            "sender": sender,
            "message": message,
        }
    background.add_task(answer, **job)
    return JSONResponse({"ok": True, "queued": True})


async def _note(org_slug: str, inbox_pk: uuid.UUID, error: str | None) -> None:
    """Keep the last problem on the inbox, for the platform admin's page."""
    async with db_session.SessionFactory() as session:
        tenant = await session.scalar(select(Tenant).where(Tenant.slug == org_slug))
        if tenant is None:
            return
        await apply_tenant_guc(session, tenant.id)
        row = await session.get(AgentMailInbox, inbox_pk)
        if row is not None:
            row.last_error = error[:300] if error else None
            await session.commit()


async def answer(
    *,
    org_slug: str,
    inbox_pk: uuid.UUID,
    inbox_id: str,
    target_kind: str,
    target_id: uuid.UUID,
    sender: str,
    message: dict[str, Any],
) -> None:
    from app.api.public_chat import _public_run_context, _rate_limit_public_chat
    from app.api.public_email import answer_email, guest_user_id_for_email

    message_id = str(message.get("message_id"))
    thread_id = str(message.get("thread_id") or message_id)
    guest_user_id = guest_user_id_for_email(sender)
    acquired = False
    error: str | None = None
    try:
        async with _public_run_context(org_slug, guest_user_id=guest_user_id) as (
            session,
            tenant,
            context,
        ):
            try:
                await _rate_limit_public_chat(
                    tenant_id=tenant.id, guest_user_id=guest_user_id, client_host="agentmail"
                )
                acquired = True
                row = await session.get(AgentMailInbox, inbox_pk)
                if row is None or not row.enabled or row.tenant_id != tenant.id:
                    return
                client = agentmail.AgentMailClient(
                    await decrypt(row.encrypted_api_key, row.api_key_version)
                )
                text = str(message.get("extracted_text") or "").strip()
                if not text:
                    text = strip_quoted_reply(str(message.get("text") or ""))
                if not text:
                    fetched = await client.get_message(inbox_id, message_id)
                    text = str(fetched.get("extracted_text") or "").strip() or strip_quoted_reply(
                        str(fetched.get("text") or "")
                    )
                if not text:
                    await client.reply(
                        inbox_id,
                        message_id,
                        "We received your email but could not find any text to answer.",
                    )
                    return
                subject = str(message.get("subject") or "").strip()
                prompt = f"Subject: {subject}\n\n{text}" if subject else text
                repo: Any = (
                    TeamRepository(session, context)
                    if target_kind == "team"
                    else WorkflowRepository(session, context)
                )
                config = await repo.get_config(target_id)
                reply_text, _paused = await answer_email(
                    session,
                    context,
                    kind=target_kind,
                    config=config,
                    sender=sender,
                    message=prompt[:20_000],
                    session_id=_session_id(sender, inbox_id, thread_id),
                    authenticated=sender_authenticated(
                        message.get("headers"),
                        sender,
                        trusted_authserv_ids(get_settings().email_trusted_authserv_ids),
                    ),
                )
                await client.reply(inbox_id, message_id, reply_text)
            finally:
                if acquired:
                    await limiter.async_release(f"public-chat:concurrency:{tenant.id}")
    except HTTPException as exc:
        error = f"Could not answer: {exc.detail}"
    except agentmail.AgentMailError as exc:
        error = f"Could not reply: {exc}"
    except Exception as exc:  # noqa: BLE001 - background work must record, not raise
        logger.exception("agentmail_answer_failed", error=str(exc))
        error = "Could not answer this email"
    if error:
        logger.info("agentmail_answer_problem", inbox=str(inbox_pk), error=error)
    await _note(org_slug, inbox_pk, error)
