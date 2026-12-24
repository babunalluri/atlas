"""Learning: after a run, pull people, things and facts out of the conversation into a group.

Runs in the background once a run is saved, when the agent's or team's
**Memory learning** switch is on. It reads a short excerpt (the group's
evidence limits), shows the model what the group already knows that is close
to it, and asks for new facts in the group's extraction prompt. Then:

- facts about the person are kept as their personal facts;
- facts that would help everyone are kept personal too, with a share request an
  admin approves or rejects (so nobody's conversation changes what others hear);
- the person's own learned facts the conversation shows are no longer true are
  marked outdated (kept for history); a shared fact is only ever replaced
  through an approved request.

Nothing here can fail or slow the person's run.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any, Literal

from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logging import get_logger
from app.db.models import (
    AgentVersion,
    ConversationSession,
    MemoryFact,
    MemoryGroup,
    MemoryIngest,
    TeamVersion,
)
from app.memory.service import (
    MemoryProblem,
    MemoryRepository,
    can_be_remembered,
    clean_fact,
    now,
)
from app.memory.settings import GroupSettings
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id

logger = get_logger(__name__)

MIN_LEARN_GAP = timedelta(seconds=30)
MAX_NEW_FACTS = 10
MAX_KNOWN = 30
TARGET_TYPES = ("agent", "team")


class LearnedEntity(BaseModel):
    name: str = Field(max_length=200)
    kind: str = Field(default="other", max_length=32)
    summary: str = Field(default="", max_length=500)


class LearnedFact(BaseModel):
    fact: str = Field(max_length=2000)
    kind: str = Field(default="other", max_length=32)
    subject: str = Field(default="", max_length=200)
    relation: str = Field(default="", max_length=64)
    object: str = Field(default="", max_length=200)
    about: Literal["person", "everyone"] = "person"
    replaces: int | None = None


class LearnedMemory(BaseModel):
    entities: list[LearnedEntity] = Field(default_factory=list)
    facts: list[LearnedFact] = Field(default_factory=list)
    outdated: list[int] = Field(default_factory=list)


ANSWER_FORMAT = """
Answer with:
- entities: the people, organisations, products, places, projects or ideas the
  new facts are about (name, kind, a one-line summary).
- facts: at most {limit} new facts. For each: the sentence, its kind
  (preference, correction, decision, procedure, outcome or other), and when it
  links two entities, subject, relation (snake_case, like works_at) and object.
  about: "person" when it is about this person or only matters to them,
  "everyone" when it would help anyone using this team. replaces: the number of
  a known fact it corrects, if any.
- outdated: numbers of known facts the conversation shows are no longer true.
Don't repeat known facts. Write facts in the language of the conversation.
Answer with empty lists when nothing is worth remembering.
"""


async def run_extraction(
    session: AsyncSession,
    context: TenantContext,
    *,
    instructions: str,
    prompt: str,
    settings: GroupSettings,
) -> LearnedMemory:
    """One model call with the group's temperature and token limit. Tests replace this."""
    from agno.agent import Agent

    from app.agent_runtime.factory import AgentFactoryService, _supported_kwargs
    from app.llms.service import assist_model_id

    model_id = await assist_model_id(session, context, None)
    factory = AgentFactoryService(session, context)
    model = await factory._build_model(  # noqa: SLF001
        SimpleNamespace(model_id=model_id, temperature=settings.temperature)  # type: ignore[arg-type]
    )
    for name in ("max_tokens", "max_completion_tokens"):
        if hasattr(model, name):
            setattr(model, name, settings.max_response_tokens)
            break
    agent = Agent(
        **_supported_kwargs(
            Agent,
            {
                "model": model,
                "instructions": instructions,
                "output_schema": LearnedMemory,
                "markdown": False,
                "telemetry": False,
            },
        )
    )
    result = await agent.arun(prompt)
    content = getattr(result, "content", None)
    if isinstance(content, LearnedMemory):
        return content
    if isinstance(content, dict):
        return LearnedMemory.model_validate(content)
    if isinstance(content, str):
        return LearnedMemory.model_validate_json(content)
    raise ValueError("The model did not return a usable answer")


def _cut(text: str | None, limit: int) -> str:
    value = (text or "").strip()
    return value if len(value) <= limit else value[: max(0, limit - 1)].rstrip() + "…"


