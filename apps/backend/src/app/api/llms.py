"""Admin LLM registry (`/admin/llms`): the models this workspace's agents can use."""

from __future__ import annotations

import asyncio
import uuid
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field, SecretStr, field_validator
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.credentials import _cipher
from app.auth.dependencies import require_roles
from app.core.settings import Settings, get_settings
from app.credentials.provider import AwsKmsCipher
from app.db.models import Role, TenantLLM
from app.db.session import tenant_session
from app.llms.providers import (
    PROVIDERS,
    ProviderKey,
    build_model,
    check_model_name,
    parse_extra_config,
    provider_catalog,
)
from app.llms.service import (
    LLMRepository,
    TestOutcome,
    check_base_url,
    llm_model_id,
    resolve_key,
    run_test_call,
)
from app.tenancy.context import TenantContext

router = APIRouter(prefix="/admin/llms", tags=["admin-llms"])
AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]
TenantSession = Annotated[AsyncSession, Depends(tenant_session)]
MAX_COST = 100_000


def _clean_nickname(value: str) -> str:
    cleaned = " ".join(value.split())
    if not cleaned:
        raise ValueError("Nickname is required")
    return cleaned


class LLMFields(BaseModel):
    base_url: str | None = Field(default=None, max_length=2048)
    extra_config: dict[str, Any] = Field(default_factory=dict)
    input_cost_per_million: float | None = Field(default=None, ge=0, le=MAX_COST)
    output_cost_per_million: float | None = Field(default=None, ge=0, le=MAX_COST)

    @field_validator("base_url")
    @classmethod
    def blank_url(cls, value: str | None) -> str | None:
        return value.strip() or None if value is not None else None

    @field_validator("extra_config")
    @classmethod
    def valid_extra(cls, value: dict[str, Any]) -> dict[str, Any]:
        return parse_extra_config(value)


class LLMCreateIn(LLMFields):
    nickname: str = Field(min_length=1, max_length=120)
    provider: ProviderKey
    model_name: str = Field(min_length=1, max_length=255)
    api_key: SecretStr | None = Field(default=None, max_length=4096)
    active: bool = True
    is_default: bool = False
    is_lite_default: bool = False

    @field_validator("nickname")
    @classmethod
    def clean_nickname(cls, value: str) -> str:
        return _clean_nickname(value)

    @field_validator("model_name")
    @classmethod
    def clean_model_name(cls, value: str) -> str:
        return check_model_name(value)


class LLMUpdateIn(BaseModel):
    """Provider and model name are fixed once created (agents depend on them)."""

    nickname: str | None = Field(default=None, min_length=1, max_length=120)
    base_url: str | None = Field(default=None, max_length=2048)
    # Blank keeps the stored key; clear_api_key removes it.
    api_key: SecretStr | None = Field(default=None, max_length=4096)
    clear_api_key: bool = False
    extra_config: dict[str, Any] | None = None
    input_cost_per_million: float | None = Field(default=None, ge=0, le=MAX_COST)
    output_cost_per_million: float | None = Field(default=None, ge=0, le=MAX_COST)
    active: bool | None = None
    is_default: bool | None = None
    is_lite_default: bool | None = None

    @field_validator("nickname")
    @classmethod
    def clean_nickname(cls, value: str | None) -> str | None:
        return None if value is None else _clean_nickname(value)

    @field_validator("extra_config")
    @classmethod
    def valid_extra(cls, value: dict[str, Any] | None) -> dict[str, Any] | None:
        return None if value is None else parse_extra_config(value)


class LLMOut(BaseModel):
    id: uuid.UUID
    model_id: str
    nickname: str
    provider: str
    provider_label: str
    model_name: str
    base_url: str | None
    has_api_key: bool
    extra_config: dict[str, Any]
    input_cost_per_million: float | None
    output_cost_per_million: float | None
    active: bool
    is_default: bool
    is_lite_default: bool
    last_tested_at: datetime | None
    last_test_ok: bool | None
    last_test_error: str | None
    usage_count: int
    created_at: datetime
    updated_at: datetime


class LLMTestIn(BaseModel):
    """Test a saved model (llm_id), an unsaved form, or a saved one with edits."""

    llm_id: uuid.UUID | None = None
    provider: ProviderKey | None = None
    model_name: str | None = Field(default=None, max_length=255)
    base_url: str | None = Field(default=None, max_length=2048)
    api_key: SecretStr | None = Field(default=None, max_length=4096)
    extra_config: dict[str, Any] | None = None


