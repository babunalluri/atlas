"""Training: analyse activities into draft examples, review them, and guide runs with them.

No model or embedding provider is called: analysis is replaced by a fixed
answer and embeddings by a deterministic bag-of-words vector.
"""

from __future__ import annotations

import hashlib
import uuid
from types import SimpleNamespace

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from test_activities import _seed
from test_agent_settings import _headers, http_db  # noqa: F401  (fixture)

from app.agent_runtime.factory import AgentFactoryService, RuntimeRequest
from app.db.models import (
    ActivityFeedback,
    AuditEvent,
    Role,
    Tenant,
    TrainingExample,
)
from app.db.repositories import AgentRepository
from app.knowledge.embeddings import EmbeddingService
from app.main import app
from app.tenancy.context import TenantContext
from app.training import service
from app.training.runtime import combine_retrievers, training_retriever
from app.training.service import (
    ActivityAnalysis,
    DraftExample,
    TrainingError,
    TrainingRepository,
)

DIM = 1536
OTHER_TENANT = uuid.UUID("22222222-2222-2222-2222-222222222222")


def _ctx(tenant_id, user_id="admin-1", role=Role.tenant_admin) -> TenantContext:
    return TenantContext(tenant_id, user_id, role, "org_demo_acme")


def _client():
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


def _vector(text: str) -> list[float]:
    vector = [0.0] * DIM
    for term in service.terms(text):
        vector[int(hashlib.sha256(term.encode()).hexdigest(), 16) % DIM] += 1.0
    return vector


def _fake_embedder(calls: list[list[str]] | None = None) -> EmbeddingService:
    async def embed(texts):
        if calls is not None:
            calls.append(list(texts))
        return [_vector(text) for text in texts]

    return EmbeddingService(api_key=None, embed_callable=embed)


def _no_embedder() -> EmbeddingService:
    return EmbeddingService(api_key=None)


@pytest.fixture
def embeddings(monkeypatch):
    """Switchable fake embedder: state['on'] False means no OpenAI credential."""
    state = {"on": True, "calls": []}

    async def embedder_for(_session, _context):
        return _fake_embedder(state["calls"]) if state["on"] else _no_embedder()

    monkeypatch.setattr(service, "embedder_for", embedder_for)
    return state


# ---- helpers --------------------------------------------------------------------------------


def test_terms_and_scores():
    assert service.terms("How do I reset MY password?") == {"reset", "password"}
    assert service.keyword_score({"reset", "password"}, "Reset a password") == 1.0
    assert service.keyword_score(set(), "anything") == 0.0
    assert service.cosine([1, 0], [1, 0]) == pytest.approx(1.0)
    assert service.cosine([1, 0], [0, 1]) == 0.0
    assert service.cosine([], []) == 0.0
    with pytest.raises(TrainingError):
        service.clean_text("  ", 10, "question")
    with pytest.raises(TrainingError):
        service.clean_text("x" * 11, 10, "answer")
    assert service.clean_text(None, 10, "guidance", required=False) == ""


# ---- analysis and review over HTTP ----------------------------------------------------------


