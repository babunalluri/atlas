"""Organizations (platform admins only): the list, and each organization's settings that
only the platform changes: User Signup, Features, its own OIDC and SAML sign-in,
embedding, and importing models from another organization.

Members, wings, teams and flows, and the wallet use the existing APIs: the page calls
them for the chosen organization (platform admins may pick any active organization).
Secrets (OIDC client secret, embed verify headers) are write-only.
"""

from __future__ import annotations

import re
import uuid
from collections.abc import AsyncIterator
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field, SecretStr
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.platform import PlatformContext, _attach_owner, audit
from app.auth.org_sso_api import (
    forget_identity_links,
    oidc_callback_url,
    oidc_provider,
    saml_provider,
)
from app.billing.service import BillingService
from app.core.settings import get_settings
from app.db import session as db_session
from app.db.models import (
    AuthSession,
    AuthUser,
    OrgEmbedSettings,
    OrgOidcSettings,
    OrgSamlSettings,
    Role,
    Tenant,
    TenantLLM,
)
from app.db.session import apply_tenant_guc
from app.llms.service import LLMRepository
from app.organizations import (
    OrganizationError,
    clean_domains,
    domain_owners,
    member_counts,
    oidc,
    saml,
)
from app.organizations import embed as embedding
from app.organizations import features as org_features
from app.organizations.outbound import FetchFailed, UnsafeUrl, require_https
from app.tenancy.branding import default_branding
from app.tenancy.context import TenantContext
from app.tenancy.ids import new_id, validate_slug
from app.variables import encrypt

router = APIRouter(prefix="/admin/platform/organizations", tags=["platform-organizations"])


async def org_session() -> AsyncIterator[AsyncSession]:
    async with db_session.SessionFactory() as session, session.begin():
        yield session


# Commit before answering: sign-in settings take effect the moment they're saved.
OrgSession = Annotated[AsyncSession, Depends(org_session, scope="function")]
SignupRole = Literal["end_user", "builder"]


def _bad(exc: Exception) -> HTTPException:
    return HTTPException(status_code=400, detail=str(exc))


async def _org(session: AsyncSession, org_id: uuid.UUID) -> Tenant:
    tenant = await session.get(Tenant, org_id)
    if tenant is None:
        raise HTTPException(status_code=404, detail="Organization not found")
    await apply_tenant_guc(session, tenant.id)
    return tenant


def _scoped(actor: TenantContext, tenant: Tenant) -> TenantContext:
    return TenantContext(tenant.id, actor.user_id, Role.platform_admin, tenant.auth_org_id)


# ---- list, counters, create, rename, (in)activate ---------------------------------------------


class OrgOut(BaseModel):
    id: uuid.UUID
    name: str
    slug: str
    is_active: bool
    members: int
    signup_enabled: bool
    created_at: datetime


class OrgSummaryOut(BaseModel):
    total: int
    active: int
    inactive: int
    members: int


