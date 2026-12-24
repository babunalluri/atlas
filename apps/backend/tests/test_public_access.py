"""Opening a team or flow to anonymous chat and email is a workspace admin's call."""

import uuid

import pytest
from httpx import ASGITransport, AsyncClient
from test_agent_settings import _headers, http_db  # noqa: F401

from app.db.models import Role
from app.main import app
from app.public_access import is_public


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["teams", "workflows"])
async def test_builders_cannot_open_to_the_public(http_db, kind):  # noqa: F811
    builder = _headers(http_db["tenant_id"], "builder-1", Role.builder)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.patch(
            f"/admin/{kind}/{uuid.uuid4()}", headers=builder, json={"public_access": True}
        )
    assert response.status_code == 403


def test_is_public():
    class Config:
        published_version_id = uuid.uuid4()
        public_access = True

    assert is_public(Config())
    Config.public_access = False
    assert not is_public(Config())
    Config.public_access = True
    Config.published_version_id = None
    assert not is_public(Config())
    assert not is_public(None)