@pytest.mark.asyncio
async def test_analyse_review_and_approve(http_db, monkeypatch, embeddings):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _seed(http_db["factory"], tenant_id)
    async with http_db["factory"]() as session:
        session.add(
            ActivityFeedback(
                tenant_id=tenant_id,
                session_id=ids["chat"],
                user_id="user-1",
                rating=-1,
                comment="Took too long",
            )
        )
        await session.commit()

    prompts: list[dict] = []

    async def fake_analysis(_session, _context, *, model_id, instructions, prompt):
        prompts.append({"model_id": model_id, "instructions": instructions, "prompt": prompt})
        return ActivityAnalysis(
            summary="A refund was asked for and started.",
            went_well=["Looked up the order", " "],
            to_improve=["Answer faster"],
            examples=[
                DraftExample(
                    question="Can you refund order <order number>?",
                    answer="I've started the refund; it reaches you in 5 days.",
                    guidance="Look the order up before promising a refund.",
                ),
                DraftExample(question="  ", answer="ignored"),
            ],
        )

    monkeypatch.setattr(service, "run_analysis", fake_analysis)
    admin = _headers(tenant_id)
    async with _client() as client:
        analysed = await client.post(
            "/admin/training/analyze",
            json={"activity_id": str(ids["chat"]), "model_id": "openai:gpt-4.1-mini"},
            headers=admin,
        )
        assert analysed.status_code == 200, analysed.text
        body = analysed.json()
        assert body["analysis"]["went_well"] == ["Looked up the order"]
        assert body["analysis"]["example_count"] == 1
        [draft] = body["examples"]
        assert draft["status"] == "draft"
        assert draft["target_name"] == "Refunds"
        assert draft["source_activity_id"] == str(ids["chat"])
        # The model read the conversation, its tools, errors and the feedback.
        prompt = prompts[0]["prompt"]
        assert "Refund order" in prompt and "lookup_order" in prompt
        assert "model timeout" in prompt
        assert "thumbs down — Took too long" in prompt
        assert 'AI agent called "Refunds"' in prompts[0]["instructions"]

        detail = await client.get(f"/admin/training/activities/{ids['chat']}", headers=admin)
        assert detail.json()["analysis"]["summary"].startswith("A refund")
        assert len(detail.json()["examples"]) == 1

        targets = (await client.get("/admin/training/targets", headers=admin)).json()
        agent_row = next(
            item for item in targets["items"] if item["target_id"] == str(ids["agent"])
        )
        assert agent_row["activities"] == 1 and agent_row["drafts"] == 1

        listed = await client.get(
            f"/admin/training/targets/agent/{ids['agent']}/activities", headers=admin
        )
        [activity] = listed.json()["items"]
        assert activity["analyzed"] is True and activity["examples"] == 1
        assert activity["thumbs_down"] == 1

        approved = await client.patch(
            f"/admin/training/examples/{draft['id']}", json={"status": "approved"}, headers=admin
        )
        assert approved.json()["status"] == "approved"
        assert approved.json()["approved_at"] is not None

        stats = (await client.get("/admin/training/stats", headers=admin)).json()
        assert stats["approved"] == 1
        assert stats["activities_analyzed"] == 1
        assert stats["settings"] == {"use_in_runs": True, "max_examples": 3}
        assert stats["embeddings_available"] is True

        missing = await client.post(
            "/admin/training/analyze", json={"activity_id": str(uuid.uuid4())}, headers=admin
        )
        assert missing.status_code == 404

        async def broken(*_args, **_kwargs):
            raise RuntimeError("provider said: secret detail")

        monkeypatch.setattr(service, "run_analysis", broken)
        failed = await client.post(
            "/admin/training/analyze", json={"activity_id": str(ids["chat"])}, headers=admin
        )
        assert failed.status_code == 502
        assert "secret" not in failed.text

        async def unreadable(*_args, **_kwargs):
            # A provider error comes back as text where the analysis should be.
            return ActivityAnalysis.model_validate_json("OPENAI_API_KEY not set")

        monkeypatch.setattr(service, "run_analysis", unreadable)
        garbled = await client.post(
            "/admin/training/analyze", json={"activity_id": str(ids["chat"])}, headers=admin
        )
        assert garbled.status_code == 502
        assert "OPENAI" not in garbled.text and "validation" not in garbled.text

        member = _headers(tenant_id, "user-1", Role.end_user)
        for path in ("/admin/training/stats", "/admin/training/examples"):
            assert (await client.get(path, headers=member)).status_code == 403

    async with http_db["factory"]() as session:
        actions = set(
            (
                await session.scalars(
                    select(AuditEvent.action).where(AuditEvent.resource_type == "training")
                )
            ).all()
        )
    assert {"training.analyze", "training.example.approved"} <= actions


