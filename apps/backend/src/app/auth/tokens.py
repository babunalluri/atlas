"""Access tokens: RS256 JWTs signed by Atlas.

The signing key pair is created on first use and stored in ``auth_signing_keys``
with the private half encrypted by the credential cipher. The public halves are
published at ``/auth/jwks.json`` so other services can verify Atlas tokens.

A token is only half the check: ``sid`` names the session, and the session must
still be live (see ``app.auth.accounts.live_session``).
"""

from __future__ import annotations

import asyncio
import base64
import json
import secrets
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import jwt
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from sqlalchemy import select

from app.core.settings import Settings, get_settings
from app.credentials.provider import EncryptedEnvelope, LocalFernetCipher
from app.db import session as db_session
from app.db.models import AuthSigningKey

ALGORITHM = "RS256"
# Retired keys stay published this long, so tokens signed just before a rotation still verify.
RETIRED_KEY_GRACE_SECONDS = 2 * 3600


@dataclass(slots=True)
class _Key:
    kid: str
    private_pem: bytes | None
    public_key: Any
    jwk: dict[str, Any]
    retired_at: datetime | None


_keys: dict[str, _Key] = {}
_active_kid: str | None = None
_last_load = 0.0
_lock = asyncio.Lock()
# Unknown key ids reload from the database at most this often (no amplification).
RELOAD_INTERVAL_SECONDS = 30.0


def _cipher(settings: Settings) -> LocalFernetCipher:
    return LocalFernetCipher(
        settings.encryption_key.get_secret_value(),
        settings.encryption_key_version,
        previous_keys=settings.encryption_previous_keys,
    )


def _b64(value: int) -> str:
    raw = value.to_bytes((value.bit_length() + 7) // 8, "big")
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _jwk(kid: str, public_key: rsa.RSAPublicKey) -> dict[str, Any]:
    numbers = public_key.public_numbers()
    return {"kty": "RSA", "use": "sig", "alg": ALGORITHM, "kid": kid,
            "n": _b64(numbers.n), "e": _b64(numbers.e)}


def _aware(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def _remember(row: AuthSigningKey, settings: Settings) -> _Key:
    pem = _cipher(settings).decrypt(
        EncryptedEnvelope(row.private_key_encrypted, row.key_version)
    ).encode()
    private = serialization.load_pem_private_key(pem, password=None)
    key = _Key(row.kid, pem, private.public_key(), row.public_jwk, _aware(row.retired_at))
    _keys[row.kid] = key
    return key


async def _load(settings: Settings) -> None:
    global _active_kid, _last_load
    _last_load = time.monotonic()
    async with db_session.SessionFactory() as session:
        rows = list((await session.scalars(select(AuthSigningKey))).all())
        for row in rows:
            if row.kid not in _keys:
                _remember(row, settings)
        active = [row for row in rows if row.retired_at is None]
        if active:
            _active_kid = max(active, key=lambda row: _aware(row.created_at)).kid
            return
        private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        pem = private.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
        kid = f"atlas-{secrets.token_hex(8)}"
        envelope = _cipher(settings).encrypt(pem.decode())
        row = AuthSigningKey(
            kid=kid,
            private_key_encrypted=envelope.ciphertext,
            key_version=envelope.key_version,
            public_jwk=_jwk(kid, private.public_key()),
            created_at=datetime.now(UTC),
        )
        session.add(row)
        await session.commit()
        _remember(row, settings)
        _active_kid = kid


async def _active_key(settings: Settings) -> _Key:
    if _active_kid is None or _active_kid not in _keys:
        async with _lock:
            if _active_kid is None or _active_kid not in _keys:
                await _load(settings)
    assert _active_kid is not None
    return _keys[_active_kid]


async def rotate_signing_key(settings: Settings | None = None) -> str:
    """Retire the current key and start signing with a new one. Returns the new kid."""
    global _active_kid
    settings = settings or get_settings()
    async with _lock:
        async with db_session.SessionFactory() as session:
            for row in (
                await session.scalars(
                    select(AuthSigningKey).where(AuthSigningKey.retired_at.is_(None))
                )
            ).all():
                row.retired_at = datetime.now(UTC)
                if row.kid in _keys:
                    _keys[row.kid].retired_at = row.retired_at
            await session.commit()
        _active_kid = None
        await _load(settings)
    assert _active_kid is not None
    return _active_kid


def reset_key_cache() -> None:
    """Tests only: forget cached keys (each test database starts empty)."""
    global _active_kid, _last_load
    _keys.clear()
    _active_kid = None
    _last_load = 0.0


async def public_jwks(settings: Settings | None = None) -> dict[str, Any]:
    settings = settings or get_settings()
    await _active_key(settings)
    now = datetime.now(UTC)
    keys = [
        key.jwk
        for key in _keys.values()
        if key.retired_at is None
        or (now - key.retired_at).total_seconds() < RETIRED_KEY_GRACE_SECONDS
    ]
    return {"keys": keys}


async def mint_access_token(
    *,
    user_id: uuid.UUID,
    session_id: uuid.UUID,
    email: str,
    name: str,
    org_id: str | None,
    org_role: str,
    platform_admin: bool,
    settings: Settings | None = None,
) -> tuple[str, int]:
    """A signed access token and its expiry (Unix seconds)."""
    settings = settings or get_settings()
    key = await _active_key(settings)
    now = int(time.time())
    expires = now + settings.auth_access_token_minutes * 60
    claims: dict[str, Any] = {
        "iss": settings.effective_auth_issuer,
        "aud": settings.auth_audience,
        "sub": str(user_id),
        "sid": str(session_id),
        "iat": now,
        "nbf": now - 5,
        "exp": expires,
        "jti": secrets.token_urlsafe(12),
        "email": email,
        "name": name,
        "org_role": org_role,
        "platform_admin": platform_admin,
    }
    if org_id:
        claims["org_id"] = org_id
    token = jwt.encode(claims, key.private_pem, algorithm=ALGORITHM, headers={"kid": key.kid})
    return token, expires


def _kid(token: str) -> str | None:
    try:
        header = json.loads(base64.urlsafe_b64decode(token.split(".")[0] + "=="))
    except (IndexError, ValueError):
        return None
    kid = header.get("kid") if isinstance(header, dict) else None
    return kid if isinstance(kid, str) else None


async def decode_access_token(token: str, settings: Settings | None = None) -> dict[str, Any]:
    """Verify signature, issuer, audience and expiry. Raises ``jwt.InvalidTokenError``.

    This does not check the session; callers must also call ``live_session``.
    """
    settings = settings or get_settings()
    kid = _kid(token)
    if not kid:
        raise jwt.InvalidTokenError("Token has no key id")
    if kid not in _keys and time.monotonic() - _last_load >= RELOAD_INTERVAL_SECONDS:
        async with _lock:
            await _load(settings)
    key = _keys.get(kid)
    if key is None:
        raise jwt.InvalidTokenError("Unknown signing key")
    if key.retired_at is not None:
        age = (datetime.now(UTC) - key.retired_at).total_seconds()
        if age >= RETIRED_KEY_GRACE_SECONDS:
            raise jwt.InvalidTokenError("Signing key is retired")
    return jwt.decode(
        token,
        key.public_key,
        algorithms=[ALGORITHM],
        audience=settings.auth_audience,
        issuer=settings.effective_auth_issuer,
        options={"require": ["exp", "iat", "sub", "sid", "iss", "aud"]},
        leeway=10,
    )
