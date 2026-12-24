"""Impressions: what an agent or team learns about each person, how runs use it, who sees it."""

from __future__ import annotations

import uuid
from datetime import timedelta
from types import SimpleNamespace

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from test_activities import _seed
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)

from app.agent_runtime.factory import AgentFactoryService, RuntimeRequest
from app.core.after_commit import drain
from app.db.models import (
    AgentVersion,
    AuditEvent,
    ConversationSession,
    Impression,
    ImpressionFact,
    Membership,
    Role,
    TeamVersion,
    Tenant,
)
from app.db.repositories import AgentRepository
from app.impressions import service
from app.impressions.service import (
    MAX_FACTS,
    ImpressionError,
    ImpressionRepository,
    LearnedImpression,
    context_text,
    due,
    impression_context,
    learn_after_run,
    transcript,
)
from app.main import app
from app.tenancy.context import TenantContext

OTHER_TENANT = uuid.UUID("22222222-2222-2222-2222-222222222222")


def _ctx(tenant_id, user_id="user-1", role=Role.end_user, **extra) -> TenantContext:
    return TenantContext(tenant_id, user_id, role, "org_demo_acme", **extra)


def _client():
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


async def _members(factory, tenant_id, *people):
    async with factory() as session:
        for user_id, name, role in people:
            session.add(
                Membership(
                    id=uuid.uuid4(),
                    tenant_id=tenant_id,
                    user_id=user_id,
                    display_name=name,
                    email=f"{user_id}@acme.test",
                    role=role,
                )
            )
        await session.commit()


async def _setup(http_db, monkeypatch, *, switch=True):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    factory = http_db["factory"]
    ids = await _seed(factory, tenant_id)
    await _members(
        factory,
        tenant_id,
        ("admin-1", "Ada Admin", Role.tenant_admin),
        ("user-1", "Uma User", Role.end_user),
    )
    async with factory() as session:
        for model in (AgentVersion, TeamVersion):
            for version in (await session.scalars(select(model))).all():
                version.settings = {**(version.settings or {}), "impressions": switch}
        await session.commit()

    async def can_run(*_args, **_kwargs):
        return None

    monkeypatch.setattr("app.billing.service.BillingService.assert_can_run", can_run)
    return ids


class FakeModel:
    def __init__(self, *answers: LearnedImpression):
        self.answers = list(answers)
        self.prompts: list[str] = []

    async def __call__(self, session, context, *, model_id, instructions, prompt):
        self.prompts.append(prompt)
        return self.answers.pop(0) if self.answers else LearnedImpression()


# ---- pure helpers ---------------------------------------------------------------------------


def _row(**values):
    defaults = {"impression": "", "feedback": "", "learned_at": None}
    return SimpleNamespace(**(defaults | values))


def test_context_block_and_cleaning():
    assert context_text(_row(), []) is None
    text = context_text(
        _row(impression="Finance lead; wants short answers.", feedback="Disliked long lists."),
        [SimpleNamespace(fact="Works in Pune")],
    )
    assert text.startswith("<about_this_person>") and text.endswith("</about_this_person>")
    assert "Impression: Finance lead; wants short answers." in text
    assert "Their feedback on your earlier replies: Disliked long lists." in text
    assert "- Works in Pune" in text
    assert "believe what they say now" in text
    assert service.clean("  a   b \n\n  c ", 100) == "a b\nc"
    with pytest.raises(ImpressionError, match="1,000"):
        service.clean("x" * 1001, 1000)


