"""Training: learn from real conversations, then guide future runs with what was learned.

1. An admin picks an agent or team and one of its activities, and runs an
   *analysis*: the workspace's own model reads the conversation (with any
   thumbs up/down people gave) and drafts up to five *training examples*: a
   question someone could ask again, the answer the agent or team should give
   (corrected where the conversation went wrong) and a line of guidance.
2. Examples start as drafts. An admin reviews, edits and approves them; they
   can also be written by hand.
3. Approved examples guide runs: when a run starts, the few examples whose
   questions are closest to the person's message are added to the agent's or
   team's context (Agno's knowledge references), see ``app.training.runtime``.

Examples are found by meaning (pgvector embeddings of the question, made with
the workspace's OpenAI credential) and, when there's no embedding, by keywords.
"""

from __future__ import annotations

import hashlib
import re
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from math import sqrt
from typing import Any, Literal

from pydantic import BaseModel, Field
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.logging import get_logger
from app.core.settings import get_settings
from app.db.models import (
    AgentConfig,
    AuditEvent,
    ConversationSession,
    TeamConfig,
    TrainingAnalysis,
    TrainingExample,
    TrainingSettings,
)
from app.knowledge.embeddings import EmbeddingService
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id

logger = get_logger(__name__)

TargetType = Literal["agent", "team"]
TARGET_TYPES: tuple[str, ...] = ("agent", "team")
STATUSES: tuple[str, ...] = ("draft", "approved")
MAX_QUESTION = 4000
MAX_ANSWER = 12_000
MAX_GUIDANCE = 2000
MAX_PER_ANALYSIS = 5
MAX_TRANSCRIPT = 40_000
MAX_EMBED_BATCH = 100
SCAN_LIMIT = 2000
# Minimum similarity for an example to guide a run (cosine for embeddings, term overlap else).
VECTOR_MIN = 0.35
KEYWORD_MIN = 0.34

_TERM = re.compile(r"[a-z0-9]{3,}")
_STOP = {
    "the", "and", "for", "you", "your", "what", "how", "can", "with", "this", "that",
    "are", "have", "from", "please", "would", "about", "could", "will", "into", "there",
    "they", "them", "when", "where", "which", "who", "why", "does", "did", "was", "were",
}  # fmt: skip


class TrainingError(ValueError):
    """A request Atlas refuses; the message is safe to show."""


def now() -> datetime:
    return datetime.now(UTC)


def question_hash(question: str) -> str:
    return hashlib.sha256(question.strip().encode()).hexdigest()


def terms(text: str) -> set[str]:
    return {term for term in _TERM.findall(text.lower()) if term not in _STOP}


def keyword_score(query_terms: set[str], text: str) -> float:
    if not query_terms:
        return 0.0
    return len(query_terms & terms(text)) / len(query_terms)


def cosine(left: Sequence[float], right: Sequence[float]) -> float:
    if not left or len(left) != len(right):
        return 0.0
    left_norm = sqrt(sum(value * value for value in left))
    right_norm = sqrt(sum(value * value for value in right))
    if not left_norm or not right_norm:
        return 0.0
    return sum(a * b for a, b in zip(left, right, strict=True)) / (left_norm * right_norm)


def clean_text(value: str | None, limit: int, what: str, *, required: bool = True) -> str:
    text = (value or "").strip()
    if required and not text:
        raise TrainingError(f"The {what} is empty")
    if len(text) > limit:
        raise TrainingError(f"The {what} is longer than {limit:,} characters")
    return text


async def embedder_for(session: AsyncSession, context: TenantContext) -> EmbeddingService:
    """The workspace's OpenAI credential, else the platform key (may be unavailable)."""
    from app.agent_runtime.factory import AgentFactoryService
    from app.db.repositories import CredentialRepository

    settings = get_settings()
    api_key = settings.openai_api_key.get_secret_value() or None
    credential = await CredentialRepository(session, context).get_for_provider("openai")
    if credential is not None:
        api_key = AgentFactoryService._decrypt(  # noqa: SLF001
            credential.encrypted_value, credential.key_version
        )
    return EmbeddingService(
        api_key=api_key, model=settings.embedding_model, dimensions=settings.embedding_dimensions
    )