def excerpt(detail: Any, settings: GroupSettings) -> str:
    """The latest messages (and their tool results), within the group's evidence limits."""
    messages: list[str] = []
    for run in detail.runs:
        messages.append(
            f"Person: {_cut(run.message or '(no message)', settings.chars_per_message)}"
        )
        reply_lines: list[str] = []
        if settings.tool_results_per_message:
            tools = [
                step
                for step in (run.steps or [])
                if step.kind == "tool" and (step.result or step.error)
            ][-settings.tool_results_per_message :]
            for step in tools:
                result = step.result if step.result else f"error: {step.error}"
                reply_lines.append(
                    f"[Tool {step.tool_name or step.name} returned (untrusted): "
                    f"{_cut(result, settings.chars_per_tool_result)}]"
                )
        if run.reply:
            reply_lines.append(_cut(run.reply, settings.chars_per_message))
        elif run.error:
            reply_lines.append(f"(failed: {_cut(run.error, 300)})")
        if reply_lines:
            messages.append("Assistant: " + "\n".join(reply_lines))
    kept: list[str] = []
    used = 0
    for message in reversed(messages[-settings.recent_messages :]):
        if used + len(message) > settings.total_excerpt_chars:
            if not kept:
                kept.append(_cut(message, settings.total_excerpt_chars))
            break
        kept.append(message)
        used += len(message) + 2
    return "\n\n".join(reversed(kept))


async def switches(
    session: AsyncSession, tenant_id: uuid.UUID, activity: ConversationSession
) -> dict[str, Any]:
    """The memory settings of the version that ran."""
    version_id = (
        activity.agent_version_id if activity.target_type == "agent" else activity.team_version_id
    )
    if version_id is None:
        return {}
    model: Any = AgentVersion if activity.target_type == "agent" else TeamVersion
    settings = await session.scalar(
        select(model.settings).where(model.tenant_id == tenant_id, model.id == version_id)
    )
    return dict(settings or {})


def _group_id(raw: Any) -> uuid.UUID | None:
    try:
        return uuid.UUID(str(raw)) if raw else None
    except ValueError:
        return None


def _aware(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=UTC)


