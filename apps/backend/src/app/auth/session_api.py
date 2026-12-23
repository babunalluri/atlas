"""Browser sign-in for the Atlas web app (backend-for-frontend).

The web app is a static React bundle, so it cannot keep a client secret. This
router talks to Keycloak with the confidential client instead and keeps the
refresh token in an httpOnly cookie scoped to `/auth`. The browser only holds
a short-lived access token in memory and calls `/auth/refresh` for a new one.

    GET  /auth/config            sign-in options (password, Google, Microsoft…)
    POST /auth/login             username + password
    GET  /auth/oidc/start        redirect to Keycloak, optionally straight to an
                                 identity provider (kc_idp_hint=google|microsoft)
    GET  /auth/oidc/callback     code exchange, then back to the web app
    POST /auth/refresh           new access token from the refresh cookie
    POST /auth/logout            end the Keycloak session, clear the cookie

State-changing calls need the `X-Atlas-Auth: 1` header. Browsers only send a
custom header cross-origin after a CORS preflight that the allowlist accepts,
so another site cannot drive these endpoints with the user's cookie.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time
from typing import Any
from urllib.parse import urlencode

import httpx
from fastapi import APIRouter, Header, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel, Field

from app.core.logging import get_logger
from app.core.rate_limit import limiter
from app.core.settings import Settings, get_settings

logger = get_logger(__name__)
router = APIRouter(prefix="/auth", tags=["auth"])

REFRESH_COOKIE = "atlas_rt"
FLOW_COOKIE = "atlas_oidc"
FLOW_MAX_AGE = 600
REFRESH_MAX_AGE = 30 * 24 * 3600  # Keycloak's own session limits still apply
ADMIN_ORG_ROLE_PREFERENCE = ("platform_admin", "org:owner", "org:admin", "admin", "tenant_admin")


class KeycloakError(Exception):
    def __init__(self, message: str, *, invalid_grant: bool = False) -> None:
        super().__init__(message)
        self.invalid_grant = invalid_grant


class LoginIn(BaseModel):
    username: str = Field(min_length=1, max_length=320)
    password: str = Field(min_length=1, max_length=1024)


# ---- Keycloak endpoints -----------------------------------------------------


def _realm(settings: Settings) -> str:
    if settings.keycloak_realm.strip():
        return settings.keycloak_realm.strip()
    issuer = settings.auth_issuer.rstrip("/")
    if "/realms/" in issuer:
        return issuer.split("/realms/", 1)[1].split("/", 1)[0] or "atlas"
    return "atlas"


def _internal_realm_url(settings: Settings) -> str:
    """Where this server reaches Keycloak (may be a private Docker hostname)."""
    origin = settings.keycloak_admin_url.strip().rstrip("/")
    if not origin:
        for candidate in (settings.auth_jwks_url, settings.auth_issuer):
            if candidate and "/realms/" in candidate:
                origin = candidate.split("/realms/", 1)[0].rstrip("/")
                break
    if not origin:
        raise HTTPException(status_code=503, detail="Sign-in is not configured")
    return f"{origin}/realms/{_realm(settings)}"


def _public_realm_url(settings: Settings) -> str:
    """Where browsers reach Keycloak."""
    issuer = settings.auth_issuer.strip().rstrip("/")
    if not issuer:
        raise HTTPException(status_code=503, detail="Sign-in is not configured")
    return issuer


def _client(settings: Settings) -> tuple[str, str]:
    client_id = settings.keycloak_client_id.strip() or settings.auth_audience or "atlas-web"
    secret = settings.keycloak_client_secret.get_secret_value()
    if not secret:
        raise HTTPException(status_code=503, detail="Sign-in is not configured")
    return client_id, secret


async def keycloak_post(settings: Settings, path: str, data: dict[str, str]) -> dict[str, Any]:
    """POST a form to the realm's OIDC endpoints with client credentials."""
    client_id, secret = _client(settings)
    url = f"{_internal_realm_url(settings)}/protocol/openid-connect/{path}"
    try:
        async with httpx.AsyncClient(timeout=15) as http:
            response = await http.post(
                url, data={**data, "client_id": client_id, "client_secret": secret}
            )
    except httpx.HTTPError as exc:
        raise KeycloakError("Keycloak is unreachable") from exc
    try:
        body = response.json() if response.content else {}
    except ValueError:
        body = {}
    if response.status_code >= 400:
        error = str(body.get("error") or "") if isinstance(body, dict) else ""
        raise KeycloakError(
            error or f"Keycloak returned {response.status_code}",
            invalid_grant=error in {"invalid_grant", "unauthorized_client"},
        )
    return body if isinstance(body, dict) else {}


