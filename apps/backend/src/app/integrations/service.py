"""Integrations: connected apps people link to their own account in a workspace.

How a person connects (authorization code flow, PKCE where the provider allows it):

1. ``POST /api/me/integrations/{key}/connect`` records a flow and answers a
   one-time *start* link on the API.
   The same answer sets a browser cookie, so the flow belongs to the
   browser of the person who asked for it.
2. That browser opens the link (``GET /api/integrations/start``), which only
   works when the cookie comes with it: a start link sent to someone else is
   refused, so nobody can get another person to link their mailbox to the
   sender's account. It picks the OAuth ``state`` and redirects to the
   provider. Only hashes of the start link, state and cookie are stored.
3. The provider sends the browser to ``GET /api/integrations/callback``. The
   flow is found by its state, used once, and only counts when the same
   browser's cookie comes back, so nobody can slip their own account into
   someone else's session (OAuth login CSRF).
4. Atlas swaps the code for tokens, asks the provider whose account it is,
   and keeps the tokens encrypted. Nobody, admins included, can read them
   back; agents' tools use them on the person's behalf.

Tokens are refreshed when they are about to expire. A refresh the provider
refuses marks the connection *needs reconnect*. Disconnecting deletes the
tokens and asks the provider to revoke them (Google and LinkedIn).
"""

from __future__ import annotations

import hashlib
import re
import secrets
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.sso import pkce_pair
from app.core.after_commit import run_after_commit
from app.core.logging import get_logger
from app.core.settings import Settings, get_settings
from app.credentials.provider import EncryptedEnvelope, LocalFernetCipher
from app.db import session as db_session
from app.db.models import (
    AuditEvent,
    IntegrationConnection,
    IntegrationInstance,
    IntegrationOAuthFlow,
    IntegrationSettings,
    Membership,
    Tenant,
    ToolDefinition,
)
from app.integrations.catalog import CATALOG, IntegrationSpec, endpoint, get_spec, shared_client
from app.tenancy.ids import new_id

logger = get_logger(__name__)

FLOW_TTL = timedelta(minutes=10)
REFRESH_MARGIN = timedelta(seconds=90)
MAX_INSTANCES = 10
MAX_ORIGINS = 20
TOOL_CATEGORY = "Integrations"
LOCAL_HOSTS = {"localhost", "127.0.0.1", "[::1]"}

# Tests swap in an httpx.MockTransport; nothing here ever calls a real provider in tests.
_transport: httpx.AsyncBaseTransport | None = None


class IntegrationError(ValueError):
    """A request Atlas refuses; the message is safe to show."""


class NotConnected(Exception):
    """The running person has no usable connection; the message tells them what to do."""


@dataclass(frozen=True, slots=True)
class TokenSet:
    access_token: str
    refresh_token: str | None
    expires_in: int | None
    scopes: list[str]


@dataclass(frozen=True, slots=True)
class Identity:
    account_id: str
    label: str


@dataclass(frozen=True, slots=True)
class Access:
    token: str
    account_id: str
    account_label: str
    connection_id: uuid.UUID


def now() -> datetime:
    return datetime.now(UTC)


def aware(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def expired(flow: IntegrationOAuthFlow) -> bool:
    expires = aware(flow.expires_at)
    return expires is None or expires < now()


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def http_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=15, follow_redirects=False, transport=_transport)


def _cipher(settings: Settings) -> LocalFernetCipher:
    return LocalFernetCipher(
        settings.encryption_key.get_secret_value(),
        settings.encryption_key_version,
        previous_keys=settings.encryption_previous_keys,
    )


def seal(value: str, settings: Settings | None = None) -> EncryptedEnvelope:
    return _cipher(settings or get_settings()).encrypt(value)


def unseal(ciphertext: str, key_version: str, settings: Settings | None = None) -> str:
    return _cipher(settings or get_settings()).decrypt(EncryptedEnvelope(ciphertext, key_version))


def callback_url(settings: Settings) -> str:
    return f"{settings.api_public_url.rstrip('/')}/api/integrations/callback"


# ---- validation ---------------------------------------------------------------------------


