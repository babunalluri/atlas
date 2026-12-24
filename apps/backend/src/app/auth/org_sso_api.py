"""Sign-in through an organization's own identity provider (OIDC or SAML), and sign-in
for the embedded workspace. Which account a sign-in becomes: ``app.organizations.accounts``.

Failures send the browser back to the sign-in page with a generic ``error=sso``; the
reason goes to the log only.
"""

from __future__ import annotations

import html
import secrets
import time
import uuid
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Form, Header, HTTPException, Query, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import accounts, sso
from app.auth.session_api import (
    REFRESH_COOKIE,
    _client_ip,
    _read_flow,
    _require_csrf_header,
    _secure,
    _set_refresh,
    _sign_flow,
    safe_return_path,
)
from app.core.logging import get_logger
from app.core.rate_limit import limiter
from app.core.settings import Settings, get_settings
from app.db import session as db_session
from app.db.models import (
    AuthExternalIdentity,
    AuthUser,
    OrgEmbedSettings,
    OrgOidcSettings,
    OrgSamlSettings,
    SamlSeenAssertion,
    Tenant,
)
from app.db.session import apply_tenant_guc
from app.organizations import embed as embedding
from app.organizations import oidc, saml
from app.organizations.accounts import SignupRule, active_member, resolve_org_user
from app.organizations.outbound import FetchFailed, UnsafeUrl
from app.variables import decrypt

logger = get_logger(__name__)
router = APIRouter(prefix="/auth", tags=["auth-organizations"])

ORG_FLOW_COOKIE = "atlas_org_sso"
# Ties a SAML sign-in to the browser that started it. The IdP posts back cross-site, so the
# cookie has to be SameSite=None; it holds only the request id and lives 10 minutes.
SAML_REQUEST_COOKIE = "atlas_saml_request"
OIDC_METHOD = "oidc-org"
SAML_METHOD = "saml"


def oidc_provider(tenant: Tenant) -> str:
    return f"oidc:{tenant.id}"


def saml_provider(tenant: Tenant) -> str:
    return f"saml:{tenant.id}"


async def forget_identity_links(db: AsyncSession, provider: str) -> None:
    """Drop the links to an org IdP. Called when the IdP changes: its subjects mean nothing now."""
    await db.execute(delete(AuthExternalIdentity).where(AuthExternalIdentity.provider == provider))


def _saml_acs_path(slug: str) -> str:
    return f"/auth/saml/{slug}/acs"


def oidc_callback_url(settings: Settings, slug: str) -> str:
    return f"{settings.api_public_url.rstrip('/')}/auth/org/{slug}/oidc/callback"


def _app(settings: Settings, path: str) -> str:
    return f"{settings.app_public_url.rstrip('/')}{path}"


def _failed(settings: Settings, reason: str, **fields: Any) -> RedirectResponse:
    logger.info("auth_org_sso_failed", reason=reason, **fields)
    response = RedirectResponse(_app(settings, "/?signin=1&error=sso"), status_code=302)
    response.delete_cookie(ORG_FLOW_COOKIE, path="/auth/org")
    return response


async def _tenant(db: AsyncSession, slug: str) -> Tenant | None:
    tenant = await db.scalar(
        select(Tenant).where(Tenant.slug == slug.strip().lower(), Tenant.is_active.is_(True))
    )
    if tenant is not None:
        await apply_tenant_guc(db, tenant.id)
    return tenant


async def _settings_row(db: AsyncSession, model: Any, tenant: Tenant) -> Any:
    return await db.scalar(select(model).where(model.tenant_id == tenant.id))


async def _signed_in(
    db: AsyncSession,
    user: AuthUser,
    *,
    method: str,
    request: Request,
    settings: Settings,
    return_to: str,
) -> RedirectResponse:
    issued = await accounts.start_session(
        db,
        user,
        method=method,
        user_agent=request.headers.get("user-agent"),
        ip=_client_ip(request),
        settings=settings,
    )
    await db.commit()
    logger.info("auth_login", user_id=str(user.id), method=method)
    response = RedirectResponse(_app(settings, safe_return_path(return_to)), status_code=302)
    response.delete_cookie(ORG_FLOW_COOKIE, path="/auth/org")
    _set_refresh(response, settings, issued)
    return response


# ---- which single sign-on an organization offers ------------------------------------------