async def learn_from_activity(
    session: AsyncSession,
    context: TenantContext,
    activity: ConversationSession,
    *,
    now_please: bool = False,
    group: MemoryGroup | None = None,
) -> dict[str, int] | None:
    """Learn into the group from the activity's latest messages; None when nothing ran."""
    from app.api.activities import build_activity_detail
    from app.impressions.service import is_member

    if activity.target_type not in TARGET_TYPES:
        return None
    tenant_id = context.tenant_id
    repo = MemoryRepository(session, context)
    if group is None:
        values = await switches(session, tenant_id, activity)
        if not values.get("memory_learning"):
            return None
        group = await repo.resolve(_group_id(values.get("memory_group_id")))
        if group is None:
            return None
    user_id = activity.user_id
    if not await is_member(session, tenant_id, user_id):
        return None
    ingest = await session.scalar(
        select(MemoryIngest).where(
            MemoryIngest.tenant_id == tenant_id,
            MemoryIngest.group_id == group.id,
            MemoryIngest.activity_id == activity.id,
        )
    )
    if ingest is not None:
        if ingest.learned_at is not None and now() - _aware(ingest.learned_at) < MIN_LEARN_GAP:
            return None
        if not now_please and activity.run_count <= ingest.learned_run_count:
            return None
    settings = repo.settings_of(group)
    detail = await build_activity_detail(session, context, activity)
    text = excerpt(detail, settings)
    if not text.strip():
        return None
    known = await repo.rank(
        group, text, user_id=user_id, limit=MAX_KNOWN, max_chars=12_000, within=True
    )
    listed = [item.fact for item in known]
    known_text = "\n".join(
        f"{number}. {row.fact}" + (" (shared)" if row.scope == "shared" else "")
        for number, row in enumerate(listed, start=1)
    )
    prompt = f"Known facts:\n{known_text or '(none yet)'}\n\nConversation:\n{text}"
    instructions = settings.extraction_prompt + "\n" + ANSWER_FORMAT.format(limit=MAX_NEW_FACTS)
    learned = await run_extraction(
        session, context, instructions=instructions, prompt=prompt, settings=settings
    )
    target_id = (
        activity.agent_config_id if activity.target_type == "agent" else activity.team_config_id
    )
    summaries = {item.name.strip().lower(): item for item in learned.entities}
    added = requested = outdated = 0

    for number in dict.fromkeys(learned.outdated):
        if not 1 <= number <= len(listed):
            continue
        row = listed[number - 1]
        # Only the person's own learned facts; shared facts change through requests.
        if row.scope == "personal" and row.owner_user_id == user_id and row.origin == "learned":
            await repo.mark_outdated(row, by=f"learning:{activity.id}", audit=False)
            outdated += 1

    for item in learned.facts[:MAX_NEW_FACTS]:
        try:
            fact = clean_fact(item.fact)
        except MemoryProblem:
            continue
        replaces: MemoryFact | None = None
        if item.replaces is not None and 1 <= item.replaces <= len(listed):
            replaces = listed[item.replaces - 1]
        for name in (item.subject, item.object):
            info = summaries.get(name.strip().lower()) if name else None
            if info is not None:
                await repo.entity(group, info.name, info.kind, info.summary)
        share = item.about == "everyone"
        try:
            await repo.add_fact(
                group,
                text=fact,
                kind=item.kind,
                subject=item.subject,
                relation=item.relation,
                obj=item.object,
                scope="personal",
                owner=user_id,
                origin="learned",
                source_type=activity.target_type,
                source_id=target_id,
                source_activity_id=activity.id,
                request_share=share,
                replaces=replaces,
                audit=False,
            )
        except MemoryProblem:
            continue  # already known, or the group is full
        if (
            replaces is not None
            and replaces.scope == "personal"
            and replaces.owner_user_id == user_id
        ):
            await repo.mark_outdated(replaces, by=f"learning:{activity.id}", audit=False)
            outdated += 1
        added += 1
        requested += int(share)

    if ingest is None:
        ingest = MemoryIngest(
            id=new_id(),
            tenant_id=tenant_id,
            group_id=group.id,
            activity_id=activity.id,
            user_id=user_id,
        )
        session.add(ingest)
    ingest.learned_run_count = activity.run_count
    ingest.learned_at = now()
    ingest.facts_added = (ingest.facts_added or 0) + added
    repo.audit(
        "memory.learn",
        "memory_group",
        group.id,
        {
            "group_id": str(group.id),
            "activity_id": str(activity.id),
            "facts_added": added,
            "share_requests": requested,
            "facts_outdated": outdated,
        },
    )
    await session.flush()
    await _embed_new(session, context, repo, group)
    return {"added": added, "requested": requested, "outdated": outdated}


async def _embed_new(
    session: AsyncSession, context: TenantContext, repo: MemoryRepository, group: MemoryGroup
) -> None:
    from app.training.service import embedder_for

    try:
        embedder = await embedder_for(session, context)
        if embedder.available:
            async with session.begin_nested():
                await repo.embed_missing(group, embedder)
    except Exception:  # noqa: BLE001 - recall falls back to keywords
        logger.info("memory_embedding_skipped")


async def learn_after_run(
    context: TenantContext,
    external_session_id: str,
    *,
    team_event: bool = False,
    feedback: bool = False,
) -> None:
    """Background job after a completed run (or new feedback)."""
    from app.billing.service import BillingService
    from app.db import session as db_session
    from app.db.repositories import SessionRepository

    if not can_be_remembered(context):
        return
    async with db_session.SessionFactory() as session, session.begin():
        await db_session.apply_tenant_guc(session, context.tenant_id)
        activity = await SessionRepository(session, context).get_by_external(external_session_id)
        if activity is None or activity.user_id != context.user_id:
            return
        if activity.target_type == "team" and not (team_event or feedback):
            return
        values = await switches(session, context.tenant_id, activity)
        if not values.get("memory_learning"):
            return
        from app.organizations.features import feature_on

        if not await feature_on(context.tenant_id, "memory"):
            return
        try:
            await BillingService(session, context).assert_can_run(
                tenant_id=context.tenant_id,
                user_id=context.user_id,
                admin_preview=False,
                scheduler=False,
            )
        except Exception:  # noqa: BLE001 - no credits: learning waits for a later run
            return
        try:
            async with session.begin_nested():
                await learn_from_activity(session, context, activity, now_please=feedback)
        except Exception as exc:  # noqa: BLE001 - learning never affects the person's run
            logger.warning("memory_learning_failed", error=str(exc)[:300])
