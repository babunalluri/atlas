"""Impressions: what an agent or team has learned about one person.

An impression belongs to one agent or team and one person in the workspace. It
holds a short impression of how they like to work, the feedback they've given
on replies, and facts learned from their conversations (or written by an
admin). With the agent's or team's Impressions switch on:

- after that person's runs, a model reads their recent conversation and updates
  the impression, the feedback and the facts (``learn_from_activity``);
- before their next run, all of it is added to the run's context
  (``impression_context``).

Only signed-in members of the workspace get impressions: guests, public embeds
and service accounts are never remembered, since their identity isn't proven.
A person only ever shapes, and is shaped by, their own impression.
"""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from typing import Any

from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logging import get_logger
from app.db.models import (
    AgentConfig,
    AgentVersion,
    AuditEvent,
    ConversationSession,
    Impression,
    ImpressionFact,
    Membership,
    TeamConfig,
    TeamVersion,
)
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id

logger = get_logger(__name__)

TARGET_TYPES = ("agent", "team")
MAX_TEXT = 1000
MAX_FACT = 500
MAX_FACTS = 30
# Learn on a conversation's first run, then every few runs (and after feedback).
LEARN_EVERY_RUNS = 3
MIN_LEARN_GAP = timedelta(seconds=30)
TRANSCRIPT_RUNS = 10
MAX_TRANSCRIPT = 16_000
MAX_CONTEXT = 4000


class ImpressionError(ValueError):
    """A request the person can fix (shown as-is)."""


def now() -> datetime:
    return datetime.now(UTC)


def clean(value: str | None, limit: int) -> str:
    text = "\n".join(" ".join(line.split()) for line in (value or "").strip().splitlines())
    text = "\n".join(line for line in text.split("\n") if line)
    if len(text) > limit:
        raise ImpressionError(f"Keep it to {limit:,} characters")
    return text


def fact_key(text: str) -> str:
    return " ".join(text.lower().split()).rstrip(".")


async def is_member(session: AsyncSession, tenant_id: uuid.UUID, user_id: str) -> bool:
    return (
        await session.scalar(
            select(func.count())
            .select_from(Membership)
            .where(Membership.tenant_id == tenant_id, Membership.user_id == user_id)
        )
        or 0
    ) > 0


def can_be_remembered(context: TenantContext) -> bool:
    """A signed-in person (not a guest, embed visitor or service account)."""
    return context.principal_type == "user" and not context.is_verified_end_user


async def target_name(
    session: AsyncSession, tenant_id: uuid.UUID, target_type: str, target_id: uuid.UUID
) -> str | None:
    model: Any = AgentConfig if target_type == "agent" else TeamConfig
    return await session.scalar(
        select(model.name).where(model.tenant_id == tenant_id, model.id == target_id)
    )


async def impressions_enabled(
    session: AsyncSession, tenant_id: uuid.UUID, target_type: str, version_id: uuid.UUID | None
) -> bool:
    """The switch, read from the version that ran."""
    if version_id is None:
        return False
    model: Any = AgentVersion if target_type == "agent" else TeamVersion
    settings = await session.scalar(
        select(model.settings).where(model.tenant_id == tenant_id, model.id == version_id)
    )
    return bool((settings or {}).get("impressions"))