def clean_origin(value: str) -> str:
    raw = (value or "").strip().rstrip("/")
    try:
        parts = urlsplit(raw)
        port = parts.port
    except ValueError as exc:
        raise IntegrationError(f"{raw or 'An empty value'} is not an origin") from exc
    host = (parts.hostname or "").lower()
    if (
        parts.scheme not in {"http", "https"}
        or not host
        or parts.username
        or parts.password
        or parts.path
        or parts.query
        or parts.fragment
    ):
        raise IntegrationError(
            f"{raw or 'An empty value'} is not an origin: give scheme and host only, "
            "like https://app.example.com"
        )
    if parts.scheme != "https" and host not in LOCAL_HOSTS:
        raise IntegrationError(f"{raw} must use https (only localhost may use http)")
    return f"{parts.scheme}://{host}" + (f":{port}" if port else "")


def clean_origins(values: Sequence[str]) -> list[str]:
    cleaned: list[str] = []
    for value in values:
        if not str(value).strip():
            continue
        origin = clean_origin(str(value))
        if origin not in cleaned:
            cleaned.append(origin)
    if len(cleaned) > MAX_ORIGINS:
        raise IntegrationError(f"At most {MAX_ORIGINS} redirect origins")
    return cleaned


def clean_scopes(spec: IntegrationSpec, scopes: Sequence[str] | None) -> list[str]:
    """The scopes to request: the chosen ones (or the defaults) plus the required ones."""
    chosen = [str(scope).strip() for scope in (scopes or []) if str(scope).strip()]
    unknown = [scope for scope in chosen if scope not in spec.allowed_scopes]
    if unknown:
        raise IntegrationError(f"{spec.name} doesn't offer: {', '.join(unknown[:5])}")
    picked = chosen or list(spec.default_scopes)
    out: list[str] = []
    for scope in (*spec.required_scopes, *picked):
        if scope not in out:
            out.append(scope)
    return out


def granted_scopes(raw: Any, requested: list[str]) -> list[str]:
    if isinstance(raw, str) and raw.strip():
        return [part for part in re.split(r"[\s,]+", raw.strip()) if part]
    return list(requested)


def _origin_of(url: str) -> str | None:
    try:
        return clean_origin(f"{urlsplit(url).scheme}://{urlsplit(url).netloc}")
    except (IntegrationError, ValueError):
        return None


def safe_return_to(value: str | None, allowed: Sequence[str], settings: Settings) -> str:
    """A path in the Atlas app, or a URL on an allowed origin; anything else is ignored."""
    if not value:
        return ""
    value = value.strip()
    if any(ord(char) < 32 for char in value) or "\\" in value or len(value) > 2000:
        return ""
    if value.startswith("/") and not value.startswith("//"):
        return value
    origin = _origin_of(value)
    if origin is None:
        return ""
    app_origin = _origin_of(settings.app_public_url)
    if origin != app_origin and origin not in allowed:
        return ""
    parts = urlsplit(value)
    return urlunsplit((parts.scheme, parts.netloc, parts.path, parts.query, ""))


def with_result(url: str, **params: str) -> str:
    parts = urlsplit(url)
    query = [(k, v) for k, v in parse_qsl(parts.query) if k not in params] + list(params.items())
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), ""))


# ---- workspace settings, instances and connections -----------------------------------------