@dataclass(frozen=True, slots=True)
class Ranked:
    example: TrainingExample
    score: float
    by: Literal["meaning", "keywords"]


class TrainingRepository:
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
                resource_type="training",
                resource_id=resource_id,
                details=details,
            )
        )

    # -- settings --

    async def settings(self) -> TrainingSettings:
        row = await self.session.scalar(
            select(TrainingSettings).where(TrainingSettings.tenant_id == self.tenant_id)
        )
        return row or TrainingSettings(
            tenant_id=self.tenant_id, use_in_runs=True, max_examples=3, updated_by=""
        )

    async def save_settings(self, *, use_in_runs: bool, max_examples: int) -> TrainingSettings:
        if not 1 <= max_examples <= 10:
            raise TrainingError("Use between 1 and 10 examples per run")
        row = await self.session.scalar(
            select(TrainingSettings).where(TrainingSettings.tenant_id == self.tenant_id)
        )
        if row is None:
            row = TrainingSettings(id=new_id(), tenant_id=self.tenant_id)
            self.session.add(row)
        row.use_in_runs = use_in_runs
        row.max_examples = max_examples
        row.updated_by = self.context.user_id
        self.audit(
            "training.settings",
            "settings",
            {"use_in_runs": use_in_runs, "max_examples": max_examples},
        )
        await self.session.flush()
        return row

    # -- targets --

    async def target_name(self, target_type: str, target_id: uuid.UUID) -> str | None:
        model: type[AgentConfig] | type[TeamConfig]
        if target_type == "agent":
            model = AgentConfig
        elif target_type == "team":
            model = TeamConfig
        else:
            return None
        return await self.session.scalar(
            select(model.name).where(model.tenant_id == self.tenant_id, model.id == target_id)
        )

    # -- examples --

    def _filtered(
        self,
        *,
        target_type: str | None = None,
        target_id: uuid.UUID | None = None,
        status: str | None = None,
        embedding: Literal["all", "generated", "pending"] = "all",
        q: str | None = None,
        activity_id: uuid.UUID | None = None,
    ) -> Any:
        statement = select(TrainingExample).where(TrainingExample.tenant_id == self.tenant_id)
        if target_type:
            statement = statement.where(TrainingExample.target_type == target_type)
        if target_id:
            statement = statement.where(TrainingExample.target_id == target_id)
        if status:
            statement = statement.where(TrainingExample.status == status)
        if embedding == "generated":
            statement = statement.where(TrainingExample.embedding.is_not(None))
        elif embedding == "pending":
            statement = statement.where(TrainingExample.embedding.is_(None))
        if activity_id:
            statement = statement.where(TrainingExample.source_activity_id == activity_id)
        if q and q.strip():
            needle = f"%{q.strip().lower()[:200]}%"
            statement = statement.where(
                or_(
                    func.lower(TrainingExample.question).like(needle),
                    func.lower(TrainingExample.answer).like(needle),
                )
            )
        return statement

    async def examples(
        self, *, limit: int = 50, offset: int = 0, **filters: Any
    ) -> tuple[list[TrainingExample], int]:
        statement = self._filtered(**filters)
        total = int(
            await self.session.scalar(select(func.count()).select_from(statement.subquery())) or 0
        )
        rows = (
            await self.session.scalars(
                statement.order_by(TrainingExample.created_at.desc()).limit(limit).offset(offset)
            )
        ).all()
        return list(rows), total

    async def get(self, example_id: uuid.UUID) -> TrainingExample | None:
        return await self.session.scalar(
            select(TrainingExample).where(
                TrainingExample.tenant_id == self.tenant_id, TrainingExample.id == example_id
            )
        )

    async def many(self, ids: Sequence[uuid.UUID]) -> list[TrainingExample]:
        if not ids:
            return []
        return list(
            (
                await self.session.scalars(
                    select(TrainingExample).where(
                        TrainingExample.tenant_id == self.tenant_id,
                        TrainingExample.id.in_(list(ids)),
                    )
                )
            ).all()
        )

    def _set_status(self, row: TrainingExample, status: str) -> None:
        if status not in STATUSES:
            raise TrainingError("Status is draft or approved")
        if status == "approved" and row.status != "approved":
            row.approved_by = self.context.user_id
            row.approved_at = now()
        elif status == "draft":
            row.approved_by = None
            row.approved_at = None
        row.status = status

    async def create(
        self,
        *,
        target_type: str,
        target_id: uuid.UUID,
        question: str,
        answer: str,
        guidance: str = "",
        status: str = "draft",
        source_activity_id: uuid.UUID | None = None,
    ) -> TrainingExample:
        if target_type not in TARGET_TYPES:
            raise TrainingError("Examples belong to an agent or a team")
        if await self.target_name(target_type, target_id) is None:
            raise LookupError("Agent or team not found")
        row = TrainingExample(
            id=new_id(),
            tenant_id=self.tenant_id,
            target_type=target_type,
            target_id=target_id,
            source_activity_id=source_activity_id,
            question=clean_text(question, MAX_QUESTION, "question"),
            answer=clean_text(answer, MAX_ANSWER, "answer"),
            guidance=clean_text(guidance, MAX_GUIDANCE, "guidance", required=False),
            status="draft",
            created_by=self.context.user_id,
            use_count=0,
        )
        self._set_status(row, status)
        self.session.add(row)
        await self.session.flush()
        return row

    async def update(
        self,
        row: TrainingExample,
        *,
        question: str | None = None,
        answer: str | None = None,
        guidance: str | None = None,
        status: str | None = None,
    ) -> TrainingExample:
        if question is not None:
            cleaned = clean_text(question, MAX_QUESTION, "question")
            if cleaned != row.question:
                row.question = cleaned
                # Found by its question: a new question needs a new embedding.
                row.embedding = None
                row.embedded_hash = None
        if answer is not None:
            row.answer = clean_text(answer, MAX_ANSWER, "answer")
        if guidance is not None:
            row.guidance = clean_text(guidance, MAX_GUIDANCE, "guidance", required=False)
        if status is not None:
            before = row.status
            self._set_status(row, status)
            if before != row.status:
                self.audit(f"training.example.{row.status}", str(row.id), {})
        await self.session.flush()
        # The database sets updated_at; read it back before the row is shown.
        await self.session.refresh(row)
        return row

    async def set_status(self, rows: Sequence[TrainingExample], status: str) -> int:
        """Approve (or return to draft) many examples at once; answers how many changed."""
        changed = 0
        for row in rows:
            before = row.status
            self._set_status(row, status)
            changed += before != row.status
        if changed:
            self.audit(f"training.example.{status}", "examples", {"count": changed})
        await self.session.flush()
        return changed

    async def delete(self, rows: Sequence[TrainingExample]) -> int:
        for row in rows:
            await self.session.delete(row)
        if rows:
            self.audit("training.example.delete", "examples", {"count": len(rows)})
        await self.session.flush()
        return len(rows)

    async def clear_embeddings(self, rows: Sequence[TrainingExample]) -> int:
        cleared = 0
        for row in rows:
            if row.embedding is not None:
                row.embedding = None
                row.embedded_hash = None
                cleared += 1
        await self.session.flush()
        for row in rows:
            await self.session.refresh(row)
        return cleared

    async def embed(self, rows: Sequence[TrainingExample], embedder: EmbeddingService) -> int:
        """Make embeddings for the rows that lack a current one."""
        todo = [
            row
            for row in rows
            if row.embedding is None or row.embedded_hash != question_hash(row.question)
        ][:MAX_EMBED_BATCH]
        if not todo:
            return 0
        vectors = await embedder.embed([row.question for row in todo])
        for row, vector in zip(todo, vectors, strict=True):
            row.embedding = vector
            row.embedded_hash = question_hash(row.question)
        self.audit("training.embed", "examples", {"count": len(todo)})
        await self.session.flush()
        return len(todo)

    async def rank(
        self,
        query: str,
        *,
        vector: list[float] | None,
        target_type: str | None = None,
        target_id: uuid.UUID | None = None,
        approved_only: bool = False,
        limit: int = 10,
    ) -> list[Ranked]:
        """Examples closest to ``query``: by meaning where embedded, else by keywords."""
        base = self._filtered(target_type=target_type, target_id=target_id)
        if approved_only:
            base = base.where(TrainingExample.status == "approved")
        found: dict[uuid.UUID, Ranked] = {}
        postgres = bool(self.session.bind and self.session.bind.dialect.name == "postgresql")
        if vector is not None and postgres:
            distance = TrainingExample.embedding.cosine_distance(vector)
            for row, value in (
                await self.session.execute(
                    base.add_columns(distance.label("distance"))
                    .where(TrainingExample.embedding.is_not(None))
                    .order_by(distance)
                    .limit(max(limit * 4, 20))
                )
            ).all():
                found[row.id] = Ranked(row, max(0.0, 1.0 - float(value)), "meaning")
        query_terms = terms(query)
        rows = (await self.session.scalars(base.limit(SCAN_LIMIT))).all()
        for row in rows:
            if vector is not None and not postgres and row.embedding is not None:
                score = cosine(vector, list(row.embedding))
                found[row.id] = Ranked(row, score, "meaning")
                continue
            if row.id in found:
                continue
            score = keyword_score(query_terms, row.question)
            if score > 0:
                found[row.id] = Ranked(row, score, "keywords")
        ranked = sorted(found.values(), key=lambda item: item.score, reverse=True)
        return ranked[:limit]

    async def stats(self) -> dict[str, Any]:
        def count(*where: Any) -> Any:
            return (
                select(func.count())
                .select_from(TrainingExample)
                .where(TrainingExample.tenant_id == self.tenant_id, *where)
            )

        total = int(await self.session.scalar(count()) or 0)
        approved = int(await self.session.scalar(count(TrainingExample.status == "approved")) or 0)
        embedded = int(
            await self.session.scalar(count(TrainingExample.embedding.is_not(None))) or 0
        )
        sessions = int(
            await self.session.scalar(
                select(func.count())
                .select_from(ConversationSession)
                .where(
                    ConversationSession.tenant_id == self.tenant_id,
                    ConversationSession.run_count > 0,
                    ConversationSession.target_type.in_(TARGET_TYPES),
                )
            )
            or 0
        )
        analyzed = int(
            await self.session.scalar(
                select(func.count(func.distinct(TrainingAnalysis.activity_id))).where(
                    TrainingAnalysis.tenant_id == self.tenant_id
                )
            )
            or 0
        )
        used = int(
            await self.session.scalar(
                select(func.coalesce(func.sum(TrainingExample.use_count), 0)).where(
                    TrainingExample.tenant_id == self.tenant_id
                )
            )
            or 0
        )
        return {
            "activities": sessions,
            "activities_analyzed": analyzed,
            "examples": total,
            "approved": approved,
            "drafts": total - approved,
            "with_embeddings": embedded,
            "pending_embeddings": total - embedded,
            "coverage": round(100 * embedded / total) if total else 0,
            "times_used": used,
        }


