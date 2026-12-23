"""Google and Microsoft sign-in (OpenID Connect, authorization code + PKCE).

Atlas talks to the providers directly. The ID token is verified against the
provider's published keys (signature, issuer, audience, expiry and nonce).

Which Atlas user an outside account becomes:
1. one already linked to it (provider + subject), else
2. the Atlas user with the same email, but only when the provider vouches for
   that email: Google's ``email_verified``; for Microsoft, the ``xms_edov``
   claim or a work account whose sign-in name (UPN) is that email; Entra only
   allows sign-in names on domains the tenant has verified. Guest (#EXT#) and
   personal Microsoft accounts never match by email.
Nobody is created here: an admin must have added the person first.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import secrets
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlencode

import httpx
import jwt
from jwt import PyJWKClient

from app.core.settings import Settings

# Microsoft's tenant for personal (consumer) accounts.
MSA_CONSUMER_TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad"


class SSOError(Exception):
    pass


@dataclass(frozen=True, slots=True)
class Provider:
    name: str
    client_id: str
    client_secret: str
    authorize_url: str
    token_url: str
    jwks_url: str
    tenant: str = ""


@dataclass(frozen=True, slots=True)
class ExternalAccount:
    provider: str
    subject: str
    email: str | None
    email_trusted: bool
    name: str


def provider(settings: Settings, name: str) -> Provider | None:
    if name not in settings.auth_providers:
        return None
    if name == "google":
        return Provider(
            name="google",
            client_id=settings.auth_google_client_id,
            client_secret=settings.auth_google_client_secret.get_secret_value(),
            authorize_url="https://accounts.google.com/o/oauth2/v2/auth",
            token_url="https://oauth2.googleapis.com/token",  # noqa: S106
            jwks_url="https://www.googleapis.com/oauth2/v3/certs",
        )
    tenant = settings.auth_microsoft_tenant.strip() or "organizations"
    base = f"https://login.microsoftonline.com/{tenant}"
    return Provider(
        name="microsoft",
        client_id=settings.auth_microsoft_client_id,
        client_secret=settings.auth_microsoft_client_secret.get_secret_value(),
        authorize_url=f"{base}/oauth2/v2.0/authorize",
        token_url=f"{base}/oauth2/v2.0/token",
        jwks_url=f"{base}/discovery/v2.0/keys",
        tenant=tenant,
    )


def pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(64)
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    )
    return verifier, challenge


def authorize_redirect(
    config: Provider, *, redirect_uri: str, state: str, nonce: str, challenge: str
) -> str:
    params = {
        "client_id": config.client_id,
        "response_type": "code",
        "redirect_uri": redirect_uri,
        "scope": "openid email profile",
        "state": state,
        "nonce": nonce,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "prompt": "select_account",
    }
    return f"{config.authorize_url}?{urlencode(params)}"


async def exchange_code(
    config: Provider, *, code: str, redirect_uri: str, verifier: str
) -> str:
    """The ID token for an authorization code."""
    try:
        async with httpx.AsyncClient(timeout=15) as http:
            response = await http.post(
                config.token_url,
                data={
                    "grant_type": "authorization_code",
                    "code": code,
                    "redirect_uri": redirect_uri,
                    "code_verifier": verifier,
                    "client_id": config.client_id,
                    "client_secret": config.client_secret,
                },
                headers={"Accept": "application/json"},
            )
    except httpx.HTTPError as exc:
        raise SSOError("The sign-in provider is unreachable") from exc
    try:
        body = response.json()
    except ValueError:
        body = {}
    token = body.get("id_token") if isinstance(body, dict) else None
    if response.status_code >= 400 or not isinstance(token, str):
        raise SSOError(f"Code exchange failed ({response.status_code})")
    return token


_jwks: dict[str, PyJWKClient] = {}


def _signing_key(config: Provider, token: str) -> Any:
    client = _jwks.get(config.jwks_url)
    if client is None:
        client = PyJWKClient(config.jwks_url, cache_keys=True, lifespan=3600)
        _jwks[config.jwks_url] = client
    return client.get_signing_key_from_jwt(token).key


def _issuer_ok(config: Provider, claims: dict[str, Any]) -> bool:
    issuer = str(claims.get("iss") or "")
    if config.name == "google":
        return issuer in {"https://accounts.google.com", "accounts.google.com"}
    tid = str(claims.get("tid") or "")
    if not tid or issuer != f"https://login.microsoftonline.com/{tid}/v2.0":
        return False
    if config.tenant not in {"common", "organizations", "consumers"}:
        return tid == config.tenant  # a single-tenant app only accepts its own tenant
    if config.tenant == "organizations":
        return tid != MSA_CONSUMER_TENANT
    return True


async def verify_id_token(config: Provider, id_token: str, nonce: str) -> ExternalAccount:
    try:
        key = await asyncio.to_thread(_signing_key, config, id_token)
        claims = jwt.decode(
            id_token,
            key,
            algorithms=["RS256"],
            audience=config.client_id,
            options={"require": ["exp", "iat", "sub", "aud", "iss"], "verify_iss": False},
            leeway=30,
        )
    except (jwt.PyJWTError, httpx.HTTPError) as exc:
        raise SSOError("The sign-in provider's token is not valid") from exc
    if not _issuer_ok(config, claims):
        raise SSOError("Unexpected token issuer")
    if not secrets.compare_digest(str(claims.get("nonce") or ""), nonce):
        raise SSOError("Sign-in nonce mismatch")
    return account_from_claims(config.name, claims)


def account_from_claims(provider_name: str, claims: dict[str, Any]) -> ExternalAccount:
    name = str(claims.get("name") or "").strip()
    if provider_name == "google":
        email = str(claims.get("email") or "").strip().lower() or None
        trusted = claims.get("email_verified") is True and bool(email)
        return ExternalAccount("google", str(claims["sub"]), email, trusted, name)
    # Microsoft: the stable id for one person in one tenant is tid + oid.
    tid, oid = str(claims.get("tid") or ""), str(claims.get("oid") or claims.get("sub"))
    email = str(claims.get("email") or "").strip().lower() or None
    username = str(claims.get("preferred_username") or "").strip().lower()
    work_account = tid and tid != MSA_CONSUMER_TENANT
    trusted = bool(email) and (
        claims.get("xms_edov") in (True, "1", 1)
        or bool(work_account and username and username == email)
    )
    if not email and work_account and "@" in username and "#ext#" not in username:
        # No email claim: a work account's sign-in name is on a tenant-verified domain.
        email, trusted = username, True
    return ExternalAccount("microsoft", f"{tid}:{oid}", email, trusted, name)
