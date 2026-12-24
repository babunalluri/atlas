"""Support ticket rules: who sees a ticket, what they may do, and each transition.

Lifecycle::

    open ──start work (L1)──► in_progress ──resolve──► resolved
      │                         │
      └──────escalate (L1)──────┴──► escalated ──start work (L2)──► in_progress (L2) ──► resolved

Every rule is checked here on the server. Transitions are conditional
updates, so two people pressing "Start work" at once can't both claim a ticket.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any, Literal

from sqlalchemy import ColumnElement, and_, false, func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import (
    AuditEvent,
    ConversationSession,
    Role,
    SupportTicket,
    SupportTicketEvent,
)
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id

TicketStatus = Literal["open", "in_progress", "escalated", "resolved"]
TicketTab = Literal["all", "unassigned", "assigned", "escalated", "closed"]
TicketAction = Literal["start_work", "escalate", "resolve"]
OPEN_STATUSES = ("open", "in_progress", "escalated")


class TicketError(Exception):
    def __init__(self, status_code: int, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.message = message


def visible_clause(context: TenantContext) -> ColumnElement[bool]:
    """Tickets this person may see. Admins see all; L1 sees level 1, L2 sees level 2.

    Support users also keep sight of tickets they claimed or escalated.
    """
    tenant = SupportTicket.tenant_id == context.tenant_id
    if context.can_administer():
        return tenant
    me = context.user_id
    if context.support_level == 1:
        return and_(
            tenant,
            or_(
                SupportTicket.level == 1,
                SupportTicket.escalated_by == me,
                SupportTicket.assignee_id == me,
            ),
        )
    if context.support_level == 2:
        return and_(tenant, or_(SupportTicket.level == 2, SupportTicket.assignee_id == me))
    return false()


def tab_clause(tab: TicketTab) -> ColumnElement[bool] | None:
    if tab == "unassigned":
        return SupportTicket.status == "open"
    if tab == "assigned":
        return SupportTicket.status == "in_progress"
    if tab == "escalated":
        return and_(SupportTicket.level == 2, SupportTicket.status != "resolved")
    if tab == "closed":
        return SupportTicket.status == "resolved"
    return None


def allowed_actions(ticket: SupportTicket, context: TenantContext) -> list[TicketAction]:
    admin = context.can_administer()
    level = context.support_level
    mine = ticket.assignee_id == context.user_id
    actions: list[TicketAction] = []
    if (ticket.status == "open" and (admin or level == 1)) or (
        ticket.status == "escalated" and (admin or level == 2)
    ):
        actions.append("start_work")
    if (
        ticket.level == 1
        and ticket.status in ("open", "in_progress")
        and (admin or (level == 1 and ticket.status == "in_progress" and mine))
    ):
        actions.append("escalate")
    if ticket.status != "resolved" and (admin or (ticket.status == "in_progress" and mine)):
        actions.append("resolve")
    return actions


def _clean(note: str | None) -> str | None:
    cleaned = (note or "").strip()
    return cleaned[:2000] or None


def _audit(
    context: TenantContext, action: str, ticket: SupportTicket, **details: Any
) -> AuditEvent:
    return AuditEvent(
        id=new_id(),
        tenant_id=context.tenant_id,
        actor_id=context.user_id,
        action=action,
        resource_type="support_ticket",
        resource_id=str(ticket.id),
        details={"number": ticket.number, **details},
    )


def _event(
    context: TenantContext, ticket: SupportTicket, kind: str, note: str | None = None
) -> SupportTicketEvent:
    return SupportTicketEvent(
        id=new_id(),
        tenant_id=context.tenant_id,
        ticket_id=ticket.id,
        kind=kind,
        actor_id=context.user_id,
        note=note,
        # Set here (microseconds) so history order is exact on every database.
        created_at=datetime.now(UTC),
    )


async def open_ticket_for(
    session: AsyncSession, context: TenantContext, session_id: uuid.UUID
) -> SupportTicket | None:
    return await session.scalar(
        select(SupportTicket).where(
            SupportTicket.tenant_id == context.tenant_id,
            SupportTicket.session_id == session_id,
            SupportTicket.status.in_(OPEN_STATUSES),
        )
    )


async def create_ticket(
    session: AsyncSession,
    context: TenantContext,
    activity: ConversationSession,
    message: str | None,
) -> SupportTicket:
    """Raise a ticket on an activity. Callers must have checked access to ``activity``."""
    existing = await open_ticket_for(session, context, activity.id)
    if existing is not None:
        raise TicketError(409, f"This activity already has an open ticket (#{existing.number})")
    note = _clean(message)
    for _ in range(5):
        number = int(
            await session.scalar(
                select(func.coalesce(func.max(SupportTicket.number), 0)).where(
                    SupportTicket.tenant_id == context.tenant_id
                )
            )
            or 0
        ) + 1
        ticket = SupportTicket(
            id=new_id(),
            tenant_id=context.tenant_id,
            number=number,
            session_id=activity.id,
            requester_id=activity.user_id,
            created_by=context.user_id,
            message=note,
            status="open",
            level=1,
        )
        try:
            async with session.begin_nested():
                session.add(ticket)
                await session.flush()
        except IntegrityError:
            continue  # someone took this number; try the next one
        break
    else:
        raise TicketError(409, "Could not number the ticket. Try again.")
    session.add(_event(context, ticket, "created", note))
    session.add(_audit(context, "support_ticket.create", ticket))
    await session.flush()
    await _tell_desk(session, context, ticket, Role.support_l1, f"New ticket #{ticket.number}")
    return ticket


async def _tell_desk(
    session: AsyncSession, context: TenantContext, ticket: SupportTicket, role: Role, title: str
) -> None:
    """Tell everyone at this support level that a ticket is waiting for them."""
    from app.notifications.service import members_with_roles, notify

    people = [p for p in await members_with_roles(session, context, [role]) if p != context.user_id]
    await notify(
        session,
        context,
        people,
        type="support",
        title=title,
        body=ticket.message or "A ticket is waiting to be picked up.",
        link=f"/admin/support-tickets/{ticket.id}",
    )


async def _tell_requester(
    session: AsyncSession, context: TenantContext, ticket: SupportTicket
) -> None:
    """Tell the person the ticket was about (and whoever raised it) that it's resolved."""
    from app.notifications.service import notify

    title = f"Ticket #{ticket.number} resolved"
    body = ticket.resolution or "Your support ticket was resolved."
    if ticket.requester_id and ticket.requester_id != context.user_id:
        await notify(
            session, context, [ticket.requester_id], type="support", title=title, body=body,
            activity_id=ticket.session_id,
        )
    if ticket.created_by not in (ticket.requester_id, context.user_id):
        await notify(
            session, context, [ticket.created_by], type="support", title=title, body=body,
            link=f"/admin/support-tickets/{ticket.id}",
        )


