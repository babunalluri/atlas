"""Support Tickets (`/admin/support-tickets`): the L1/L2 support desk.

Open to workspace admins and to ``support_l1`` / ``support_l2`` users. Support
users never reach ``/admin/activities``: the only activity they can read is the
one behind a ticket they're allowed to see, through ``/{ticket_id}/activity``.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import Select, and_, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.activities import ActivityDetailOut, _target_names, build_activity_detail
from app.api.actor_labels import label_for, resolve_actor_labels
from app.auth.dependencies import require_roles
from app.db.models import (
    AgentConfig,
    ConversationSession,
    Membership,
    Role,
    SupportTicket,
    SupportTicketEvent,
    TeamConfig,
    WorkflowConfig,
)
from app.db.session import tenant_session
from app.support import tickets as desk
from app.tenancy.context import TenantContext

router = APIRouter(prefix="/admin/support-tickets", tags=["admin-support-tickets"])
SupportContext = Annotated[
    TenantContext,
    Depends(
        require_roles(Role.platform_admin, Role.tenant_admin, Role.support_l1, Role.support_l2)
    ),
]
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]


class TicketActivityOut(BaseModel):
    id: uuid.UUID
    name: str
    channel: str
    target_type: str
    target_name: str | None


class TicketOut(BaseModel):
    id: uuid.UUID
    number: int
    status: str
    level: int
    message: str | None
    requester_id: str
    requester_label: str
    created_by_label: str
    assignee_id: str | None
    assignee_label: str | None
    activity: TicketActivityOut
    created_at: datetime
    updated_at: datetime
    resolved_at: datetime | None
    actions: list[str]


class TicketEventOut(BaseModel):
    id: uuid.UUID
    kind: str
    actor_label: str
    note: str | None
    at: datetime


class TicketDetailOut(TicketOut):
    resolution: str | None
    escalated_by_label: str | None
    events: list[TicketEventOut]


class TicketPageOut(BaseModel):
    items: list[TicketOut]
    total: int
    page: int
    page_size: int
    counts: dict[str, int]


class TicketCreateIn(BaseModel):
    activity_id: uuid.UUID
    message: str | None = Field(default=None, max_length=2000)


class TicketNoteIn(BaseModel):
    note: str | None = Field(default=None, max_length=2000)


def _raise(exc: desk.TicketError) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=exc.message)


def _base(context: TenantContext) -> Select[Any]:
    return (
        select(SupportTicket)
        .join(
            ConversationSession,
            and_(
                ConversationSession.tenant_id == SupportTicket.tenant_id,
                ConversationSession.id == SupportTicket.session_id,
            ),
        )
        .where(desk.visible_clause(context))
    )


def _search(statement: Select[Any], q: str) -> Select[Any]:
    text = q.strip()
    term = text.lstrip("#")
    if not term:
        return statement
    if text.startswith("#") and term.isdigit():
        # "#12" names a ticket; its digits aren't searched for in text and ids.
        return statement.where(SupportTicket.number == int(term))
    like = f"%{term}%"
    requester = Membership.__table__.alias("requester")
    statement = statement.outerjoin(
        requester,
        and_(
            requester.c.tenant_id == SupportTicket.tenant_id,
            requester.c.user_id == SupportTicket.requester_id,
        ),
    )
    clauses = [
        SupportTicket.message.ilike(like),
        SupportTicket.requester_id.ilike(like),
        ConversationSession.title.ilike(like),
        ConversationSession.first_message.ilike(like),
        requester.c.display_name.ilike(like),
        requester.c.email.ilike(like),
    ]
    for model, column in (
        (AgentConfig, ConversationSession.agent_config_id),
        (TeamConfig, ConversationSession.team_config_id),
        (WorkflowConfig, ConversationSession.workflow_config_id),
    ):
        clauses.append(
            select(model.id)
            .where(model.tenant_id == SupportTicket.tenant_id, model.id == column)
            .where(model.name.ilike(like))
            .exists()
        )
    if term.isdigit():
        clauses.append(SupportTicket.number == int(term))
    return statement.where(or_(*clauses))


async def _get_ticket(
    session: AsyncSession, context: TenantContext, ticket_id: uuid.UUID
) -> SupportTicket:
    # Not visible and not there look the same, so ids can't be probed.
    ticket = await session.scalar(_base(context).where(SupportTicket.id == ticket_id))
    if ticket is None:
        raise HTTPException(status_code=404, detail="Ticket not found")
    return ticket


async def _activities(
    session: AsyncSession, context: TenantContext, tickets: list[SupportTicket]
) -> dict[uuid.UUID, TicketActivityOut]:
    ids = {ticket.session_id for ticket in tickets}
    if not ids:
        return {}
    rows = list(
        (
            await session.scalars(
                select(ConversationSession).where(
                    ConversationSession.tenant_id == context.tenant_id,
                    ConversationSession.id.in_(ids),
                )
            )
        ).all()
    )
    names = await _target_names(session, context, rows)
    found: dict[uuid.UUID, TicketActivityOut] = {}
    for row in rows:
        target = row.agent_config_id or row.team_config_id or row.workflow_config_id
        found[row.id] = TicketActivityOut(
            id=row.id,
            name=row.title or row.first_message or "New conversation",
            channel=row.channel,
            target_type=row.target_type,
            target_name=names.get(target) if target else None,
        )
    return found


def _out(
    ticket: SupportTicket,
    context: TenantContext,
    labels: dict[str, str],
    activity: TicketActivityOut,
) -> dict[str, Any]:
    return {
        "id": ticket.id,
        "number": ticket.number,
        "status": ticket.status,
        "level": ticket.level,
        "message": ticket.message,
        "requester_id": ticket.requester_id,
        "requester_label": label_for(labels, ticket.requester_id),
        "created_by_label": label_for(labels, ticket.created_by),
        "assignee_id": ticket.assignee_id,
        "assignee_label": label_for(labels, ticket.assignee_id) if ticket.assignee_id else None,
        "activity": activity,
        "created_at": ticket.created_at,
        "updated_at": ticket.updated_at,
        "resolved_at": ticket.resolved_at,
        "actions": desk.allowed_actions(ticket, context),
    }


async def _detail(
    session: AsyncSession, context: TenantContext, ticket: SupportTicket
) -> TicketDetailOut:
    events = list(
        (
            await session.scalars(
                select(SupportTicketEvent)
                .where(
                    SupportTicketEvent.tenant_id == context.tenant_id,
                    SupportTicketEvent.ticket_id == ticket.id,
                )
                .order_by(SupportTicketEvent.created_at, SupportTicketEvent.id)
            )
        ).all()
    )
    people = [
        ticket.requester_id,
        ticket.created_by,
        ticket.assignee_id or "",
        ticket.escalated_by or "",
        *(event.actor_id for event in events),
    ]
    labels = await resolve_actor_labels(session, context, people)
    activities = await _activities(session, context, [ticket])
    return TicketDetailOut(
        **_out(ticket, context, labels, activities[ticket.session_id]),
        resolution=ticket.resolution,
        escalated_by_label=label_for(labels, ticket.escalated_by) if ticket.escalated_by else None,
        events=[
            TicketEventOut(
                id=event.id,
                kind=event.kind,
                actor_label=label_for(labels, event.actor_id),
                note=event.note,
                at=event.created_at,
            )
            for event in events
        ],
    )


@router.get("", response_model=TicketPageOut)
async def list_tickets(
    context: SupportContext,
    session: TenantSession,
    tab: desk.TicketTab = "all",
    q: Annotated[str | None, Query(max_length=200)] = None,
    activity_id: uuid.UUID | None = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 25,
) -> TicketPageOut:
    base = _base(context)
    if activity_id is not None:
        base = base.where(SupportTicket.session_id == activity_id)
    if q:
        base = _search(base, q)
    ids = base.with_only_columns(SupportTicket.id).subquery()
    scoped = (
        select(SupportTicket)
        .where(SupportTicket.tenant_id == context.tenant_id)
        .where(SupportTicket.id.in_(select(ids.c.id)))
    )
    counts_row = (
        await session.execute(
            scoped.with_only_columns(
                func.count(),
                func.count().filter(SupportTicket.status == "open"),
                func.count().filter(SupportTicket.status == "in_progress"),
                func.count().filter(
                    and_(SupportTicket.level == 2, SupportTicket.status != "resolved")
                ),
                func.count().filter(SupportTicket.status == "resolved"),
            )
        )
    ).one()
    counts = dict(
        zip(("total", "unassigned", "assigned", "escalated", "closed"), counts_row, strict=True)
    )
    listed = scoped
    clause = desk.tab_clause(tab)
    if clause is not None:
        listed = listed.where(clause)
    total = int(
        await session.scalar(listed.with_only_columns(func.count()).order_by(None)) or 0
    )
    tickets = list(
        (
            await session.scalars(
                listed.order_by(SupportTicket.created_at.desc(), SupportTicket.number.desc())
                .offset((page - 1) * page_size)
                .limit(page_size)
            )
        ).all()
    )
    labels = await resolve_actor_labels(
        session,
        context,
        [
            value
            for ticket in tickets
            for value in (ticket.requester_id, ticket.created_by, ticket.assignee_id or "")
        ],
    )
    activities = await _activities(session, context, tickets)
    return TicketPageOut(
        items=[
            TicketOut(**_out(ticket, context, labels, activities[ticket.session_id]))
            for ticket in tickets
        ],
        total=total,
        page=page,
        page_size=page_size,
        counts={key: int(value or 0) for key, value in counts.items()},
    )


@router.post("", response_model=TicketDetailOut, status_code=201)
async def create_ticket(
    body: TicketCreateIn, context: SupportContext, session: TenantSession
) -> TicketDetailOut:
    """Raise a ticket on any activity in the workspace (admins only)."""
    if not context.can_administer():
        raise HTTPException(status_code=403, detail="Only workspace admins can raise tickets here")
    activity = await session.scalar(
        select(ConversationSession).where(
            ConversationSession.tenant_id == context.tenant_id,
            ConversationSession.id == body.activity_id,
        )
    )
    if activity is None:
        raise HTTPException(status_code=404, detail="Activity not found")
    try:
        ticket = await desk.create_ticket(session, context, activity, body.message)
    except desk.TicketError as exc:
        raise _raise(exc) from exc
    return await _detail(session, context, ticket)


@router.get("/{ticket_id}", response_model=TicketDetailOut)
async def get_ticket(
    ticket_id: uuid.UUID, context: SupportContext, session: TenantSession
) -> TicketDetailOut:
    return await _detail(session, context, await _get_ticket(session, context, ticket_id))


@router.get("/{ticket_id}/activity", response_model=ActivityDetailOut)
async def ticket_activity(
    ticket_id: uuid.UUID, context: SupportContext, session: TenantSession
) -> ActivityDetailOut:
    """The activity behind a ticket: the one activity a support user may read."""
    ticket = await _get_ticket(session, context, ticket_id)
    row = await session.scalar(
        select(ConversationSession).where(
            ConversationSession.tenant_id == context.tenant_id,
            ConversationSession.id == ticket.session_id,
        )
    )
    if row is None:
        raise HTTPException(status_code=404, detail="Activity not found")
    return await build_activity_detail(session, context, row)


@router.post("/{ticket_id}/work", response_model=TicketDetailOut)
async def start_work(
    ticket_id: uuid.UUID, context: SupportContext, session: TenantSession
) -> TicketDetailOut:
    ticket = await _get_ticket(session, context, ticket_id)
    try:
        ticket = await desk.start_work(session, context, ticket)
    except desk.TicketError as exc:
        raise _raise(exc) from exc
    return await _detail(session, context, ticket)


@router.post("/{ticket_id}/escalate", response_model=TicketDetailOut)
async def escalate(
    ticket_id: uuid.UUID, body: TicketNoteIn, context: SupportContext, session: TenantSession
) -> TicketDetailOut:
    ticket = await _get_ticket(session, context, ticket_id)
    try:
        ticket = await desk.escalate(session, context, ticket, body.note)
    except desk.TicketError as exc:
        raise _raise(exc) from exc
    # An L1 who escalates keeps sight of the ticket (escalated_by), so this reads fine.
    return await _detail(session, context, ticket)


@router.post("/{ticket_id}/resolve", response_model=TicketDetailOut)
async def resolve(
    ticket_id: uuid.UUID, body: TicketNoteIn, context: SupportContext, session: TenantSession
) -> TicketDetailOut:
    ticket = await _get_ticket(session, context, ticket_id)
    try:
        ticket = await desk.resolve(session, context, ticket, body.note)
    except desk.TicketError as exc:
        raise _raise(exc) from exc
    return await _detail(session, context, ticket)
