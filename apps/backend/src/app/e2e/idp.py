"""A stand-in OpenID Connect provider for Google and Microsoft sign-in, and for an
organization's own IdP (``https://sso.e2e.example/<realm>``, one issuer per realm).

The browser half lives in the tests: when Atlas sends the browser to the
provider's authorize URL, the test answers that page itself and asks
``POST /e2e/idp/authorize`` for a code for the account it wants. This module
holds the codes, and answers the token exchange and the signing-key (JWKS)
requests Atlas makes from the server, like the real providers:

- a code works once, for the client and redirect URI it was issued to, and only
  with the PKCE verifier that matches its challenge;
- the ID token is RS256, signed with a key published at the provider's JWKS URL,
  with the provider's issuer, the client as audience, and the nonce from the
  authorize request.

An organization's IdP publishes discovery at ``/<realm>/.well-known/openid-configuration``.
Two realms misbehave on purpose: ``wrong-issuer`` names another issuer in its discovery
document, and ``missing`` has none (404). Its client secret is optional, as with real IdPs
for public clients.
"""

from __future__ import annotations

import base64
import hashlib
import secrets
import threading
import time
from typing import Any
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx
import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
_KID = "e2e-idp-key"
# A Microsoft work tenant (not the personal-account tenant).
MICROSOFT_TENANT_ID = "8a1f0e2d-0000-4000-8000-00000000e2e1"

_lock = threading.Lock()
_codes: dict[str, dict[str, Any]] = {}

HOSTS = {
    "accounts.google.com",
    "oauth2.googleapis.com",
    "www.googleapis.com",
    "openidconnect.googleapis.com",
    "login.microsoftonline.com",
}
ORG_HOST = "sso.e2e.example"


def org_issuer(realm: str) -> str:
    return f"https://{ORG_HOST}/{realm}"


def _realm(url: str) -> str:
    return urlsplit(url).path.strip("/").split("/")[0]


def jwks() -> dict[str, Any]:
    public = jwt.algorithms.RSAAlgorithm.to_jwk(_KEY.public_key(), as_dict=True)
    return {"keys": [{**public, "kid": _KID, "use": "sig", "alg": "RS256"}]}


def provider_of(authorize_url: str) -> str:
    host = (urlsplit(authorize_url).hostname or "").lower()
    if host == "accounts.google.com":
        return "google"
    if host == "login.microsoftonline.com":
        return "microsoft"
    if host == ORG_HOST:
        return "org"
    raise ValueError(f"Not a stand-in provider: {host}")


def authorize(authorize_url: str, account: dict[str, Any] | None, *, deny: bool = False) -> str:
    """Where the provider sends the browser back: the redirect URI with a code and the state."""
    params = {k: v[0] for k, v in parse_qs(urlsplit(authorize_url).query).items()}
    redirect_uri = params["redirect_uri"]
    state = params.get("state", "")
    separator = "&" if "?" in redirect_uri else "?"
    if deny or account is None:
        query = urlencode({"error": "access_denied", "state": state})
        return f"{redirect_uri}{separator}{query}"
    code = secrets.token_urlsafe(24)
    with _lock:
        _codes[code] = {
            "provider": provider_of(authorize_url),
            "realm": _realm(authorize_url),
            "client_id": params.get("client_id"),
            "redirect_uri": redirect_uri,
            "nonce": params.get("nonce"),
            "challenge": params.get("code_challenge"),
            "method": params.get("code_challenge_method"),
            "account": account,
            "issued": time.time(),
        }
    return f"{redirect_uri}{separator}{urlencode({'code': code, 'state': state})}"


