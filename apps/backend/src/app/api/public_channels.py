"""Public Slack / Telegram / WhatsApp webhooks for published teams and workflows."""

from __future__ import annotations

import hashlib
import hmac
import json
import time
import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any

import httpx
from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, Request
from fastapi.responses import JSONResponse, PlainTextResponse, Response
from sqlalchemy import delete
from sqlalchemy.exc import IntegrityError

from app import channel_security, slack_people
from app.agent_runtime.factory import (
    AgentFactoryService,
    TeamFactoryService,
    TeamRuntimeRequest,
    WorkflowFactoryService,
    WorkflowRuntimeRequest,
)
from app.agent_runtime.persistence import runtime_session_id, runtime_user_id
from app.api.public_chat import _public_run_context, _rate_limit_public_chat
from app.api.public_email import _collect_run_text
from app.core.logging import get_logger
from app.core.rate_limit import limiter
from app.core.settings import get_settings
from app.db.models import ChannelEvent, Role
from app.db.repositories import (
    ChannelBindingRepository,
    CredentialRepository,
    TeamRepository,
    TenantAdminRepository,
    WorkflowRepository,
)
from app.db.session import SessionFactory, apply_tenant_guc
from app.tenancy.context import TenantContext, set_tenant_context

logger = get_logger(__name__)

router = APIRouter(prefix="/public", tags=["public-channels"])

# How long a Slack event id is remembered, so a retry is not answered twice.
EVENT_DAYS = 7
SORRY = "Sorry — we could not complete your request. Please try again later."

BindingIdQuery = Annotated[uuid.UUID | None, Query()]
TenantSlugQuery = Annotated[str, Query(min_length=1)]


def guest_user_id_for_channel(*, provider: str, external_user: str) -> str:
    digest = hashlib.sha256(f"{provider}|{external_user}".encode()).hexdigest()[:32]
    return f"guest:{provider}_{digest}"


def session_id_for_channel(*, provider: str, external_user: str, thread: str) -> str:
    digest = hashlib.sha256(
        f"{provider}|{external_user}|{thread}".encode()
    ).hexdigest()[:40]
    return f"{provider[:3]}_{digest}"


def _match_binding(bindings: list[Any], payload: dict[str, Any]) -> Any | None:
    if not bindings:
        return None
    if len(bindings) == 1:
        return bindings[0]
    for binding in bindings:
        cfg = dict(binding.external_config or {})
        for key in (
            "team_id",
            "channel_id",
            "bot_username",
            "phone_number_id",
            "app_id",
            "webhook_token",
        ):
            expected = str(cfg.get(key) or "").strip()
            if not expected:
                continue
            actual = payload.get(key)
            if actual is None and isinstance(payload.get("event"), dict):
                actual = payload["event"].get(key)
            if actual is None and isinstance(payload.get("entry"), list) and payload["entry"]:
                changes = payload["entry"][0].get("changes") or []
                if changes and isinstance(changes[0].get("value"), dict):
                    actual = changes[0]["value"].get("metadata", {}).get(key)
            if str(actual or "").strip() == expected:
                return binding
    return bindings[0]


async def _load_binding(
    *,
    provider: str,
    tenant_slug: str,
    binding_id: uuid.UUID | None,
    payload: dict[str, Any],
) -> tuple[Any, Any, TenantContext]:
    async with SessionFactory() as session:
        tenant = await TenantAdminRepository(session).get_by_slug(tenant_slug)
        if tenant is None or not tenant.is_active:
            raise HTTPException(status_code=404, detail="Tenant not found")
        await apply_tenant_guc(session, tenant.id)
        context = TenantContext(
            tenant_id=tenant.id,
            user_id=f"guest:{provider}",
            role=Role.end_user,
            auth_org_id=tenant.auth_org_id,
            principal_type="guest",
        )
        set_tenant_context(context)
        repo = ChannelBindingRepository(session, context)
        if binding_id is not None:
            binding = await repo.get(binding_id)
            if (
                binding is None
                or binding.provider != provider
                or not binding.active
            ):
                raise HTTPException(status_code=404, detail="Channel binding not found")
        else:
            bindings = list(await repo.list_by_provider(provider, active_only=True))
            binding = _match_binding(bindings, payload)
            if binding is None:
                raise HTTPException(status_code=404, detail="No active channel binding")
        # Detach for use outside this session
        await session.refresh(binding)
        await session.commit()
        return tenant, binding, context