class IntegrationRepository:
    def __init__(self, session: AsyncSession, tenant_id: uuid.UUID) -> None:
        self.session = session
        self.tenant_id = tenant_id

    def _audit(self, actor: str, action: str, resource_id: str, details: dict[str, Any]) -> None:
        self.session.add(
            AuditEvent(
                id=new_id(),
                tenant_id=self.tenant_id,
                actor_id=actor,
                action=action,
                resource_type="integration",
                resource_id=resource_id,
                details=details,
            )
        )

    async def settings_row(self) -> IntegrationSettings | None:
        return await self.session.scalar(
            select(IntegrationSettings).where(IntegrationSettings.tenant_id == self.tenant_id)
        )

    async def _settings_for_update(self, actor: str) -> IntegrationSettings:
        row = await self.settings_row()
        if row is None:
            row = IntegrationSettings(
                id=new_id(),
                tenant_id=self.tenant_id,
                enabled_keys=[],
                redirect_origins=[],
                updated_by=actor,
            )
            self.session.add(row)
        return row

    async def enabled_keys(self) -> list[str]:
        row = await self.settings_row()
        return [key for key in (row.enabled_keys if row else []) if get_spec(key)]

    async def redirect_origins(self) -> list[str]:
        row = await self.settings_row()
        return list(row.redirect_origins) if row else []

    async def set_enabled(self, spec: IntegrationSpec, enabled: bool, actor: str) -> None:
        row = await self._settings_for_update(actor)
        keys = [key for key in row.enabled_keys if key != spec.key]
        if enabled:
            keys.append(spec.key)
        row.enabled_keys = sorted(keys)
        row.updated_by = actor
        await self._sync_tool(spec, enabled)
        self._audit(
            actor,
            "integration.enable" if enabled else "integration.disable",
            spec.key,
            {"integration": spec.key},
        )
        await self.session.flush()

    async def set_origins(self, origins: Sequence[str], actor: str) -> list[str]:
        cleaned = clean_origins(origins)
        row = await self._settings_for_update(actor)
        row.redirect_origins = cleaned
        row.updated_by = actor
        self._audit(actor, "integration.redirect_origins", "settings", {"origins": cleaned})
        await self.session.flush()
        return cleaned

    async def _sync_tool(self, spec: IntegrationSpec, enabled: bool) -> None:
        """Turning an integration on gives agents its tools; off takes them away."""
        slug = f"integration-{spec.key}"
        tool = await self.session.scalar(
            select(ToolDefinition).where(
                ToolDefinition.tenant_id == self.tenant_id, ToolDefinition.slug == slug
            )
        )
        if tool is not None and tool.kind != "integration":
            raise IntegrationError(
                f"A tool with the slug {slug} already exists; rename it to turn {spec.name} on"
            )
        if tool is None:
            if not enabled:
                return
            tool = ToolDefinition(
                id=new_id(),
                tenant_id=self.tenant_id,
                name=spec.name,
                slug=slug,
                description=f"{spec.description} Uses the running person's own {spec.name} "
                "connection (Settings → Integrations).",
                category=TOOL_CATEGORY,
                kind="integration",
                request_schema={},
                headers={},
                config={"integration": spec.key},
                approval_required=False,
                active=True,
                connection_status="connected",
            )
            self.session.add(tool)
            return
        tool.active = enabled

    # -- instances --

    async def instances(self, key: str | None = None) -> list[IntegrationInstance]:
        statement = select(IntegrationInstance).where(
            IntegrationInstance.tenant_id == self.tenant_id
        )
        if key:
            statement = statement.where(IntegrationInstance.integration_key == key)
        return list(
            (await self.session.scalars(statement.order_by(IntegrationInstance.name))).all()
        )

    async def instance(self, instance_id: str | uuid.UUID) -> IntegrationInstance | None:
        try:
            parsed = instance_id if isinstance(instance_id, uuid.UUID) else uuid.UUID(instance_id)
        except ValueError:
            return None
        return await self.session.scalar(
            select(IntegrationInstance).where(
                IntegrationInstance.tenant_id == self.tenant_id,
                IntegrationInstance.id == parsed,
            )
        )

    async def save_instance(
        self,
        spec: IntegrationSpec,
        *,
        actor: str,
        name: str,
        scopes: Sequence[str],
        client_id: str,
        client_secret: str | None,
        row: IntegrationInstance | None = None,
    ) -> IntegrationInstance:
        name = " ".join(name.split())
        if not name:
            raise IntegrationError("Give the connection a name")
        cleaned = clean_scopes(spec, scopes)
        client_id = client_id.strip()
        if row is None and len(await self.instances(spec.key)) >= MAX_INSTANCES:
            raise IntegrationError(f"At most {MAX_INSTANCES} scoped connections per integration")
        clash = await self.session.scalar(
            select(IntegrationInstance.id).where(
                IntegrationInstance.tenant_id == self.tenant_id,
                IntegrationInstance.integration_key == spec.key,
                IntegrationInstance.name == name,
            )
        )
        if clash is not None and (row is None or clash != row.id):
            raise IntegrationError(f"{spec.name} already has a connection named {name}")
        if row is None:
            row = IntegrationInstance(
                id=new_id(),
                tenant_id=self.tenant_id,
                integration_key=spec.key,
                created_by=actor,
            )
            self.session.add(row)
        row.name = name
        row.scopes = cleaned
        if client_id != row.client_id:
            # A different app: its old secret means nothing for it.
            row.client_secret_encrypted = None
        row.client_id = client_id
        if not client_id:
            row.client_secret_encrypted = None
        elif client_secret:
            envelope = seal(client_secret.strip())
            row.client_secret_encrypted = envelope.ciphertext
            row.key_version = envelope.key_version
        if client_id and not row.client_secret_encrypted:
            raise IntegrationError("A client id needs its client secret")
        self._audit(
            actor,
            "integration.instance.save",
            str(row.id),
            {"integration": spec.key, "name": name, "scopes": cleaned, "own_app": bool(client_id)},
        )
        await self.session.flush()
        return row

    async def delete_instance(self, row: IntegrationInstance, actor: str) -> int:
        connections = await self.connections(key=row.integration_key, instance_id=str(row.id))
        for connection in connections:
            await self.disconnect(connection, actor=actor, reason="instance deleted")
        self._audit(
            actor,
            "integration.instance.delete",
            str(row.id),
            {"integration": row.integration_key, "name": row.name},
        )
        await self.session.delete(row)
        await self.session.flush()
        return len(connections)

    # -- connections --

    async def connections(
        self,
        *,
        user_id: str | None = None,
        key: str | None = None,
        instance_id: str | None = None,
    ) -> list[IntegrationConnection]:
        statement = select(IntegrationConnection).where(
            IntegrationConnection.tenant_id == self.tenant_id
        )
        if user_id is not None:
            statement = statement.where(IntegrationConnection.user_id == user_id)
        if key is not None:
            statement = statement.where(IntegrationConnection.integration_key == key)
        if instance_id is not None:
            statement = statement.where(IntegrationConnection.instance_id == instance_id)
        statement = statement.order_by(IntegrationConnection.created_at.desc())
        return list((await self.session.scalars(statement)).all())

    async def connection(self, connection_id: uuid.UUID) -> IntegrationConnection | None:
        return await self.session.scalar(
            select(IntegrationConnection).where(
                IntegrationConnection.tenant_id == self.tenant_id,
                IntegrationConnection.id == connection_id,
            )
        )

    async def counts(self) -> dict[str, int]:
        rows = await self.session.execute(
            select(IntegrationConnection.integration_key, func.count())
            .where(IntegrationConnection.tenant_id == self.tenant_id)
            .group_by(IntegrationConnection.integration_key)
        )
        return {key: int(count) for key, count in rows.all()}

    async def client_for(
        self, spec: IntegrationSpec, instance: IntegrationInstance | None
    ) -> tuple[str, str]:
        if instance is not None and instance.client_id and instance.client_secret_encrypted:
            secret = unseal(instance.client_secret_encrypted, instance.key_version)
            return instance.client_id, secret
        shared = shared_client(spec, get_settings())
        if shared is None:
            raise IntegrationError(
                f"{spec.name} isn't set up on this Atlas: ask the platform team for its "
                "OAuth app, or give a scoped connection your own client id and secret"
            )
        return shared

    async def disconnect(
        self, connection: IntegrationConnection, *, actor: str, reason: str
    ) -> None:
        """Forget the tokens now; ask the provider to revoke them once this commits."""
        spec = get_spec(connection.integration_key)
        token = None
        client: tuple[str, str] | None = None
        if spec is not None and spec.revoke_url:
            try:
                sealed = connection.refresh_token_encrypted or connection.access_token_encrypted
                token = unseal(sealed, connection.key_version)
                instance = (
                    await self.instance(connection.instance_id) if connection.instance_id else None
                )
                client = await self.client_for(spec, instance)
            except Exception:  # noqa: BLE001 - revocation is best effort
                token = None
        self._audit(
            actor,
            "integration.disconnect",
            str(connection.id),
            {
                "integration": connection.integration_key,
                "user_id": connection.user_id,
                "reason": reason,
            },
        )
        await self.session.delete(connection)
        await self.session.flush()
        if spec is not None and token and client:
            revoke_spec, revoke_token, revoke_client = spec, token, client

            async def job() -> None:
                await revoke(revoke_spec, revoke_client, revoke_token)

            run_after_commit(self.session, job, name="integration-revoke")


