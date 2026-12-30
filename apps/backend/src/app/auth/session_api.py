"""Browser sign-in for the Atlas web app. Atlas is its own identity provider.

The browser holds only a short-lived access token in memory. The refresh token
lives in an httpOnly cookie scoped to ``/auth`` and is swapped for a new one on
every use. Every API request also checks that the token's session is still
signed in, so sign-out, password changes and disabled accounts apply at once.

    GET  /auth/config             sign-in options (password, Google, Microsoft)
    GET  /auth/jwks.json          public keys that verify Atlas access tokens
    POST /auth/login              email + password
    POST /auth/refresh            new access token (and refresh cookie)
    POST /auth/logout             end this session
    GET  /auth/oidc/start         redirect to Google or Microsoft
    GET  /auth/oidc/callback      back from the provider
    POST /auth/password/forgot    email a reset link (always answers the same)
    POST /auth/password/check     is a reset or invite link still valid?
    POST /auth/password/reset     set a password from a link
    GET  /auth/sessions           your signed-in devices
    DELETE /auth/sessions/{id}    sign one device out
    POST /auth/sessions/revoke-others   sign out everywhere else

State-changing calls need the ``X-Atlas-Auth: 1`` header. Browsers only send a
custom header cross-origin after a CORS preflight the allowlist accepts, so
another site cannot drive these endpoints with the user's cookie.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time
from typing import Annotated, Any

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    Header,
    HTTPException,
    Query,
    Request,
    Response,
)
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel, Field

from app.auth import accounts, signup, sso, support
from app.auth.tokens import public_jwks
from app.core.logging import get_logger
from app.core.rate_limit import limiter
from app.core.settings import Settings, get_settings
from app.db import session as db_session
from app.db.models import AuthSession
from app.tenancy.context import TenantContext

logger = get_logger(__name__)
router = APIRouter(prefix="/auth", tags=["auth"])


def _signed_in_dependency() -> Any:
    from app.auth.dependencies import require_tenant

    return Depends(require_tenant)


SignedIn = Annotated[TenantContext, _signed_in_dependency()]

REFRESH_COOKIE = "atlas_rt"
FLOW_COOKIE = "atlas_oidc"
FLOW_MAX_AGE = 600


class LoginIn(BaseModel):
    username: str = Field(min_length=1, max_length=320)
    password: str = Field(min_length=1, max_length=1024)


class ForgotIn(BaseModel):
    email: str = Field(min_length=3, max_length=320)


class LinkIn(BaseModel):
    token: str = Field(min_length=10, max_length=200)


class ResetIn(LinkIn):
    password: str = Field(min_length=1, max_length=256)
    password_confirm: str | None = Field(default=None, max_length=256)


# ---- cookies and helpers -------------------------------------------------------------------


def _secure(settings: Settings) -> bool:
    if settings.auth_cookie_secure is not None:
        return settings.auth_cookie_secure
    return settings.environment.lower() not in {"development", "dev", "local", "test"}


def _set_refresh(response: Response, settings: Settings, issued: accounts.IssuedSession) -> None:
    expires = accounts.aware(issued.session.expires_at)
    max_age = int((expires - accounts.now()).total_seconds()) if expires else 0
    response.set_cookie(
        REFRESH_COOKIE,
        issued.refresh_token,
        max_age=max(60, max_age),
        path="/auth",
        httponly=True,
        secure=_secure(settings),
        samesite="lax",
    )


def _clear_refresh(response: Response, settings: Settings) -> None:
    response.delete_cookie(
        REFRESH_COOKIE, path="/auth", httponly=True, secure=_secure(settings), samesite="lax"
    )


def _require_csrf_header(value: str | None) -> None:
    if value != "1":
        raise HTTPException(status_code=403, detail="Missing X-Atlas-Auth header")


def _client_ip(request: Request) -> str:
    return request.client.host if request.client else "anon"


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _flow_key(settings: Settings) -> bytes:
    secret = settings.encryption_key.get_secret_value()
    if not secret:
        raise HTTPException(status_code=503, detail="Sign-in is not configured")
    return hashlib.sha256(b"atlas-oidc-flow:" + secret.encode()).digest()


def _sign_flow(settings: Settings, data: dict[str, Any]) -> str:
    body = base64.urlsafe_b64encode(json.dumps(data, separators=(",", ":")).encode()).decode()
    mac = hmac.new(_flow_key(settings), body.encode(), hashlib.sha256).hexdigest()
    return f"{body}.{mac}"


def _read_flow(settings: Settings, value: str | None) -> dict[str, Any] | None:
    if not value or "." not in value:
        return None
    body, mac = value.rsplit(".", 1)
    expected = hmac.new(_flow_key(settings), body.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(mac, expected):
        return None
    try:
        data = json.loads(base64.urlsafe_b64decode(body.encode()))
    except ValueError:
        return None
    if not isinstance(data, dict) or time.time() - float(data.get("t") or 0) > FLOW_MAX_AGE:
        return None
    return data


def safe_return_path(value: str | None) -> str:
    """Only same-app relative paths; anything else lands on the home page."""
    if not value or not value.startswith("/") or value.startswith("//") or "\\" in value:
        return "/"
    if any(ord(char) < 32 for char in value):
        return "/"
    return value[:2000]


def _callback_url(settings: Settings) -> str:
    return f"{settings.api_public_url.rstrip('/')}/auth/oidc/callback"


def _app_url(settings: Settings, path: str) -> str:
    return f"{settings.app_public_url.rstrip('/')}{path}"


def link_url(settings: Settings, token: str, purpose: str) -> str:
    kind = "invite" if purpose == "invite" else "reset"
    return _app_url(settings, f"/reset-password?{kind}=1#token={token}")


# ---- routes --------------------------------------------------------------------------------


@router.get("/config")
async def auth_config() -> dict[str, Any]:
    settings = get_settings()
    return {"password": True, "providers": settings.auth_providers, "password_reset": True}


@router.get("/jwks.json")
async def jwks() -> dict[str, Any]:
    return await public_jwks()


@router.post("/login")
async def login(
    body: LoginIn,
    request: Request,
    x_atlas_auth: str | None = Header(default=None),
) -> JSONResponse:
    _require_csrf_header(x_atlas_auth)
    settings = get_settings()
    username = body.username.strip().lower()
    await limiter.async_hit(f"auth-login:ip:{_client_ip(request)}", limit=20)
    await limiter.async_hit(f"auth-login:user:{_digest(username)}", limit=10)
    async with db_session.SessionFactory() as db:
        try:
            user = await accounts.authenticate(
                db, username, body.password, settings, source=_client_ip(request)
            )
        except accounts.InvalidCredentialsError as exc:
            await db.commit()  # keep the failed-attempt count
            raise HTTPException(status_code=401, detail=exc.message) from exc
        issued = await accounts.start_session(
            db,
            user,
            method="password",
            user_agent=request.headers.get("user-agent"),
            ip=_client_ip(request),
            settings=settings,
        )
        payload = await accounts.session_payload(db, issued, settings)
        await db.commit()
    logger.info("auth_login", user_id=str(user.id), method="password")
    response = JSONResponse(payload)
    _set_refresh(response, settings, issued)
    return response


@router.post("/refresh")
async def refresh(
    request: Request,
    x_atlas_auth: str | None = Header(default=None),
) -> JSONResponse:
    _require_csrf_header(x_atlas_auth)
    settings = get_settings()
    token = request.cookies.get(REFRESH_COOKIE)
    if not token:
        raise HTTPException(status_code=401, detail="Not signed in")
    async with db_session.SessionFactory() as db:
        try:
            issued = await accounts.rotate_refresh(db, token, settings)
        except accounts.SessionEndedError:
            await db.commit()  # keep a reuse revocation
            response = JSONResponse({"detail": "Session expired"}, status_code=401)
            _clear_refresh(response, settings)
            return response
        payload = await accounts.session_payload(db, issued, settings)
        await db.commit()
    response = JSONResponse(payload)
    _set_refresh(response, settings, issued)
    return response


@router.post("/logout")
async def logout(
    request: Request,
    x_atlas_auth: str | None = Header(default=None),
) -> Response:
    """End this session on the server: its access tokens stop working at once."""
    _require_csrf_header(x_atlas_auth)
    settings = get_settings()
    token = request.cookies.get(REFRESH_COOKIE)
    if token:
        async with db_session.SessionFactory() as db:
            session = await accounts.session_for_refresh(db, token)
            if session is not None:
                await accounts.revoke_session(db, session.id, "signed_out")
                await db.commit()
    response = Response(status_code=204)
    _clear_refresh(response, settings)
    return response


@router.get("/oidc/start")
async def oidc_start(
    provider: str = Query(max_length=32),
    return_to: str | None = Query(default=None, max_length=2000),
) -> RedirectResponse:
    settings = get_settings()
    config = sso.provider(settings, provider)
    if config is None:
        raise HTTPException(status_code=400, detail="Unknown sign-in provider")
    state, nonce = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    verifier, challenge = sso.pkce_pair()
    response = RedirectResponse(
        sso.authorize_redirect(
            config,
            redirect_uri=_callback_url(settings),
            state=state,
            nonce=nonce,
            challenge=challenge,
        ),
        status_code=302,
    )
    response.set_cookie(
        FLOW_COOKIE,
        _sign_flow(
            settings,
            {
                "p": config.name,
                "s": state,
                "n": nonce,
                "v": verifier,
                "r": safe_return_path(return_to),
                "t": time.time(),
            },
        ),
        max_age=FLOW_MAX_AGE,
        path="/auth/oidc",
        httponly=True,
        secure=_secure(settings),
        samesite="lax",
    )
    return response


def _failed(settings: Settings, reason: str) -> RedirectResponse:
    response = RedirectResponse(
        _app_url(settings, f"/?signin=1&error={reason}"), status_code=302
    )
    response.delete_cookie(FLOW_COOKIE, path="/auth/oidc")
    return response


@router.get("/oidc/callback")
async def oidc_callback(
    request: Request,
    code: str | None = Query(default=None, max_length=4096),
    state: str | None = Query(default=None, max_length=512),
    error: str | None = Query(default=None, max_length=200),
) -> RedirectResponse:
    settings = get_settings()
    flow = _read_flow(settings, request.cookies.get(FLOW_COOKIE))
    if (
        error
        or not code
        or flow is None
        or not state
        or not hmac.compare_digest(state, str(flow.get("s")))
    ):
        return _failed(settings, "oauth")
    config = sso.provider(settings, str(flow.get("p")))
    if config is None:
        return _failed(settings, "oauth")
    try:
        id_token = await sso.exchange_code(
            config, code=code, redirect_uri=_callback_url(settings), verifier=str(flow.get("v"))
        )
        account = await sso.verify_id_token(config, id_token, str(flow.get("n")))
    except sso.SSOError as exc:
        logger.warning("auth_sso_failed", provider=config.name, error=str(exc))
        return _failed(settings, "oauth")
    async with db_session.SessionFactory() as db:
        user = await accounts.user_for_identity(db, account.provider, account.subject)
        if user is None and account.email and account.email_trusted:
            user = await accounts.find_by_email(db, account.email)
            if user is not None:
                await accounts.link_identity(
                    db, user, account.provider, account.subject, account.email
                )
        if user is None:
            # User Signup: someone new from a domain an organization lets join.
            user = await signup.sign_up(db, account)
            if user is not None:
                logger.info("auth_signup", user_id=str(user.id), method=config.name)
        if user is None or not user.is_active or await accounts.organization_off(db, user):
            await db.commit()
            logger.info("auth_sso_no_account", provider=config.name)
            return _failed(settings, "no_account")
        user.email_verified = user.email_verified or account.email_trusted
        issued = await accounts.start_session(
            db,
            user,
            method=config.name,
            user_agent=request.headers.get("user-agent"),
            ip=_client_ip(request),
            settings=settings,
        )
        await db.commit()
    logger.info("auth_login", user_id=str(user.id), method=config.name)
    response = RedirectResponse(
        _app_url(settings, safe_return_path(str(flow.get("r")))), status_code=302
    )
    response.delete_cookie(FLOW_COOKIE, path="/auth/oidc")
    _set_refresh(response, settings, issued)
    return response


# ---- Support Mode links ----------------------------------------------------------------------


class SupportLinkIn(BaseModel):
    token: str = Field(min_length=20, max_length=200)


@router.post("/support/check")
async def check_support_link(
    body: SupportLinkIn,
    request: Request,
    x_atlas_auth: str | None = Header(default=None),
) -> dict[str, Any]:
    """Whom a support link signs in as, without using it (the page asks first)."""
    _require_csrf_header(x_atlas_auth)
    await limiter.async_hit(f"auth-support:ip:{_client_ip(request)}", limit=30)
    async with db_session.SessionFactory() as db:
        found = await support.peek(db, body.token)
    return {"valid": True, **found} if found else {"valid": False}


@router.post("/support/sign-in")
async def support_sign_in(
    body: SupportLinkIn,
    request: Request,
    x_atlas_auth: str | None = Header(default=None),
) -> JSONResponse:
    """Use a support link: a short session as its person, in this browser."""
    _require_csrf_header(x_atlas_auth)
    settings = get_settings()
    await limiter.async_hit(f"auth-support:ip:{_client_ip(request)}", limit=30)
    async with db_session.SessionFactory() as db:
        try:
            issued, grant = await support.redeem(
                db,
                body.token,
                user_agent=request.headers.get("user-agent"),
                ip=_client_ip(request),
            )
        except support.SupportError as exc:
            await db.commit()  # a used link stays used
            raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
        payload = await accounts.session_payload(db, issued, settings)
        await db.commit()
    logger.info(
        "auth_login", user_id=str(issued.user.id), method=support.METHOD, grant=str(grant.id)
    )
    response = JSONResponse({**payload, "go": "/admin" if grant.target == "admin" else "/"})
    _set_refresh(response, settings, issued)
    return response


@router.post("/password/forgot", status_code=202)
async def forgot_password(
    body: ForgotIn,
    request: Request,
    background: BackgroundTasks,
    x_atlas_auth: str | None = Header(default=None),
) -> dict[str, str]:
    """Email a reset link. The answer is the same whether or not the account exists."""
    _require_csrf_header(x_atlas_auth)
    settings = get_settings()
    email = body.email.strip().lower()
    await limiter.async_hit(f"auth-forgot:ip:{_client_ip(request)}", limit=10, window_seconds=900)
    await limiter.async_hit(f"auth-forgot:user:{_digest(email)}", limit=3, window_seconds=900)
    # Everything that depends on whether the account exists (the lookup, the token, the
    # email) happens after the response, so its timing can't tell.
    background.add_task(_send_reset, settings, email)
    return {"detail": "If an account exists for that email, we sent a link to reset the password."}


async def _send_reset(settings: Any, email: str) -> None:
    from app.auth.mail import send_link_email

    try:
        async with db_session.SessionFactory() as db:
            user = await accounts.find_by_email(db, email)
            if user is None or not user.is_active:
                return
            token, _ = await accounts.create_action_token(
                db, user, "reset_password", created_by="self"
            )
            await db.commit()
        await send_link_email(
            settings, user.email, link_url(settings, token, "reset_password"), "reset"
        )
    except Exception:  # noqa: BLE001 - after the response: record, don't raise
        logger.exception("password_reset_send_failed")


@router.post("/password/check")
async def check_link(
    body: LinkIn,
    request: Request,
    x_atlas_auth: str | None = Header(default=None),
) -> dict[str, Any]:
    _require_csrf_header(x_atlas_auth)
    await limiter.async_hit(f"auth-link:ip:{_client_ip(request)}", limit=30)
    async with db_session.SessionFactory() as db:
        found = await accounts.peek_action_token(db, body.token)
    if found is None:
        return {"valid": False}
    row, user = found
    return {"valid": True, "purpose": row.purpose, "email": user.email}


@router.post("/password/reset")
async def reset_password(
    body: ResetIn,
    request: Request,
    x_atlas_auth: str | None = Header(default=None),
) -> dict[str, str]:
    """Set a password from a reset or invite link. Every session of the account ends."""
    _require_csrf_header(x_atlas_auth)
    await limiter.async_hit(f"auth-link:ip:{_client_ip(request)}", limit=30)
    if body.password_confirm is not None and body.password.strip() != body.password_confirm.strip():
        raise HTTPException(status_code=400, detail="Passwords do not match")
    async with db_session.SessionFactory() as db:
        try:
            user = await accounts.redeem_action_token(db, body.token, body.password)
        except accounts.AccountError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
        await db.commit()
    logger.info("auth_password_reset", user_id=str(user.id))
    return {"email": user.email}


# ---- signed-in devices ---------------------------------------------------------------------


def _session_out(row: Any, current: str | None, support_by: str | None = None) -> dict[str, Any]:
    return {
        "id": str(row.id),
        "method": row.method,
        "user_agent": row.user_agent,
        "ip": row.ip,
        "created_at": accounts.aware(row.created_at).isoformat(),
        "last_seen_at": accounts.aware(row.last_seen_at).isoformat(),
        "expires_at": accounts.aware(row.expires_at).isoformat(),
        "current": str(row.id) == current,
        # A platform admin signed in as you through Support Mode.
        "support_by": support_by,
    }


def _refuse_in_support(context: TenantContext) -> None:
    if context.support_session:
        raise HTTPException(status_code=403, detail=support.REFUSED)


def _account_id(context: TenantContext) -> Any:
    user_id = accounts.parse_user_id(context.user_id)
    if user_id is None or context.session_id is None:
        raise HTTPException(status_code=400, detail="Not signed in with an Atlas account")
    return user_id


@router.get("/sessions")
async def my_sessions(context: SignedIn) -> list[dict[str, Any]]:
    """The devices signed in to this account."""
    user_id = _account_id(context)
    async with db_session.SessionFactory() as db:
        rows = await accounts.list_sessions(db, user_id)
        out = []
        for row in rows:
            info = await accounts.support_info(db, row)
            out.append(_session_out(row, context.session_id, info["by"] if info else None))
    return out


@router.delete("/sessions/{session_id}", status_code=204)
async def end_session(
    session_id: str,
    context: SignedIn,
    x_atlas_auth: str | None = Header(default=None),
) -> Response:
    """Sign one of your devices out. Another user's session id answers 404."""
    _require_csrf_header(x_atlas_auth)
    user_id = _account_id(context)
    sid = accounts.parse_user_id(session_id)
    if str(sid) != context.session_id:
        # Support may end itself, never the person's own devices.
        _refuse_in_support(context)
    async with db_session.SessionFactory() as db:
        row = await db.get(AuthSession, sid) if sid else None
        if row is None or row.user_id != user_id or row.revoked_at is not None:
            raise HTTPException(status_code=404, detail="Session not found")
        await accounts.revoke_session(db, row.id, "signed_out_remotely")
        await db.commit()
    return Response(status_code=204)


@router.post("/sessions/revoke-others", status_code=204)
async def end_other_sessions(
    context: SignedIn,
    x_atlas_auth: str | None = Header(default=None),
) -> Response:
    """Sign out everywhere except this device."""
    _require_csrf_header(x_atlas_auth)
    _refuse_in_support(context)
    user_id = _account_id(context)
    async with db_session.SessionFactory() as db:
        await accounts.revoke_user_sessions(
            db,
            user_id,
            "signed_out_remotely",
            keep_session_id=accounts.parse_user_id(context.session_id),
        )
        await db.commit()
    return Response(status_code=204)