# ---- session payload and cookies --------------------------------------------


def _claims(access_token: str) -> dict[str, Any]:
    """Read claims for display. Keycloak sent this token over the back channel;
    every API call still verifies it against the JWKS."""
    try:
        segment = access_token.split(".")[1]
        padded = segment + "=" * (-len(segment) % 4)
        payload = json.loads(base64.urlsafe_b64decode(padded.encode()))
    except (IndexError, ValueError):
        return {}
    return payload if isinstance(payload, dict) else {}


def _first(value: Any) -> str | None:
    if isinstance(value, str) and value.strip():
        return value
    if isinstance(value, list) and value and isinstance(value[0], str) and value[0].strip():
        return value[0]
    return None


def _org_role(value: Any) -> str | None:
    if isinstance(value, list):
        for preferred in ADMIN_ORG_ROLE_PREFERENCE:
            if preferred in value:
                return preferred
    return _first(value)


def session_payload(tokens: dict[str, Any]) -> dict[str, Any]:
    access_token = str(tokens.get("access_token") or "")
    if not access_token:
        raise KeycloakError("Keycloak returned no access token")
    claims = _claims(access_token)
    name = _first(claims.get("name")) or " ".join(
        part
        for part in (_first(claims.get("given_name")), _first(claims.get("family_name")))
        if part
    )
    flag = claims.get("platform_admin")
    if flag is None and isinstance(claims.get("metadata"), dict):
        flag = claims["metadata"].get("platform_admin")
    return {
        "access_token": access_token,
        "expires_at": int(time.time()) + int(tokens.get("expires_in") or 300),
        "user": {
            "id": _first(claims.get("sub")),
            "email": _first(claims.get("email")),
            "name": name
            or _first(claims.get("preferred_username"))
            or _first(claims.get("email"))
            or "",
            "org_id": _first(claims.get("org_id")),
            "org_role": _org_role(claims.get("org_role")),
            "platform_admin": flag is True or str(flag).lower() in {"true", "1", "yes"},
        },
    }


def _secure(settings: Settings) -> bool:
    if settings.auth_cookie_secure is not None:
        return settings.auth_cookie_secure
    return settings.environment.lower() not in {"development", "dev", "local", "test"}


