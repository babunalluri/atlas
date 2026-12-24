"""An organization's own OpenID Connect sign-in.

Discovery (``{issuer}/.well-known/openid-configuration``) gives the endpoints unless an
admin overrides them; every endpoint must be https on a public address. The login is the
authorization code flow with PKCE (a client secret is optional). The ID token's
signature, issuer (exactly the configured one), audience, expiry and nonce are checked;
the signing keys are fetched through the same safe client, never straight from a URL.
"""

from __future__ import annotations

import secrets
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlencode

import jwt

from app.db.models import OrgOidcSettings
from app.organizations.outbound import FetchFailed, SafeClient, UnsafeUrl, require_https

ENDPOINT_KEYS = (
    "authorization_endpoint",
    "token_endpoint",
    "jwks_uri",
    "userinfo_endpoint",
    "end_session_endpoint",
)
REQUIRED_ENDPOINTS = ("authorization_endpoint", "token_endpoint", "jwks_uri")
# Parameters Atlas sets itself; an admin can't forward these to the IdP.
PROTOCOL_PARAMS = frozenset(
    {
        "client_id",
        "redirect_uri",
        "response_type",
        "response_mode",
        "scope",
        "state",
        "nonce",
        "code_challenge",
        "code_challenge_method",
        "request",
        "request_uri",
        "client_secret",
        "code",
        "grant_type",
    }
)
SUBJECT_CLAIMS = ("email", "sub")
ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512"]
CACHE_SECONDS = 600.0


class OidcError(Exception):
    """Sign-in failed. The message is for logs and admins, not for the person signing in."""


def clean_scopes(value: str) -> str:
    scopes = [part for part in value.split() if part]
    if "openid" not in scopes:
        raise ValueError("Scopes must include openid")
    if len(scopes) > 30 or any(len(part) > 100 for part in scopes):
        raise ValueError("Too many or too long scopes")
    return " ".join(dict.fromkeys(scopes))


def clean_params(values: dict[str, str]) -> dict[str, str]:
    cleaned: dict[str, str] = {}
    for key, value in values.items():
        name = key.strip()
        if not name:
            continue
        if name.lower() in PROTOCOL_PARAMS:
            raise ValueError(f"{name} is set by Atlas and can't be forwarded")
        if len(name) > 64 or len(str(value)) > 500:
            raise ValueError("Forwarded parameter is too long")
        cleaned[name] = str(value)
    if len(cleaned) > 10:
        raise ValueError("Up to 10 forwarded parameters")
    return cleaned


def clean_endpoints(values: dict[str, str]) -> dict[str, str]:
    cleaned: dict[str, str] = {}
    for key, value in values.items():
        if key not in ENDPOINT_KEYS:
            raise ValueError(f"Unknown endpoint: {key}")
        if value and value.strip():
            cleaned[key] = require_https(value)
    return cleaned


_discovery: dict[str, tuple[float, dict[str, Any]]] = {}
_jwks: dict[str, tuple[float, dict[str, Any]]] = {}


def forget_caches() -> None:
    _discovery.clear()
    _jwks.clear()


async def discover(
    issuer: str, client: SafeClient | None = None, *, fresh: bool = False
) -> dict[str, Any]:
    issuer = require_https(issuer).rstrip("/")
    cached = _discovery.get(issuer)
    if cached and not fresh and time.monotonic() - cached[0] < CACHE_SECONDS:
        return cached[1]
    reply = await (client or SafeClient()).request(
        "GET", f"{issuer}/.well-known/openid-configuration"
    )
    if reply.status != 200:
        raise OidcError(f"Discovery answered {reply.status}")
    document = reply.json()
    if not isinstance(document, dict):
        raise OidcError("Discovery is not a JSON object")
    if str(document.get("issuer") or "").rstrip("/") != issuer:
        raise OidcError("Discovery names a different issuer")
    _discovery[issuer] = (time.monotonic(), document)
    return document


@dataclass(frozen=True, slots=True)
class Endpoints:
    issuer: str
    authorization: str
    token: str
    jwks: str
    userinfo: str | None
    end_session: str | None


async def endpoints(row: OrgOidcSettings, client: SafeClient | None = None) -> Endpoints:
    overrides = dict(row.endpoints or {})
    document: dict[str, Any] = {}
    if any(key not in overrides for key in REQUIRED_ENDPOINTS):
        document = await discover(row.issuer, client)
    merged = {key: overrides.get(key) or document.get(key) for key in ENDPOINT_KEYS}
    for key in REQUIRED_ENDPOINTS:
        if not merged.get(key):
            raise OidcError(f"No {key}")
    try:
        for key in ENDPOINT_KEYS:
            if merged.get(key):
                require_https(str(merged[key]))
    except UnsafeUrl as exc:
        raise OidcError(f"Unsafe endpoint: {exc}") from exc
    return Endpoints(
        issuer=row.issuer.rstrip("/"),
        authorization=str(merged["authorization_endpoint"]),
        token=str(merged["token_endpoint"]),
        jwks=str(merged["jwks_uri"]),
        userinfo=merged.get("userinfo_endpoint"),
        end_session=merged.get("end_session_endpoint"),
    )


def authorize_url(
    row: OrgOidcSettings,
    ends: Endpoints,
    *,
    redirect_uri: str,
    state: str,
    nonce: str,
    challenge: str,
) -> str:
    params = {
        **dict(row.extra_params or {}),
        "client_id": row.client_id,
        "response_type": "code",
        "redirect_uri": redirect_uri,
        "scope": row.scopes,
        "state": state,
        "nonce": nonce,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
    }
    joiner = "&" if "?" in ends.authorization else "?"
    return f"{ends.authorization}{joiner}{urlencode(params)}"