class ImpressionRepository:
    def __init__(self, session: AsyncSession, context: TenantContext) -> None:
        self.session = session
        self.context = context
        self.tenant_id = context.tenant_id

    def audit(self, action: str, resource_id: str, details: dict[str, Any]) -> None:
        self.session.add(
            AuditEvent(
                id=new_id(),
                tenant_id=self.tenant_id,
                actor_id=self.context.user_id,
                action=action,
                resource_type="impression",
                resource_id=resource_id,
                details=details,
            )
        )

    # -- impressions --

    async def get(self, impression_id: uuid.UUID) -> Impression | None:
        return await self.session.scalar(
            select(Impression).where(
                Impression.tenant_id == self.tenant_id, Impression.id == impression_id
            )
        )

    async def get_for(
        self, target_type: str, target_id: uuid.UUID, user_id: str
    ) -> Impression | None:
        return await self.session.scalar(
            select(Impression).where(
                Impression.tenant_id == self.tenant_id,
                Impression.target_type == target_type,
                Impression.target_id == target_id,
                Impression.user_id == user_id,
            )
        )

    async def search(
        self,
        *,
        user_ids: Sequence[str] | None = None,
        target_ids: Sequence[uuid.UUID] | None = None,
        target_type: str | None = None,
        target_id: uuid.UUID | None = None,
        only_user: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[Impression], int]:
        conditions: list[Any] = [Impression.tenant_id == self.tenant_id]
        if only_user is not None:
            conditions.append(Impression.user_id == only_user)
        if target_type:
            conditions.append(Impression.target_type == target_type)
        if target_id is not None:
            conditions.append(Impression.target_id == target_id)
        if user_ids is not None or target_ids is not None:
            either: list[Any] = []
            if user_ids:
                either.append(Impression.user_id.in_(list(user_ids)))
            if target_ids:
                either.append(Impression.target_id.in_(list(target_ids)))
            if not either:
                return [], 0
            conditions.append(or_(*either))
        total = int(
            await self.session.scalar(
                select(func.count()).select_from(Impression).where(*conditions)
            )
            or 0
        )
        rows = (
            await self.session.scalars(
                select(Impression)
                .where(*conditions)
                .order_by(Impression.updated_at.desc(), Impression.id)
                .limit(limit)
                .offset(offset)
            )
        ).all()
        return list(rows), total

    async def stats(self) -> dict[str, int]:
        base = (
            select(func.count())
            .select_from(Impression)
            .where(Impression.tenant_id == self.tenant_id)
        )
        total = int(await self.session.scalar(base) or 0)
        with_impression = int(
            await self.session.scalar(base.where(Impression.impression != "")) or 0
        )
        with_feedback = int(await self.session.scalar(base.where(Impression.feedback != "")) or 0)
        recent = int(
            await self.session.scalar(
                base.where(Impression.updated_at >= now() - timedelta(days=7))
            )
            or 0
        )
        facts = int(
            await self.session.scalar(
                select(func.count())
                .select_from(ImpressionFact)
                .where(ImpressionFact.tenant_id == self.tenant_id)
            )
            or 0
        )
        return {
            "total": total,
            "with_impression": with_impression,
            "with_feedback": with_feedback,
            "recent": recent,
            "facts": facts,
        }

    async def fact_counts(self, impression_ids: Sequence[uuid.UUID]) -> dict[uuid.UUID, int]:
        if not impression_ids:
            return {}
        rows = await self.session.execute(
            select(ImpressionFact.impression_id, func.count())
            .where(
                ImpressionFact.tenant_id == self.tenant_id,
                ImpressionFact.impression_id.in_(list(impression_ids)),
            )
            .group_by(ImpressionFact.impression_id)
        )
        return {impression_id: int(count) for impression_id, count in rows.all()}

    async def create(
        self,
        *,
        target_type: str,
        target_id: uuid.UUID,
        user_id: str,
        impression: str = "",
        feedback: str = "",
    ) -> Impression:
        if target_type not in TARGET_TYPES:
            raise ImpressionError("Choose an agent or a team")
        if await target_name(self.session, self.tenant_id, target_type, target_id) is None:
            raise LookupError(f"That {target_type} doesn't exist")
        if not await is_member(self.session, self.tenant_id, user_id):
            raise LookupError("That person isn't in this workspace")
        if await self.get_for(target_type, target_id, user_id) is not None:
            raise ImpressionError(f"This {target_type} already has an impression of that person")
        row = Impression(
            id=new_id(),
            tenant_id=self.tenant_id,
            target_type=target_type,
            target_id=target_id,
            user_id=user_id,
            impression=clean(impression, MAX_TEXT),
            feedback=clean(feedback, MAX_TEXT),
            created_by=self.context.user_id,
        )
        self.session.add(row)
        await self.session.flush()
        await self.session.refresh(row)
        return row

    async def update(
        self, row: Impression, *, impression: str | None, feedback: str | None
    ) -> Impression:
        if impression is not None:
            row.impression = clean(impression, MAX_TEXT)
        if feedback is not None:
            row.feedback = clean(feedback, MAX_TEXT)
        row.updated_at = now()
        await self.session.flush()
        await self.session.refresh(row)
        return row

    async def delete(self, row: Impression) -> None:
        await self.session.delete(row)
        await self.session.flush()

    # -- facts --

    async def facts(self, impression_id: uuid.UUID) -> list[ImpressionFact]:
        return list(
            (
                await self.session.scalars(
                    select(ImpressionFact)
                    .where(
                        ImpressionFact.tenant_id == self.tenant_id,
                        ImpressionFact.impression_id == impression_id,
                    )
                    .order_by(ImpressionFact.updated_at.desc(), ImpressionFact.id)
                )
            ).all()
        )

    async def get_fact(self, impression_id: uuid.UUID, fact_id: uuid.UUID) -> ImpressionFact | None:
        return await self.session.scalar(
            select(ImpressionFact).where(
                ImpressionFact.tenant_id == self.tenant_id,
                ImpressionFact.impression_id == impression_id,
                ImpressionFact.id == fact_id,
            )
        )

    async def add_fact(
        self,
        row: Impression,
        text: str,
        *,
        origin: str = "manual",
        source_activity_id: uuid.UUID | None = None,
    ) -> ImpressionFact:
        fact = clean(text, MAX_FACT)
        if not fact:
            raise ImpressionError("Write the fact")
        existing = await self.facts(row.id)
        if any(fact_key(item.fact) == fact_key(fact) for item in existing):
            raise ImpressionError("That fact is already there")
        if len(existing) >= MAX_FACTS:
            raise ImpressionError(
                f"An impression keeps at most {MAX_FACTS} facts: remove one first"
            )
        item = ImpressionFact(
            id=new_id(),
            tenant_id=self.tenant_id,
            impression_id=row.id,
            fact=fact,
            origin=origin,
            source_activity_id=source_activity_id,
            created_by=self.context.user_id,
        )
        self.session.add(item)
        row.updated_at = now()
        await self.session.flush()
        await self.session.refresh(item)
        return item

    async def update_fact(self, fact: ImpressionFact, text: str) -> ImpressionFact:
        cleaned = clean(text, MAX_FACT)
        if not cleaned:
            raise ImpressionError("Write the fact")
        fact.fact = cleaned
        fact.origin = "manual"  # an admin's wording now
        fact.updated_at = now()
        await self.session.flush()
        await self.session.refresh(fact)
        return fact

    async def delete_fact(self, fact: ImpressionFact) -> None:
        await self.session.delete(fact)
        await self.session.flush()