def test_learning_schedule():
    activity = SimpleNamespace(id=uuid.uuid4(), run_count=5)
    assert due(None, activity, now_please=False)
    fresh = service.now() - timedelta(minutes=5)
    same = _row(learned_session_id=activity.id, learned_run_count=4, learned_at=fresh)
    assert not due(same, activity, now_please=False)  # only one new run
    assert due(same, activity, now_please=True)  # feedback asks now
    assert due(
        _row(learned_session_id=activity.id, learned_run_count=2, learned_at=fresh),
        activity,
        now_please=False,
    )
    other = _row(learned_session_id=uuid.uuid4(), learned_run_count=9, learned_at=fresh)
    assert due(other, activity, now_please=False)  # a new conversation
    just_now = _row(learned_session_id=activity.id, learned_run_count=0, learned_at=service.now())
    assert not due(just_now, activity, now_please=True)  # a burst costs one call


def test_transcript_keeps_only_this_persons_feedback():
    detail = SimpleNamespace(
        runs=[SimpleNamespace(message="Hi", reply="Hello", error=None)],
        feedback=[
            SimpleNamespace(user_id="user-1", rating=-1, comment="Too long"),
            SimpleNamespace(user_id="admin-1", rating=1, comment="Admin note"),
        ],
    )
    text = transcript(detail, "user-1")
    assert "Too long" in text and "Admin note" not in text


# ---- admin console --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_admin_creates_edits_and_searches(http_db, monkeypatch):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _setup(http_db, monkeypatch)
    admin = _headers(tenant_id)
    async with _client() as client:
        made = await client.post(
            "/admin/impressions",
            json={
                "target_type": "agent",
                "target_id": str(ids["agent"]),
                "user_id": "user-1",
                "impression": "Prefers   short answers.",
                "feedback": "",
            },
            headers=admin,
        )
        assert made.status_code == 201, made.text
        body = made.json()
        assert body["user_label"] == "Uma User" and body["target_name"] == "Refunds"
        assert body["impression"] == "Prefers short answers." and body["impressions_on"] is True
        impression_id = body["id"]
        assert (
            await client.post(
                "/admin/impressions",
                json={"target_type": "agent", "target_id": str(ids["agent"]), "user_id": "user-1"},
                headers=admin,
            )
        ).status_code == 409
        for payload, status in (
            ({"target_type": "agent", "target_id": str(uuid.uuid4())}, 422),
            ({"target_type": "agent", "target_id": str(ids["agent"]), "user_id": "stranger"}, 422),
            ({"target_type": "agent", "target_id": str(ids["agent"]), "user_id": "guest:abc"}, 422),
        ):
            response = await client.post("/admin/impressions", json=payload, headers=admin)
            assert response.status_code == status, (payload, response.text)
        # The admin, by default, for the team.
        mine = await client.post(
            "/admin/impressions",
            json={"target_type": "team", "target_id": str(ids["team"]), "feedback": "Likes tables"},
            headers=admin,
        )
        assert mine.json()["user_id"] == "admin-1"

        too_long = await client.patch(
            f"/admin/impressions/{impression_id}", json={"feedback": "x" * 1001}, headers=admin
        )
        assert too_long.status_code == 422
        edited = await client.patch(
            f"/admin/impressions/{impression_id}",
            json={"feedback": "Hated the jargon"},
            headers=admin,
        )
        assert edited.json()["feedback"] == "Hated the jargon"
        assert edited.json()["impression"] == "Prefers short answers."

        fact = await client.post(
            f"/admin/impressions/{impression_id}/facts",
            json={"fact": "Works in Pune"},
            headers=admin,
        )
        assert fact.status_code == 201 and fact.json()["origin"] == "manual"
        dup = await client.post(
            f"/admin/impressions/{impression_id}/facts",
            json={"fact": "works in pune."},
            headers=admin,
        )
        assert dup.status_code == 422
        changed = await client.patch(
            f"/admin/impressions/{impression_id}/facts/{fact.json()['id']}",
            json={"fact": "Works in Pune, India"},
            headers=admin,
        )
        assert changed.json()["fact"] == "Works in Pune, India"

        stats = (await client.get("/admin/impressions/stats", headers=admin)).json()
        assert stats == {
            "total": 2,
            "with_impression": 1,
            "with_feedback": 2,
            "recent": 2,
            "facts": 1,
        }
        by_person = (await client.get("/admin/impressions?q=uma", headers=admin)).json()
        assert [item["user_label"] for item in by_person["items"]] == ["Uma User"]
        by_target = (await client.get("/admin/impressions?q=crew", headers=admin)).json()
        assert [item["target_name"] for item in by_target["items"]] == ["Crew"]
        narrowed = (
            await client.get(f"/admin/impressions?target_id={ids['agent']}", headers=admin)
        ).json()
        assert narrowed["total"] == 1 and narrowed["items"][0]["facts_count"] == 1
        nobody = (await client.get("/admin/impressions?q=zzz", headers=admin)).json()
        assert nobody == {"items": [], "total": 0}

        targets = (await client.get("/admin/impressions/targets", headers=admin)).json()
        assert {(t["name"], t["impressions_on"]) for t in targets} == {
            ("Refunds", True),
            ("Crew", True),
        }
        people = (await client.get("/admin/impressions/people", headers=admin)).json()
        assert {p["label"] for p in people} == {"Ada Admin", "Uma User"}

        member = _headers(tenant_id, "user-1", Role.end_user)
        assert (await client.get("/admin/impressions", headers=member)).status_code == 403
        assert (
            await client.get(f"/admin/impressions/{impression_id}", headers=_headers(OTHER_TENANT))
        ).status_code in (403, 404)

        removed = await client.delete(
            f"/admin/impressions/{impression_id}/facts/{fact.json()['id']}", headers=admin
        )
        assert removed.status_code == 204
        assert (
            await client.delete(f"/admin/impressions/{impression_id}", headers=admin)
        ).status_code == 204
        assert (
            await client.get(f"/admin/impressions/{impression_id}", headers=admin)
        ).status_code == 404

    async with http_db["factory"]() as session:
        actions = set((await session.scalars(select(AuditEvent.action))).all())
    assert {
        "impression.create",
        "impression.update",
        "impression.fact.add",
        "impression.fact.update",
        "impression.fact.delete",
        "impression.delete",
    } <= actions


