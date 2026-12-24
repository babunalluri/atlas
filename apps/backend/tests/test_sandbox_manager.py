"""The sandbox manager (services/sandbox-manager) runs code with nothing to spare."""

from __future__ import annotations

import importlib.util
import pathlib
import sys

import pytest
from fastapi import HTTPException

APP = pathlib.Path(__file__).resolve().parents[3] / "services" / "sandbox-manager" / "app.py"


def _load(monkeypatch, environment: str, token: str):
    monkeypatch.setenv("ENVIRONMENT", environment)
    monkeypatch.setenv("SANDBOX_INTERNAL_TOKEN", token)
    spec = importlib.util.spec_from_file_location("sandbox_manager_app", APP)
    module = importlib.util.module_from_spec(spec)
    # Pydantic resolves the models' annotations through the module's entry here.
    monkeypatch.setitem(sys.modules, spec.name, module)
    spec.loader.exec_module(module)
    return module


def test_the_published_default_token_works_only_in_development(monkeypatch):
    default = "dev-sandbox-internal-token-change-me"
    production = _load(monkeypatch, "production", default)
    with pytest.raises(HTTPException) as refused:
        production._require_inbound_auth(f"Bearer {default}")
    assert refused.value.status_code == 503
    unset = _load(monkeypatch, "", default)
    with pytest.raises(HTTPException):
        unset._require_inbound_auth(f"Bearer {default}")
    _load(monkeypatch, "development", default)._require_inbound_auth(f"Bearer {default}")
    real = _load(monkeypatch, "production", "s3cret-token-value")
    real._require_inbound_auth("Bearer s3cret-token-value")
    with pytest.raises(HTTPException) as wrong:
        real._require_inbound_auth("Bearer s3cret-token-valuX")
    assert wrong.value.status_code == 401


@pytest.mark.asyncio
async def test_containers_drop_every_capability(monkeypatch):
    module = _load(monkeypatch, "development", "t")
    seen: list[list[str]] = []

    class _Done:
        returncode = 0

        async def wait(self):
            return 0

    async def capture(*cmd, **_kwargs):
        seen.append(list(cmd))
        if "run" in cmd:
            raise RuntimeError("stop before running anything")
        return _Done()  # the clean-up "docker rm -f"

    monkeypatch.setattr(module.asyncio, "create_subprocess_exec", capture)
    body = module.RunRequest(
        run_id="r1", source_code="x", capability="c", proxy_base_url="http://backend:7777/"
    )
    with pytest.raises(RuntimeError):
        await module._run_container(body)
    run = next(cmd for cmd in seen if "run" in cmd)
    at = run.index("--cap-drop")
    assert run[at + 1] == "ALL"
    for flag in ("--read-only", "--network", "--user"):
        assert flag in run
