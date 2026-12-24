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


@pytest.mark.parametrize("environment", ["production", "staging", "pilot", "qa"])
def test_default_sandbox_token_refused_outside_development(monkeypatch, environment):
    monkeypatch.setenv("ENVIRONMENT", environment)
    monkeypatch.setenv("SANDBOX_INTERNAL_TOKEN", "dev-sandbox-internal-token-change-me")
    monkeypatch.setenv("AUTH_DISABLED", "false")
    with pytest.raises(ValidationError, match="SANDBOX_INTERNAL_TOKEN"):
        Settings()


def test_default_sandbox_token_is_fine_for_development(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.setenv("SANDBOX_INTERNAL_TOKEN", "dev-sandbox-internal-token-change-me")
    assert Settings().is_development