@dataclass(frozen=True, slots=True)
class Tokens:
    id_token: str
    access_token: str | None
    refresh_token: str | None


async def exchange_code(
    row: OrgOidcSettings,
    ends: Endpoints,
    *,
    code: str,
    redirect_uri: str,
    verifier: str,
    client_secret: str | None,
    client: SafeClient | None = None,
) -> Tokens:
    form = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": redirect_uri,
        "code_verifier": verifier,
        "client_id": row.client_id,
    }
    if client_secret:
        form["client_secret"] = client_secret
    try:
        reply = await (client or SafeClient()).request("POST", ends.token, data=form)
        body = reply.json()
    except (FetchFailed, UnsafeUrl) as exc:
        raise OidcError(f"Token endpoint: {exc}") from exc
    token = body.get("id_token") if isinstance(body, dict) else None
    if reply.status >= 400 or not isinstance(token, str):
        raise OidcError(f"Code exchange failed ({reply.status})")
    access = body.get("access_token")
    refresh = body.get("refresh_token")
    return Tokens(
        token,
        access if isinstance(access, str) else None,
        refresh if isinstance(refresh, str) else None,
    )


async def _keys(jwks_uri: str, client: SafeClient | None, *, fresh: bool) -> dict[str, Any]:
    cached = _jwks.get(jwks_uri)
    if cached and not fresh and time.monotonic() - cached[0] < CACHE_SECONDS:
        return cached[1]
    reply = await (client or SafeClient()).request("GET", jwks_uri)
    document = reply.json()
    if (
        reply.status != 200
        or not isinstance(document, dict)
        or not isinstance(document.get("keys"), list)
    ):
        raise OidcError("The IdP's signing keys could not be read")
    _jwks[jwks_uri] = (time.monotonic(), document)
    return document


async def _signing_key(token: str, jwks_uri: str, client: SafeClient | None) -> Any:
    try:
        header = jwt.get_unverified_header(token)
    except jwt.PyJWTError as exc:
        raise OidcError("Malformed ID token") from exc
    if header.get("alg") not in ALGORITHMS:
        raise OidcError("ID token algorithm not allowed")
    kid = header.get("kid")
    for fresh in (False, True):
        document = await _keys(jwks_uri, client, fresh=fresh)
        for key in document["keys"]:
            if not isinstance(key, dict) or key.get("use", "sig") != "sig":
                continue
            if kid is None or key.get("kid") == kid:
                try:
                    return jwt.PyJWK(key).key
                except jwt.PyJWTError:
                    continue
    raise OidcError("No matching signing key")


async def verify_id_token(
    token: str,
    *,
    issuer: str,
    client_id: str,
    jwks_uri: str,
    nonce: str | None,
    client: SafeClient | None = None,
) -> dict[str, Any]:
    """The checked claims. ``nonce`` None is only for tokens Atlas did not ask for (embed)."""
    try:
        key = await _signing_key(token, jwks_uri, client)
        claims = jwt.decode(
            token,
            key,
            algorithms=ALGORITHMS,
            audience=client_id,
            options={"require": ["exp", "iat", "sub", "aud", "iss"]},
            leeway=60,
        )
    except (FetchFailed, UnsafeUrl) as exc:
        raise OidcError(f"Signing keys: {exc}") from exc
    except jwt.PyJWTError as exc:
        raise OidcError(f"ID token not valid: {exc}") from exc
    # Compared without a trailing slash: some providers (Auth0) put one in ``iss``.
    if str(claims.get("iss") or "").rstrip("/") != issuer.rstrip("/"):
        raise OidcError("ID token not valid: Invalid issuer")
    audience = claims.get("aud")
    if isinstance(audience, list) and len(audience) > 1 and claims.get("azp") != client_id:
        raise OidcError("ID token is for another client")
    if nonce is not None and not secrets.compare_digest(str(claims.get("nonce") or ""), nonce):
        raise OidcError("Sign-in nonce mismatch")
    return claims


@dataclass(frozen=True, slots=True)
class Person:
    subject: str
    email: str | None
    email_trusted: bool
    name: str


def person_from_claims(row: OrgOidcSettings, claims: dict[str, Any]) -> Person:
    keys = [row.email_claim] if row.email_claim else ["email", "preferred_username", "upn"]
    email = None
    found_in = None
    for key in keys:
        value = str(claims.get(key) or "").strip().lower()
        if "@" in value:
            email, found_in = value, key
            break
    # The org's own IdP is trusted for the email claim it names, unless it says the email is
    # unverified. A username that only looks like an email (preferred_username, upn) is
    # trusted only when the IdP says it is verified: many IdPs let people pick it themselves.
    verified = str(claims.get("email_verified", "")).strip().lower()
    trusted = bool(email) and (
        verified == "true" or (verified == "" and found_in == (row.email_claim or "email"))
    )
    first = str(claims.get(row.first_name_claim or "given_name") or "").strip()
    last = str(claims.get(row.last_name_claim or "family_name") or "").strip()
    name = " ".join(part for part in (first, last) if part) or str(claims.get("name") or "").strip()
    if row.subject_claim == "email":
        # The email is the identity here, so an unverified one could name someone else.
        if not email or not trusted:
            raise OidcError("The ID token has no verified email")
        subject = email
    else:
        subject = str(claims["sub"])
    return Person(subject[:255], email, trusted, name or (email or "").split("@")[0])