class OrgCreateIn(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    slug: str | None = Field(default=None, max_length=64)
    owner_email: str | None = Field(default=None, max_length=320)
    owner_name: str | None = Field(default=None, max_length=255)
    owner_password: SecretStr | None = Field(default=None, max_length=256)


class OrgUpdateIn(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    is_active: bool | None = None


def _org_out(tenant: Tenant, members: int) -> OrgOut:
    return OrgOut(
        id=tenant.id,
        name=tenant.name,
        slug=tenant.slug,
        is_active=tenant.is_active,
        members=members,
        signup_enabled=tenant.signup_enabled,
        created_at=tenant.created_at,
    )


def slug_for(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:60].strip("-")
    return slug if len(slug) >= 2 else f"org-{slug}".strip("-")


@router.get("", response_model=list[OrgOut])
async def list_organizations(context: PlatformContext, session: OrgSession) -> list[OrgOut]:
    del context
    tenants = list(await session.scalars(select(Tenant).order_by(Tenant.created_at.desc())))
    counts = await member_counts(session, [tenant.id for tenant in tenants])
    return [_org_out(tenant, counts.get(tenant.id, 0)) for tenant in tenants]


@router.get("/summary", response_model=OrgSummaryOut)
async def organization_summary(context: PlatformContext, session: OrgSession) -> OrgSummaryOut:
    del context
    tenants = list(await session.scalars(select(Tenant)))
    counts = await member_counts(session, [tenant.id for tenant in tenants])
    active = sum(1 for tenant in tenants if tenant.is_active)
    return OrgSummaryOut(
        total=len(tenants),
        active=active,
        inactive=len(tenants) - active,
        members=sum(counts.values()),
    )


@router.get("/{org_id}", response_model=OrgOut)
async def get_organization(
    org_id: uuid.UUID, context: PlatformContext, session: OrgSession
) -> OrgOut:
    del context
    tenant = await _org(session, org_id)
    counts = await member_counts(session, [tenant.id])
    return _org_out(tenant, counts.get(tenant.id, 0))


@router.post("", response_model=OrgOut, status_code=status.HTTP_201_CREATED)
async def create_organization(
    body: OrgCreateIn, context: PlatformContext, session: OrgSession
) -> OrgOut:
    """Name only; an owner (email and password) is optional and can be added later."""
    name = body.name.strip()
    try:
        slug = validate_slug(body.slug or slug_for(name))
    except ValueError as exc:
        raise _bad(exc) from exc
    if await session.scalar(select(Tenant.id).where(Tenant.slug == slug)) is not None:
        raise HTTPException(status_code=409, detail="An organization with this slug already exists")
    auth_org_id = f"org_{slug.replace('-', '_')}"
    if await session.scalar(select(Tenant.id).where(Tenant.auth_org_id == auth_org_id)):
        auth_org_id = f"{auth_org_id}_{uuid.uuid4().hex[:6]}"
    owner_email = (body.owner_email or "").strip().lower() or None
    if owner_email and body.owner_password is None:
        raise HTTPException(status_code=400, detail="An owner needs a password")
    tenant = Tenant(
        id=new_id(),
        name=name,
        slug=slug,
        auth_org_id=auth_org_id,
        branding=default_branding({}),
        timezone="UTC",
        is_active=True,
    )
    session.add(tenant)
    try:
        await session.flush()
    except IntegrityError as exc:
        raise HTTPException(status_code=409, detail="That organization already exists") from exc
    # Its wallets (and owner) are rows of the new organization: row-level security says so.
    await apply_tenant_guc(session, tenant.id)
    await BillingService(session).provision_tenant_wallets(tenant.id)
    if owner_email and body.owner_password is not None:
        await _attach_owner(
            session,
            context,
            tenant,
            email=owner_email,
            display_name=body.owner_name,
            password=body.owner_password.get_secret_value(),
            timezone=tenant.timezone,
        )
    await audit(
        session,
        context,
        "organization.create",
        tenant.id,
        {"slug": slug, "owner": bool(owner_email)},
    )
    await session.refresh(tenant)
    return _org_out(tenant, 1 if owner_email else 0)


async def _home_org(session: AsyncSession, context: TenantContext) -> str | None:
    """The organization the signed-in admin belongs to, whichever one they have selected."""
    try:
        user = await session.get(AuthUser, uuid.UUID(context.user_id))
    except ValueError:
        return None
    return user.org_id if user is not None else None


@router.patch("/{org_id}", response_model=OrgOut)
async def update_organization(
    org_id: uuid.UUID, body: OrgUpdateIn, context: PlatformContext, session: OrgSession
) -> OrgOut:
    tenant = await _org(session, org_id)
    changes: dict[str, Any] = {}
    if body.name is not None and body.name.strip() != tenant.name:
        changes["name"] = {"from": tenant.name, "to": body.name.strip()}
        tenant.name = body.name.strip()
    if body.is_active is not None and body.is_active != tenant.is_active:
        if body.is_active is False and (
            tenant.id == context.tenant_id
            or tenant.auth_org_id == await _home_org(session, context)
        ):
            raise HTTPException(
                status_code=409, detail="You can't make your own current organization inactive"
            )
        changes["is_active"] = body.is_active
        tenant.is_active = body.is_active
    if changes:
        await session.flush()
        await audit(session, context, "organization.update", tenant.id, changes)
        await session.refresh(tenant)
    counts = await member_counts(session, [tenant.id])
    return _org_out(tenant, counts.get(tenant.id, 0))


# ---- User Signup (Google and Microsoft) -------------------------------------------------------


class SignupOut(BaseModel):
    enabled: bool
    domains: list[str]
    role: SignupRole


class SignupIn(BaseModel):
    enabled: bool
    domains: list[str] = Field(default_factory=list, max_length=50)
    role: SignupRole = "end_user"


@router.get("/{org_id}/signup", response_model=SignupOut)
async def get_signup(org_id: uuid.UUID, context: PlatformContext, session: OrgSession) -> SignupOut:
    del context
    tenant = await _org(session, org_id)
    return SignupOut(
        enabled=tenant.signup_enabled,
        domains=list(tenant.signup_domains or []),
        role=tenant.signup_role.value,
    )


@router.put("/{org_id}/signup", response_model=SignupOut)
async def put_signup(
    org_id: uuid.UUID, body: SignupIn, context: PlatformContext, session: OrgSession
) -> SignupOut:
    tenant = await _org(session, org_id)
    try:
        domains = clean_domains(body.domains)
    except OrganizationError as exc:
        raise _bad(exc) from exc
    if body.enabled and not domains:
        raise HTTPException(status_code=400, detail="Add the email domains that may sign up")
    if body.enabled:
        taken = await domain_owners(session, domains, except_tenant=tenant.id)
        if taken:
            domain, owner = next(iter(taken.items()))
            raise HTTPException(status_code=409, detail=f"{domain} already signs up to {owner}")
    tenant.signup_enabled = body.enabled
    tenant.signup_domains = domains
    tenant.signup_role = Role(body.role)
    await session.flush()
    await audit(
        session,
        context,
        "organization.signup",
        tenant.id,
        {"enabled": body.enabled, "domains": domains, "role": body.role},
    )
    return SignupOut(enabled=body.enabled, domains=domains, role=body.role)


# ---- Features ---------------------------------------------------------------------------------


class FeatureOut(BaseModel):
    key: str
    label: str
    hint: str
    on: bool


class FeaturesIn(BaseModel):
    features: dict[str, bool]


def _features_out(tenant: Tenant) -> list[FeatureOut]:
    return [
        FeatureOut(
            key=feature.key,
            label=feature.label,
            hint=feature.hint,
            on=org_features.is_on(tenant.features, feature.key),
        )
        for feature in org_features.FEATURES.values()
    ]


@router.get("/{org_id}/features", response_model=list[FeatureOut])
async def get_features(
    org_id: uuid.UUID, context: PlatformContext, session: OrgSession
) -> list[FeatureOut]:
    del context
    return _features_out(await _org(session, org_id))


@router.put("/{org_id}/features", response_model=list[FeatureOut])
async def put_features(
    org_id: uuid.UUID, body: FeaturesIn, context: PlatformContext, session: OrgSession
) -> list[FeatureOut]:
    tenant = await _org(session, org_id)
    try:
        changes = org_features.clean(body.features)
    except ValueError as exc:
        raise _bad(exc) from exc
    tenant.features = {**dict(tenant.features or {}), **changes}
    await session.flush()
    org_features.forget(tenant.id)
    await audit(session, context, "organization.features", tenant.id, changes)
    return _features_out(tenant)


# ---- OIDC SSO ---------------------------------------------------------------------------------


class OidcOut(BaseModel):
    configured: bool
    enabled: bool = False
    issuer: str = ""
    client_id: str = ""
    has_client_secret: bool = False
    scopes: str = "openid email profile"
    endpoints: dict[str, str] = Field(default_factory=dict)
    subject_claim: Literal["email", "sub"] = "email"
    extra_params: dict[str, str] = Field(default_factory=dict)
    keep_tokens: bool = False
    email_claim: str = ""
    first_name_claim: str = ""
    last_name_claim: str = ""
    allow_signup: bool = False
    signup_domains: list[str] = Field(default_factory=list)
    signup_role: SignupRole = "end_user"
    callback_url: str
    login_url: str
    updated_at: datetime | None = None


class OidcIn(BaseModel):
    enabled: bool = False
    issuer: str = Field(min_length=1, max_length=500)
    client_id: str = Field(min_length=1, max_length=255)
    # None keeps the saved secret; clear_client_secret removes it (a public PKCE client).
    client_secret: SecretStr | None = Field(default=None, max_length=2000)
    clear_client_secret: bool = False
    scopes: str = Field(default="openid email profile", max_length=500)
    endpoints: dict[str, str] = Field(default_factory=dict)
    subject_claim: Literal["email", "sub"] = "email"
    extra_params: dict[str, str] = Field(default_factory=dict)
    keep_tokens: bool = False
    email_claim: str = Field(default="", max_length=100)
    first_name_claim: str = Field(default="", max_length=100)
    last_name_claim: str = Field(default="", max_length=100)
    allow_signup: bool = False
    signup_domains: list[str] = Field(default_factory=list, max_length=50)
    signup_role: SignupRole = "end_user"


def _api_url() -> str:
    return get_settings().api_public_url.rstrip("/")


def _oidc_out(tenant: Tenant, row: OrgOidcSettings | None) -> OidcOut:
    settings = get_settings()
    links = {
        "callback_url": oidc_callback_url(settings, tenant.slug),
        "login_url": f"{_api_url()}/auth/org/{tenant.slug}/oidc/start",
    }
    if row is None:
        return OidcOut(configured=False, **links)
    return OidcOut(
        configured=True,
        enabled=row.enabled,
        issuer=row.issuer,
        client_id=row.client_id,
        has_client_secret=bool(row.encrypted_client_secret),
        scopes=row.scopes,
        endpoints=dict(row.endpoints or {}),
        subject_claim=row.subject_claim,
        extra_params=dict(row.extra_params or {}),
        keep_tokens=row.keep_tokens,
        email_claim=row.email_claim,
        first_name_claim=row.first_name_claim,
        last_name_claim=row.last_name_claim,
        allow_signup=row.allow_signup,
        signup_domains=list(row.signup_domains or []),
        signup_role=row.signup_role.value,
        updated_at=row.updated_at,
        **links,
    )


def _signup_fields(allow: bool, domains: list[str]) -> list[str]:
    try:
        cleaned = clean_domains(domains)
    except OrganizationError as exc:
        raise _bad(exc) from exc
    if allow and not cleaned:
        raise HTTPException(status_code=400, detail="Add the email domains that may sign up")
    return cleaned


@router.get("/{org_id}/oidc", response_model=OidcOut)
async def get_oidc(org_id: uuid.UUID, context: PlatformContext, session: OrgSession) -> OidcOut:
    del context
    tenant = await _org(session, org_id)
    row = await session.scalar(
        select(OrgOidcSettings).where(OrgOidcSettings.tenant_id == tenant.id)
    )
    return _oidc_out(tenant, row)


@router.put("/{org_id}/oidc", response_model=OidcOut)
async def put_oidc(
    org_id: uuid.UUID, body: OidcIn, context: PlatformContext, session: OrgSession
) -> OidcOut:
    tenant = await _org(session, org_id)
    try:
        issuer = require_https(body.issuer).rstrip("/")
        scopes = oidc.clean_scopes(body.scopes)
        endpoints = oidc.clean_endpoints(body.endpoints)
        params = oidc.clean_params(body.extra_params)
    except (ValueError, UnsafeUrl) as exc:
        raise _bad(exc) from exc
    domains = _signup_fields(body.allow_signup, body.signup_domains)
    row = await session.scalar(
        select(OrgOidcSettings).where(OrgOidcSettings.tenant_id == tenant.id)
    )
    if row is None or row.issuer != issuer:
        # Subjects from another IdP (or a removed one) must not sign anyone in.
        await forget_identity_links(session, oidc_provider(tenant))
    if row is None:
        row = OrgOidcSettings(id=new_id(), tenant_id=tenant.id, updated_by=context.user_id)
        session.add(row)
    row.enabled = body.enabled
    row.issuer = issuer
    row.client_id = body.client_id.strip()
    row.scopes = scopes
    row.endpoints = endpoints
    row.subject_claim = body.subject_claim
    row.extra_params = params
    row.keep_tokens = body.keep_tokens
    row.email_claim = body.email_claim.strip()
    row.first_name_claim = body.first_name_claim.strip()
    row.last_name_claim = body.last_name_claim.strip()
    row.allow_signup = body.allow_signup
    row.signup_domains = domains
    row.signup_role = Role(body.signup_role)
    row.updated_by = context.user_id
    if body.clear_client_secret:
        row.encrypted_client_secret = None
        row.key_version = None
    elif body.client_secret is not None and body.client_secret.get_secret_value().strip():
        envelope = await encrypt(body.client_secret.get_secret_value().strip())
        row.encrypted_client_secret = envelope.ciphertext
        row.key_version = envelope.key_version
    await session.flush()
    await session.refresh(row)
    await audit(
        session,
        context,
        "organization.oidc.save",
        tenant.id,
        {
            "enabled": body.enabled,
            "issuer": issuer,
            "secret_changed": body.client_secret is not None or body.clear_client_secret,
        },
    )
    return _oidc_out(tenant, row)


@router.delete("/{org_id}/oidc", status_code=status.HTTP_204_NO_CONTENT)
async def delete_oidc(org_id: uuid.UUID, context: PlatformContext, session: OrgSession) -> Response:
    tenant = await _org(session, org_id)
    row = await session.scalar(
        select(OrgOidcSettings).where(OrgOidcSettings.tenant_id == tenant.id)
    )
    if row is not None:
        await session.delete(row)
        await forget_identity_links(session, oidc_provider(tenant))
        await audit(session, context, "organization.oidc.delete", tenant.id, {})
    return Response(status_code=status.HTTP_204_NO_CONTENT)


class OidcCheckIn(BaseModel):
    issuer: str = Field(min_length=1, max_length=500)


class OidcCheckOut(BaseModel):
    ok: bool
    issuer: str
    endpoints: dict[str, str] = Field(default_factory=dict)
    error: str | None = None


@router.post("/{org_id}/oidc/check", response_model=OidcCheckOut)
async def check_oidc_discovery(
    org_id: uuid.UUID, body: OidcCheckIn, context: PlatformContext, session: OrgSession
) -> OidcCheckOut:
    """Check discovery: the issuer's document is fetched and must name that issuer."""
    del context
    await _org(session, org_id)
    issuer = body.issuer.strip().rstrip("/")
    try:
        document = await oidc.discover(issuer, fresh=True)
    except (oidc.OidcError, FetchFailed, UnsafeUrl) as exc:
        return OidcCheckOut(ok=False, issuer=issuer, error=str(exc))
    found = {key: str(document[key]) for key in oidc.ENDPOINT_KEYS if document.get(key)}
    return OidcCheckOut(ok=True, issuer=issuer, endpoints=found)


# ---- SAML SSO ---------------------------------------------------------------------------------


class ServiceProviderOut(BaseModel):
    entity_id: str
    metadata_url: str
    acs_url: str
    sls_url: str
    login_url: str
    test_login_url: str


class SamlOut(BaseModel):
    configured: bool
    enabled: bool = False
    idp_entity_id: str = ""
    idp_sso_url: str = ""
    idp_slo_url: str = ""
    idp_cert_pem: str = ""
    name_id_format: str = "emailAddress"
    want_assertions_signed: bool = True
    want_response_signed: bool = False
    allow_idp_initiated: bool = False
    email_attribute: str = ""
    first_name_attribute: str = ""
    last_name_attribute: str = ""
    allow_signup: bool = False
    signup_domains: list[str] = Field(default_factory=list)
    signup_role: SignupRole = "end_user"
    service_provider: ServiceProviderOut
    updated_at: datetime | None = None


class SamlIn(BaseModel):
    enabled: bool = False
    idp_entity_id: str = Field(min_length=1, max_length=500)
    idp_sso_url: str = Field(min_length=1, max_length=1000)
    idp_slo_url: str = Field(default="", max_length=1000)
    idp_cert_pem: str = Field(min_length=20, max_length=20_000)
    name_id_format: Literal["emailAddress", "persistent", "transient", "unspecified"] = (
        "emailAddress"
    )
    want_assertions_signed: bool = True
    want_response_signed: bool = False
    allow_idp_initiated: bool = False
    email_attribute: str = Field(default="", max_length=200)
    first_name_attribute: str = Field(default="", max_length=200)
    last_name_attribute: str = Field(default="", max_length=200)
    allow_signup: bool = False
    signup_domains: list[str] = Field(default_factory=list, max_length=50)
    signup_role: SignupRole = "end_user"


def _sp_out(tenant: Tenant) -> ServiceProviderOut:
    sp = saml.service_provider(_api_url(), tenant.slug)
    login = f"{_api_url()}/auth/saml/{tenant.slug}/login"
    return ServiceProviderOut(
        entity_id=sp.entity_id,
        metadata_url=sp.entity_id,
        acs_url=sp.acs_url,
        sls_url=sp.sls_url,
        login_url=login,
        test_login_url=f"{login}?test=true",
    )


def _saml_out(tenant: Tenant, row: OrgSamlSettings | None) -> SamlOut:
    if row is None:
        return SamlOut(configured=False, service_provider=_sp_out(tenant))
    return SamlOut(
        configured=True,
        enabled=row.enabled,
        idp_entity_id=row.idp_entity_id,
        idp_sso_url=row.idp_sso_url,
        idp_slo_url=row.idp_slo_url,
        idp_cert_pem=row.idp_cert_pem,
        name_id_format=row.name_id_format,
        want_assertions_signed=row.want_assertions_signed,
        want_response_signed=row.want_response_signed,
        allow_idp_initiated=row.allow_idp_initiated,
        email_attribute=row.email_attribute,
        first_name_attribute=row.first_name_attribute,
        last_name_attribute=row.last_name_attribute,
        allow_signup=row.allow_signup,
        signup_domains=list(row.signup_domains or []),
        signup_role=row.signup_role.value,
        service_provider=_sp_out(tenant),
        updated_at=row.updated_at,
    )


@router.get("/{org_id}/saml", response_model=SamlOut)
async def get_saml(org_id: uuid.UUID, context: PlatformContext, session: OrgSession) -> SamlOut:
    del context
    tenant = await _org(session, org_id)
    row = await session.scalar(
        select(OrgSamlSettings).where(OrgSamlSettings.tenant_id == tenant.id)
    )
    return _saml_out(tenant, row)


@router.put("/{org_id}/saml", response_model=SamlOut)
async def put_saml(
    org_id: uuid.UUID, body: SamlIn, context: PlatformContext, session: OrgSession
) -> SamlOut:
    tenant = await _org(session, org_id)
    if not (body.want_assertions_signed or body.want_response_signed):
        raise HTTPException(
            status_code=400,
            detail="Require a signed assertion, a signed response, or both",
        )
    try:
        sso_url = require_https(body.idp_sso_url)
        slo_url = require_https(body.idp_slo_url) if body.idp_slo_url.strip() else ""
        certificate = saml.clean_certificate(body.idp_cert_pem)
    except (ValueError, UnsafeUrl) as exc:
        raise _bad(exc) from exc
    domains = _signup_fields(body.allow_signup, body.signup_domains)
    row = await session.scalar(
        select(OrgSamlSettings).where(OrgSamlSettings.tenant_id == tenant.id)
    )
    if row is None or row.idp_entity_id != body.idp_entity_id.strip():
        await forget_identity_links(session, saml_provider(tenant))
    if row is None:
        row = OrgSamlSettings(id=new_id(), tenant_id=tenant.id, updated_by=context.user_id)
        session.add(row)
    row.enabled = body.enabled
    row.idp_entity_id = body.idp_entity_id.strip()
    row.idp_sso_url = sso_url
    row.idp_slo_url = slo_url
    row.idp_cert_pem = certificate
    row.name_id_format = body.name_id_format
    row.want_assertions_signed = body.want_assertions_signed
    row.want_response_signed = body.want_response_signed
    row.allow_idp_initiated = body.allow_idp_initiated
    row.email_attribute = body.email_attribute.strip()
    row.first_name_attribute = body.first_name_attribute.strip()
    row.last_name_attribute = body.last_name_attribute.strip()
    row.allow_signup = body.allow_signup
    row.signup_domains = domains
    row.signup_role = Role(body.signup_role)
    row.updated_by = context.user_id
    await session.flush()
    await session.refresh(row)
    await audit(
        session,
        context,
        "organization.saml.save",
        tenant.id,
        {"enabled": body.enabled, "idp_entity_id": row.idp_entity_id},
    )
    return _saml_out(tenant, row)


@router.delete("/{org_id}/saml", status_code=status.HTTP_204_NO_CONTENT)
async def delete_saml(org_id: uuid.UUID, context: PlatformContext, session: OrgSession) -> Response:
    tenant = await _org(session, org_id)
    row = await session.scalar(
        select(OrgSamlSettings).where(OrgSamlSettings.tenant_id == tenant.id)
    )
    if row is not None:
        await session.delete(row)
        await forget_identity_links(session, saml_provider(tenant))
        await audit(session, context, "organization.saml.delete", tenant.id, {})
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ---- Embed ------------------------------------------------------------------------------------


class EmbedOut(BaseModel):
    configured: bool
    embed_url: str
    allowed_origins: list[str] = Field(default_factory=list)
    token_signin: bool = False
    verify_url: str = ""
    verify_method: Literal["GET", "POST"] = "GET"
    timeout_seconds: int = 5
    lowercase_user_id: bool = True
    user_id_field: str = ""
    user_id_template: str = ""
    header_names: list[str] = Field(default_factory=list)
    id_token_signin: bool = False
    updated_at: datetime | None = None


class EmbedIn(BaseModel):
    allowed_origins: list[str] = Field(default_factory=list, max_length=50)
    token_signin: bool = False
    verify_url: str = Field(default="", max_length=1000)
    verify_method: Literal["GET", "POST"] = "GET"
    timeout_seconds: int = Field(default=5, ge=1, le=10)
    lowercase_user_id: bool = True
    user_id_field: str = Field(default="", max_length=200)
    user_id_template: str = Field(default="", max_length=200)
    # None keeps the saved headers; {} removes them. Values are write-only.
    headers: dict[str, str] | None = None
    id_token_signin: bool = False


def _embed_url(tenant: Tenant) -> str:
    return f"{get_settings().app_public_url.rstrip('/')}/en/embed/workspace/{tenant.slug}"


def _embed_out(tenant: Tenant, row: OrgEmbedSettings | None, header_names: list[str]) -> EmbedOut:
    if row is None:
        return EmbedOut(configured=False, embed_url=_embed_url(tenant))
    return EmbedOut(
        configured=True,
        embed_url=_embed_url(tenant),
        allowed_origins=list(row.allowed_origins or []),
        token_signin=row.token_signin,
        verify_url=row.verify_url,
        verify_method=row.verify_method,
        timeout_seconds=row.timeout_seconds,
        lowercase_user_id=row.lowercase_user_id,
        user_id_field=row.user_id_field,
        user_id_template=row.user_id_template,
        header_names=header_names,
        id_token_signin=row.id_token_signin,
        updated_at=row.updated_at,
    )


async def _header_names(row: OrgEmbedSettings | None) -> list[str]:
    if row is None or not row.encrypted_headers:
        return []
    from app.variables import decrypt

    return sorted(
        embedding.decode_headers(await decrypt(row.encrypted_headers, row.key_version or ""))
    )


async def end_embedded_sessions(session: AsyncSession, tenant: Tenant) -> None:
    """Embedded sessions of this organization's people end at once."""
    await session.execute(
        update(AuthSession)
        .where(
            AuthSession.method == embedding.EMBED_METHOD,
            AuthSession.revoked_at.is_(None),
            AuthSession.user_id.in_(
                select(AuthUser.id).where(AuthUser.org_id == tenant.auth_org_id)
            ),
        )
        .values(revoked_at=func.now(), revoke_reason="embed_removed")
        .execution_options(synchronize_session=False)
    )


@router.get("/{org_id}/embed", response_model=EmbedOut)
async def get_embed(org_id: uuid.UUID, context: PlatformContext, session: OrgSession) -> EmbedOut:
    del context
    tenant = await _org(session, org_id)
    row = await session.scalar(
        select(OrgEmbedSettings).where(OrgEmbedSettings.tenant_id == tenant.id)
    )
    return _embed_out(tenant, row, await _header_names(row))


@router.put("/{org_id}/embed", response_model=EmbedOut)
async def put_embed(
    org_id: uuid.UUID, body: EmbedIn, context: PlatformContext, session: OrgSession
) -> EmbedOut:
    tenant = await _org(session, org_id)
    try:
        origins = embedding.clean_origins(body.allowed_origins)
        template = embedding.clean_template(body.user_id_template)
        verify_url = embedding.check_verify_url(body.verify_url) if body.verify_url.strip() else ""
        headers = embedding.clean_headers(body.headers) if body.headers is not None else None
    except embedding.EmbedError as exc:
        raise _bad(exc) from exc
    if body.token_signin and not verify_url:
        raise HTTPException(status_code=400, detail="Token sign-in needs a verify URL")
    if body.id_token_signin:
        oidc_row = await session.scalar(
            select(OrgOidcSettings).where(OrgOidcSettings.tenant_id == tenant.id)
        )
        if oidc_row is None:
            raise HTTPException(status_code=400, detail="Set up OIDC SSO first")
    row = await session.scalar(
        select(OrgEmbedSettings).where(OrgEmbedSettings.tenant_id == tenant.id)
    )
    if row is None:
        row = OrgEmbedSettings(id=new_id(), tenant_id=tenant.id, updated_by=context.user_id)
        session.add(row)
    turned_off = bool(row.allowed_origins) and not origins
    row.allowed_origins = origins
    row.token_signin = body.token_signin
    row.verify_url = verify_url
    row.verify_method = body.verify_method
    row.timeout_seconds = body.timeout_seconds
    row.lowercase_user_id = body.lowercase_user_id
    row.user_id_field = body.user_id_field.strip()
    row.user_id_template = template
    row.id_token_signin = body.id_token_signin
    row.updated_by = context.user_id
    if headers is not None:
        if headers:
            envelope = await encrypt(embedding.encode_headers(headers))
            row.encrypted_headers, row.key_version = envelope.ciphertext, envelope.key_version
        else:
            row.encrypted_headers, row.key_version = None, None
    await session.flush()
    await session.refresh(row)
    if turned_off:
        await end_embedded_sessions(session, tenant)
    await audit(
        session,
        context,
        "organization.embed.save",
        tenant.id,
        {
            "origins": origins,
            "token_signin": body.token_signin,
            "id_token_signin": body.id_token_signin,
        },
    )
    return _embed_out(tenant, row, await _header_names(row))


@router.delete("/{org_id}/embed", status_code=status.HTTP_204_NO_CONTENT)
async def delete_embed(
    org_id: uuid.UUID, context: PlatformContext, session: OrgSession
) -> Response:
    tenant = await _org(session, org_id)
    row = await session.scalar(
        select(OrgEmbedSettings).where(OrgEmbedSettings.tenant_id == tenant.id)
    )
    if row is not None:
        await session.delete(row)
        await end_embedded_sessions(session, tenant)
        await audit(session, context, "organization.embed.delete", tenant.id, {})
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ---- LLMs: list and import (keys never leave their organization) -----------------------------


class OrgLlmOut(BaseModel):
    id: uuid.UUID
    nickname: str
    provider: str
    model_name: str
    has_key: bool
    active: bool
    is_default: bool


class LlmImportIn(BaseModel):
    source_id: uuid.UUID
    llm_ids: list[uuid.UUID] = Field(min_length=1, max_length=100)


class LlmImportOut(BaseModel):
    imported: list[OrgLlmOut]
    warnings: list[str]


def _llm_out(row: TenantLLM) -> OrgLlmOut:
    return OrgLlmOut(
        id=row.id,
        nickname=row.nickname,
        provider=row.provider,
        model_name=row.model_name,
        has_key=bool(row.encrypted_api_key),
        active=row.active,
        is_default=row.is_default,
    )


@router.get("/{org_id}/llms", response_model=list[OrgLlmOut])
async def list_org_llms(
    org_id: uuid.UUID, context: PlatformContext, session: OrgSession
) -> list[OrgLlmOut]:
    tenant = await _org(session, org_id)
    rows = await LLMRepository(session, _scoped(context, tenant)).list()
    return [_llm_out(row) for row in rows]


@router.post("/{org_id}/import-llms", response_model=LlmImportOut)
async def import_llms(
    org_id: uuid.UUID, body: LlmImportIn, context: PlatformContext, session: OrgSession
) -> LlmImportOut:
    """Copy model settings from another organization. Keys stay behind: the
    destination uses its own provider credential, or an admin adds a key to the model."""
    if body.source_id == org_id:
        raise HTTPException(status_code=400, detail="Pick another organization to import from")
    source = await _org(session, body.source_id)
    picked = [
        row
        for row in await LLMRepository(session, _scoped(context, source)).list()
        if row.id in set(body.llm_ids)
    ]
    if not picked:
        raise HTTPException(status_code=404, detail="No such models in that organization")
    snapshots = [
        {
            "nickname": row.nickname,
            "provider": row.provider,
            "model_name": row.model_name,
            "base_url": row.base_url,
            "extra_config": dict(row.extra_config or {}),
            "input_cost_per_million": row.input_cost_per_million,
            "output_cost_per_million": row.output_cost_per_million,
            "had_key": bool(row.encrypted_api_key),
        }
        for row in picked
    ]
    destination = await _org(session, org_id)
    repo = LLMRepository(session, _scoped(context, destination))
    imported: list[OrgLlmOut] = []
    warnings: list[str] = []
    for snap in snapshots:
        nickname = str(snap["nickname"])
        base, suffix = nickname, 2
        while await repo.get_by_nickname(nickname) is not None:
            nickname = f"{base[:110]} ({suffix})"
            suffix += 1
        had_key = bool(snap.pop("had_key"))
        row = await repo.create({**snap, "nickname": nickname, "active": True})
        imported.append(_llm_out(row))
        if had_key:
            warnings.append(f"{nickname}: add this organization's API key (keys are not copied)")
    await audit(
        session,
        context,
        "organization.llms.import",
        destination.id,
        {"source": str(source.id), "count": len(imported)},
    )
    return LlmImportOut(imported=imported, warnings=warnings)