@pytest.mark.asyncio
async def test_other_workspaces_impressions_are_invisible(http_db, monkeypatch):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _setup(http_db, monkeypatch)
    async with http_db["factory"]() as session:
        session.add(Tenant(id=OTHER_TENANT, auth_org_id="org_globex", slug="globex", name="Globex"))
        await session.commit()
    async with _client() as client:
        made = await client.post(
            "/admin/impressions",
            json={"target_type": "agent", "target_id": str(ids["agent"]), "user_id": "user-1"},
            headers=_headers(tenant_id),
        )
        theirs = made.json()["id"]
        globex = _headers(OTHER_TENANT)
        assert (await client.get("/admin/impressions", headers=globex)).json()["total"] == 0
        for method, path in (
            ("get", f"/admin/impressions/{theirs}"),
            ("patch", f"/admin/impressions/{theirs}"),
            ("delete", f"/admin/impressions/{theirs}"),
            ("post", f"/admin/impressions/{theirs}/facts"),
        ):
            body = {"fact": "x", "feedback": "y"} if method in ("patch", "post") else None
            response = await client.request(method, path, json=body, headers=globex)
            assert response.status_code == 404, (method, path, response.status_code)
        # Another workspace's agent can't be the target either.
        cross = await client.post(
            "/admin/impressions",
            json={"target_type": "agent", "target_id": str(ids["agent"])},
            headers=globex,
        )
        assert cross.status_code == 422