class LLMTestOut(BaseModel):
    ok: bool
    reply: str
    error: str | None
    latency_ms: int


def _out(row: TenantLLM, usage: int = 0) -> LLMOut:
    provider = PROVIDERS.get(row.provider)
    return LLMOut(
        id=row.id,
        model_id=llm_model_id(row.id),
        nickname=row.nickname,
        provider=row.provider,
        provider_label=provider.label if provider else row.provider,
        model_name=row.model_name,
        base_url=row.base_url,
        has_api_key=bool(row.encrypted_api_key),
        extra_config=dict(row.extra_config or {}),
        input_cost_per_million=row.input_cost_per_million,
        output_cost_per_million=row.output_cost_per_million,
        active=row.active,
        is_default=row.is_default,
        is_lite_default=row.is_lite_default,
        last_tested_at=row.last_tested_at,
        last_test_ok=row.last_test_ok,
        last_test_error=row.last_test_error,
        usage_count=usage,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


async def _encrypt(settings: Settings, value: str) -> tuple[str, str]:
    cipher = _cipher(settings)
    if isinstance(cipher, AwsKmsCipher):
        envelope = await cipher.aencrypt(value)
    else:
        envelope = await asyncio.to_thread(cipher.encrypt, value)
    return envelope.ciphertext, envelope.key_version


def _decrypt(ciphertext: str, key_version: str) -> str:
    from app.agent_runtime.factory import AgentFactoryService

    return AgentFactoryService._decrypt(ciphertext, key_version)


async def _row(repo: LLMRepository, llm_id: uuid.UUID) -> TenantLLM:
    row = await repo.get(llm_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Model not found")
    return row


async def _usage_one(repo: LLMRepository, row: TenantLLM) -> int:
    return (await repo.usage([row.id]))[row.id]


@router.get("/providers")
async def list_llm_providers(context: AdminContext) -> list[dict[str, Any]]:
    del context
    return provider_catalog()


@router.get("", response_model=list[LLMOut])
async def list_llms(context: AdminContext, session: TenantSession) -> list[LLMOut]:
    repo = LLMRepository(session, context)
    rows = await repo.list()
    usage = await repo.usage([row.id for row in rows])
    return [_out(row, usage.get(row.id, 0)) for row in rows]


@router.post("", response_model=LLMOut, status_code=201)
async def create_llm(
    body: LLMCreateIn,
    context: AdminContext,
    session: TenantSession,
    settings: Annotated[Settings, Depends(get_settings)],
) -> LLMOut:
    repo = LLMRepository(session, context)
    if await repo.get_by_nickname(body.nickname) is not None:
        raise HTTPException(status_code=409, detail="A model with this nickname already exists")
    try:
        await check_base_url(body.provider, body.base_url, settings.allowed_outbound_hosts)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    values: dict[str, Any] = body.model_dump(exclude={"api_key"})
    if not PROVIDERS[body.provider].needs_base_url:
        values["base_url"] = None
    key = body.api_key.get_secret_value().strip() if body.api_key else ""
    if key:
        values["encrypted_api_key"], values["key_version"] = await _encrypt(settings, key)
    try:
        row = await repo.create(values)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except IntegrityError as exc:
        raise HTTPException(
            status_code=409, detail="A model with this nickname already exists"
        ) from exc
    return _out(row)


@router.get("/{llm_id}", response_model=LLMOut)
async def get_llm(llm_id: uuid.UUID, context: AdminContext, session: TenantSession) -> LLMOut:
    repo = LLMRepository(session, context)
    row = await _row(repo, llm_id)
    return _out(row, await _usage_one(repo, row))


@router.patch("/{llm_id}", response_model=LLMOut)
async def update_llm(
    llm_id: uuid.UUID,
    body: LLMUpdateIn,
    context: AdminContext,
    session: TenantSession,
    settings: Annotated[Settings, Depends(get_settings)],
) -> LLMOut:
    repo = LLMRepository(session, context)
    row = await _row(repo, llm_id)
    clearable = {"base_url", "input_cost_per_million", "output_cost_per_million"}
    changes = {
        key: value
        for key, value in body.model_dump(
            exclude_unset=True, exclude={"api_key", "clear_api_key"}
        ).items()
        if value is not None or key in clearable
    }
    if "nickname" in changes and changes["nickname"] != row.nickname:
        if await repo.get_by_nickname(changes["nickname"]) is not None:
            raise HTTPException(status_code=409, detail="A model with this nickname already exists")
    key = body.api_key.get_secret_value().strip() if body.api_key else ""
    if "base_url" in changes:
        if not PROVIDERS[row.provider].needs_base_url:
            changes["base_url"] = None
        try:
            await check_base_url(row.provider, changes["base_url"], settings.allowed_outbound_hosts)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        if (
            changes["base_url"] != row.base_url
            and row.encrypted_api_key
            and not key
            and not body.clear_api_key
        ):
            # A saved key is never sent to a new host without the admin typing it again.
            raise HTTPException(
                status_code=422, detail="Enter the API key again to change the base URL"
            )
    if key:
        changes["encrypted_api_key"], changes["key_version"] = await _encrypt(settings, key)
    elif body.clear_api_key:
        changes["encrypted_api_key"], changes["key_version"] = None, None
    try:
        row = await repo.update(row, changes)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return _out(row, await _usage_one(repo, row))


@router.post("/{llm_id}/duplicate", response_model=LLMOut, status_code=201)
async def duplicate_llm(llm_id: uuid.UUID, context: AdminContext, session: TenantSession) -> LLMOut:
    repo = LLMRepository(session, context)
    source = await _row(repo, llm_id)
    nickname = f"{source.nickname} (copy)"[:120]
    number = 2
    while await repo.get_by_nickname(nickname) is not None:
        nickname = f"{source.nickname} (copy {number})"[:120]
        number += 1
    row = await repo.create(
        {
            "nickname": nickname,
            "provider": source.provider,
            "model_name": source.model_name,
            "base_url": source.base_url,
            "encrypted_api_key": source.encrypted_api_key,
            "key_version": source.key_version,
            "extra_config": dict(source.extra_config or {}),
            "input_cost_per_million": source.input_cost_per_million,
            "output_cost_per_million": source.output_cost_per_million,
            "active": source.active,
        }
    )
    return _out(row)


@router.delete("/{llm_id}", status_code=204)
async def delete_llm(llm_id: uuid.UUID, context: AdminContext, session: TenantSession) -> Response:
    repo = LLMRepository(session, context)
    row = await _row(repo, llm_id)
    try:
        await repo.delete(row)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return Response(status_code=204)


@router.post("/test", response_model=LLMTestOut)
async def test_llm(
    body: LLMTestIn,
    context: AdminContext,
    session: TenantSession,
    settings: Annotated[Settings, Depends(get_settings)],
) -> LLMTestOut:
    """Make one small call with these settings and report what happened."""
    from app.billing.enforcement import require_credits_for_run

    repo = LLMRepository(session, context)
    row = await _row(repo, body.llm_id) if body.llm_id else None
    provider = body.provider or (row.provider if row else None)
    model_name = body.model_name or (row.model_name if row else None)
    if provider is None or not model_name:
        raise HTTPException(status_code=422, detail="Choose a provider and a model name")
    try:
        model_name = check_model_name(model_name)
        extra = (
            parse_extra_config(body.extra_config)
            if body.extra_config is not None
            else dict(row.extra_config or {})
            if row
            else {}
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    base_url = body.base_url if body.base_url is not None else (row.base_url if row else None)
    base_url = (base_url or "").strip() or None
    try:
        await check_base_url(provider, base_url, settings.allowed_outbound_hosts)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    typed_key = body.api_key.get_secret_value().strip() if body.api_key else ""
    # A saved key is only sent where it was saved for: same provider, same base URL.
    stored = (
        (row.encrypted_api_key, row.key_version or "local-v1")
        if row
        and row.encrypted_api_key
        and row.provider == provider
        and (row.base_url or None) == base_url
        and not typed_key
        else None
    )
    if row and row.encrypted_api_key and stored is None and not typed_key:
        if row.provider == provider and (row.base_url or None) != base_url:
            raise HTTPException(
                status_code=422, detail="Enter the API key again to test a different base URL"
            )
    try:
        api_key = typed_key or await resolve_key(
            session, context, provider_key=provider, stored=stored, decrypt=_decrypt
        )
        model = build_model(
            provider,
            model_name=model_name,
            api_key=api_key,
            base_url=base_url,
            extra=extra,
            temperature=None,
        )
    except ValueError as exc:
        outcome = TestOutcome(False, "", str(exc), 0)
    else:
        await require_credits_for_run(session, context, preview=True)
        outcome = await run_test_call(model, secret=api_key)
    if row is not None:
        await repo.record_test(row, ok=outcome.ok, error=outcome.error)
    return LLMTestOut(
        ok=outcome.ok, reply=outcome.reply, error=outcome.error, latency_ms=outcome.latency_ms
    )
