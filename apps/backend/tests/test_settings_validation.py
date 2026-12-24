"""Settings refuse values that would quietly weaken the API."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.core.settings import Settings


@pytest.mark.parametrize(
    "origins", ["*", "https://*.example.com", "https://app.example.com/", "app.example.com"]
)
def test_cors_origins_must_be_exact(monkeypatch, origins):
    monkeypatch.setenv("CORS_ORIGINS", origins)
    with pytest.raises(ValidationError):
        Settings()


def test_exact_cors_origins_are_kept(monkeypatch):
    monkeypatch.setenv("CORS_ORIGINS", "https://app.example.com, http://localhost:3000")
    assert Settings().cors_origins == ["https://app.example.com", "http://localhost:3000"]