def _set_refresh(response: Response, settings: Settings, tokens: dict[str, Any]) -> None:
    refresh = tokens.get("refresh_token")
    if not isinstance(refresh, str) or not refresh:
        return
    max_age = int(tokens.get("refresh_expires_in") or 0) or REFRESH_MAX_AGE
    response.set_cookie(
        REFRESH_COOKIE,
        refresh,
        max_age=min(max_age, REFRESH_MAX_AGE),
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


# ---- OIDC flow state ---------------------------------------------------------


def _flow_key(settings: Settings) -> bytes:
    _, secret = _client(settings)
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


# ---- routes -------------------------------------------------------------------


@router.get("/config")
async def auth_config() -> dict[str, Any]:
    settings = get_settings()
    return {"password": True, "providers": list(settings.auth_social_providers)}


@router.post("/login")
async def login(
    body: LoginIn,
    request: Request,
    x_atlas_auth: str | None = Header(default=None),
) -> JSONResponse:
    _require_csrf_header(x_atlas_auth)
    settings = get_settings()
    host = request.client.host if request.client else "anon"
    username = body.username.strip().lower()
    await limiter.async_hit(f"auth-login:ip:{host}", limit=20)
    await limiter.async_hit(
        f"auth-login:user:{hashlib.sha256(username.encode()).hexdigest()}", limit=10
    )
    try:
        tokens = await keycloak_post(
            settings,
            "token",
            {
                "grant_type": "password",
                "username": body.username.strip(),
                "password": body.password,
                "scope": "openid",
            },
        )
        payload = session_payload(tokens)
    except KeycloakError as exc:
        if exc.invalid_grant:
            raise HTTPException(status_code=401, detail="Invalid username or password") from exc
        logger.warning("auth_login_unavailable", error=str(exc))
        raise HTTPException(status_code=503, detail="Sign-in is unavailable") from exc
    response = JSONResponse(payload)
    _set_refresh(response, settings, tokens)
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
    try:
        tokens = await keycloak_post(
            settings, "token", {"grant_type": "refresh_token", "refresh_token": token}
        )
        payload = session_payload(tokens)
    except KeycloakError as exc:
        if exc.invalid_grant:
            response = JSONResponse({"detail": "Session expired"}, status_code=401)
            _clear_refresh(response, settings)
            return response
        raise HTTPException(status_code=503, detail="Sign-in is unavailable") from exc
    response = JSONResponse(payload)
    _set_refresh(response, settings, tokens)
    return response


@router.post("/logout")
async def logout(
    request: Request,
    x_atlas_auth: str | None = Header(default=None),
) -> Response:
    _require_csrf_header(x_atlas_auth)
    settings = get_settings()
    token = request.cookies.get(REFRESH_COOKIE)
    if token:
        try:
            await keycloak_post(settings, "logout", {"refresh_token": token})
        except (KeycloakError, HTTPException) as exc:
            logger.info("auth_logout_revoke_failed", error=str(exc))
    response = Response(status_code=204)
    _clear_refresh(response, settings)
    return response


@router.get("/oidc/start")
async def oidc_start(
    provider: str | None = Query(default=None, max_length=64),
    return_to: str | None = Query(default=None, max_length=2000),
) -> RedirectResponse:
    settings = get_settings()
    if provider and provider not in settings.auth_social_providers:
        raise HTTPException(status_code=400, detail="Unknown sign-in provider")
    client_id, _ = _client(settings)
    state = secrets.token_urlsafe(32)
    verifier = secrets.token_urlsafe(64)
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    )
    params = {
        "client_id": client_id,
        "response_type": "code",
        "redirect_uri": _callback_url(settings),
        "scope": "openid email profile",
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
    }
    if provider:
        params["kc_idp_hint"] = provider
    response = RedirectResponse(
        f"{_public_realm_url(settings)}/protocol/openid-connect/auth?{urlencode(params)}",
        status_code=302,
    )
    response.set_cookie(
        FLOW_COOKIE,
        _sign_flow(
            settings,
            {"s": state, "v": verifier, "r": safe_return_path(return_to), "t": time.time()},
        ),
        max_age=FLOW_MAX_AGE,
        path="/auth/oidc",
        httponly=True,
        secure=_secure(settings),
        samesite="lax",
    )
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
    failed = RedirectResponse(_app_url(settings, "/?signin=1&error=oauth"), status_code=302)
    failed.delete_cookie(FLOW_COOKIE, path="/auth/oidc")
    if (
        error
        or not code
        or flow is None
        or not state
        or not hmac.compare_digest(state, str(flow.get("s")))
    ):
        return failed
    try:
        tokens = await keycloak_post(
            settings,
            "token",
            {
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": _callback_url(settings),
                "code_verifier": str(flow.get("v")),
            },
        )
        session_payload(tokens)  # rejects responses without an access token
    except KeycloakError as exc:
        logger.warning("auth_oidc_exchange_failed", error=str(exc))
        return failed
    response = RedirectResponse(
        _app_url(settings, safe_return_path(str(flow.get("r")))), status_code=302
    )
    response.delete_cookie(FLOW_COOKIE, path="/auth/oidc")
    _set_refresh(response, settings, tokens)
    return response