async def _transition(
    session: AsyncSession,
    context: TenantContext,
    ticket: SupportTicket,
    action: TicketAction,
    values: dict[str, Any],
    *,
    kind: str,
    note: str | None,
) -> SupportTicket:
    if action not in allowed_actions(ticket, context):
        raise TicketError(403, "You can't do that on this ticket")
    assignee = (
        SupportTicket.assignee_id.is_(None)
        if ticket.assignee_id is None
        else SupportTicket.assignee_id == ticket.assignee_id
    )
    result = await session.execute(
        update(SupportTicket)
        .where(
            SupportTicket.tenant_id == context.tenant_id,
            SupportTicket.id == ticket.id,
            SupportTicket.status == ticket.status,
            SupportTicket.level == ticket.level,
            assignee,
        )
        .values(**values, updated_at=datetime.now(UTC))
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        raise TicketError(409, "This ticket was just changed by someone else. Reload it.")
    await session.refresh(ticket)
    session.add(_event(context, ticket, kind, note))
    session.add(_audit(context, f"support_ticket.{kind}", ticket, status=ticket.status))
    await session.flush()
    return ticket


async def start_work(
    session: AsyncSession, context: TenantContext, ticket: SupportTicket
) -> SupportTicket:
    return await _transition(
        session,
        context,
        ticket,
        "start_work",
        {"status": "in_progress", "assignee_id": context.user_id},
        kind="work_started",
        note=None,
    )


async def escalate(
    session: AsyncSession, context: TenantContext, ticket: SupportTicket, note: str | None
) -> SupportTicket:
    ticket = await _transition(
        session,
        context,
        ticket,
        "escalate",
        {"status": "escalated", "level": 2, "assignee_id": None, "escalated_by": context.user_id},
        kind="escalated",
        note=_clean(note),
    )
    title = f"Ticket #{ticket.number} escalated"
    await _tell_desk(session, context, ticket, Role.support_l2, title)
    return ticket


async def resolve(
    session: AsyncSession, context: TenantContext, ticket: SupportTicket, note: str | None
) -> SupportTicket:
    cleaned = _clean(note)
    ticket = await _transition(
        session,
        context,
        ticket,
        "resolve",
        {
            "status": "resolved",
            "resolution": cleaned,
            "resolved_at": datetime.now(UTC),
            "assignee_id": ticket.assignee_id or context.user_id,
        },
        kind="resolved",
        note=cleaned,
    )
    await _tell_requester(session, context, ticket)
    return ticket
