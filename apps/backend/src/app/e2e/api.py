"""Test-only endpoints, mounted only in E2E mode (never in production)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from app.auth import accounts, session_api
from app.core.settings import get_settings
from app.db import session as db_session
from app.e2e import apps, coverage, idp, model, saml_idp, standins

router = APIRouter(prefix="/e2e", tags=["e2e"])


class ModelAnswers(BaseModel):
    answers: list[dict[str, Any]]


class SignIn(BaseModel):
    email: str
    password: str


class Restore(BaseModel):
    email: str


class NewPerson(BaseModel):
    platform_admin: bool = False


class IdpAuthorize(BaseModel):
    authorize_url: str
    account: dict[str, Any] | None = None
    deny: bool = False


class OrgIdToken(BaseModel):
    realm: str
    client_id: str
    account: dict[str, Any]


class SamlRespond(BaseModel):
    # The IdP sign-in URL Atlas sent the browser to (with SAMLRequest and RelayState),
    # or, for a response nobody asked for, the org's slug.
    login_url: str | None = None
    slug: str | None = None
    account: dict[str, Any]
    signing: saml_idp.Signing = "assertion"
    wrong_key: bool = False
    tamper_email: str | None = None
    issuer: str = saml_idp.ENTITY_ID
    expired: bool = False


class AppAuthorize(BaseModel):
    authorize_url: str
    account: dict[str, Any] | None = None
    deny: bool = False
    grant_scopes: list[str] | None = None


class AppExpire(BaseModel):
    email: str
    what: str = Field(default="access", pattern="^(access|all)$")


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


@router.post("/idp/authorize")
async def idp_authorize(body: IdpAuthorize) -> dict[str, str]:
    """The stand-in provider's sign-in page: the account the test signs in as (claims
    such as email, name, email_verified, sub), or ``deny``. Answers where the browser
    goes next: Atlas's callback with a code and the state."""
    try:
        redirect = idp.authorize(body.authorize_url, body.account, deny=body.deny)
    except (KeyError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"redirect": redirect}


@router.post("/idp/org-id-token")
async def org_id_token(body: OrgIdToken) -> dict[str, str]:
    """An ID token from an organization's stand-in IdP (``https://sso.e2e.example/<realm>``)."""
    return {"id_token": idp.org_id_token(body.realm, body.client_id, body.account)}


@router.get("/saml/idp")
async def saml_idp_details() -> dict[str, str]:
    """The stand-in SAML IdP's entity id, sign-in and sign-out URLs and certificate."""
    return saml_idp.idp()


@router.post("/saml/respond")
async def saml_respond(body: SamlRespond) -> dict[str, str]:
    """The stand-in SAML IdP's sign-in page: the response it posts back for this account
    (to the ACS the request named, with its RelayState), or an unsolicited one."""
    if body.login_url:
        try:
            request = saml_idp.read_request(body.login_url)
        except (KeyError, ValueError) as exc:
            raise HTTPException(status_code=422, detail=f"Not a SAML request: {exc}") from exc
    elif body.slug:
        base = f"{get_settings().api_public_url.rstrip('/')}/auth/saml/{body.slug}"
        request = {
            "id": "",
            "acs_url": f"{base}/acs",
            "sp_entity_id": f"{base}/metadata",
            "relay_state": "",
        }
    else:
        raise HTTPException(status_code=422, detail="login_url or slug is required")
    response = saml_idp.respond(
        acs_url=request["acs_url"],
        sp_entity_id=request["sp_entity_id"],
        request_id=request["id"] or None,
        account=body.account,
        signing=body.signing,
        wrong_key=body.wrong_key,
        tamper_email=body.tamper_email,
        issuer=body.issuer,
        expired=body.expired,
    )
    return {
        "acs_url": request["acs_url"],
        "saml_response": response,
        "relay_state": request["relay_state"],
    }