# ---- analysis -------------------------------------------------------------------------------


class DraftExample(BaseModel):
    question: str = Field(max_length=MAX_QUESTION)
    answer: str = Field(max_length=MAX_ANSWER)
    guidance: str = Field(default="", max_length=MAX_GUIDANCE)


class ActivityAnalysis(BaseModel):
    summary: str = Field(default="", max_length=4000)
    went_well: list[str] = Field(default_factory=list)
    to_improve: list[str] = Field(default_factory=list)
    examples: list[DraftExample] = Field(default_factory=list)


ANALYZE_INSTRUCTIONS = """\
You review one conversation between people and an AI {kind} called "{name}", so
that it can learn from it.

- summary: two or three sentences on what was asked and how it went.
- went_well and to_improve: short points, at most five each. Use the people's
  feedback (thumbs up or down and comments), errors and tool results as evidence.
- examples: up to five reusable examples, only where something is worth reusing.
  - question: a request someone could make again, written generally. Remove
    names, email addresses, phone numbers, account, order or ID numbers and other
    personal details; use placeholders such as <customer name> instead.
  - answer: the best reply the {kind} should give. Keep what worked. Where the
    conversation shows a mistake, an error or negative feedback, write the
    corrected answer instead.
  - guidance: one sentence on why this answer is right, or what to watch for.
Use only facts that appear in the conversation. Never invent policies, prices,
numbers or data. Answer in the language of the conversation.
"""