async def _run_binding(
    *,
    tenant_slug: str,
    binding: Any,
    message: str,
    guest_user_id: str,
    session_id: str,
    client_host: str,
    member: slack_people.Member | None = None,
) -> tuple[str, bool]:
    settings = get_settings()
    acquired = False
    as_member = (
        (lambda tenant: slack_people.member_context(tenant, member)) if member else None
    )
    async with _public_run_context(
        tenant_slug, guest_user_id=guest_user_id, as_member=as_member
    ) as (
        session,
        tenant,
        context,
    ):
        try:
            await _rate_limit_public_chat(
                tenant_id=tenant.id,
                guest_user_id=context.user_id,
                client_host=client_host,
            )
            acquired = True

            from app.agent_runtime.agent_os import _start_runtime_trace

            if binding.target_type == "team":
                repo = TeamRepository(session, context)
                config = await repo.get_config(binding.target_config_id)
                if config is None or config.published_version_id is None:
                    raise HTTPException(status_code=404, detail="Published team not found")
                runtime = await TeamFactoryService(
                    AgentFactoryService(session, context)
                ).create(
                    TeamRuntimeRequest(
                        version_id=config.published_version_id,
                        session_id=session_id,
                        preview=False,
                    )
                )
                metadata = dict(getattr(runtime, "_saas_metadata", {}) or {})
                target_id = uuid.UUID(str(metadata.get("team_id") or config.id))
                version_id = config.published_version_id
                trace_name = f"Public {binding.provider} team"
            else:
                repo = WorkflowRepository(session, context)
                config = await repo.get_config(binding.target_config_id)
                if config is None or config.published_version_id is None:
                    raise HTTPException(
                        status_code=404, detail="Published workflow not found"
                    )
                runtime = await WorkflowFactoryService(
                    AgentFactoryService(session, context)
                ).create(
                    WorkflowRuntimeRequest(
                        version_id=config.published_version_id,
                        session_id=session_id,
                        preview=False,
                    )
                )
                metadata = dict(getattr(runtime, "_saas_metadata", {}) or {})
                target_id = uuid.UUID(str(metadata.get("workflow_id") or config.id))
                version_id = config.published_version_id
                trace_name = f"Public {binding.provider} workflow"

            metadata[f"public_{binding.provider}"] = True
            await session.commit()

            durable_user_id = runtime_user_id(context)
            durable_session_id = runtime_session_id(context, session_id)
            trace_id = await _start_runtime_trace(
                context=context,
                external_session_id=session_id,
                target_id=target_id,
                version_id=version_id,
                name=trace_name,
                message=message,
                metadata=metadata,
                channel=binding.provider,
            )
            try:
                return await _collect_run_text(
                    runtime,
                    message,
                    user_id=durable_user_id,
                    session_id=durable_session_id,
                    context=context,
                    trace_id=trace_id,
                    external_session_id=session_id,
                    wall_seconds=settings.public_email_run_wall_seconds,
                )
            except Exception as exc:
                logger.exception("public_channel_run_failed", error=str(exc))
                return SORRY, False
        finally:
            if acquired:
                await limiter.async_release(f"public-chat:concurrency:{tenant.id}")


async def _decrypt_credential(
    session: Any, context: TenantContext, credential_id: uuid.UUID
) -> str:
    credential = await CredentialRepository(session, context).get(credential_id)
    if credential is None:
        raise HTTPException(status_code=503, detail="Channel credential missing")
    return AgentFactoryService._decrypt(  # noqa: SLF001
        credential.encrypted_value, credential.key_version
    )


def _verify_slack_signature(*, body: bytes, headers: dict[str, str], secret: str) -> None:
    timestamp = headers.get("x-slack-request-timestamp", "")
    signature = headers.get("x-slack-signature", "")
    if not timestamp or not signature or not secret:
        raise HTTPException(status_code=401, detail="Missing Slack signature headers")
    try:
        ts = int(timestamp)
    except ValueError as exc:
        raise HTTPException(status_code=401, detail="Invalid Slack timestamp") from exc
    if abs(time.time() - ts) > 60 * 5:
        raise HTTPException(status_code=401, detail="Stale Slack request")
    base = f"v0:{timestamp}:{body.decode('utf-8')}"
    digest = hmac.new(secret.encode(), base.encode(), hashlib.sha256).hexdigest()
    expected = f"v0={digest}"
    if not hmac.compare_digest(expected, signature):
        raise HTTPException(status_code=401, detail="Invalid Slack signature")