# ---- the connect flow -----------------------------------------------------------------------


async def begin_flow(
    session: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    user_id: str,
    spec: IntegrationSpec,
    instance_id: str | None,
    return_to: str | None,
) -> FlowStart:
    """Record a connect flow: the one-time start link, and the cookie that goes with it."""
    repo = IntegrationRepository(session, tenant_id)
    if spec.key not in await repo.enabled_keys():
        raise IntegrationError(f"{spec.name} is turned off in this workspace")
    instance = None
    if instance_id:
        instance = await repo.instance(instance_id)
        if instance is None or instance.integration_key != spec.key:
            raise LookupError("Connection not found")
    await repo.client_for(spec, instance)  # fail now, not at the provider
    settings = get_settings()
    target = safe_return_to(return_to, await repo.redirect_origins(), settings)
    if not target:
        tenant = await session.get(Tenant, tenant_id)
        target = f"/t/{tenant.slug if tenant else ''}/settings"
    # Expired flows, and this person's earlier tries at this app, go now.
    started = now()
    await session.execute(
        delete(IntegrationOAuthFlow).where(
            (IntegrationOAuthFlow.expires_at < started)
            | (
                (IntegrationOAuthFlow.tenant_id == tenant_id)
                & (IntegrationOAuthFlow.user_id == user_id)
                & (IntegrationOAuthFlow.integration_key == spec.key)
            )
        )
    )
    start, browser = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    session.add(
        IntegrationOAuthFlow(
            id=new_id(),
            tenant_id=tenant_id,
            user_id=user_id,
            integration_key=spec.key,
            instance_id=str(instance.id) if instance else "",
            start_hash=digest(start),
            browser_hash=digest(browser),
            return_to=target,
            created_at=started,
            expires_at=started + FLOW_TTL,
        )
    )
    await session.flush()
    return FlowStart(
        url=f"{settings.api_public_url.rstrip('/')}/api/integrations/start?flow={start}",
        browser=browser,
    )


