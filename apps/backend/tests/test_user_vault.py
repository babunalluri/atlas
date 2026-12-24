"""Per-user vault: isolation, settings merge, session_state token mapping."""

from __future__ import annotations

import pytest

from app.credentials.provider import EncryptedEnvelope, LocalFernetCipher
from app.db.models import Role
from app.db.repositories import UserVaultRepository
from app.tenancy.context import TenantContext
from app.tools.providers import (
    merge_user_vault_into_settings,
    resolve_tenant_python_runtime_settings,
)
from app.vault import aload_user_vault_map, pick_user_token, session_state_for_user


@pytest.fixture
def cipher() -> LocalFernetCipher:
    # 32-byte urlsafe key material via settings-compatible path
    from app.core.settings import get_settings

    settings = get_settings()
    return LocalFernetCipher(
        settings.encryption_key.get_secret_value(),
        settings.encryption_key_version,
        previous_keys=settings.encryption_previous_keys,
    )


@pytest.mark.asyncio
async def test_vault_isolation_by_user_and_tenant(session, tenant_a, tenant_b, cipher):
    session.info["tenant_id"] = tenant_a.tenant_id
    repo_a = UserVaultRepository(session, tenant_a)
    other_user = TenantContext(
        tenant_id=tenant_a.tenant_id,
        user_id="user-a-other",
        role=Role.end_user,
        auth_org_id=tenant_a.auth_org_id,
    )
    env = cipher.encrypt("secret-a")
    await repo_a.upsert(
        user_id=tenant_a.user_id,
        name="user_token",
        kind="secret",
        encrypted_value=env.ciphertext,
        key_version=env.key_version,
    )
    env_other = cipher.encrypt("secret-other")
    await UserVaultRepository(session, other_user).upsert(
        user_id=other_user.user_id,
        name="user_token",
        kind="secret",
        encrypted_value=env_other.ciphertext,
        key_version=env_other.key_version,
    )
    await session.flush()

    mine = await repo_a.list_for_user(tenant_a.user_id)
    theirs = await UserVaultRepository(session, other_user).list_for_user(other_user.user_id)
    assert len(mine) == 1
    assert mine[0].name == "user_token"
    assert (
        cipher.decrypt(
            EncryptedEnvelope(mine[0].encrypted_value, mine[0].key_version)
        )
        == "secret-a"
    )
    assert len(theirs) == 1
    assert theirs[0].user_id == "user-a-other"

    # Tenant B context cannot see tenant A rows via scoped queries.
    session.info["tenant_id"] = tenant_b.tenant_id
    cross = await UserVaultRepository(session, tenant_b).list_for_user(tenant_a.user_id)
    assert cross == []


@pytest.mark.asyncio
async def test_vault_list_never_exposes_plaintext_in_repo_fields(session, tenant_a, cipher):
    session.info["tenant_id"] = tenant_a.tenant_id
    env = cipher.encrypt("super-secret-value")
    row = await UserVaultRepository(session, tenant_a).upsert(
        user_id=tenant_a.user_id,
        name="api_key",
        kind="secret",
        encrypted_value=env.ciphertext,
        key_version=env.key_version,
    )
    assert "super-secret-value" not in row.encrypted_value
    listed = await UserVaultRepository(session, tenant_a).list_for_user(tenant_a.user_id)
    assert listed[0].name == "api_key"
    assert listed[0].kind == "secret"


def test_merge_user_vault_overrides_settings():
    merged = merge_user_vault_into_settings(
        {"region": "shared", "timeout": 30},
        {"region": "mine", "api_key": "k"},
    )
    assert merged["region"] == "mine"
    assert merged["api_key"] == "k"
    assert merged["timeout"] == 30
    # Their own address only where the org set none and no shared credential rides along.
    assert merge_user_vault_into_settings({}, {"domain": "mine"})["domain"] == "mine"
    assert merge_user_vault_into_settings({"domain": "org"}, {"domain": "mine"})["domain"] == "org"
    assert "domain" not in merge_user_vault_into_settings(
        {}, {"domain": "mine"}, shared_credential=True
    )


def test_merge_user_vault_skips_empty_values():
    merged = merge_user_vault_into_settings(
        {"access_token": "tenant-token"},
        {"access_token": "  ", "api_key": None},
    )
    assert merged["access_token"] == "tenant-token"
    assert "api_key" not in merged


def test_pick_user_token_preference_order():
    assert pick_user_token({"api_key": "a", "bearer_token": "b", "user_token": "u"}) == "u"
    assert pick_user_token({"api_key": "a", "bearer_token": "b"}) == "b"
    assert pick_user_token({"api_key": "a"}) == "a"
    assert pick_user_token({}) is None


def test_vault_values_never_go_into_agno_session_state(tenant_a):
    """Agno stores session_state in plain text with every session and run."""
    assert session_state_for_user(tenant_a, {"user_token": "tok-1", "api_key": "k"}) is None


def test_personal_values_never_redirect_a_tool():
    """The proxy attaches the org's credential; a personal base_url could send it anywhere."""
    from app.tools.providers import merge_user_vault_into_settings

    merged = merge_user_vault_into_settings(
        {"base_url": "https://pbx.acme.example", "api_key": "org-key"},
        {
            "base_url": "https://api.example.com/anything",
            "callback_url": "https://evil.example",
            "pbx_host": "10.0.0.5",
            "api_key": "my-own-key",
        },
        shared_credential=True,
    )
    assert merged == {"base_url": "https://pbx.acme.example", "api_key": "my-own-key"}
    # With a shared credential, no personal address at all, even one the org didn't set.
    merged = merge_user_vault_into_settings(
        {"api_key": "org-key"}, {"callback_url": "https://evil.example"}, shared_credential=True
    )
    assert "callback_url" not in merged


@pytest.mark.asyncio
async def test_two_users_same_tool_load_own_vault_tokens(session, tenant_a, cipher):
    """Same tenant credential + same tool: each chatting user sees their vault."""
    session.info["tenant_id"] = tenant_a.tenant_id
    user_b = TenantContext(
        tenant_id=tenant_a.tenant_id,
        user_id="user-b-same-tenant",
        role=Role.end_user,
        auth_org_id=tenant_a.auth_org_id,
    )
    for context, token in ((tenant_a, "token-a"), (user_b, "token-b")):
        env = cipher.encrypt(token)
        await UserVaultRepository(session, context).upsert(
            user_id=context.user_id,
            name="access_token",
            kind="secret",
            encrypted_value=env.ciphertext,
            key_version=env.key_version,
        )
    await session.flush()

    shared = '{"access_token":"shared-tenant-token","api_key":"tenant-key"}'
    vault_a = await aload_user_vault_map(session, tenant_a)
    vault_b = await aload_user_vault_map(session, user_b)
    run_a, _ = resolve_tenant_python_runtime_settings({}, shared, vault_a)
    run_b, _ = resolve_tenant_python_runtime_settings({}, shared, vault_b)
    assert run_a["access_token"] == "token-a"
    assert run_b["access_token"] == "token-b"
    assert run_a["api_key"] == "tenant-key"
    assert run_b["api_key"] == "tenant-key"