@pytest.mark.asyncio
async def test_flows_are_not_analysed(session, tenant_a):
    flow = SimpleNamespace(target_type="workflow", agent_config_id=None, team_config_id=None)
    with pytest.raises(TrainingError, match="Flows"):
        await service.analyze_activity(session, tenant_a, flow, model_id=None)


# ---- examples, embeddings and search --------------------------------------------------------


@pytest.mark.asyncio
async def test_examples_embeddings_and_search(http_db, embeddings):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _seed(http_db["factory"], tenant_id)
    admin = _headers(tenant_id)
    async with _client() as client:

        async def add(question, answer, status="approved", target=("agent", ids["agent"])):
            response = await client.post(
                "/admin/training/examples",
                json={
                    "target_type": target[0],
                    "target_id": str(target[1]),
                    "question": question,
                    "answer": answer,
                    "status": status,
                },
                headers=admin,
            )
            assert response.status_code == 201, response.text
            return response.json()

        password = await add("How do I reset my password?", "Use the reset link.")
        await add("Where is my parcel?", "Track it from Orders.", status="draft")
        await add("Reset password for a team?", "Ask the team lead.", target=("team", ids["team"]))
        assert password["has_embedding"] is False

        bad = await client.post(
            "/admin/training/examples",
            json={
                "target_type": "agent",
                "target_id": str(uuid.uuid4()),
                "question": "q",
                "answer": "a",
            },
            headers=admin,
        )
        assert bad.status_code == 404
        empty = await client.post(
            "/admin/training/examples",
            json={
                "target_type": "agent",
                "target_id": str(ids["agent"]),
                "question": "   ",
                "answer": "a",
            },
            headers=admin,
        )
        assert empty.status_code == 422

        made = await client.post("/admin/training/examples/embed", json={}, headers=admin)
        assert made.json() == {"generated": 3, "pending": 0}
        again = await client.post("/admin/training/examples/embed", json={}, headers=admin)
        assert again.json()["generated"] == 0

        found = await client.post(
            "/admin/training/search",
            json={"query": "reset password", "target_type": "agent"},
            headers=admin,
        )
        result = found.json()
        assert result["mode"] == "meaning"
        top = result["items"][0]
        assert top["id"] == password["id"] and top["would_guide"] is True
        assert all(item["target_type"] == "agent" for item in result["items"])

        # A new question needs a new embedding; a new answer doesn't.
        answer_only = await client.patch(
            f"/admin/training/examples/{password['id']}",
            json={"answer": "Use the reset link on the sign-in page."},
            headers=admin,
        )
        assert answer_only.json()["has_embedding"] is True
        reworded = await client.patch(
            f"/admin/training/examples/{password['id']}",
            json={"question": "How can I change a forgotten password?"},
            headers=admin,
        )
        assert reworded.json()["has_embedding"] is False

        pending = await client.get("/admin/training/examples?embedding=pending", headers=admin)
        assert pending.json()["total"] == 1
        drafts = await client.get(
            "/admin/training/examples?status=draft&q=PARCEL", headers=admin
        )
        assert drafts.json()["total"] == 1

        # Without an OpenAI credential: keywords still find examples, embedding is refused.
        embeddings["on"] = False
        keywords = await client.post(
            "/admin/training/search", json={"query": "forgotten password"}, headers=admin
        )
        assert keywords.json()["mode"] == "keywords"
        assert keywords.json()["items"][0]["id"] == password["id"]
        refused = await client.post("/admin/training/examples/embed", json={}, headers=admin)
        assert refused.status_code == 409
        embeddings["on"] = True

        everything = (await client.get("/admin/training/examples", headers=admin)).json()
        all_ids = [item["id"] for item in everything["items"]]
        approved_all = await client.post(
            "/admin/training/examples/bulk-status",
            json={"ids": all_ids, "status": "approved"},
            headers=admin,
        )
        assert approved_all.json() == {"updated": 1}  # only the parcel draft changed
        cleared = await client.post(
            "/admin/training/examples/bulk-delete",
            json={"ids": all_ids, "embeddings_only": True},
            headers=admin,
        )
        assert cleared.json() == {"embeddings_deleted": 2}
        assert (
            await client.get("/admin/training/examples", headers=admin)
        ).json()["total"] == 3

        removed = await client.delete(f"/admin/training/examples/{password['id']}", headers=admin)
        assert removed.status_code == 204
        gone = await client.patch(
            f"/admin/training/examples/{password['id']}", json={"status": "draft"}, headers=admin
        )
        assert gone.status_code == 404

        settings = await client.put(
            "/admin/training/settings",
            json={"use_in_runs": False, "max_examples": 5},
            headers=admin,
        )
        assert settings.json() == {"use_in_runs": False, "max_examples": 5}
        too_many = await client.put(
            "/admin/training/settings",
            json={"use_in_runs": True, "max_examples": 11},
            headers=admin,
        )
        assert too_many.status_code == 422