@router.post("/apps/authorize")
async def apps_authorize(body: AppAuthorize) -> dict[str, str]:
    """A connected app's consent page (Gmail, Outlook, LinkedIn): the account the person
    connects, the permissions they leave ticked (``grant_scopes``), or ``deny``. Answers
    where the browser goes next: Atlas's callback with a code and the state."""
    try:
        redirect = apps.authorize(
            body.authorize_url, body.account, deny=body.deny, grant_scopes=body.grant_scopes
        )
    except (KeyError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"redirect": redirect}


@router.post("/apps/expire")
async def apps_expire(body: AppExpire) -> dict[str, int]:
    """Stop an account's tokens working at the provider: ``access`` tokens only (a
    refresh still works), or ``all`` of them."""
    return {"expired": apps.expire(body.email, body.what)}


class StalledCrawl(BaseModel):
    tenant_id: str
    knowledge_base_id: str
    start_url: str
    # How long ago the worker last reported. Crawls go stale after five minutes, so
    # 290 gives one that still looks alive and turns interrupted ten seconds later.
    seconds: int = Field(default=600, ge=0, le=36000)


@router.post("/knowledge/stalled-crawl")
async def stalled_crawl(body: StalledCrawl) -> dict[str, str]:
    """A crawl whose worker vanished (the API restarted mid-crawl): still "running",
    with its last heartbeat ``seconds`` ago and no worker behind it."""
    import uuid
    from datetime import UTC, datetime, timedelta

    from app.db.models import KnowledgeBase, KnowledgeCrawl
    from app.tenancy.ids import new_id

    async with db_session.SessionFactory() as db:
        await db_session.apply_tenant_guc(db, uuid.UUID(body.tenant_id))
        base = await db.get(KnowledgeBase, uuid.UUID(body.knowledge_base_id))
        if base is None:
            raise HTTPException(status_code=404, detail="no such knowledge base")
        beat = datetime.now(UTC) - timedelta(seconds=body.seconds)
        crawl = KnowledgeCrawl(
            id=new_id(),
            tenant_id=base.tenant_id,
            knowledge_base_id=base.id,
            start_url=body.start_url,
            status="running",
            max_pages=50,
            pages_fetched=3,
            pages_indexed=3,
            failures=[],
            created_by="e2e",
            # Newest of the base's crawls, whatever its heartbeat says.
            created_at=datetime.now(UTC),
            started_at=beat,
            heartbeat_at=beat,
            last_url=body.start_url,
        )
        db.add(crawl)
        await db.commit()
        return {"id": str(crawl.id)}


class EmptyWallet(BaseModel):
    tenant_id: str
    # With a person's user id, their own wallet instead of the organization's.
    user_id: str | None = None


@router.post("/billing/empty")
async def empty_wallet(body: EmptyWallet) -> dict[str, int]:
    """Spend a workspace's (or one person's) credits to nothing, for the "no credits left" paths."""
    import uuid

    from sqlalchemy import update

    from app.billing.service import BillingService
    from app.db.models import BillingWallet, Role
    from app.tenancy.context import TenantContext

    tenant_id = uuid.UUID(body.tenant_id)
    async with db_session.SessionFactory() as db:
        await db_session.apply_tenant_guc(db, tenant_id)
        context = TenantContext(tenant_id, "e2e", Role.platform_admin, "")
        billing = BillingService(db, context)
        wallet = await billing.get_wallet(
            tenant_id=tenant_id, owner_type="tenant", owner_id=str(tenant_id)
        )
        if wallet is None:
            await billing.provision_tenant_wallets(tenant_id)
        if body.user_id:
            await billing.provision_user_wallet(tenant_id, body.user_id)
        emptied = await db.execute(
            update(BillingWallet)
            .where(
                BillingWallet.tenant_id == tenant_id,
                BillingWallet.owner_type == ("user" if body.user_id else "tenant"),
                *([BillingWallet.owner_id == body.user_id] if body.user_id else []),
            )
            .values(balance_credits=0, allowance_remaining=0)
        )
        await db.commit()
        return {"emptied": int(getattr(emptied, "rowcount", 0) or 0)}


