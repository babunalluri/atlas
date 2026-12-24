"""Learnings stay inside their organization.

Agno keeps every organization's learnings in one table with no tenant column.
An admin of one organization must neither see nor change another's.
"""

import uuid

import pytest
from agno.db.sqlite import SqliteDb
from httpx import ASGITransport, AsyncClient
from test_agent_settings import _headers, http_db  # noqa: F401

from app.db.models import Role, Tenant
from app.main import app

OTHER = uuid.UUID("22222222-2222-2222-2222-222222222222")


@pytest.fixture
def agno_db(tmp_path, monkeypatch):
    db = SqliteDb(db_file=str(tmp_path / "agno.db"), learnings_table="agno_learnings")
    monkeypatch.setattr("app.api.learnings.get_agno_db", lambda: db)
    return db


async def _other_org(http_db):  # noqa: F811
    async with http_db["factory"]() as session:
        session.add(
            Tenant(id=OTHER, auth_org_id="org_other", slug="other", name="Other", branding={})
        )
        await session.commit()


@pytest.mark.asyncio
async def test_learnings_are_kept_per_organization(http_db, agno_db):  # noqa: F811
    await _other_org(http_db)
    acme = _headers(http_db["tenant_id"])
    other = _headers(OTHER)
    # A row with no person or conversation belongs to nobody, and is never shown.
    agno_db.upsert_learning(id="global-1", learning_type="learned_knowledge", content={"x": 1})
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        mine = await client.post(
            "/api/admin/learnings",
            headers=acme,
            json={"learning_type": "user_profile", "user_id": "alice", "content": {"n": "A"}},
        )
        assert mine.status_code == 201, mine.text
        theirs = await client.post(
            "/api/admin/learnings",
            headers=other,
            json={"learning_type": "user_profile", "user_id": "bob", "content": {"n": "B"}},
        )
        assert theirs.status_code == 201, theirs.text
        mine_id, their_id = mine.json()["learning_id"], theirs.json()["learning_id"]
        assert mine.json()["user_id"] == f"tenant:{http_db['tenant_id']}:user:alice"

        listed = (await client.get("/api/admin/learnings", headers=acme)).json()
        assert [row["learning_id"] for row in listed["data"]] == [mine_id]
        assert listed["meta"]["total_count"] == 1
        # Asking for the other organization's person by their full id finds nothing.
        foreign_user = theirs.json()["user_id"]
        listed = (
            await client.get("/api/admin/learnings", headers=acme, params={"user_id": foreign_user})
        ).json()
        assert listed["data"] == []

        for method, kwargs in (
            ("get", {}),
            ("patch", {"json": {"content": {"n": "hijacked"}}}),
            ("delete", {}),
        ):
            response = await client.request(
                method, f"/api/admin/learnings/{their_id}", headers=acme, **kwargs
            )
            assert response.status_code == 404, (method, response.text)
        assert (await client.get("/api/admin/learnings/global-1", headers=acme)).status_code == 404
        still = await client.get(f"/api/admin/learnings/{their_id}", headers=other)
        assert still.json()["content"] == {"n": "B"}

        # Own learnings can be read, changed and removed.
        patched = await client.patch(
            f"/api/admin/learnings/{mine_id}", headers=acme, json={"content": {"n": "A2"}}
        )
        assert patched.status_code == 200 and patched.json()["content"] == {"n": "A2"}
        assert (
            await client.delete(f"/api/admin/learnings/{mine_id}", headers=acme)
        ).status_code == 204

        # A learning must belong to someone in the organization.
        unowned = await client.post(
            "/api/admin/learnings",
            headers=acme,
            json={"learning_type": "learned_knowledge", "namespace": "global", "content": {}},
        )
        assert unowned.status_code == 422
        # A session id is placed inside the organization too.
        by_session = await client.post(
            "/api/admin/learnings",
            headers=acme,
            json={
                "learning_type": "session_context",
                "session_id": f"tenant:{OTHER}:session:s1",
                "content": {},
            },
        )
        assert by_session.json()["session_id"].startswith(f"tenant:{http_db['tenant_id']}:")


@pytest.mark.asyncio
async def test_members_cannot_reach_learnings(http_db, agno_db):  # noqa: F811
    member = _headers(http_db["tenant_id"], "member-1", Role.end_user)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        assert (await client.get("/api/admin/learnings", headers=member)).status_code == 403