# ---- using an impression in a run ------------------------------------------------------------


def context_text(row: Impression, facts: Sequence[ImpressionFact]) -> str | None:
    """The block added to a run's context, or None when there's nothing to say."""
    parts: list[str] = []
    if row.impression.strip():
        parts.append(f"Impression: {row.impression.strip()}")
    if row.feedback.strip():
        parts.append(f"Their feedback on your earlier replies: {row.feedback.strip()}")
    if facts:
        parts.append("Facts:\n" + "\n".join(f"- {item.fact}" for item in facts))
    if not parts:
        return None
    body = "\n".join(parts)
    if len(body) > MAX_CONTEXT:
        body = body[:MAX_CONTEXT].rsplit("\n", 1)[0]
    return (
        "<about_this_person>\n"
        "What you learned about the person you're talking to in earlier conversations. "
        "Use it to tailor your reply (tone, detail, what they already know); don't recite it "
        "unless they ask, and if they now say something different, believe what they say now.\n"
        f"{body}\n"
        "</about_this_person>"
    )


async def impression_context(
    session: AsyncSession, context: TenantContext, target_type: str, target_id: uuid.UUID
) -> str | None:
    """Context for this person's run of an agent or team. Never fails a run."""
    if not can_be_remembered(context):
        return None
    try:
        repo = ImpressionRepository(session, context)
        row = await repo.get_for(target_type, target_id, context.user_id)
        if row is None:
            return None
        return context_text(row, await repo.facts(row.id))
    except Exception:  # noqa: BLE001 - impressions must never stop a run
        logger.warning("impression_context_unavailable", target_type=target_type)
        return None


