"""Test-only endpoints, mounted only in E2E mode (never in production)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from app.auth import accounts, session_api
from app.core.settings import get_settings
from app.db import session as db_session
from app.e2e import coverage, model, standins

router = APIRouter(prefix="/e2e", tags=["e2e"])


class ModelAnswers(BaseModel):
    answers: list[dict[str, Any]]


class SignIn(BaseModel):
    email: str
    password: str


class Probe(BaseModel):
    url: str | None = None
    method: str = "GET"
    json_body: Any = Field(default=None, alias="json")
    connect: str | None = None


@router.post("/reset")
async def reset() -> dict[str, bool]:
    """Empty the outbox, the fixtures and the model's queued answers."""
    standins.reset()
    return {"ok": True}


@router.get("/outbox")
async def read_outbox(service: str | None = None) -> list[dict[str, Any]]:
    return standins.outbox(service)


@router.post("/model/answers")
async def queue_model_answers(body: ModelAnswers) -> dict[str, int]:
    model.queue_answers(body.answers)
    return {"queued": len(body.answers)}


@router.post("/fixtures")
async def set_fixtures(values: dict[str, Any]) -> dict[str, bool]:
    """Slack profiles, received emails, AgentMail messages, test web pages."""
    standins.set_fixtures(values)
    return {"ok": True}


@router.get("/coverage")
async def read_coverage() -> list[dict[str, Any]]:
    return coverage.hits()


@router.post("/sign-in")
async def sign_in(request: Request, body: SignIn) -> JSONResponse:
    """Password sign-in without the per-account rate limit, so every test can
    start its own session. The password is checked exactly as ``/auth/login``
    checks it; the response and refresh cookie are the same."""
    settings = get_settings()
    async with db_session.SessionFactory() as db:
        try:
            user = await accounts.authenticate(
                db, body.email.strip().lower(), body.password, settings
            )
        except accounts.InvalidCredentialsError as exc:
            await db.commit()
            raise HTTPException(status_code=401, detail=exc.message) from exc
        issued = await accounts.start_session(
            db,
            user,
            method="password",
            user_agent=request.headers.get("user-agent"),
            ip=request.client.host if request.client else None,
            settings=settings,
        )
        payload = await accounts.session_payload(db, issued, settings)
        await db.commit()
    response = JSONResponse(payload)
    session_api._set_refresh(response, settings, issued)  # noqa: SLF001
    return response


@router.get("/routes")
async def list_routes(request: Request) -> list[dict[str, str]]:
    """Every API route, for the coverage guard (the /e2e routes themselves left out)."""
    from starlette.routing import Route

    rows: list[dict[str, str]] = []
    for route in request.app.router.routes:
        if not isinstance(route, Route) or route.path.startswith("/e2e/"):
            continue
        for method in sorted((route.methods or set()) - {"HEAD", "OPTIONS"}):
            rows.append({"method": method, "path": route.path})
    return rows


@router.post("/probe")
async def probe(body: Probe) -> dict[str, Any]:
    """Make one outbound call from inside the API, as Atlas's own code would, to show
    what the stand-ins answer and that the network is closed. ``connect`` opens a raw
    socket to host:port instead."""
    import asyncio
    import socket

    import httpx

    if body.connect:
        host, _, port = body.connect.rpartition(":")

        def _open() -> None:
            with socket.create_connection((host, int(port)), timeout=3):
                pass

        try:
            await asyncio.to_thread(_open)
        except OSError as exc:
            return {"connected": False, "error": f"{type(exc).__name__}: {exc}"}
        return {"connected": True}
    if not body.url:
        raise HTTPException(status_code=422, detail="url or connect is required")
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            response = await client.request(body.method, body.url, json=body.json_body)
    except httpx.HTTPError as exc:
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
    content_type = response.headers.get("content-type", "")
    answer: Any = response.json() if "json" in content_type else response.text
    return {
        "ok": True,
        "status": response.status_code,
        "content_type": content_type,
        "body": answer,
    }
