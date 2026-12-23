"""Activities: conversation summaries, filters, detail, logs, export, rename, stop, feedback."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from httpx import ASGITransport, AsyncClient
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)

from app.db.models import ConversationSession, Role, Tenant, TraceRecord
from app.db.repositories import AgentRepository, SessionRepository, TeamRepository
from app.main import app
from app.observability.repository import TraceRepository, token_counts
from app.tenancy.context import TenantContext

OTHER_TENANT = uuid.UUID("22222222-2222-2222-2222-222222222222")


def _ctx(tenant_id, user_id="user-1", role=Role.end_user) -> TenantContext:
    return TenantContext(tenant_id, user_id, role, "org_demo_acme")


def _client():
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


async def _seed(factory, tenant_id):
    """Two users, an agent chat (completed, with tools), a team on Slack (running)."""
    async with factory() as session:
        session.info["tenant_id"] = tenant_id
        admin = _ctx(tenant_id, "admin-1", Role.tenant_admin)
        agents = AgentRepository(session, admin)
        agent = await agents.create_config(slug="refunds", name="Refunds")
        agent_version = await agents.create_draft(
            config_id=agent.id,
            instructions="Help with refunds.",
            model_id="openai:gpt-4.1-mini",
            temperature=0,
        )
        await agents.publish(agent_version.id)
        teams = TeamRepository(session, admin)
        team = await teams.create_config(slug="crew", name="Crew")
        team_version = await teams.create_draft(
            config_id=team.id,
            instructions="Coordinate.",
            mode="coordinate",
            model_id="openai:gpt-4.1",
            temperature=0,
            member_config_ids=[agent.id],
        )
        await teams.publish(team_version.id)

        user = _ctx(tenant_id, "user-1")
        chat = await SessionRepository(session, user).pin(
            external_session_id="chat-1",
            agent_config_id=agent.id,
            agent_version_id=agent_version.id,
            runtime_session_id="rt-chat-1",
            runtime_user_id="rt-user-1",
        )
        traces = TraceRepository(session, user)
        first = await traces.start(
            conversation=chat,
            target_id=agent.id,
            version_id=agent_version.id,
            name="Agent run",
            message="Refund order   42 please",
            metadata={},
            channel="chat",
        )
        await traces.record_event(
            first.id,
            {
                "event": "ToolCallCompleted",
                "tool": {"tool_name": "lookup_order", "tool_args": {"id": 42}, "result": "paid"},
            },
        )
        await traces.record_event(
            first.id,
            {
                "event": "RunCompleted",
                "run_id": "run-1",
                "content": "Refund started.",
                "metrics": {
                    "input_tokens": 100,
                    "output_tokens": 20,
                    "cache_read_tokens": 30,
                    "reasoning_tokens": 5,
                },
            },
        )
        second = await traces.start(
            conversation=chat,
            target_id=agent.id,
            version_id=agent_version.id,
            name="Agent run",
            message="Thanks",
            metadata={},
            channel="chat",
        )
        await traces.record_event(second.id, {"event": "RunError", "error": "model timeout"})

        other = _ctx(tenant_id, "user-2")
        slack = await SessionRepository(session, other).pin_team(
            external_session_id="sla_abc",
            team_config_id=team.id,
            team_version_id=team_version.id,
            runtime_session_id="rt-sla",
            runtime_user_id="rt-user-2",
        )
        running = await TraceRepository(session, other).start(
            conversation=slack,
            target_id=team.id,
            version_id=team_version.id,
            name="Public slack team",
            message="Status of ticket 7?",
            metadata={},
            channel="slack",
        )
        await TraceRepository(session, other).record_event(
            running.id, {"event": "RunStarted", "run_id": "run-slack"}
        )
        # A conversation with no runs yet is not an activity.
        await SessionRepository(session, other).pin(
            external_session_id="empty",
            agent_config_id=agent.id,
            agent_version_id=agent_version.id,
            runtime_session_id="rt-empty",
            runtime_user_id="rt-user-2",
        )
        await session.commit()
        return {"chat": chat.id, "slack": slack.id, "agent": agent.id, "team": team.id}


def test_token_counts():
    assert token_counts({"input_tokens": 3, "output_tokens": 4})["total_tokens"] == 7
    assert token_counts({"input_tokens": "x", "total_tokens": True})["total_tokens"] == 0
    assert token_counts(None)["input_tokens"] == 0


@pytest.mark.asyncio
async def test_summary_is_kept_on_the_conversation(http_db):  # noqa: F811
    ids = await _seed(http_db["factory"], http_db["tenant_id"])
    async with http_db["factory"]() as session:
        chat = await session.get(ConversationSession, ids["chat"])
        assert chat.channel == "chat"
        assert chat.run_count == 2
        assert chat.activity_status == "failed"  # the latest run failed
        assert chat.first_message == "Refund order 42 please"
        assert (chat.input_tokens, chat.output_tokens, chat.total_tokens) == (100, 20, 120)
        assert (chat.cache_read_tokens, chat.reasoning_tokens) == (30, 5)
        slack = await session.get(ConversationSession, ids["slack"])
        assert (slack.channel, slack.activity_status, slack.run_count) == ("slack", "running", 1)


@pytest.mark.asyncio
async def test_list_counts_and_filters(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _seed(http_db["factory"], tenant_id)
    admin = _headers(tenant_id)
    async with _client() as client:
        page = await client.get("/admin/activities", headers=admin)
        assert page.status_code == 200, page.text
        body = page.json()
        assert body["total"] == 2
        assert body["counts"] == {
            "running": 1,
            "needs_input": 0,
            "completed": 0,
            "failed": 1,
            "stopped": 0,
            "total": 2,
        }
        by_id = {item["id"]: item for item in body["items"]}
        chat = by_id[str(ids["chat"])]
        assert chat["name"] == "Refund order 42 please"
        assert chat["target_name"] == "Refunds" and chat["target_type"] == "agent"
        assert chat["total_tokens"] == 120 and chat["run_count"] == 2

        async def total(**params):
            response = await client.get("/admin/activities", params=params, headers=admin)
            assert response.status_code == 200, response.text
            return response.json()["total"]

        assert await total(channel="slack") == 1
        assert await total(status="running") == 1
        assert await total(user_id="user-1") == 1
        assert await total(target_type="team") == 1
        assert await total(target_id=str(ids["agent"])) == 1
        assert await total(q="ticket") == 1
        assert await total(start=(datetime.now(UTC) + timedelta(days=1)).isoformat()) == 0
        # Counts ignore the status filter so the tiles stay meaningful.
        filtered = await client.get(
            "/admin/activities", params={"status": "running"}, headers=admin
        )
        assert filtered.json()["counts"]["total"] == 2
        assert (
            await client.get("/admin/activities", params={"channel": "fax"}, headers=admin)
        ).status_code == 422

        choices = (await client.get("/admin/activities/filters", headers=admin)).json()
        assert {user["id"] for user in choices["users"]} == {"user-1", "user-2"}
        assert {target["name"] for target in choices["targets"]} >= {"Refunds", "Crew"}
        assert "scheduled" in choices["channels"]


@pytest.mark.asyncio
async def test_detail_logs_and_export(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _seed(http_db["factory"], tenant_id)
    admin = _headers(tenant_id)
    async with _client() as client:
        detail = await client.get(f"/admin/activities/{ids['chat']}", headers=admin)
        assert detail.status_code == 200, detail.text
        body = detail.json()
        assert body["tokens"]["total_tokens"] == 120
        assert [run["status"] for run in body["runs"]] == ["completed", "error"]
        first, second = body["runs"]
        assert first["message"] == "Refund order   42 please"
        assert first["reply"] == "Refund started."
        assert first["model_id"] == "openai:gpt-4.1-mini"
        assert first["tokens"]["input_tokens"] == 100
        tool = next(step for step in first["steps"] if step["tool_name"])
        assert tool == {
            **tool,
            "tool_name": "lookup_order",
            "arguments": '{"id": 42}',
            "result": "paid",
        }
        assert second["error"] == "model timeout"

        logs = (await client.get(f"/admin/activities/{ids['chat']}/logs", headers=admin)).json()
        assert "lookup_order" in logs["text"] and "RunError" in logs["text"]

        exported = (
            await client.get(f"/admin/activities/{ids['chat']}/export", headers=admin)
        ).json()
        assert exported["activity_id"] == str(ids["chat"])
        assert exported["total_count"] == 4
        assert [message["role"] for message in exported["messages"]] == [
            "user",
            "assistant",
            "user",
            "assistant",
        ]
        assert exported["messages"][1]["tools"][0]["tool_name"] == "lookup_order"
        assert exported["artifacts"] == []

        missing = await client.get(f"/admin/activities/{uuid.uuid4()}", headers=admin)
        assert missing.status_code == 404


@pytest.mark.asyncio
async def test_rename_and_stop(http_db, monkeypatch):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _seed(http_db["factory"], tenant_id)
    admin = _headers(tenant_id)
    cancelled = []

    async def fake_cancel(run_id):
        cancelled.append(run_id)
        return True

    monkeypatch.setattr("agno.run.cancel.acancel_run", fake_cancel)
    async with _client() as client:
        renamed = await client.patch(
            f"/admin/activities/{ids['chat']}", json={"name": "  Refund   42 "}, headers=admin
        )
        assert renamed.status_code == 200
        assert renamed.json()["name"] == "Refund 42"
        assert (
            await client.patch(
                f"/admin/activities/{ids['chat']}", json={"name": " "}, headers=admin
            )
        ).status_code == 422

        idle = await client.post(f"/admin/activities/{ids['chat']}/stop", headers=admin)
        assert idle.status_code == 409

        stopped = await client.post(f"/admin/activities/{ids['slack']}/stop", headers=admin)
        assert stopped.status_code == 200, stopped.text
        assert stopped.json() == {"stopped": True, "was_running": True}
        assert cancelled == ["run-slack"]
        after = (await client.get(f"/admin/activities/{ids['slack']}", headers=admin)).json()
        assert after["status"] == "stopped"
        assert after["runs"][0]["status"] == "cancelled"


@pytest.mark.asyncio
async def test_feedback_from_the_conversation_owner(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _seed(http_db["factory"], tenant_id)
    owner = _headers(tenant_id, user_id="user-1", role=Role.end_user)
    stranger = _headers(tenant_id, user_id="user-2", role=Role.end_user)
    admin = _headers(tenant_id)
    async with _client() as client:
        given = await client.post(
            "/api/sessions/chat-1/feedback",
            json={"rating": 1, "run_id": "run-1", "comment": " Great "},
            headers=owner,
        )
        assert given.status_code == 200, given.text
        assert given.json()["rating"] == 1
        changed = await client.post(
            "/api/sessions/chat-1/feedback", json={"rating": -1, "run_id": "run-1"}, headers=owner
        )
        assert changed.json()["id"] == given.json()["id"]
        assert (
            await client.post("/api/sessions/chat-1/feedback", json={"rating": 1}, headers=stranger)
        ).status_code == 404
        # Admins see feedback but cannot rate someone else's conversation.
        assert (
            await client.post("/api/sessions/chat-1/feedback", json={"rating": 1}, headers=admin)
        ).status_code == 404
        assert (
            await client.post("/api/sessions/chat-1/feedback", json={"rating": 3}, headers=owner)
        ).status_code == 422
        detail = (await client.get(f"/admin/activities/{ids['chat']}", headers=admin)).json()
        assert [(item["rating"], item["comment"]) for item in detail["feedback"]] == [(-1, None)]


@pytest.mark.asyncio
async def test_activities_are_admin_only_and_tenant_scoped(http_db):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _seed(http_db["factory"], tenant_id)
    user = _headers(tenant_id, user_id="user-1", role=Role.end_user)
    async with _client() as client:
        assert (await client.get("/admin/activities", headers=user)).status_code == 403
        assert (
            await client.get(f"/admin/activities/{ids['chat']}", headers=user)
        ).status_code == 403
        assert (
            await client.post(f"/admin/activities/{ids['chat']}/stop", headers=user)
        ).status_code == 403

    async with http_db["factory"]() as session:
        session.add(
            Tenant(
                id=OTHER_TENANT, auth_org_id="org_other", slug="other", name="Other", branding={}
            )
        )
        await session.commit()
    other_admin = _headers(OTHER_TENANT)
    async with _client() as client:
        assert (await client.get("/admin/activities", headers=other_admin)).json()["total"] == 0
        for path in ("", "/logs", "/export"):
            response = await client.get(
                f"/admin/activities/{ids['chat']}{path}", headers=other_admin
            )
            assert response.status_code == 404, path
        assert (
            await client.patch(
                f"/admin/activities/{ids['chat']}", json={"name": "x"}, headers=other_admin
            )
        ).status_code == 404


@pytest.mark.asyncio
async def test_scheduled_runs_are_traced(http_db):  # noqa: F811
    from app.db.models import Schedule
    from app.scheduler.service import SchedulerService

    tenant_id = http_db["tenant_id"]
    ids = await _seed(http_db["factory"], tenant_id)

    class FakeOutput:
        def __init__(self, message):
            self.message = message

        def to_dict(self):
            return {
                "content": f"Report for: {self.message}",
                "run_id": "sched-run",
                "status": "COMPLETED",
                "metrics": {"input_tokens": 7, "output_tokens": 3},
            }

    class FakeTeam:
        async def arun(self, message, stream=False):
            return FakeOutput(message)

    async def fake_create(self, request):
        from app.db.repositories import SessionRepository as Sessions

        team_version = await TeamRepository(
            self.agent_factory.session, self.agent_factory.context
        ).get_config(ids["team"])
        await Sessions(self.agent_factory.session, self.agent_factory.context).pin_team(
            external_session_id=request.session_id,
            team_config_id=ids["team"],
            team_version_id=team_version.published_version_id,
            runtime_session_id=f"rt-{request.session_id}",
            runtime_user_id="rt-admin",
        )
        return FakeTeam()

    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        admin = _ctx(tenant_id, "admin-1", Role.tenant_admin)
        team = await TeamRepository(session, admin).get_config(ids["team"])
        schedule = Schedule(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            name="Daily report",
            cron_expression="0 9 * * *",
            timezone="UTC",
            target_type="team",
            team_config_id=team.id,
            team_version_id=team.published_version_id,
            message="Summarise yesterday",
            input_payload={},
            created_by="admin-1",
        )
        session.add(schedule)
        await session.flush()
        import app.scheduler.service as scheduler_module

        original = scheduler_module.TeamFactoryService.create
        scheduler_module.TeamFactoryService.create = fake_create
        try:
            run = await SchedulerService(session, admin).run(schedule.id)
        finally:
            scheduler_module.TeamFactoryService.create = original
        assert run.status == "completed", run.error
        await session.commit()

    async with _client() as client:
        page = await client.get(
            "/admin/activities", params={"channel": "scheduled"}, headers=_headers(tenant_id)
        )
        items = page.json()["items"]
        assert len(items) == 1
        assert items[0]["status"] == "completed"
        assert items[0]["total_tokens"] == 10
        detail = (
            await client.get(f"/admin/activities/{items[0]['id']}", headers=_headers(tenant_id))
        ).json()
        assert detail["runs"][0]["reply"] == "Report for: Summarise yesterday"
        assert detail["runs"][0]["name"] == "Scheduled: Daily report"

    async with http_db["factory"]() as session:
        assert (
            await session.scalar(
                __import__("sqlalchemy")
                .select(TraceRecord)
                .where(TraceRecord.run_id == "sched-run")
            )
        ) is not None