def join_context(*blocks: str | None) -> str | None:
    text = "\n\n".join(block for block in blocks if block and block.strip())
    return text or None


# ---- learning --------------------------------------------------------------------------------


class LearnedImpression(BaseModel):
    impression: str = Field(default="", max_length=4000)
    feedback: str = Field(default="", max_length=4000)
    new_facts: list[str] = Field(default_factory=list)
    outdated_facts: list[int] = Field(default_factory=list)


LEARN_INSTRUCTIONS = """\
You keep an AI {kind} called "{name}" up to date on one person it talks to, so
it can serve them better next time. You get what it knew so far and their
latest conversation. Answer:

- impression: at most 3 sentences on how this person likes to work with the
  {kind}: their role or situation, preferred tone and level of detail, recurring
  needs. Keep what still holds from the current impression and refine it.
  Under {limit} characters. Empty if nothing is known yet.
- feedback: what they liked or disliked about the {kind}'s replies, from their
  thumbs up or down, comments and corrections. Keep earlier feedback that still
  applies. Under {limit} characters. Empty if none.
- new_facts: up to 5 short, durable facts about the person that would help
  later (for example "Manages the Pune warehouse", "Prefers answers in Hindi").
  Only facts they stated or clearly showed. Not passwords, card or ID numbers,
  health, religion, politics, sexuality or other sensitive details, and nothing
  about other people. Don't repeat known facts.
- outdated_facts: the numbers of known facts this conversation shows are no
  longer true.
Write in the language of the conversation. Never invent anything.
"""


async def run_learning(
    session: AsyncSession,
    context: TenantContext,
    *,
    model_id: str | None,
    instructions: str,
    prompt: str,
) -> LearnedImpression:
    """One model call. Tests replace this function."""
    from app.teams import assist as team_assist

    return await team_assist.run_structured(
        session,
        context,
        model_id=model_id,
        instructions=instructions,
        prompt=prompt,
        schema=LearnedImpression,
    )


def transcript(detail: Any, user_id: str) -> str:
    """The person's latest runs and their own feedback, newest kept when long."""
    parts: list[str] = []
    for run in list(detail.runs)[-TRANSCRIPT_RUNS:]:
        lines = [f"Person: {run.message or '(no message)'}"]
        if run.reply:
            lines.append(f"Reply: {run.reply}")
        if run.error:
            lines.append(f"Error: {run.error}")
        parts.append("\n".join(lines))
    for item in detail.feedback:
        if item.user_id != user_id:
            continue
        verdict = "thumbs up" if item.rating > 0 else "thumbs down"
        parts.append(f"Their feedback: {verdict}" + (f" — {item.comment}" if item.comment else ""))
    text = "\n\n".join(parts)
    return text[-MAX_TRANSCRIPT:] if len(text) > MAX_TRANSCRIPT else text


def due(row: Impression | None, activity: ConversationSession, *, now_please: bool) -> bool:
    """Learn on a conversation's first run, every few runs after, or when asked now.

    Asked now (new feedback, or an admin) still waits out MIN_LEARN_GAP, so a
    burst of events costs one model call.
    """
    if row is None:
        return True
    if row.learned_at is not None and now() - _aware(row.learned_at) < MIN_LEARN_GAP:
        return now_please and row.learned_session_id != activity.id
    if now_please or row.learned_session_id != activity.id:
        return True
    return activity.run_count - row.learned_run_count >= LEARN_EVERY_RUNS


def _aware(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=UTC)