def _id_token(grant: dict[str, Any]) -> str:
    account = dict(grant["account"])
    now = int(time.time())
    claims: dict[str, Any] = {
        "aud": grant["client_id"],
        "iat": now,
        "exp": now + 600,
    }
    if grant["nonce"] is not None:
        claims["nonce"] = grant["nonce"]
    if grant["provider"] == "org":
        claims.update(
            {
                "iss": org_issuer(grant["realm"]),
                "sub": account.pop("sub", None) or f"org-{account.get('email')}",
            }
        )
    elif grant["provider"] == "google":
        claims.update(
            {
                "iss": "https://accounts.google.com",
                "sub": account.pop("sub", None) or f"google-{account.get('email')}",
                "email_verified": account.pop("email_verified", True),
            }
        )
    else:
        tid = account.pop("tid", MICROSOFT_TENANT_ID)
        oid = account.pop("oid", None) or f"oid-{account.get('email')}"
        claims.update(
            {
                "iss": f"https://login.microsoftonline.com/{tid}/v2.0",
                "tid": tid,
                "oid": oid,
                "sub": oid,
                "preferred_username": account.pop("preferred_username", account.get("email")),
            }
        )
    claims.update(account)
    return jwt.encode(claims, _KEY, algorithm="RS256", headers={"kid": _KID})


def org_id_token(realm: str, client_id: str, account: dict[str, Any]) -> str:
    """An ID token from an organization's IdP, as an app holding a fresh one hands it over.
    Claims in ``account`` (``iat``, ``exp``, ``aud``…) replace the usual ones."""
    return _id_token(
        {
            "provider": "org",
            "realm": realm,
            "client_id": client_id,
            "nonce": None,
            "account": account,
        }
    )


def _token(request: httpx.Request, form: dict[str, str]) -> httpx.Response:
    with _lock:
        grant = _codes.pop(form.get("code", ""), None)
    if grant is None or time.time() - grant["issued"] > 300:
        return httpx.Response(400, json={"error": "invalid_grant"}, request=request)
    verifier = form.get("code_verifier", "")
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    )
    if (
        form.get("client_id") != grant["client_id"]
        or (grant["provider"] != "org" and not form.get("client_secret"))
        or form.get("redirect_uri") != grant["redirect_uri"]
        or grant["method"] != "S256"
        or not secrets.compare_digest(challenge, grant["challenge"] or "")
    ):
        return httpx.Response(400, json={"error": "invalid_grant"}, request=request)
    body = {
        "access_token": secrets.token_urlsafe(16),
        "token_type": "Bearer",
        "id_token": _id_token(grant),
    }
    return httpx.Response(200, json=body, request=request)


def _discovery(request: httpx.Request, realm: str) -> httpx.Response:
    if realm == "missing":
        return httpx.Response(404, json={"error": "not_found"}, request=request)
    issuer = org_issuer(realm)
    document = {
        "issuer": org_issuer("someone-else") if realm == "wrong-issuer" else issuer,
        "authorization_endpoint": f"{issuer}/authorize",
        "token_endpoint": f"{issuer}/token",
        "jwks_uri": f"{issuer}/jwks",
        "userinfo_endpoint": f"{issuer}/userinfo",
        "end_session_endpoint": f"{issuer}/logout",
        "response_types_supported": ["code"],
        "subject_types_supported": ["public"],
        "id_token_signing_alg_values_supported": ["RS256"],
        "code_challenge_methods_supported": ["S256"],
    }
    return httpx.Response(200, json=document, request=request)


def org_answer(request: httpx.Request, form: dict[str, str]) -> httpx.Response:
    """An organization's IdP: discovery, token exchange and signing keys, per realm."""
    parts = request.url.path.strip("/").split("/")
    realm, rest = parts[0], "/".join(parts[1:])
    if rest == ".well-known/openid-configuration":
        return _discovery(request, realm)
    if rest == "token" and request.method == "POST":
        return _token(request, form)
    if rest == "jwks":
        return httpx.Response(200, json=jwks(), request=request)
    return httpx.Response(404, json={"error": "not_found"}, request=request)


def answer(request: httpx.Request, form: dict[str, str]) -> httpx.Response | None:
    """The stand-in provider's server endpoints; None when the path isn't one of them."""
    path = request.url.path
    host = (request.url.host or "").lower()
    if host == "oauth2.googleapis.com" and path == "/token":
        return _token(request, form)
    if host == "login.microsoftonline.com" and path.endswith("/oauth2/v2.0/token"):
        return _token(request, form)
    if (host == "www.googleapis.com" and path == "/oauth2/v3/certs") or (
        host == "login.microsoftonline.com" and path.endswith("/discovery/v2.0/keys")
    ):
        return httpx.Response(200, json=jwks(), request=request)
    return None