@dataclass(frozen=True, slots=True)
class FlowStart:
    url: str
    # The browser cookie value: the flow only opens in the browser holding it.
    browser: str


async def start_flow(session: AsyncSession, start: str, browser: str | None) -> str:
    """Open a recorded flow once, in the browser that asked for it: the provider URL."""
    flow = await session.scalar(
        select(IntegrationOAuthFlow)
        .where(IntegrationOAuthFlow.start_hash == digest(start))
        .with_for_update()
    )
    if flow is None or flow.state_hash is not None or expired(flow):
        raise IntegrationError("expired")
    if not browser or not flow.browser_hash or not secrets.compare_digest(
        flow.browser_hash, digest(browser)
    ):
        raise IntegrationError("browser")
    spec = get_spec(flow.integration_key)
    if spec is None:
        raise IntegrationError("failed")
    await db_session.apply_tenant_guc(session, flow.tenant_id)
    repo = IntegrationRepository(session, flow.tenant_id)
    instance = await repo.instance(flow.instance_id) if flow.instance_id else None
    client_id, _ = await repo.client_for(spec, instance)
    scopes = clean_scopes(spec, instance.scopes if instance else None)
    state = secrets.token_urlsafe(32)
    flow.state_hash = digest(state)
    settings = get_settings()
    params = {
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": callback_url(settings),
        "scope": " ".join(scopes),
        "state": state,
        **spec.extra_authorize,
    }
    if spec.pkce:
        verifier, challenge = pkce_pair()
        envelope = seal(verifier, settings)
        flow.verifier_encrypted = envelope.ciphertext
        flow.key_version = envelope.key_version
        params |= {"code_challenge": challenge, "code_challenge_method": "S256"}
    await session.flush()
    return f"{endpoint(spec, spec.authorize_url, settings)}?{urlencode(params)}"


