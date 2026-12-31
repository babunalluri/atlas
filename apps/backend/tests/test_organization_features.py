"""Features a platform admin can switch off for one organization."""

from __future__ import annotations

import uuid

import pytest
from sqlalchemy.exc import SQLAlchemyError

from app.organizations import features


def test_paths_and_defaults():
    assert features.is_on({}, "memory") is True
    assert features.is_on({"memory": False}, "memory") is False
    off = {"memory": False, "integrations": False}
    assert features.refused_feature(off, "/admin/memory/groups").key == "memory"
    assert features.refused_feature(off, "/admin/memory/dropdown") is None
    assert features.refused_feature(off, "/api/me/integrations").key == "integrations"
    assert features.refused_feature(off, "/admin/memoryx") is None
    assert features.refused_feature(off, "/admin/storages") is None
    with pytest.raises(ValueError):
        features.clean({"unknown": True})
    with pytest.raises(ValueError):
        features.clean({"memory": "no"})


@pytest.mark.asyncio
async def test_lookup_fails_open_when_the_database_is_down(monkeypatch):
    class Broken:
        async def __aenter__(self):
            raise SQLAlchemyError("down")

        async def __aexit__(self, *_args):
            return False

    monkeypatch.setattr("app.db.session.SessionFactory", lambda: Broken())
    features.forget()
    assert await features.tenant_feature_on(uuid.uuid4(), "memory") is True
    assert await features.tenant_feature_on(None, "memory") is True
    assert await features.tenant_feature_on("not-a-uuid", "memory") is True