@router.get("/sso/options")
async def sso_options(org: str = Query(min_length=1, max_length=100)) -> dict[str, Any]:
    """What the sign-in page can offer for this organization (both false if unknown)."""
    async with db_session.SessionFactory() as db:
        tenant = await _tenant(db, org)
        if tenant is None:
            return {"oidc": False, "saml": False}
        oidc_row = await _settings_row(db, OrgOidcSettings, tenant)
        saml_row = await _settings_row(db, OrgSamlSettings, tenant)
        return {
            "oidc": bool(oidc_row and oidc_row.enabled),
            "saml": bool(saml_row and saml_row.enabled),
        }


# ---- OpenID Connect ---------------------------------------------------------------------------


@router.get("/org/{slug}/oidc/start")
async def org_oidc_start(
    slug: str,
    return_to: str | None = Query(default=None, max_length=2000),
) -> RedirectResponse:
    settings = get_settings()
    async with db_session.SessionFactory() as db:
        tenant = await _tenant(db, slug)
        row = await _settings_row(db, OrgOidcSettings, tenant) if tenant else None
        if tenant is None or row is None or not row.enabled:
            raise HTTPException(status_code=404, detail="Not found")
        try:
            ends = await oidc.endpoints(row)
        except (oidc.OidcError, FetchFailed, UnsafeUrl) as exc:
            return _failed(settings, "discovery", org=slug, error=str(exc)[:200])
        state, nonce = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        verifier, challenge = sso.pkce_pair()
        target = oidc.authorize_url(
            row,
            ends,
            redirect_uri=oidc_callback_url(settings, tenant.slug),
            state=state,
            nonce=nonce,
            challenge=challenge,
        )
        flow = {
            "o": str(tenant.id),
            "s": state,
            "n": nonce,
            "v": verifier,
            "r": safe_return_path(return_to),
            "t": time.time(),
        }
    response = RedirectResponse(target, status_code=302)
    response.set_cookie(
        ORG_FLOW_COOKIE,
        _sign_flow(settings, flow),
        max_age=600,
        path="/auth/org",
        httponly=True,
        secure=_secure(settings),
        samesite="lax",
    )
    return response


@router.get("/org/{slug}/oidc/callback")
async def org_oidc_callback(
    slug: str,
    request: Request,
    code: str | None = Query(default=None, max_length=4096),
    state: str | None = Query(default=None, max_length=512),
    error: str | None = Query(default=None, max_length=200),
) -> RedirectResponse:
    settings = get_settings()
    flow = _read_flow(settings, request.cookies.get(ORG_FLOW_COOKIE))
    if (
        error
        or not code
        or flow is None
        or not state
        or not secrets.compare_digest(state, str(flow.get("s")))
    ):
        return _failed(settings, "flow", org=slug)
    async with db_session.SessionFactory() as db:
        tenant = await _tenant(db, slug)
        row = await _settings_row(db, OrgOidcSettings, tenant) if tenant else None
        if tenant is None or row is None or not row.enabled or str(tenant.id) != flow.get("o"):
            raise HTTPException(status_code=404, detail="Not found")
        try:
            ends = await oidc.endpoints(row)
            secret = (
                await decrypt(row.encrypted_client_secret, row.key_version or "", settings)
                if row.encrypted_client_secret
                else None
            )
            tokens = await oidc.exchange_code(
                row,
                ends,
                code=code,
                redirect_uri=oidc_callback_url(settings, tenant.slug),
                verifier=str(flow.get("v")),
                client_secret=secret,
            )
            claims = await oidc.verify_id_token(
                tokens.id_token,
                issuer=ends.issuer,
                client_id=row.client_id,
                jwks_uri=ends.jwks,
                nonce=str(flow.get("n")),
            )
            person = oidc.person_from_claims(row, claims)
        except (oidc.OidcError, FetchFailed, UnsafeUrl) as exc:
            return _failed(settings, "oidc", org=slug, error=str(exc)[:200])
        user = await resolve_org_user(
            db,
            tenant,
            provider=oidc_provider(tenant),
            subject=person.subject,
            email=person.email,
            email_trusted=person.email_trusted,
            name=person.name,
            signup=SignupRule(row.signup_domains or [], row.signup_role)
            if row.allow_signup
            else None,
        )
        if user is None or not user.is_active:
            await db.commit()
            return _failed(settings, "no_account", org=slug)
        if row.keep_tokens and tokens.access_token:
            await _keep_idp_tokens(db, tenant, user, tokens, settings)
        return await _signed_in(
            db,
            user,
            method=OIDC_METHOD,
            request=request,
            settings=settings,
            return_to=str(flow.get("r") or "/"),
        )