@router.post("/webhooks/slack")
async def slack_webhook(
    request: Request,
    tenant: TenantSlugQuery,
    background: BackgroundTasks,
    binding_id: BindingIdQuery = None,
) -> Response:
    body = await _body(request)
    payload = _json(body)

    if payload.get("type") == "url_verification":
        return JSONResponse({"challenge": payload.get("challenge")})

    tenant_row, binding, context = await _load_binding(
        provider="slack",
        tenant_slug=tenant,
        binding_id=binding_id,
        payload=payload,
    )
    del tenant_row
    secret = await _credential(context, binding)

    headers = {k.lower(): v for k, v in request.headers.items()}
    # Credential may be bot token or "signing_secret|bot_token"
    signing_secret = secret.split("|", 1)[0].strip()
    _verify_slack_signature(body=body, headers=headers, secret=signing_secret)

    raw_event = payload.get("event")
    event: dict[str, Any] = raw_event if isinstance(raw_event, dict) else {}
    # Edits, deletions, joins and the bot's own messages come as subtypes: never answer them.
    if event.get("bot_id") or event.get("subtype"):
        return JSONResponse({"ok": True, "ignored": "bot"})
    if event.get("type") not in {"message", "app_mention"}:
        return JSONResponse({"ok": True, "ignored": "event"})
    text = str(event.get("text") or "").strip()
    if not text:
        return JSONResponse({"ok": True, "ignored": "empty"})
    user = str(event.get("user") or "").strip()
    if not user:
        return JSONResponse({"ok": True, "ignored": "no_user"})

    # Slack sends an event again when the answer takes over 3 seconds: take it once,
    # answer in the background, and tell Slack at once that it arrived.
    event_id = str(payload.get("event_id") or "").strip()
    if event_id and not await _first_time(
        context.tenant_id, f"slack:{payload.get('api_app_id') or ''}:{event_id}"[:255]
    ):
        return JSONResponse({"ok": True, "duplicate": True})

    background.add_task(
        _answer_slack,
        tenant_slug=tenant,
        binding=binding,
        secret=secret,
        text=text,
        user=user,
        channel=str(event.get("channel") or user),
        direct=event.get("channel_type") == "im",
        workspace=str(payload.get("team_id") or event.get("team") or ""),
        client_host=request.client.host if request.client else "anon",
    )
    return JSONResponse({"ok": True, "queued": True})


async def _first_time(tenant_id: uuid.UUID, event_key: str) -> bool:
    """Remember a channel event (Slack event, Telegram update, WhatsApp message id).

    False if it was already taken: providers send an event again when the answer is slow.
    """
    now = datetime.now(UTC)
    async with SessionFactory() as session:
        await session.execute(
            delete(ChannelEvent).where(ChannelEvent.received_at < now - timedelta(days=EVENT_DAYS))
        )
        try:
            async with session.begin_nested():
                session.add(ChannelEvent(event_key=event_key, tenant_id=tenant_id, received_at=now))
        except IntegrityError:
            await session.commit()
            return False
        await session.commit()
    return True


async def _answer_slack(
    *,
    tenant_slug: str,
    binding: Any,
    secret: str,
    text: str,
    user: str,
    channel: str,
    direct: bool,
    workspace: str,
    client_host: str,
) -> None:
    """Run the team or flow for one Slack message and post the answer. Never raises."""
    bot_token = secret.split("|", 1)[1].strip() if "|" in secret else secret
    try:
        async with SessionFactory() as session:
            tenant = await TenantAdminRepository(session).get_by_slug(tenant_slug)
            if tenant is None or not tenant.is_active:
                return
            await apply_tenant_guc(session, tenant.id)
            session.info["tenant_id"] = tenant.id
            decision = await slack_people.decide(
                session,
                tenant=tenant,
                binding=binding,
                slack_user=user,
                workspace=workspace,
                direct=direct,
                bot_token=bot_token,
            )
        if decision.refuse:
            reply = slack_people.MEMBERS_ONLY
        else:
            member = decision.member
            # A member's own conversation never mixes with what they wrote as a guest.
            who = f"member:{member.user_id}" if member else user
            reply, paused = await _run_binding(
                tenant_slug=tenant_slug,
                binding=binding,
                message=text,
                guest_user_id=guest_user_id_for_channel(provider="slack", external_user=user),
                session_id=session_id_for_channel(
                    provider="slack", external_user=who, thread=channel
                ),
                client_host=client_host,
                member=member,
            )
            if paused:
                reply = "Your request is waiting for staff approval."
    except Exception as exc:  # noqa: BLE001 - background work must log, not raise
        logger.exception("slack_answer_failed", error=str(exc))
        reply = SORRY
    if not bot_token.startswith("xoxb-") or not channel:
        return
    try:
        async with httpx.AsyncClient(timeout=15.0, transport=slack_people._transport) as client:  # noqa: SLF001
            await client.post(
                f"{slack_people.SLACK_API}/chat.postMessage",
                headers={"Authorization": f"Bearer {bot_token}"},
                json={"channel": channel, "text": reply},
            )
    except Exception:  # noqa: BLE001
        logger.warning("slack_reply_failed")