async def take_flow(
    session: AsyncSession, state: str, browser: str | None
) -> IntegrationOAuthFlow:
    """The flow a callback belongs to, used up. Raises IntegrationError(reason)."""
    flow = await session.scalar(
        select(IntegrationOAuthFlow)
        .where(IntegrationOAuthFlow.state_hash == digest(state))
        .with_for_update()
    )
    if flow is None:
        raise IntegrationError("expired")
    await session.delete(flow)
    await session.flush()
    if expired(flow):
        raise IntegrationError("expired")
    if not browser or not flow.browser_hash or not secrets.compare_digest(
        flow.browser_hash, digest(browser)
    ):
        raise IntegrationError("browser")
    return flow


def flow_return(flow: IntegrationOAuthFlow, settings: Settings) -> str:
    target = flow.return_to or "/"
    if target.startswith("/"):
        target = f"{settings.app_public_url.rstrip('/')}{target}"
    return target


async def finish_flow(
    session: AsyncSession, flow: IntegrationOAuthFlow, code: str
) -> IntegrationConnection:
    """Exchange the code and keep the connection. Raises IntegrationError(reason)."""
    spec = get_spec(flow.integration_key)
    if spec is None:
        raise IntegrationError("failed")
    await db_session.apply_tenant_guc(session, flow.tenant_id)
    member = await session.scalar(
        select(Membership).where(
            Membership.tenant_id == flow.tenant_id, Membership.user_id == flow.user_id
        )
    )
    if member is None or not member.is_active:
        raise IntegrationError("not_member")
    repo = IntegrationRepository(session, flow.tenant_id)
    if spec.key not in await repo.enabled_keys():
        raise IntegrationError("disabled")
    instance = await repo.instance(flow.instance_id) if flow.instance_id else None
    if flow.instance_id and instance is None:
        raise IntegrationError("disabled")
    client = await repo.client_for(spec, instance)
    settings = get_settings()
    verifier = (
        unseal(flow.verifier_encrypted, flow.key_version, settings)
        if flow.verifier_encrypted
        else None
    )
    requested = clean_scopes(spec, instance.scopes if instance else None)
    tokens = await exchange_code(
        spec, client, code=code, verifier=verifier, requested=requested, settings=settings
    )
    who = await identify(spec, tokens.access_token)
    row = await session.scalar(
        select(IntegrationConnection).where(
            IntegrationConnection.tenant_id == flow.tenant_id,
            IntegrationConnection.user_id == flow.user_id,
            IntegrationConnection.integration_key == spec.key,
            IntegrationConnection.instance_id == flow.instance_id,
        )
    )
    if row is None:
        row = IntegrationConnection(
            id=new_id(),
            tenant_id=flow.tenant_id,
            user_id=flow.user_id,
            integration_key=spec.key,
            instance_id=flow.instance_id,
        )
        session.add(row)
    _store_tokens(row, tokens, settings, keep_refresh=row.account_id == who.account_id)
    row.account_id = who.account_id[:255]
    row.account_label = who.label[:320]
    row.scopes = tokens.scopes
    repo._audit(
        flow.user_id,
        "integration.connect",
        str(row.id),
        {"integration": spec.key, "instance_id": flow.instance_id, "scopes": tokens.scopes},
    )
    await session.flush()
    return row


def _store_tokens(
    row: IntegrationConnection, tokens: TokenSet, settings: Settings, *, keep_refresh: bool
) -> None:
    cipher = _cipher(settings)
    access = cipher.encrypt(tokens.access_token)
    old_refresh = None
    if not tokens.refresh_token and keep_refresh and row.refresh_token_encrypted:
        # Google sends a refresh token only the first time; keep the one we have.
        old_refresh = cipher.decrypt(
            EncryptedEnvelope(row.refresh_token_encrypted, row.key_version)
        )
    refresh = tokens.refresh_token or old_refresh
    row.access_token_encrypted = access.ciphertext
    row.refresh_token_encrypted = cipher.encrypt(refresh).ciphertext if refresh else None
    row.key_version = access.key_version
    row.expires_at = now() + timedelta(seconds=tokens.expires_in) if tokens.expires_in else None
    row.status = "active"
    row.last_error = None