# ---- learning -------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_runs_and_feedback_teach_the_agent(http_db, monkeypatch):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _setup(http_db, monkeypatch)
    model = FakeModel(
        LearnedImpression(
            impression="Asks about refunds; wants quick confirmation.",
            feedback="",
            new_facts=["Has order 42", "has order 42.", ""],
        ),
        LearnedImpression(
            impression="Asks about refunds; wants quick confirmation.",
            feedback="Didn't like waiting for the refund.",
            new_facts=["Prefers email updates"],
            outdated_facts=[1, 2, 7],  # 1 learned, 2 the admin's, 7 doesn't exist
        ),
    )
    monkeypatch.setattr(service, "run_learning", model)
    user = _ctx(tenant_id)
    await learn_after_run(user, "chat-1")
    async with http_db["factory"]() as session:
        row = await session.scalar(select(Impression))
        facts = (await session.scalars(select(ImpressionFact))).all()
    assert row.user_id == "user-1" and row.target_id == ids["agent"]
    assert row.impression == "Asks about refunds; wants quick confirmation."
    assert [fact.fact for fact in facts] == ["Has order 42"]
    assert facts[0].origin == "learned" and facts[0].source_activity_id == ids["chat"]
    assert (
        "Person: Refund order   42 please" in model.prompts[0] and "(none yet)" in model.prompts[0]
    )

    # Straight after: not due again (one model call per burst).
    await learn_after_run(user, "chat-1")
    assert len(model.prompts) == 1

    # Feedback asks to learn now (after the short gap).
    async with http_db["factory"]() as session:
        stored = await session.get(Impression, row.id)
        stored.learned_at = service.now() - timedelta(minutes=5)
        session.add(
            ImpressionFact(
                id=uuid.uuid4(),
                tenant_id=tenant_id,
                impression_id=row.id,
                fact="VIP customer",
                origin="manual",
                # Older, so it is numbered after the learned fact.
                created_at=service.now() - timedelta(days=1),
                updated_at=service.now() - timedelta(days=1),
            )
        )
        await session.commit()
    async with _client() as client:
        rated = await client.post(
            "/api/sessions/chat-1/feedback",
            json={"rating": -1, "comment": "Took too long"},
            headers=_headers(tenant_id, "user-1", Role.end_user),
        )
        assert rated.status_code == 200, rated.text
    await drain()
    assert len(model.prompts) == 2
    assert "Their feedback: thumbs down — Took too long" in model.prompts[1]
    assert "1. " in model.prompts[1] and "Has order 42" in model.prompts[1]
    async with http_db["factory"]() as session:
        row = await session.get(Impression, row.id)
        facts = {
            fact.fact: fact.origin for fact in (await session.scalars(select(ImpressionFact))).all()
        }
    assert row.feedback == "Didn't like waiting for the refund."
    assert "1. Has order 42\n2. VIP customer" in model.prompts[1]
    # Outdated: the learned fact went; the admin's fact stays until an admin changes it.
    assert facts == {"VIP customer": "manual", "Prefers email updates": "learned"}


@pytest.mark.asyncio
async def test_learning_needs_the_switch_and_a_real_member(http_db, monkeypatch):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    await _setup(http_db, monkeypatch, switch=False)
    model = FakeModel()
    monkeypatch.setattr(service, "run_learning", model)
    await learn_after_run(_ctx(tenant_id), "chat-1")  # switch off
    # The team conversation belongs to user-2, who isn't a member here.
    async with http_db["factory"]() as session:
        for version in (await session.scalars(select(TeamVersion))).all():
            version.settings = {"impressions": True}
        await session.commit()
    await learn_after_run(_ctx(tenant_id, "user-2"), "sla_abc", team_event=True)
    # Service accounts and embed visitors are never remembered.
    await learn_after_run(_ctx(tenant_id, principal_type="service_account"), "chat-1")
    await learn_after_run(_ctx(tenant_id, verified_end_user_id=uuid.uuid4()), "chat-1")
    # Someone else's conversation id doesn't let you learn into it.
    await learn_after_run(_ctx(tenant_id, "admin-1", Role.tenant_admin), "chat-1")
    assert model.prompts == []
    async with http_db["factory"]() as session:
        assert (await session.scalar(select(Impression))) is None