@router.post("/webhooks/telegram")
async def telegram_webhook(
    request: Request,
    tenant: TenantSlugQuery,
    background: BackgroundTasks,
    binding_id: BindingIdQuery = None,
) -> JSONResponse:
    body = await _body(request)
    payload = _json(body)
    tenant_row, binding, context = await _load_binding(
        provider="telegram",
        tenant_slug=tenant,
        binding_id=binding_id,
        payload=payload,
    )
    del tenant_row
    token = await _credential(context, binding)
    bot_token, _ = channel_security.split_credential(token)
    headers = {k.lower(): v for k, v in request.headers.items()}
    if not channel_security.telegram_ok(headers, bot_token, binding.id):
        logger.info("telegram_webhook_refused", binding=str(binding.id))
        raise HTTPException(status_code=401, detail="Invalid Telegram secret")

    raw = payload.get("message")
    message: dict[str, Any] = raw if isinstance(raw, dict) else {}
    text = str(message.get("text") or "").strip()
    if not text:
        return JSONResponse({"ok": True, "ignored": "empty"})
    raw_sender = message.get("from")
    sender: dict[str, Any] = raw_sender if isinstance(raw_sender, dict) else {}
    if sender.get("is_bot"):
        return JSONResponse({"ok": True, "ignored": "bot"})
    raw_chat = message.get("chat")
    chat: dict[str, Any] = raw_chat if isinstance(raw_chat, dict) else {}
    chat_id = str(chat.get("id") or "")
    user = str(sender.get("id") or chat_id)
    if not chat_id or not user:
        return JSONResponse({"ok": True, "ignored": "no_chat"})
    update_id = str(payload.get("update_id") or "").strip()
    if update_id and not await _first_time(
        context.tenant_id, f"telegram:{binding.id}:{update_id}"
    ):
        return JSONResponse({"ok": True, "duplicate": True})
    background.add_task(
        _answer_telegram,
        tenant_slug=tenant,
        binding=binding,
        bot_token=bot_token,
        text=text,
        user=user,
        chat_id=chat_id,
        client_host=request.client.host if request.client else "anon",
    )
    return JSONResponse({"ok": True, "queued": True})


async def _answer_telegram(
    *,
    tenant_slug: str,
    binding: Any,
    bot_token: str,
    text: str,
    user: str,
    chat_id: str,
    client_host: str,
) -> None:
    reply = await _answer(
        tenant_slug=tenant_slug,
        binding=binding,
        text=text,
        guest=guest_user_id_for_channel(provider="telegram", external_user=user),
        session_id=session_id_for_channel(provider="telegram", external_user=user, thread=chat_id),
        client_host=client_host,
    )
    try:
        async with channel_security.client() as http:
            await http.post(
                f"{channel_security.TELEGRAM_API}/bot{bot_token}/sendMessage",
                json={"chat_id": chat_id, "text": reply},
            )
    except Exception:  # noqa: BLE001
        logger.warning("telegram_reply_failed")


@router.get("/webhooks/whatsapp")
async def whatsapp_verify(
    tenant: TenantSlugQuery,
    hub_mode: Annotated[str | None, Query(alias="hub.mode")] = None,
    hub_verify_token: Annotated[str | None, Query(alias="hub.verify_token")] = None,
    hub_challenge: Annotated[str | None, Query(alias="hub.challenge")] = None,
    binding_id: BindingIdQuery = None,
) -> Response:
    if hub_mode != "subscribe" or not hub_verify_token or hub_challenge is None:
        raise HTTPException(status_code=400, detail="Invalid WhatsApp verification")
    _, binding, _context = await _load_binding(
        provider="whatsapp",
        tenant_slug=tenant,
        binding_id=binding_id,
        payload={},
    )
    # The token the admin chose for this binding (never the access token or app secret).
    expected = str((binding.external_config or {}).get("verify_token") or "")
    if not expected or not hmac.compare_digest(str(hub_verify_token), expected):
        raise HTTPException(status_code=403, detail="Verify token mismatch")
    return PlainTextResponse(str(hub_challenge)[:200])