def transcript(detail: Any) -> str:
    """The activity as plain text, newest runs kept when it's too long."""
    parts: list[str] = []
    for index, run in enumerate(detail.runs, start=1):
        lines = [f"[Run {index}] Person: {run.message or '(no message)'}"]
        tools = [step.tool_name for step in run.steps if step.tool_name]
        if tools:
            lines.append(f"Tools used: {', '.join(dict.fromkeys(tools))}")
        if run.reply:
            lines.append(f"Reply: {run.reply}")
        if run.error:
            lines.append(f"Error: {run.error}")
        parts.append("\n".join(lines))
    for item in detail.feedback:
        verdict = "thumbs up" if item.rating > 0 else "thumbs down"
        parts.append(f"Feedback: {verdict}" + (f" — {item.comment}" if item.comment else ""))
    text = "\n\n".join(parts)
    return text[-MAX_TRANSCRIPT:] if len(text) > MAX_TRANSCRIPT else text


async def run_analysis(
    session: AsyncSession,
    context: TenantContext,
    *,
    model_id: str | None,
    instructions: str,
    prompt: str,
) -> ActivityAnalysis:
    """One model call. Tests replace this function."""
    from app.teams import assist as team_assist

    return await team_assist.run_structured(
        session,
        context,
        model_id=model_id,
        instructions=instructions,
        prompt=prompt,
        schema=ActivityAnalysis,
    )


