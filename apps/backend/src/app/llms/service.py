"""Workspace LLMs: storage, defaults, building the Agno model, and test calls."""

from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import AgentStatus, AgentVersion, TeamVersion, TenantLLM
from app.db.repositories import CredentialRepository, TenantRepository
from app.llms.providers import PROVIDERS, build_model
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id
from app.tools.registry import SafeRestClient, UnsafeOutboundRequest

LLM_PREFIX = "llm:"
# Used when a workspace has no default model of its own.
FALLBACK_MODEL_ID = "openai:gpt-4.1-mini"
TEST_TIMEOUT_SECONDS = 30
MAX_ERROR_CHARS = 300


def llm_model_id(llm_id: uuid.UUID) -> str:
    return f"{LLM_PREFIX}{llm_id}"


def parse_llm_model_id(model_id: str) -> uuid.UUID | None:
    """The LLM id in ``llm:<id>``, or None for a platform model id."""
    if not model_id.startswith(LLM_PREFIX):
        return None
    try:
        return uuid.UUID(model_id[len(LLM_PREFIX) :])
    except ValueError as exc:
        raise ValueError("Unknown workspace model") from exc


def in_use_message(count: int) -> str:
    """Why a model in use can't be deleted."""
    versions = (
        "1 agent or team version uses" if count == 1 else f"{count} agent or team versions use"
    )
    return f"{versions} this model. Switch them to another model first, or turn this one off."


class LLMRepository(TenantRepository):
    async def list(self) -> Sequence[TenantLLM]:
        rows = await self.session.scalars(
            self.scoped(select(TenantLLM).order_by(TenantLLM.nickname), TenantLLM)
        )
        return rows.all()

    async def get(self, llm_id: uuid.UUID) -> TenantLLM | None:
        return await self.session.scalar(
            self.scoped(select(TenantLLM).where(TenantLLM.id == llm_id), TenantLLM)
        )

    async def get_by_nickname(self, nickname: str) -> TenantLLM | None:
        return await self.session.scalar(
            self.scoped(select(TenantLLM).where(TenantLLM.nickname == nickname), TenantLLM)
        )

    async def default(self, *, lite: bool = False) -> TenantLLM | None:
        flag = TenantLLM.is_lite_default if lite else TenantLLM.is_default
        return await self.session.scalar(
            self.scoped(select(TenantLLM).where(flag, TenantLLM.active), TenantLLM)
        )

    async def create(self, values: dict[str, Any]) -> TenantLLM:
        flags = {key: bool(values.pop(key, False)) for key in ("is_default", "is_lite_default")}
        row = TenantLLM(
            id=new_id(),
            tenant_id=self.context.tenant_id,
            created_by=self.context.user_id,
            **values,
        )
        self.session.add(row)
        await self.session.flush()
        await self._apply_flags(row, flags)
        await self.audit(
            action="llm.create",
            resource_type="tenant_llm",
            resource_id=str(row.id),
            details={"provider": row.provider, "model": row.model_name},
        )
        return row

    async def update(self, row: TenantLLM, values: dict[str, Any]) -> TenantLLM:
        flags = {
            key: bool(values.pop(key)) for key in ("is_default", "is_lite_default") if key in values
        }
        for key, value in values.items():
            setattr(row, key, value)
        if row.active is False:
            if any(flags.values()):
                raise ValueError("Turn the model on before making it a default")
            # A switched-off model cannot stay the default.
            flags = {"is_default": False, "is_lite_default": False}
        await self.session.flush()
        await self._apply_flags(row, flags)
        await self.audit(
            action="llm.update",
            resource_type="tenant_llm",
            resource_id=str(row.id),
            details={"fields": sorted({*values, *flags})},
        )
        return row

    async def _apply_flags(self, row: TenantLLM, flags: dict[str, bool]) -> None:
        """Defaults are exclusive per workspace: setting one clears the others first."""
        for key, on in flags.items():
            column = getattr(TenantLLM, key)
            if on:
                if not row.active:
                    raise ValueError("Turn the model on before making it a default")
                await self.session.execute(
                    update(TenantLLM)
                    .where(
                        TenantLLM.tenant_id == self.context.tenant_id,
                        TenantLLM.id != row.id,
                        column.is_(True),
                    )
                    .values({key: False})
                )
                await self.session.flush()
            setattr(row, key, on)
        await self.session.flush()
        await self.session.refresh(row)

    async def usage(self, llm_ids: Sequence[uuid.UUID]) -> dict[uuid.UUID, int]:
        """How many agent and team versions (not archived) use each model."""
        if not llm_ids:
            return {}
        wanted = {llm_model_id(item): item for item in llm_ids}
        counts: dict[uuid.UUID, int] = dict.fromkeys(llm_ids, 0)
        for model in (AgentVersion, TeamVersion):
            rows = await self.session.execute(
                select(model.model_id, func.count())
                .where(
                    model.tenant_id == self.context.tenant_id,
                    model.model_id.in_(list(wanted)),
                    model.status != AgentStatus.archived,
                )
                .group_by(model.model_id)
            )
            for model_id, count in rows.all():
                counts[wanted[model_id]] += int(count)
        return counts

    async def delete(self, row: TenantLLM) -> None:
        in_use = (await self.usage([row.id]))[row.id]
        if in_use:
            raise ValueError(in_use_message(in_use))
        await self.session.delete(row)
        await self.session.flush()
        await self.audit(
            action="llm.delete",
            resource_type="tenant_llm",
            resource_id=str(row.id),
            details={"nickname": row.nickname},
        )

    async def record_test(self, row: TenantLLM, *, ok: bool, error: str | None) -> None:
        row.last_tested_at = datetime.now(UTC)
        row.last_test_ok = ok
        row.last_test_error = (error or None) and error[:500]
        await self.session.flush()
        await self.audit(
            action="llm.test",
            resource_type="tenant_llm",
            resource_id=str(row.id),
            details={"ok": ok},
        )