async def learn_from_activity(
    session: AsyncSession,
    context: TenantContext,
    activity: ConversationSession,
    *,
    now_please: bool = False,
    respect_switch: bool = True,
    model_id: str | None = None,
) -> Impression | None:
    """Update the impression of the activity's person. None when nothing was learned.

    ``respect_switch=False`` is for an admin asking explicitly; runs and feedback
    only learn when the agent's or team's Impressions switch is on.
    """
    from app.api.activities import build_activity_detail

    target_type = activity.target_type
    if target_type not in TARGET_TYPES:
        return None
    target_id = activity.agent_config_id if target_type == "agent" else activity.team_config_id
    version_id = activity.agent_version_id if target_type == "agent" else activity.team_version_id
    if target_id is None:
        return None
    tenant_id = context.tenant_id
    if respect_switch and not await impressions_enabled(
        session, tenant_id, target_type, version_id
    ):
        return None
    user_id = activity.user_id
    if not await is_member(session, tenant_id, user_id):
        return None
    name = await target_name(session, tenant_id, target_type, target_id)
    if name is None:
        return None
    repo = ImpressionRepository(session, context)
    row = await repo.get_for(target_type, target_id, user_id)
    if not due(row, activity, now_please=now_please):
        return None
    detail = await build_activity_detail(session, context, activity)
    text = transcript(detail, user_id)
    if not text.strip():
        return None
    facts = await repo.facts(row.id) if row else []
    known = "\n".join(f"{index}. {item.fact}" for index, item in enumerate(facts, start=1))
    prompt = (
        f"Current impression: {(row.impression if row else '') or '(none yet)'}\n"
        f"Current feedback: {(row.feedback if row else '') or '(none yet)'}\n"
        f"Known facts:\n{known or '(none yet)'}\n\n"
        f"Latest conversation:\n{text}"
    )
    learned = await run_learning(
        session,
        context,
        model_id=model_id,
        instructions=LEARN_INSTRUCTIONS.format(kind=target_type, name=name, limit=MAX_TEXT),
        prompt=prompt,
    )
    if row is None:
        row = Impression(
            id=new_id(),
            tenant_id=tenant_id,
            target_type=target_type,
            target_id=target_id,
            user_id=user_id,
            created_by="learning",
        )
        session.add(row)
        await session.flush()
    row.impression = _trim(learned.impression)
    row.feedback = _trim(learned.feedback)
    # Outdated facts go only if they were learned: an admin's facts stay until an admin edits them.
    gone = {
        number
        for number in learned.outdated_facts
        if 1 <= number <= len(facts) and facts[number - 1].origin == "learned"
    }
    for number in gone:
        await session.delete(facts[number - 1])
    removed = len(gone)
    kept = [item for index, item in enumerate(facts, start=1) if index not in gone]
    seen = {fact_key(item.fact) for item in kept}
    added = 0
    for raw in learned.new_facts[:5]:
        fact = " ".join(str(raw).split())[:MAX_FACT]
        if not fact or fact_key(fact) in seen:
            continue
        seen.add(fact_key(fact))
        session.add(
            ImpressionFact(
                id=new_id(),
                tenant_id=tenant_id,
                impression_id=row.id,
                fact=fact,
                origin="learned",
                source_activity_id=activity.id,
                created_by="learning",
            )
        )
        added += 1
    await session.flush()
    # Keep the newest facts when over the cap (an admin's facts are kept first).
    current = await repo.facts(row.id)
    if len(current) > MAX_FACTS:
        learned_only = [item for item in current if item.origin == "learned"]
        for item in learned_only[::-1][: len(current) - MAX_FACTS]:
            await session.delete(item)
    row.learned_session_id = activity.id
    row.learned_run_count = activity.run_count
    row.learned_at = now()
    row.updated_at = now()
    session.add(
        AuditEvent(
            id=new_id(),
            tenant_id=tenant_id,
            actor_id=context.user_id,
            action="impression.learn",
            resource_type="impression",
            resource_id=str(row.id),
            details={
                "activity_id": str(activity.id),
                "facts_added": added,
                "facts_removed": removed,
            },
        )
    )
    await session.flush()
    await session.refresh(row)
    return row


def _trim(value: str) -> str:
    text = " ".join(value.split())
    if len(text) <= MAX_TEXT:
        return text
    cut = text[:MAX_TEXT]
    return cut.rsplit(" ", 1)[0] if " " in cut else cut


async def learn_after_run(
    context: TenantContext,
    external_session_id: str,
    *,
    team_event: bool = False,
    feedback: bool = False,
) -> None:
    """Background job after a completed run: learn if the switch is on and it's due.

    ``team_event`` says the run that ended was the team's own (not one of its
    members'), so a team conversation learns once per run.
    """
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
            logger.warning("impression_learning_failed", error=str(exc)[:300])