async def _keep_idp_tokens(
    db: AsyncSession, tenant: Tenant, user: AuthUser, tokens: oidc.Tokens, settings: Settings
) -> None:
    """Keep the IdP's tokens, encrypted, in the person's own vault, for their Python tools."""
    from app.db.models import Role
    from app.db.repositories import UserVaultRepository
    from app.tenancy.context import TenantContext
    from app.variables import encrypt

    await apply_tenant_guc(db, tenant.id)
    context = TenantContext(tenant.id, str(user.id), Role.end_user, tenant.auth_org_id)
    vault = UserVaultRepository(db, context)
    for name, value in (
        ("idp_access_token", tokens.access_token),
        ("idp_refresh_token", tokens.refresh_token),
    ):
        if value:
            envelope = await encrypt(value, settings)
            await vault.upsert(
                user_id=str(user.id),
                name=name,
                kind="secret",
                encrypted_value=envelope.ciphertext,
                key_version=envelope.key_version,
            )


# ---- SAML -----------------------------------------------------------------------------------


@router.get("/saml/{slug}/metadata")
async def saml_metadata(slug: str) -> Response:
    settings = get_settings()
    async with db_session.SessionFactory() as db:
        tenant = await _tenant(db, slug)
        if tenant is None:
            raise HTTPException(status_code=404, detail="Not found")
        row = await _settings_row(db, OrgSamlSettings, tenant)
        sp = saml.service_provider(settings.api_public_url, tenant.slug)
        return Response(saml.metadata_xml(sp, row), media_type="application/samlmetadata+xml")


@router.get("/saml/{slug}/login")
async def saml_login(
    slug: str,
    return_to: str | None = Query(default=None, max_length=2000),
    test: bool = False,
) -> RedirectResponse:
    """Start a SAML sign-in. ``test`` checks the setup and signs nobody in (works while off)."""
    settings = get_settings()
    async with db_session.SessionFactory() as db:
        tenant = await _tenant(db, slug)
        row = await _settings_row(db, OrgSamlSettings, tenant) if tenant else None
        if tenant is None or row is None or not (row.enabled or test):
            raise HTTPException(status_code=404, detail="Not found")
        request_id = f"_{uuid.uuid4().hex}"
        relay = _sign_flow(
            settings,
            {
                "o": str(tenant.id),
                "i": request_id,
                "r": safe_return_path(return_to),
                "x": bool(test),
                "t": time.time(),
            },
        )
        sp = saml.service_provider(settings.api_public_url, tenant.slug)
        response = RedirectResponse(
            saml.login_redirect(sp, row, request_id=request_id, relay_state=relay),
            status_code=302,
        )
        response.set_cookie(
            SAML_REQUEST_COOKIE,
            request_id,
            max_age=600,
            path=_saml_acs_path(tenant.slug),
            httponly=True,
            secure=True,
            samesite="none",
        )
        return response


def _test_page(ok: bool, message: str) -> HTMLResponse:
    title = "SAML test passed" if ok else "SAML test failed"
    body = (
        f"<!doctype html><meta charset='utf-8'><title>{title}</title>"
        f"<body style='font-family:sans-serif;padding:2rem'><h1>{title}</h1>"
        f"<p>{html.escape(message)}</p><p>Nobody was signed in.</p></body>"
    )
    return HTMLResponse(body, status_code=200 if ok else 400)