async def default_model_id(session: AsyncSession, context: TenantContext) -> str:
    """The model new agents and teams start with."""
    row = await LLMRepository(session, context).default()
    return llm_model_id(row.id) if row else FALLBACK_MODEL_ID


async def assist_model_id(
    session: AsyncSession, context: TenantContext, requested: str | None
) -> str:
    """The model for AI helpers: the one asked for, else lite default, else default."""
    if requested:
        return requested
    repo = LLMRepository(session, context)
    row = await repo.default(lite=True) or await repo.default()
    return llm_model_id(row.id) if row else FALLBACK_MODEL_ID


async def check_model_choice(session: AsyncSession, context: TenantContext, model_id: str) -> None:
    """Refuse saving an agent or team on a workspace model that is missing or off."""
    llm_id = parse_llm_model_id(model_id)
    if llm_id is None:
        return
    row = await LLMRepository(session, context).get(llm_id)
    if row is None:
        raise ValueError("Unknown workspace model")
    if not row.active:
        raise ValueError(f"The model “{row.nickname}” is turned off")


async def draft_model_id(
    session: AsyncSession, context: TenantContext, model_id: str | None
) -> str:
    """The model a new agent or team draft is saved with (the workspace default if none)."""
    if not model_id:
        return await default_model_id(session, context)
    await check_model_choice(session, context, model_id)
    return model_id


async def check_base_url(provider_key: str, base_url: str | None, allowed_hosts: set[str]) -> None:
    provider = PROVIDERS[provider_key]
    if not provider.needs_base_url:
        return
    if not base_url:
        raise ValueError(f"{provider.label} needs a base URL")
    try:
        await SafeRestClient(allowed_hosts).validate_url(base_url)
    except UnsafeOutboundRequest as exc:
        raise ValueError(str(exc)) from exc