@pytest.mark.asyncio
async def test_other_workspaces_examples_are_invisible(http_db, embeddings):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ids = await _seed(http_db["factory"], tenant_id)
    async with http_db["factory"]() as session:
        session.add(
            Tenant(id=OTHER_TENANT, auth_org_id="org_globex", slug="globex", name="Globex")
        )
        await session.flush()
        foreign = TrainingExample(
            id=uuid.uuid4(),
            tenant_id=OTHER_TENANT,
            target_type="agent",
            target_id=ids["agent"],
            question="Reset password?",
            answer="Globex secret answer",
            guidance="",
            status="approved",
            created_by="x",
            use_count=0,
        )
        session.add(foreign)
        await session.commit()
    admin = _headers(tenant_id)
    async with _client() as client:
        path = f"/admin/training/examples/{foreign.id}"
        assert (await client.patch(path, json={"answer": "x"}, headers=admin)).status_code == 404
        assert (await client.delete(path, headers=admin)).status_code == 404
        assert (await client.delete(f"{path}/embedding", headers=admin)).status_code == 404
        bulk = await client.post(
            "/admin/training/examples/bulk-delete", json={"ids": [str(foreign.id)]}, headers=admin
        )
        assert bulk.json() == {"deleted": 0}
        approve = await client.post(
            "/admin/training/examples/bulk-status",
            json={"ids": [str(foreign.id)], "status": "draft"},
            headers=admin,
        )
        assert approve.json() == {"updated": 0}
        listed = await client.get("/admin/training/examples", headers=admin)
        assert listed.json()["total"] == 0
        searched = await client.post(
            "/admin/training/search", json={"query": "reset password"}, headers=admin
        )
        assert searched.json()["items"] == []


# ---- runtime --------------------------------------------------------------------------------


async def _agent(session, ctx, slug):
    session.info["tenant_id"] = ctx.tenant_id
    repo = AgentRepository(session, ctx)
    config = await repo.create_config(slug=slug, name=slug.title())
    version = await repo.create_draft(
        config_id=config.id,
        instructions="Help.",
        model_id="openai:gpt-4.1-mini",
        temperature=0,
    )
    return config, version