@router.post("/saml/{slug}/acs")
async def saml_acs(
    slug: str,
    request: Request,
    saml_response: Annotated[str, Form(alias="SAMLResponse", max_length=800_000)],
    relay_state: Annotated[str | None, Form(alias="RelayState", max_length=4000)] = None,
) -> Response:
    settings = get_settings()
    await limiter.async_hit(f"auth-saml:ip:{_client_ip(request)}", limit=30)
    flow = _read_flow(settings, relay_state)
    async with db_session.SessionFactory() as db:
        tenant = await _tenant(db, slug)
        row = await _settings_row(db, OrgSamlSettings, tenant) if tenant else None
        if tenant is None or row is None:
            raise HTTPException(status_code=404, detail="Not found")
        if flow is not None and flow.get("o") != str(tenant.id):
            flow = None
        testing = bool(flow and flow.get("x"))
        if not row.enabled and not testing:
            return _failed(settings, "saml_disabled", org=slug)
        if flow is None:
            # IdP-initiated: anyone with an account at the IdP could post their own response
            # into someone else's browser, so it is off unless the org turns it on.
            if not row.allow_idp_initiated:
                return _failed(settings, "saml_unsolicited", org=slug)
        elif not testing and not secrets.compare_digest(
            request.cookies.get(SAML_REQUEST_COOKIE, ""), str(flow.get("i"))
        ):
            # A response started in another browser (login CSRF), or cookies blocked.
            return _failed(settings, "saml_other_browser", org=slug)
        sp = saml.service_provider(settings.api_public_url, tenant.slug)
        try:
            person = saml.read_response(
                saml_response,
                row,
                sp,
                expected_request_id=str(flow["i"]) if flow else None,
            )
        except saml.SamlError as exc:
            if testing:
                return _test_page(False, str(exc))
            return _failed(settings, "saml", org=slug, error=str(exc)[:200])
        if testing:
            who = person.email or person.subject
            return _test_page(True, f"The IdP signed in {who}; Atlas accepted the response.")
        if not await _first_use(db, tenant, person):
            return _failed(settings, "saml_replay", org=slug)
        user = await resolve_org_user(
            db,
            tenant,
            provider=saml_provider(tenant),
            subject=person.subject,
            email=person.email,
            email_trusted=bool(person.email),
            name=person.name,
            signup=SignupRule(row.signup_domains or [], row.signup_role)
            if row.allow_signup
            else None,
        )
        if user is None or not user.is_active:
            await db.commit()
            return _failed(settings, "no_account", org=slug)
        response = await _signed_in(
            db,
            user,
            method=SAML_METHOD,
            request=request,
            settings=settings,
            return_to=str(flow.get("r") or "/") if flow else "/",
        )
        response.delete_cookie(
            SAML_REQUEST_COOKIE, path=_saml_acs_path(tenant.slug), secure=True, samesite="none"
        )
        return response


async def _first_use(db: AsyncSession, tenant: Tenant, person: saml.SamlPerson) -> bool:
    """Record the assertion; False when it was used before (a replay)."""
    now = datetime.now(UTC)
    await db.execute(delete(SamlSeenAssertion).where(SamlSeenAssertion.expires_at < now))
    key = f"{tenant.id}:{person.assertion_id}"[:255]
    if await db.get(SamlSeenAssertion, key) is not None:
        return False
    try:
        async with db.begin_nested():
            db.add(
                SamlSeenAssertion(
                    assertion_id=key,
                    tenant_id=tenant.id,
                    # Kept for as long as the assertion could still be accepted (clock skew).
                    expires_at=person.expires_at + saml.SKEW,
                )
            )
    except IntegrityError:
        return False
    return True


@router.get("/saml/{slug}/sls")
async def saml_sls(slug: str, request: Request) -> RedirectResponse:
    """Single logout: ends this browser's Atlas session and goes back to sign-in."""
    settings = get_settings()
    plain = request.cookies.get(REFRESH_COOKIE)
    async with db_session.SessionFactory() as db:
        tenant = await _tenant(db, slug)
        if tenant is None:
            raise HTTPException(status_code=404, detail="Not found")
        session = await accounts.session_for_refresh(db, plain) if plain else None
        # Only a session this org's SAML sign-in started: a link elsewhere can't sign out
        # people who signed in some other way.
        user = await db.get(AuthUser, session.user_id) if session is not None else None
        if (
            session is not None
            and session.method == SAML_METHOD
            and user is not None
            and user.org_id == tenant.auth_org_id
        ):
            await accounts.revoke_session(db, session.id, "saml_logout")
            await db.commit()
    response = RedirectResponse(_app(settings, "/?signin=1"), status_code=302)
    response.delete_cookie(REFRESH_COOKIE, path="/auth")
    logger.info("auth_saml_logout", org=slug)
    return response


# ---- embedded workspace ----------------------------------------------------------------------


@router.get("/embed/{slug}/config")
async def embed_config(slug: str) -> dict[str, Any]:
    """What the embedded page needs before sign-in: who may frame it, and how to sign in."""
    async with db_session.SessionFactory() as db:
        tenant = await _tenant(db, slug)
        row = await _settings_row(db, OrgEmbedSettings, tenant) if tenant else None
        if tenant is None or row is None or not row.allowed_origins:
            raise HTTPException(status_code=404, detail="Not found")
        return {
            "org": tenant.slug,
            "name": tenant.name,
            "allowed_origins": list(row.allowed_origins),
            "token_signin": row.token_signin,
            "id_token_signin": row.id_token_signin,
        }


