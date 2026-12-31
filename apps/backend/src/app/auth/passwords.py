"""Password hashing: Argon2id, plus one-time verification of imported Keycloak hashes.

New and changed passwords are always hashed with Argon2id. Accounts imported
from Keycloak keep their PBKDF2 hash until the first successful sign-in, when
it is replaced with an Argon2id hash (``needs_rehash``).
"""

from __future__ import annotations

import base64
import hashlib
import hmac

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError

MIN_PASSWORD_LENGTH = 8
MAX_PASSWORD_LENGTH = 256

# OWASP: Argon2id, 19 MiB+ memory. These are argon2-cffi's RFC 9106 "low memory" values.
_hasher = PasswordHasher(time_cost=3, memory_cost=64 * 1024, parallelism=4)
# Verified when the account doesn't exist, so a missing user costs the same time.
_DUMMY_HASH = _hasher.hash("atlas-timing-equalizer")
LEGACY_PREFIX = "pbkdf2-"
_LEGACY_ALGORITHMS = {"pbkdf2-sha256": "sha256", "pbkdf2-sha512": "sha512", "pbkdf2": "sha1"}


def validate_password(password: str, *, confirm: str | None = None) -> str:
    value = password.strip() if password else ""
    if len(value) < MIN_PASSWORD_LENGTH:
        raise ValueError(f"Password must be at least {MIN_PASSWORD_LENGTH} characters")
    if len(value) > MAX_PASSWORD_LENGTH:
        raise ValueError(f"Password must be at most {MAX_PASSWORD_LENGTH} characters")
    if confirm is not None and value != confirm.strip():
        raise ValueError("Passwords do not match")
    return value


def hash_password(password: str) -> str:
    return _hasher.hash(password)


def legacy_hash(algorithm: str, iterations: int, salt_b64: str, hash_b64: str) -> str:
    """Encode an imported Keycloak PBKDF2 credential for ``verify_password``."""
    if algorithm not in _LEGACY_ALGORITHMS:
        raise ValueError(f"Unsupported password algorithm: {algorithm}")
    return f"{algorithm}${int(iterations)}${salt_b64}${hash_b64}"


def _verify_legacy(stored: str, password: str) -> bool:
    try:
        algorithm, iterations, salt_b64, hash_b64 = stored.split("$", 3)
        digest = _LEGACY_ALGORITHMS[algorithm]
        salt = base64.b64decode(salt_b64)
        expected = base64.b64decode(hash_b64)
        rounds = int(iterations)
    except (KeyError, ValueError):
        return False
    if not 1 <= rounds <= 10_000_000:
        return False
    actual = hashlib.pbkdf2_hmac(digest, password.encode(), salt, rounds, dklen=len(expected))
    return hmac.compare_digest(actual, expected)


def verify_password(stored: str | None, password: str) -> bool:
    """True when ``password`` matches. Always does the full work, even without a hash."""
    if not stored:
        try:
            _hasher.verify(_DUMMY_HASH, password)
        except VerificationError:
            pass
        return False
    if stored.startswith(LEGACY_PREFIX):
        return _verify_legacy(stored, password)
    try:
        return _hasher.verify(stored, password)
    except (VerifyMismatchError, VerificationError, InvalidHashError):
        return False


def needs_rehash(stored: str) -> bool:
    if stored.startswith(LEGACY_PREFIX):
        return True
    try:
        return _hasher.check_needs_rehash(stored)
    except InvalidHashError:
        return True