# ---- talking to providers -------------------------------------------------------------------


def _token_set(body: Any, requested: list[str]) -> TokenSet:
    if not isinstance(body, dict) or not isinstance(body.get("access_token"), str):
        raise IntegrationError("exchange")
    expires = body.get("expires_in")
    try:
        expires_in = int(expires) if expires is not None else None
    except (TypeError, ValueError):
        expires_in = None
    refresh = body.get("refresh_token")
    return TokenSet(
        access_token=body["access_token"],
        refresh_token=refresh if isinstance(refresh, str) and refresh else None,
        expires_in=expires_in,
        scopes=granted_scopes(body.get("scope"), requested),
    )


async def _post_token(spec: IntegrationSpec, data: dict[str, str], settings: Settings) -> Any:
    try:
        async with http_client() as http:
            response = await http.post(
                endpoint(spec, spec.token_url, settings),
                data=data,
                headers={"Accept": "application/json"},
            )
    except httpx.HTTPError as exc:
        raise IntegrationError("unreachable") from exc
    try:
        body = response.json()
    except ValueError:
        body = {}
    if response.status_code >= 400:
        error = body.get("error") if isinstance(body, dict) else None
        raise IntegrationError("invalid_grant" if error == "invalid_grant" else "exchange")
    return body


async def exchange_code(
    spec: IntegrationSpec,
    client: tuple[str, str],
    *,
    code: str,
    verifier: str | None,
    requested: list[str],
    settings: Settings,
) -> TokenSet:
    data = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": callback_url(settings),
        "client_id": client[0],
        "client_secret": client[1],
    }
    if verifier:
        data["code_verifier"] = verifier
    return _token_set(await _post_token(spec, data, settings), requested)


async def refresh_tokens(
    spec: IntegrationSpec,
    client: tuple[str, str],
    refresh_token: str,
    scopes: list[str],
    settings: Settings,
) -> TokenSet:
    data = {
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "client_id": client[0],
        "client_secret": client[1],
    }
    if spec.provider == "microsoft":
        data["scope"] = " ".join(scopes)
    return _token_set(await _post_token(spec, data, settings), scopes)


IDENTITY_URLS = {
    "google": "https://openidconnect.googleapis.com/v1/userinfo",
    "microsoft": "https://graph.microsoft.com/v1.0/me?$select=id,mail,userPrincipalName,displayName",
    "linkedin": "https://api.linkedin.com/v2/userinfo",
}


async def identify(spec: IntegrationSpec, access_token: str) -> Identity:
    try:
        async with http_client() as http:
            response = await http.get(
                IDENTITY_URLS[spec.provider],
                headers={"Authorization": f"Bearer {access_token}", "Accept": "application/json"},
            )
        body = response.json() if response.status_code < 400 else None
    except (httpx.HTTPError, ValueError) as exc:
        raise IntegrationError("identity") from exc
    if not isinstance(body, dict):
        raise IntegrationError("identity")
    if spec.provider == "microsoft":
        account = str(body.get("id") or "")
        label = str(
            body.get("mail") or body.get("userPrincipalName") or body.get("displayName") or ""
        )
    else:
        account = str(body.get("sub") or "")
        label = str(body.get("email") or body.get("name") or "")
    if not account:
        raise IntegrationError("identity")
    return Identity(account, label or account)


async def revoke(spec: IntegrationSpec, client: tuple[str, str], token: str) -> None:
    """Ask the provider to forget a token. Best effort: never raises."""
    if not spec.revoke_url:
        return
    data = {"token": token}
    if spec.provider == "linkedin":
        data |= {"client_id": client[0], "client_secret": client[1]}
    try:
        async with http_client() as http:
            response = await http.post(spec.revoke_url, data=data)
        if response.status_code >= 400:
            logger.info(
                "integration_revoke_refused", integration=spec.key, status=response.status_code
            )
    except httpx.HTTPError:
        logger.info("integration_revoke_unreachable", integration=spec.key)