@router.post("/webhooks/whatsapp")
async def whatsapp_webhook(
    request: Request,
    tenant: TenantSlugQuery,
    background: BackgroundTasks,
    binding_id: BindingIdQuery = None,
) -> JSONResponse:
    body = await _body(request)
    payload = _json(body)
    tenant_row, binding, context = await _load_binding(
        provider="whatsapp",
        tenant_slug=tenant,
        binding_id=binding_id,
        payload=payload,
    )
    del tenant_row
    access_token, app_secret = channel_security.split_credential(
        await _credential(context, binding)
    )
    headers = {k.lower(): v for k, v in request.headers.items()}
    if not channel_security.whatsapp_ok(headers, body, app_secret):
        logger.info(
            "whatsapp_webhook_refused", binding=str(binding.id), has_app_secret=bool(app_secret)
        )
        raise HTTPException(status_code=401, detail="Invalid WhatsApp signature")

    expected_phone = str((binding.external_config or {}).get("phone_number_id") or "").strip()
    host = request.client.host if request.client else "anon"
    queued = 0
    for value in _whatsapp_values(payload):
        phone_id = str((value.get("metadata") or {}).get("phone_number_id") or "").strip()
        # A number this binding wasn't set up for: not ours to answer.
        if expected_phone and phone_id != expected_phone:
            continue
        phone_id = phone_id or expected_phone
        for msg in value.get("messages") or []:
            if not isinstance(msg, dict) or msg.get("type", "text") != "text":
                continue
            sender = str(msg.get("from") or "").strip()
            text = str((msg.get("text") or {}).get("body") or "").strip()
            message_id = str(msg.get("id") or "").strip()
            if not sender or not text or not phone_id:
                continue
            if message_id and not await _first_time(
                context.tenant_id, f"whatsapp:{phone_id}:{message_id}"
            ):
                continue
            background.add_task(
                _answer_whatsapp,
                tenant_slug=tenant,
                binding=binding,
                access_token=access_token,
                phone_id=phone_id,
                sender=sender,
                text=text,
                client_host=host,
            )
            queued += 1
    if not queued:
        return JSONResponse({"ok": True, "ignored": "no_message"})
    return JSONResponse({"ok": True, "queued": queued})


def _whatsapp_values(payload: dict[str, Any]) -> list[dict[str, Any]]:
    values = []
    for entry in payload.get("entry") or []:
        if not isinstance(entry, dict):
            continue
        for change in entry.get("changes") or []:
            if isinstance(change, dict) and isinstance(change.get("value"), dict):
                values.append(change["value"])
    return values


async def _answer_whatsapp(
    *,
    tenant_slug: str,
    binding: Any,
    access_token: str,
    phone_id: str,
    sender: str,
    text: str,
    client_host: str,
) -> None:
    reply = await _answer(
        tenant_slug=tenant_slug,
        binding=binding,
        text=text,
        guest=guest_user_id_for_channel(provider="whatsapp", external_user=sender),
        session_id=session_id_for_channel(
            provider="whatsapp", external_user=sender, thread=phone_id
        ),
        client_host=client_host,
    )
    try:
        async with channel_security.client() as http:
            await http.post(
                f"{channel_security.GRAPH_API}/{phone_id}/messages",
                headers={"Authorization": f"Bearer {access_token}"},
                json={
                    "messaging_product": "whatsapp",
                    "to": sender,
                    "type": "text",
                    "text": {"body": reply},
                },
            )
    except Exception:  # noqa: BLE001
        logger.warning("whatsapp_reply_failed")


async def _answer(
    *,
    tenant_slug: str,
    binding: Any,
    text: str,
    guest: str,
    session_id: str,
    client_host: str,
) -> str:
    """Run the bound team or flow as a guest. Never raises: the reply says what happened."""
    try:
        reply, paused = await _run_binding(
            tenant_slug=tenant_slug,
            binding=binding,
            message=text,
            guest_user_id=guest,
            session_id=session_id,
            client_host=client_host,
        )
    except Exception as exc:  # noqa: BLE001 - background work must log, not raise
        logger.exception("channel_answer_failed", error=str(exc))
        return SORRY
    return "Your request is waiting for staff approval." if paused else reply


async def _body(request: Request) -> bytes:
    body = await request.body()
    if len(body) > channel_security.MAX_BODY:
        raise HTTPException(status_code=413, detail="Too large")
    return body


def _json(body: bytes) -> dict[str, Any]:
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=400, detail="Invalid JSON body") from exc
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON body")
    return payload


async def _credential(context: TenantContext, binding: Any) -> str:
    async with SessionFactory() as session:
        await apply_tenant_guc(session, context.tenant_id)
        session.info["tenant_id"] = context.tenant_id
        return await _decrypt_credential(session, context, binding.credential_id)
