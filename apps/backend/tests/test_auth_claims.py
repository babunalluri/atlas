"""Claim helpers used when reading access-token payloads."""

from __future__ import annotations

from app.auth.dependencies import (
    AuthClaims,
    _email_from_payload,
    _flatten_oidc_payload,
    _role,
)
from app.db.models import Role


def test_flatten_nested_org_claims():
    flat = _flatten_oidc_payload(
        {"sub": "u1", "o": {"id": "org_demo_acme", "rol": "admin"}}
    )
    assert flat["org_id"] == "org_demo_acme"
    assert flat["org_role"] == "admin"


def test_flatten_multivalued_org_claims():
    flat = _flatten_oidc_payload(
        {
            "sub": "u1",
            "org_id": ["org_demo_acme", "org_other"],
            "org_role": ["org:member", "org:admin"],
        }
    )
    assert flat["org_id"] == "org_demo_acme"
    # Privilege-aware: admin wins over member regardless of order.
    assert flat["org_role"] == "org:admin"


def test_flatten_org_role_prefers_admin_when_member_first():
    flat = _flatten_oidc_payload(
        {"sub": "u1", "org_id": "org_x", "org_role": ["org:member", "org:admin"]}
    )
    assert flat["org_role"] == "org:admin"


def test_email_from_preferred_username():
    assert (
        _email_from_payload({"preferred_username": "ops@acme.atlas.local"})
        == "ops@acme.atlas.local"
    )
    assert _email_from_payload({"email": "Admin@Atlas.local"}) == "admin@atlas.local"
    assert _email_from_payload({"preferred_username": "not-an-email"}) is None


def test_role_platform_admin_and_org_admin():
    assert (
        _role(AuthClaims(sub="a", org_id="org_x", platform_admin="true"))
        == Role.platform_admin
    )
    assert (
        _role(AuthClaims(sub="a", org_id="org_x", org_role="org:admin"))
        == Role.tenant_admin
    )
    assert _role(AuthClaims(sub="a", org_id="org_x", org_role="org:member")) == Role.end_user