# ---- tokens for tools -----------------------------------------------------------------------


def _pick(rows: list[IntegrationConnection]) -> IntegrationConnection | None:
    active = [row for row in rows if row.status == "active"]
    # The default connection first, then the most recently refreshed.
    active.sort(
        key=lambda row: (row.instance_id != "", -(aware(row.updated_at) or now()).timestamp())
    )
    return active[0] if active else None


async def access_for(
    tenant_id: uuid.UUID, user_id: str, key: str, *, force_refresh: bool = False
) -> Access:
    """A usable token for the running person, refreshed if needed. Raises NotConnected."""
    spec = get_spec(key)
    if spec is None:
        raise NotConnected("This integration no longer exists.")
    settings = get_settings()
    problem: str | None = None
    access: Access | None = None
    async with db_session.SessionFactory() as session, session.begin():
        await db_session.apply_tenant_guc(session, tenant_id)
        repo = IntegrationRepository(session, tenant_id)
        if key not in await repo.enabled_keys():
            raise NotConnected(f"{spec.name} is turned off in this workspace.")
        rows = list(
            (
                await session.scalars(
                    select(IntegrationConnection)
                    .where(
                        IntegrationConnection.tenant_id == tenant_id,
                        IntegrationConnection.user_id == user_id,
                        IntegrationConnection.integration_key == key,
                    )
                    .with_for_update()
                )
            ).all()
        )
        row = _pick(rows)
        if row is None:
            if rows:
                raise NotConnected(
                    f"Your {spec.name} connection has expired. Reconnect it in "
                    "Settings → Integrations, then try again."
                )
            raise NotConnected(
                f"You haven't connected {spec.name}. Connect it in Settings → Integrations, "
                "then try again."
            )
        token = unseal(row.access_token_encrypted, row.key_version, settings)
        expires = aware(row.expires_at)
        if force_refresh or (expires is not None and expires - REFRESH_MARGIN < now()):
            refresh = (
                unseal(row.refresh_token_encrypted, row.key_version, settings)
                if row.refresh_token_encrypted
                else None
            )
            try:
                if not refresh:
                    raise IntegrationError("invalid_grant")
                instance = await repo.instance(row.instance_id) if row.instance_id else None
                client = await repo.client_for(spec, instance)
                tokens = await refresh_tokens(spec, client, refresh, list(row.scopes), settings)
            except IntegrationError as exc:
                if str(exc) == "unreachable":
                    raise NotConnected(f"{spec.name} can't be reached right now.") from exc
                row.status = "needs_reconnect"
                row.last_error = "The provider refused to refresh the connection"
                problem = (
                    f"Your {spec.name} connection has expired. Reconnect it in "
                    "Settings → Integrations, then try again."
                )
            else:
                _store_tokens(row, tokens, settings, keep_refresh=True)
                if tokens.scopes:
                    row.scopes = tokens.scopes
                token = tokens.access_token
        if problem is None:
            row.last_used_at = now()
            access = Access(token, row.account_id, row.account_label, row.id)
    if problem is not None or access is None:
        raise NotConnected(problem or f"{spec.name} isn't connected.")
    return access


async def mark_reconnect(tenant_id: uuid.UUID, connection_id: uuid.UUID, reason: str) -> None:
    async with db_session.SessionFactory() as session, session.begin():
        await db_session.apply_tenant_guc(session, tenant_id)
        row = await IntegrationRepository(session, tenant_id).connection(connection_id)
        if row is not None:
            row.status = "needs_reconnect"
            row.last_error = reason[:200]


@dataclass(frozen=True, slots=True)
class PersonAccess:
    """Tokens for one person's connection to one integration, fetched when a tool runs."""

    tenant_id: uuid.UUID
    user_id: str
    key: str

    async def __call__(self, *, force_refresh: bool = False) -> Access:
        return await access_for(self.tenant_id, self.user_id, self.key, force_refresh=force_refresh)

    async def reconnect(self, connection_id: uuid.UUID, reason: str) -> None:
        await mark_reconnect(self.tenant_id, connection_id, reason)


def catalog() -> tuple[IntegrationSpec, ...]:
    return CATALOG