@pytest.mark.asyncio
async def test_team_runs_learn_once_per_team_run(http_db, monkeypatch):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _setup(http_db, monkeypatch)
    await _members(http_db["factory"], tenant_id, ("user-2", "Ravi", Role.end_user))
    model = FakeModel(LearnedImpression(impression="Coordinates shipments."))
    monkeypatch.setattr(service, "run_learning", model)
    member_event = _ctx(tenant_id, "user-2")
    await learn_after_run(member_event, "sla_abc")  # a member agent's RunCompleted
    assert model.prompts == []
    await learn_after_run(member_event, "sla_abc", team_event=True)
    async with http_db["factory"]() as session:
        row = await session.scalar(select(Impression))
    assert row.target_type == "team" and row.target_id == ids["team"]


@pytest.mark.asyncio
async def test_admin_learn_now_and_fact_cap(http_db, monkeypatch):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _setup(http_db, monkeypatch, switch=False)
    many = [f"Fact number {index}" for index in range(5)]
    monkeypatch.setattr(service, "run_learning", FakeModel(LearnedImpression(new_facts=many)))
    admin = _headers(tenant_id)
    async with _client() as client:
        learned = await client.post(
            "/admin/impressions/learn", json={"activity_id": str(ids["chat"])}, headers=admin
        )
        assert learned.status_code == 200, learned.text
        assert len(learned.json()["facts"]) == 5
        assert learned.json()["facts"][0]["source_activity_name"]
        again = await client.post(
            "/admin/impressions/learn", json={"activity_id": str(ids["chat"])}, headers=admin
        )
        assert again.status_code == 409  # just learned
        missing = await client.post(
            "/admin/impressions/learn", json={"activity_id": str(uuid.uuid4())}, headers=admin
        )
        assert missing.status_code == 404

        async def unreadable(*_a, **_k):
            return LearnedImpression.model_validate({"new_facts": "nope"})

        async with http_db["factory"]() as session:
            stored = await session.scalar(select(Impression))
            stored.learned_at = service.now() - timedelta(minutes=5)
            await session.commit()
        monkeypatch.setattr(service, "run_learning", unreadable)
        broken = await client.post(
            "/admin/impressions/learn", json={"activity_id": str(ids["chat"])}, headers=admin
        )
        assert broken.status_code == 502 and "nope" not in broken.text

    async with http_db["factory"]() as session:
        session.info["tenant_id"] = tenant_id
        repo = ImpressionRepository(session, _ctx(tenant_id, "admin-1", Role.tenant_admin))
        row = await session.scalar(select(Impression))
        for index in range(MAX_FACTS - 5):
            await repo.add_fact(row, f"Manual {index}")
        with pytest.raises(ImpressionError, match="at most"):
            await repo.add_fact(row, "One too many")