class EmbedSignInIn(BaseModel):
    token: str = Field(min_length=1, max_length=8000)
    kind: Literal["token", "id_token"] = "token"


@router.post("/embed/{slug}/sign-in")
async def embed_sign_in(
    slug: str,
    body: EmbedSignInIn,
    request: Request,
    x_atlas_auth: str | None = Header(default=None),
) -> JSONResponse:
    _require_csrf_header(x_atlas_auth)
    settings = get_settings()
    await limiter.async_hit(f"auth-embed:ip:{_client_ip(request)}", limit=60)
    async with db_session.SessionFactory() as db:
        tenant = await _tenant(db, slug)
        row = await _settings_row(db, OrgEmbedSettings, tenant) if tenant else None
        if tenant is None or row is None or not row.allowed_origins:
            raise HTTPException(status_code=404, detail="Not found")
        await limiter.async_hit(f"auth-embed:org:{tenant.id}", limit=600)
        user_id: str | None = None
        try:
            if body.kind == "token":
                if not row.token_signin:
                    raise HTTPException(status_code=404, detail="Not found")
                headers = (
                    embedding.decode_headers(
                        await decrypt(row.encrypted_headers, row.key_version or "", settings)
                    )
                    if row.encrypted_headers
                    else {}
                )
                user_id = await embedding.verify_host_token(row, body.token, headers)
            else:
                if not row.id_token_signin:
                    raise HTTPException(status_code=404, detail="Not found")
                user_id = await _id_token_user(db, tenant, body.token)
        except embedding.EmbedError as exc:
            logger.warning("auth_embed_verify_failed", org=slug, error=str(exc)[:200])
            raise HTTPException(status_code=502, detail="Sign-in could not be checked") from exc
        found = await embedding.member_for(db, tenant, user_id) if user_id else None
        if found is None:
            await db.commit()
            logger.info("auth_embed_no_access", org=slug)
            raise HTTPException(status_code=403, detail="No access")
        user, _membership = found
        issued = await accounts.start_session(
            db,
            user,
            method=embedding.EMBED_METHOD,
            user_agent=request.headers.get("user-agent"),
            ip=_client_ip(request),
            settings=settings,
            lifetime=embedding.SESSION_LIFETIME,
        )
        payload = await accounts.session_payload(db, issued, settings)
        await db.commit()
    logger.info("auth_login", user_id=str(user.id), method=embedding.EMBED_METHOD)
    # No refresh cookie: the host hands over a fresh token when this one runs out.
    return JSONResponse({**payload, "org": tenant.slug})


# Atlas didn't ask for the host's ID token, so it carries no nonce of Atlas's to check.
# It must at least be new: one that leaked from the host (a log, a proxy) stops working
# minutes after it was issued, not when it expires.
EMBED_ID_TOKEN_MAX_AGE = 600


async def _id_token_user(db: AsyncSession, tenant: Tenant, token: str) -> str | None:
    row = await _settings_row(db, OrgOidcSettings, tenant)
    # Turning OIDC sign-in off turns it off here too.
    if row is None or not row.enabled:
        raise HTTPException(status_code=404, detail="Not found")
    try:
        ends = await oidc.endpoints(row)
        claims = await oidc.verify_id_token(
            token, issuer=ends.issuer, client_id=row.client_id, jwks_uri=ends.jwks, nonce=None
        )
        person = oidc.person_from_claims(row, claims)
    except (oidc.OidcError, FetchFailed, UnsafeUrl) as exc:
        logger.info("auth_embed_id_token_refused", error=str(exc)[:200])
        return None
    issued = claims.get("iat")
    if not isinstance(issued, (int, float)) or issued < time.time() - EMBED_ID_TOKEN_MAX_AGE:
        logger.info("auth_embed_id_token_refused", error="issued too long ago")
        return None
    # Existing members only: a linked account first, else the email the IdP vouches for.
    linked = await accounts.user_for_identity(db, oidc_provider(tenant), person.subject)
    if (
        linked is not None
        and not linked.platform_admin
        and linked.org_id == tenant.auth_org_id
        and await active_member(db, tenant, linked) is not None
    ):
        return str(linked.id)
    return person.email if person.email_trusted else None