async def resolve_key(
    session: AsyncSession,
    context: TenantContext,
    *,
    provider_key: str,
    stored: tuple[str, str] | None,
    decrypt: Callable[[str, str], str],
) -> str | None:
    """The model's own key, else the workspace's credential for that provider.

    Platform keys are never used for workspace models: those are for the
    platform's own model list, and a workspace must not run any model it
    likes on the platform's account.
    """
    if stored is not None:
        return decrypt(*stored)
    provider = PROVIDERS[provider_key]
    if provider.credential_provider:
        credential = await CredentialRepository(session, context).get_for_provider(
            provider.credential_provider
        )
        if credential is not None:
            return decrypt(credential.encrypted_value, credential.key_version)
    if provider.key_optional:
        return None
    raise ValueError(
        f"No API key for this {provider.label} model: add one to the model "
        "or a workspace credential for the provider"
    )


async def build_llm_model(
    session: AsyncSession,
    context: TenantContext,
    model_id: str,
    *,
    temperature: float | None,
    decrypt: Callable[[str, str], str],
    allowed_hosts: set[str],
) -> Any:
    """The Agno model for ``llm:<id>``, within this workspace only."""
    llm_id = parse_llm_model_id(model_id)
    assert llm_id is not None
    row = await LLMRepository(session, context).get(llm_id)
    if row is None:
        raise ValueError("Unknown workspace model")
    if not row.active:
        raise ValueError(f"The model “{row.nickname}” is turned off")
    # Checked again at run time: the allowlist or DNS may have changed.
    await check_base_url(row.provider, row.base_url, allowed_hosts)
    stored = (
        (row.encrypted_api_key, row.key_version or "local-v1") if row.encrypted_api_key else None
    )
    api_key = await resolve_key(
        session, context, provider_key=row.provider, stored=stored, decrypt=decrypt
    )
    return build_model(
        row.provider,
        model_name=row.model_name,
        api_key=api_key,
        base_url=row.base_url,
        extra=dict(row.extra_config or {}),
        temperature=temperature,
    )


@dataclass
class TestOutcome:
    ok: bool
    reply: str
    error: str | None
    latency_ms: int


def _clean_error(exc: BaseException, secret: str | None) -> str:
    text = str(exc) or type(exc).__name__
    if secret:
        text = text.replace(secret, "***")
    return text[:MAX_ERROR_CHARS]


async def run_test_call(model: Any, *, secret: str | None) -> TestOutcome:
    """One tiny real call. Errors come back trimmed, with the key masked."""
    from agno.agent import Agent

    agent = Agent(model=model, instructions="Reply with the single word OK.", markdown=False)
    started = time.monotonic()
    try:
        result = await asyncio.wait_for(
            agent.arun("Connection test", stream=False), timeout=TEST_TIMEOUT_SECONDS
        )
    except TimeoutError:
        return TestOutcome(
            False,
            "",
            "The model did not answer within 30 seconds",
            int((time.monotonic() - started) * 1000),
        )
    except Exception as exc:  # provider errors are the test result
        return TestOutcome(
            False, "", _clean_error(exc, secret), int((time.monotonic() - started) * 1000)
        )
    latency = int((time.monotonic() - started) * 1000)
    content = getattr(result, "content", None)
    status = str(getattr(result, "status", "") or "").lower()
    if status.endswith("error"):
        return TestOutcome(False, "", _clean_error(Exception(str(content or "")), secret), latency)
    return TestOutcome(True, str(content or "")[:200], None, latency)


def estimate_cost(
    row: TenantLLM | None, input_tokens: int | None, output_tokens: int | None
) -> float | None:
    """Dollars for a run, from the model's price per 1M tokens, when both are known."""
    if row is None or row.input_cost_per_million is None or row.output_cost_per_million is None:
        return None
    if input_tokens is None and output_tokens is None:
        return None
    total = (input_tokens or 0) * row.input_cost_per_million + (
        output_tokens or 0
    ) * row.output_cost_per_million
    return round(total / 1_000_000, 6)
