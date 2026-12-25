"""Support tickets: L1/L2 roles, visibility, transitions, activity access, requester view."""

from __future__ import annotations

import uuid

import pytest
from httpx import ASGITransport, AsyncClient
from test_activities import OTHER_TENANT, _seed
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)

from app.db.models import AuditEvent, Role, SupportTicket, Tenant
from app.db.repositories import MembershipRepository
from app.main import app
from app.tenancy.context import TenantContext

BASE = "/admin/support-tickets"


def _client():
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


def _l1(tenant_id, user="l1-a"):
    return _headers(tenant_id, user, Role.support_l1)


def _l2(tenant_id, user="l2-a"):
    return _headers(tenant_id, user, Role.support_l2)


async def _raise(client, tenant_id, activity_id, message="Customer says the refund failed"):
    response = await client.post(
        BASE,
        json={"activity_id": str(activity_id), "message": message},
        headers=_headers(tenant_id),
    )
    assert response.status_code == 201, response.text
    return response.json()


@pytest.mark.asyncio
async def test_support_roles_can_be_assigned(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    admin = TenantContext(tenant_id, "admin-1", Role.tenant_admin, "org_demo_acme")
    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        users = MembershipRepository(session, admin)
        l1 = await users.create(
            user_id="l1-a", display_name="Lee One", email="l1@acme.test", role=Role.support_l1
        )
        updated = await users.update(l1.id, role=Role.support_l2)
        assert updated is not None and updated.role == Role.support_l2
        with pytest.raises(ValueError):
            await users.create(
                user_id="boss", display_name="Boss", email=None, role=Role.platform_admin
            )
        await session.commit()
    async with _client() as client:
        info = (await client.get("/admin/workspace", headers=_l1(tenant_id))).json()
        assert info["role"] == "support_l1"
        assert info["can_administer"] is False and info["can_support"] is True
        user = (
            await client.get(
                "/admin/workspace", headers=_headers(tenant_id, "user-1", Role.end_user)
            )
        ).json()
        assert user["can_support"] is False


@pytest.mark.asyncio
async def test_l1_l2_lifecycle_and_history(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _seed(http_db["factory"], tenant_id)
    async with _client() as client:
        ticket = await _raise(client, tenant_id, ids["chat"])
        assert ticket["number"] == 1 and ticket["status"] == "open" and ticket["level"] == 1
        assert ticket["activity"]["name"] == "Refund order 42 please"
        assert ticket["activity"]["target_name"] == "Refunds"
        assert ticket["requester_id"] == "user-1"
        tid = ticket["id"]

        # One open ticket per activity.
        again = await client.post(
            BASE, json={"activity_id": str(ids["chat"])}, headers=_headers(tenant_id)
        )
        assert again.status_code == 409 and "#1" in again.json()["detail"]

        # L1 sees it and may claim it; L2 doesn't see level-1 tickets at all.
        l1_view = (await client.get(f"{BASE}/{tid}", headers=_l1(tenant_id))).json()
        assert l1_view["actions"] == ["start_work"]
        assert (await client.get(f"{BASE}/{tid}", headers=_l2(tenant_id))).status_code == 404
        assert (
            await client.post(f"{BASE}/{tid}/escalate", json={}, headers=_l1(tenant_id))
        ).status_code == 403  # must claim it first

        claimed = await client.post(f"{BASE}/{tid}/work", headers=_l1(tenant_id))
        assert claimed.status_code == 200, claimed.text
        assert claimed.json()["status"] == "in_progress"
        assert claimed.json()["assignee_id"] == "l1-a"
        assert set(claimed.json()["actions"]) == {"escalate", "resolve"}

        # Another L1 can't take it or act on it.
        other = _l1(tenant_id, "l1-b")
        assert (await client.post(f"{BASE}/{tid}/work", headers=other)).status_code == 403
        assert (
            await client.post(f"{BASE}/{tid}/resolve", json={}, headers=other)
        ).status_code == 403

        escalated = await client.post(
            f"{BASE}/{tid}/escalate",
            json={"note": "Needs a refund override"},
            headers=_l1(tenant_id),
        )
        assert escalated.status_code == 200, escalated.text
        body = escalated.json()
        assert (body["status"], body["level"], body["assignee_id"]) == ("escalated", 2, None)
        assert body["escalated_by_label"] == "l1-a"
        assert body["actions"] == []  # L1 keeps sight of it but can't act any more

        # Now only L2 (and admins) see it in their queue.
        assert (await client.get(f"{BASE}/{tid}", headers=other)).status_code == 404
        l2_queue = (
            await client.get(BASE, params={"tab": "escalated"}, headers=_l2(tenant_id))
        ).json()
        assert [item["id"] for item in l2_queue["items"]] == [tid]
        assert (await client.post(f"{BASE}/{tid}/work", headers=_l2(tenant_id))).status_code == 200
        resolved = await client.post(
            f"{BASE}/{tid}/resolve",
            json={"note": "Refund issued manually"},
            headers=_l2(tenant_id),
        )
        assert resolved.status_code == 200, resolved.text
        done = resolved.json()
        assert done["status"] == "resolved" and done["resolution"] == "Refund issued manually"
        assert done["resolved_at"] and done["actions"] == []
        assert [event["kind"] for event in done["events"]] == [
            "created",
            "work_started",
            "escalated",
            "work_started",
            "resolved",
        ]
        assert done["events"][2]["note"] == "Needs a refund override"
        assert (await client.post(f"{BASE}/{tid}/work", headers=_l2(tenant_id))).status_code == 403

        # Resolved, so the activity can get a new ticket.
        second = await _raise(client, tenant_id, ids["chat"], message=None)
        assert second["number"] == 2

    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        from sqlalchemy import select

        actions = set(
            (
                await session.scalars(
                    select(AuditEvent.action).where(AuditEvent.resource_type == "support_ticket")
                )
            ).all()
        )
        assert actions == {
            "support_ticket.create",
            "support_ticket.work_started",
            "support_ticket.escalated",
            "support_ticket.resolved",
        }


@pytest.mark.asyncio
async def test_list_tabs_counts_and_search(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _seed(http_db["factory"], tenant_id)
    admin = _headers(tenant_id)
    async with _client() as client:
        chat = await _raise(client, tenant_id, ids["chat"])
        slack = await _raise(
            client, tenant_id, ids["slack"], message="Slack bot is stuck since 10:15"
        )
        await client.post(f"{BASE}/{chat['id']}/work", headers=admin)

        page = (await client.get(BASE, headers=admin)).json()
        assert page["total"] == 2
        assert page["counts"] == {
            "total": 2,
            "unassigned": 1,
            "assigned": 1,
            "escalated": 0,
            "closed": 0,
        }
        # Newest first.
        assert [item["number"] for item in page["items"]] == [2, 1]

        async def numbers(**params):
            response = await client.get(BASE, params=params, headers=admin)
            assert response.status_code == 200, response.text
            return [item["number"] for item in response.json()["items"]]

        assert await numbers(tab="unassigned") == [slack["number"]]
        assert await numbers(tab="assigned") == [chat["number"]]
        assert await numbers(tab="closed") == []
        assert await numbers(q="stuck") == [2]
        assert await numbers(q="refund order") == [1]  # activity title
        assert await numbers(q="Crew") == [2]  # the team behind the activity
        # "#N" is that ticket only, even where N appears in another ticket's text;
        # bare digits search the text too.
        assert await numbers(q="#1") == [1]
        assert await numbers(q=" #2 ") == [2]
        assert await numbers(q="10:15") == [2]
        assert await numbers(activity_id=str(ids["slack"])) == [2]
        assert (await client.get(BASE, params={"tab": "nope"}, headers=admin)).status_code == 422


@pytest.mark.asyncio
async def test_support_sees_only_the_ticket_activity(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _seed(http_db["factory"], tenant_id)
    l1 = _l1(tenant_id)
    async with _client() as client:
        ticket = await _raise(client, tenant_id, ids["chat"])
        activity = await client.get(f"{BASE}/{ticket['id']}/activity", headers=l1)
        assert activity.status_code == 200, activity.text
        runs = activity.json()["runs"]
        assert runs[0]["message"] == "Refund order   42 please"
        assert runs[0]["steps"][0]["tool_name"] == "lookup_order"

        # The admin activity area stays closed to support users.
        for path in (
            "/admin/activities",
            f"/admin/activities/{ids['chat']}",
            f"/admin/activities/{ids['slack']}",
            "/admin/agents",
            "/admin/users",
        ):
            assert (await client.get(path, headers=l1)).status_code == 403, path
        # Support users can't raise tickets on arbitrary activities.
        denied = await client.post(BASE, json={"activity_id": str(ids["slack"])}, headers=l1)
        assert denied.status_code == 403
        # L2 can't read a level-1 ticket's activity.
        assert (
            await client.get(f"{BASE}/{ticket['id']}/activity", headers=_l2(tenant_id))
        ).status_code == 404
        # End users have no desk.
        user = _headers(tenant_id, "user-1", Role.end_user)
        assert (await client.get(BASE, headers=user)).status_code == 403
        # Support users keep their own end-user features.
        assert (await client.get("/api/me/notifications", headers=l1)).status_code == 200


@pytest.mark.asyncio
async def test_requester_raises_and_follows_a_ticket(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    await _seed(http_db["factory"], tenant_id)
    owner = _headers(tenant_id, "user-1", Role.end_user)
    async with _client() as client:
        raised = await client.post(
            "/api/sessions/chat-1/tickets", json={"message": "It didn't refund"}, headers=owner
        )
        assert raised.status_code == 201, raised.text
        assert raised.json()["number"] == 1 and raised.json()["status"] == "open"
        # The answer is the view the list gives: its history already has "created".
        assert [step["kind"] for step in raised.json()["history"]] == ["created"]
        dup = await client.post("/api/sessions/chat-1/tickets", json={}, headers=owner)
        assert dup.status_code == 409

        # Somebody else's conversation, even an admin's request here, is refused.
        stranger = _headers(tenant_id, "user-2", Role.end_user)
        assert (
            await client.post("/api/sessions/chat-1/tickets", json={}, headers=stranger)
        ).status_code == 404
        assert (
            await client.get("/api/sessions/chat-1/tickets", headers=stranger)
        ).status_code == 404

        ticket_id = raised.json()["id"]
        l1 = _l1(tenant_id)
        await client.post(f"{BASE}/{ticket_id}/work", headers=l1)
        await client.post(f"{BASE}/{ticket_id}/escalate", json={"note": "internal"}, headers=l1)
        await client.post(f"{BASE}/{ticket_id}/work", headers=_l2(tenant_id))
        await client.post(
            f"{BASE}/{ticket_id}/resolve", json={"note": "Refunded"}, headers=_l2(tenant_id)
        )
        mine = await client.get("/api/sessions/chat-1/tickets", headers=owner)
        assert mine.status_code == 200, mine.text
        [view] = mine.json()
        assert view["status"] == "resolved" and view["resolution"] == "Refunded"
        assert [step["kind"] for step in view["history"]] == [
            "created",
            "work_started",
            "escalated",
            "work_started",
            "resolved",
        ]
        assert "internal" not in mine.text  # support's notes stay internal


@pytest.mark.asyncio
async def test_concurrent_claim_and_tenant_isolation(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _seed(http_db["factory"], tenant_id)
    async with http_db["factory"]() as session:
        session.add(
            Tenant(
                id=OTHER_TENANT, auth_org_id="org_other", slug="other", name="Other", branding={}
            )
        )
        await session.commit()
    async with _client() as client:
        ticket = await _raise(client, tenant_id, ids["chat"])
        # A stale claim: someone else claimed it after this page loaded.
        async with http_db["factory"]() as session:
            session.info["tenant_id"] = tenant_id
            row = await session.get(SupportTicket, uuid.UUID(ticket["id"]))
            from app.support import tickets as desk

            stale = TenantContext(tenant_id, "l1-b", Role.support_l1, "org_demo_acme")
            row_copy = SupportTicket(**{
                column.name: getattr(row, column.name) for column in SupportTicket.__table__.c
            })
            await client.post(f"{BASE}/{ticket['id']}/work", headers=_l1(tenant_id))
            with pytest.raises(desk.TicketError) as raised:
                await desk.start_work(session, stale, row_copy)
            assert raised.value.status_code == 409

        other = _headers(OTHER_TENANT)
        assert (await client.get(f"{BASE}/{ticket['id']}", headers=other)).status_code == 404
        assert (await client.get(BASE, headers=other)).json()["total"] == 0
        cross = await client.post(BASE, json={"activity_id": str(ids["chat"])}, headers=other)
        assert cross.status_code == 404