@pytest.mark.asyncio
async def test_runtime_guides_with_close_approved_examples(http_db, embeddings):  # noqa: F811
    tenant_id = http_db["tenant_id"]
    ctx = _ctx(tenant_id)
    async with http_db["factory"]() as session:
        support, _ = await _agent(session, ctx, "support")
        other, _ = await _agent(session, ctx, "other")
        repo = TrainingRepository(session, ctx)
        assert await training_retriever(session, ctx, "agent", support.id) is None
        reset = await repo.create(
            target_type="agent",
            target_id=support.id,
            question="How do I reset my password?",
            answer="Use the reset link on the sign-in page.",
            guidance="Never ask for the old password.",
            status="approved",
        )
        await repo.create(
            target_type="agent",
            target_id=support.id,
            question="Reset password draft?",
            answer="Draft answer",
        )
        await repo.create(
            target_type="agent",
            target_id=other.id,
            question="How do I reset my password?",
            answer="Other agent's answer",
            status="approved",
        )
        await repo.create(
            target_type="agent",
            target_id=support.id,
            question="What are the opening hours?",
            answer="Nine to five.",
            status="approved",
        )
        await repo.embed((await repo.examples(limit=10))[0], _fake_embedder())
        await session.commit()

        retrieve = await training_retriever(session, ctx, "agent", support.id)
    assert retrieve is not None
    documents = await retrieve(query="I forgot how to reset my password", agent=object())
    assert [doc["meta_data"]["example_id"] for doc in documents] == [str(reset.id)]
    assert documents[0]["content"] == (
        "Question: How do I reset my password?\n"
        "Good answer: Use the reset link on the sign-in page.\n"
        "Why: Never ask for the old password."
    )
    assert documents[0]["meta_data"]["matched_by"] == "meaning"
    assert await retrieve(query="Tell me a joke about cats") == []
    assert await retrieve(query="  ") == []

    async with http_db["factory"]() as session:
        used = await session.get(TrainingExample, reset.id)
        assert used.use_count == 1 and used.last_used_at is not None

    # Keywords when the workspace has no embedding credential.
    embeddings["on"] = False
    async with http_db["factory"]() as session:
        keyword_retrieve = await training_retriever(session, ctx, "agent", support.id)
    found = await keyword_retrieve(query="password reset please")
    assert [doc["meta_data"]["matched_by"] for doc in found] == ["keywords"]

    # Switched off for the workspace: no retriever at all.
    async with http_db["factory"]() as session:
        await TrainingRepository(session, ctx).save_settings(use_in_runs=False, max_examples=3)
        await session.commit()
        assert await training_retriever(session, ctx, "agent", support.id) is None


@pytest.mark.asyncio
async def test_combine_retrievers():
    def knowledge(query, num_documents=None, **_):
        return [{"name": "kb", "content": query}]

    async def examples(query, num_documents=None, **_):
        return [{"name": "Approved example", "content": "e"}]

    async def broken(**_):
        raise RuntimeError("down")

    assert combine_retrievers(None, None) is None
    assert combine_retrievers(None, knowledge) is knowledge
    joined = combine_retrievers(knowledge, broken, examples)
    documents = await joined(query="q", num_documents=2, agent=object())
    assert [doc["name"] for doc in documents] == ["kb", "Approved example"]


@pytest.mark.asyncio
async def test_factory_adds_examples_to_agent(session, tenant_a, monkeypatch, embeddings):
    config, version = await _agent(session, tenant_a, "guided")
    await TrainingRepository(session, tenant_a).create(
        target_type="agent",
        target_id=config.id,
        question="How do I reset my password?",
        answer="Use the reset link.",
        status="approved",
    )

    class FakeAgent:
        def __init__(self, **kwargs):
            self.kwargs = kwargs
            self.id = kwargs["id"]

    monkeypatch.setattr("app.agent_runtime.factory.Agent", FakeAgent)
    monkeypatch.setattr("app.agent_runtime.factory.OpenAIChat", lambda **kw: SimpleNamespace(**kw))
    factory = AgentFactoryService(session, tenant_a, allowed_hosts=set())
    agent = await factory.create(
        RuntimeRequest(version_id=version.id, session_id="s", preview=True, pin_session=False)
    )
    assert callable(agent.kwargs["knowledge_retriever"])
    assert agent.kwargs["add_knowledge_to_context"] is True
    assert agent.kwargs["search_knowledge"] is False

    _plain, plain_version = await _agent(session, tenant_a, "plain")
    plain = await factory.create(
        RuntimeRequest(version_id=plain_version.id, session_id="s", preview=True, pin_session=False)
    )
    assert plain.kwargs["knowledge_retriever"] is None
    assert plain.kwargs["add_knowledge_to_context"] is False