def _points(values: list[str]) -> list[str]:
    return [" ".join(str(value).split())[:500] for value in values if str(value).strip()][:5]


async def analyze_activity(
    session: AsyncSession,
    context: TenantContext,
    activity: ConversationSession,
    *,
    model_id: str | None,
) -> tuple[TrainingAnalysis, list[TrainingExample]]:
    from app.api.activities import build_activity_detail

    if activity.target_type not in TARGET_TYPES:
        raise TrainingError("Flows learn through their agents and teams: analyse those instead")
    target_id = activity.agent_config_id or activity.team_config_id
    repo = TrainingRepository(session, context)
    name = await repo.target_name(activity.target_type, target_id) if target_id else None
    if target_id is None or name is None:
        raise TrainingError("This activity's agent or team no longer exists")
    detail = await build_activity_detail(session, context, activity)
    text = transcript(detail)
    if not text.strip():
        raise TrainingError("This activity has no messages to learn from")
    result = await run_analysis(
        session,
        context,
        model_id=model_id,
        instructions=ANALYZE_INSTRUCTIONS.format(kind=activity.target_type, name=name),
        prompt=f"Conversation:\n{text}",
    )
    drafts: list[TrainingExample] = []
    for draft in result.examples[:MAX_PER_ANALYSIS]:
        if not draft.question.strip() or not draft.answer.strip():
            continue
        drafts.append(
            await repo.create(
                target_type=activity.target_type,
                target_id=target_id,
                question=draft.question,
                answer=draft.answer,
                guidance=draft.guidance,
                source_activity_id=activity.id,
            )
        )
    analysis = TrainingAnalysis(
        id=new_id(),
        tenant_id=context.tenant_id,
        activity_id=activity.id,
        target_type=activity.target_type,
        target_id=target_id,
        summary=result.summary.strip()[:4000],
        went_well=_points(result.went_well),
        to_improve=_points(result.to_improve),
        example_count=len(drafts),
        model_id=model_id or "",
        created_by=context.user_id,
        created_at=now(),
    )
    session.add(analysis)
    repo.audit(
        "training.analyze",
        str(activity.id),
        {"target_type": activity.target_type, "examples": len(drafts)},
    )
    await session.flush()
    return analysis, drafts