class ExpireKey(BaseModel):
    tenant_id: str
    key_id: str


@router.post("/api-keys/expire")
async def expire_key(body: ExpireKey) -> dict[str, int]:
    """Move an API key's expiry into the past (the API only takes future dates)."""
    import uuid
    from datetime import UTC, datetime, timedelta

    from sqlalchemy import update

    from app.db.models import ApiKey

    tenant_id = uuid.UUID(body.tenant_id)
    async with db_session.SessionFactory() as db:
        await db_session.apply_tenant_guc(db, tenant_id)
        expired = await db.execute(
            update(ApiKey)
            .where(ApiKey.tenant_id == tenant_id, ApiKey.id == uuid.UUID(body.key_id))
            .values(expires_at=datetime.now(UTC) - timedelta(minutes=1))
        )
        await db.commit()
        return {"expired": int(getattr(expired, "rowcount", 0) or 0)}


@router.post("/accounts/restore")
async def restore_account(body: Restore) -> dict[str, bool]:
    """Put one seeded account back as the seed left it: the seeded password, active,
    not locked, no linked Google or Microsoft identity, no live session, and its
    failed-sign-in counts forgotten. For tests that change the account, so they can
    run again against the same servers. Refuses any account the seed did not make."""
    import hashlib

    from sqlalchemy import delete, select

    from app.core.rate_limit import limiter
    from app.db.models import AuthExternalIdentity, Membership, Tenant
    from app.e2e import seed

    email = body.email.strip().lower()
    person = next((p for p in seed.PEOPLE if p.email == email), None)
    if person is None:
        raise HTTPException(status_code=404, detail="not a seeded account")
    async with db_session.SessionFactory() as db:
        user = await accounts.find_by_email(db, email)
        if user is None:
            raise HTTPException(status_code=404, detail="not a seeded account")
        await accounts.set_password(db, user, seed.PASSWORD, reason="e2e_restore")
        user.is_active = True
        await db.execute(
            delete(AuthExternalIdentity).where(AuthExternalIdentity.user_id == user.id)
        )
        if person.role is not None:
            tenant = await db.scalar(select(Tenant).where(Tenant.slug == person.org.slug))
            if tenant is not None:
                await db_session.apply_tenant_guc(db, tenant.id)
                membership = await db.scalar(
                    select(Membership).where(
                        Membership.tenant_id == tenant.id, Membership.user_id == str(user.id)
                    )
                )
                if membership is not None:
                    membership.is_active = True
        await db.commit()
        user_id = str(user.id)
    digest = hashlib.sha256(email.encode()).hexdigest()
    marks = (f"auth-fail:{user_id}:", f"auth-login:user:{digest}")
    events = limiter._events  # noqa: SLF001 - E2E mode keeps the limiter in memory
    for key in [k for k in events if k.startswith(marks)]:
        events.pop(key, None)
    return {"ok": True}


@router.post("/accounts/new")
async def new_person(body: NewPerson) -> dict[str, str]:
    """A new person in a new organization that has no workspace yet: what someone
    meets before their workspace exists (onboarding). Each call makes a fresh one, so
    a test can run again; they all use the seeded password."""
    import secrets

    from app.e2e import seed

    tag = secrets.token_hex(4)
    email = f"new-{tag}@fresh-{tag}.example.com"
    org_id = f"org_e2e_{tag}"
    async with db_session.SessionFactory() as db:
        await accounts.create_user(
            db,
            email=email,
            display_name=f"New Person {tag}",
            password=seed.PASSWORD,
            org_id=org_id,
            platform_admin=body.platform_admin,
        )
        await db.commit()
    return {"email": email, "org_id": org_id, "tag": tag}