# ---- runs use it ----------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_runs_get_only_their_own_persons_impression(session, monkeypatch):
    tenant_id = uuid.UUID("11111111-1111-1111-1111-111111111111")
    admin = _ctx(tenant_id, "admin-1", Role.tenant_admin)
    session.info["tenant_id"] = tenant_id
    for user_id in ("user-1", "user-2"):
        session.add(
            Membership(
                id=uuid.uuid4(),
                tenant_id=tenant_id,
                user_id=user_id,
                display_name=user_id,
                role=Role.end_user,
            )
        )
    repo = AgentRepository(session, admin)
    config = await repo.create_config(slug="helper", name="Helper")
    version = await repo.create_draft(
        config_id=config.id, instructions="Help.", model_id="openai:gpt-4.1-mini", temperature=0
    )
    version.settings = {**(version.settings or {}), "goal": "Resolve refunds", "impressions": True}
    await repo.publish(version.id)
    impressions = ImpressionRepository(session, admin)
    mine = await impressions.create(
        target_type="agent",
        target_id=config.id,
        user_id="user-1",
        impression="Likes bullet points.",
    )
    await impressions.add_fact(mine, "Works night shifts")
    await session.flush()

    class FakeAgent:
        def __init__(self, **kwargs):
            self.kwargs = kwargs
            self.id = kwargs["id"]

    monkeypatch.setattr("app.agent_runtime.factory.Agent", FakeAgent)
    monkeypatch.setattr("app.agent_runtime.factory.OpenAIChat", lambda **kw: SimpleNamespace(**kw))

    async def run_as(user_id, **extra):
        factory = AgentFactoryService(
            session, _ctx(tenant_id, user_id, **extra), allowed_hosts=set()
        )
        return await factory.create(
            RuntimeRequest(version_id=version.id, session_id="s", preview=False, pin_session=False)
        )

    agent = await run_as("user-1")
    context = agent.kwargs["additional_context"]
    assert context.startswith("Your goal: Resolve refunds")  # the agent's own context stays
    assert "Likes bullet points." in context and "- Works night shifts" in context
    other = await run_as("user-2")
    assert "about_this_person" not in (other.kwargs.get("additional_context") or "")
    service_account = await run_as("user-1", principal_type="service_account")
    assert "about_this_person" not in (service_account.kwargs.get("additional_context") or "")

    version.settings = {**version.settings, "impressions": False}
    await session.flush()
    off = await run_as("user-1")
    assert "about_this_person" not in (off.kwargs.get("additional_context") or "")
    assert await impression_context(session, _ctx(tenant_id, "user-1"), "agent", config.id)


# ---- the person themselves ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_people_see_and_forget_what_agents_remember(http_db, monkeypatch):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _setup(http_db, monkeypatch)
    await _members(http_db["factory"], tenant_id, ("user-2", "Ravi", Role.end_user))
    admin = _headers(tenant_id)
    async with _client() as client:
        uma = (
            await client.post(
                "/admin/impressions",
                json={
                    "target_type": "agent",
                    "target_id": str(ids["agent"]),
                    "user_id": "user-1",
                    "impression": "Brief answers",
                },
                headers=admin,
            )
        ).json()
        ravi = (
            await client.post(
                "/admin/impressions",
                json={"target_type": "team", "target_id": str(ids["team"]), "user_id": "user-2"},
                headers=admin,
            )
        ).json()
        fact = (
            await client.post(
                f"/admin/impressions/{uma['id']}/facts",
                json={"fact": "Lives in Pune"},
                headers=admin,
            )
        ).json()
        me = _headers(tenant_id, "user-1", Role.end_user)
        listed = (await client.get("/api/me/impressions", headers=me)).json()
        assert [(item["target_name"], item["impression"]) for item in listed] == [
            ("Refunds", "Brief answers")
        ]
        assert listed[0]["facts"][0]["fact"] == "Lives in Pune"
        # Someone else's impression is "not found", not "forbidden".
        assert (
            await client.delete(f"/api/me/impressions/{ravi['id']}", headers=me)
        ).status_code == 404
        assert (
            await client.delete(f"/api/me/impressions/{uma['id']}/facts/{fact['id']}", headers=me)
        ).status_code == 204
        assert (
            await client.delete(f"/api/me/impressions/{uma['id']}", headers=me)
        ).status_code == 204
        assert (await client.get("/api/me/impressions", headers=me)).json() == []
        ravi_sees = (
            await client.get(
                "/api/me/impressions", headers=_headers(tenant_id, "user-2", Role.end_user)
            )
        ).json()
        assert [item["id"] for item in ravi_sees] == [ravi["id"]]

    async with http_db["factory"]() as session:
        actions = set((await session.scalars(select(AuditEvent.action))).all())
        assert {"impression.forget", "impression.fact.forget"} <= actions
        assert (await session.scalar(select(ConversationSession).limit(1))) is not None
