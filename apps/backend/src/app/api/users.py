import uuid
from datetime import datetime
from typing import Annotated, Any, NoReturn

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.schemas import (
    SignInLinkOut,
    TenantUserCreateIn,
    TenantUserOut,
    TenantUserPasswordChangeIn,
    TenantUserPasswordIn,
    TenantUserUpdateIn,
)
from app.auth.dependencies import require_roles, require_tenant
from app.auth.identity_admin import (
    IdentityAdminClient,
    IdentityProvisionError,
    humanize_identity_error,
    is_pending_user_id,
)
from app.core.after_commit import run_after_commit
from app.core.logging import get_logger
from app.core.settings import get_settings
from app.db.email_uniqueness import EMAIL_ALREADY_IN_USE, email_taken_across_tenants
from app.db.models import AuditEvent, Membership, Role
from app.db.repositories import MembershipRepository, TeamRepository, WorkflowRepository
from app.db.session import tenant_session
from app.db.wings import WingRepository
from app.tenancy.context import TenantContext
from app.users import service as people

router = APIRouter(prefix="/admin/users", tags=["admin-users"])
logger = get_logger(__name__)
AdminContext = Annotated[
    TenantContext, Depends(require_roles(Role.platform_admin, Role.tenant_admin))
]
AnyUserContext = Annotated[TenantContext, Depends(require_tenant)]
ACCOUNTS_OFF = "Sign-in accounts are unavailable while AUTH_DISABLED is on"
TenantSession = Annotated[AsyncSession, Depends(tenant_session, scope="function")]


async def _user_out(
    membership: Membership,
    workflows: WorkflowRepository,
    teams: TeamRepository,
    *,
    temporary_password: str | None = None,
    sign_in_url: str | None = None,
    states: dict[str, dict[str, Any]] | None = None,
    departments: dict[uuid.UUID, str] | None = None,
) -> TenantUserOut:
    user_id = membership.user_id
    if states is None:
        states = await _states([membership.user_id])
    if departments is None:
        departments = await people.department_names(teams.session, teams.context)
    state = states.get(user_id) or {}
    pending = is_pending_user_id(user_id) or bool(state.get("pending"))
    snapshot = TenantUserOut(
        id=membership.id,
        user_id=user_id,
        display_name=membership.display_name or user_id,
        email=membership.email,
        phone=membership.phone,
        role=membership.role.value,
        is_active=membership.is_active,
        timezone=membership.timezone or "UTC",
        department_id=membership.department_id,
        department_name=departments.get(membership.department_id)
        if membership.department_id
        else None,
        designation=membership.designation or "",
        status="disabled" if not membership.is_active else ("pending" if pending else "active"),
        last_login_at=state.get("last_login_at"),
        # A membership still waiting for an account (not just an unanswered invitation).
        invite_pending=is_pending_user_id(user_id),
        temporary_password=temporary_password,
        sign_in_url=sign_in_url,
        created_at=membership.created_at,
        updated_at=membership.updated_at,
    )
    return snapshot.model_copy(
        update={
            "workflow_ids": await workflows.assigned_workflow_ids(user_id),
            "team_ids": await teams.assigned_team_ids(user_id),
            "wing_ids": await WingRepository(
                teams.session, teams.context
            ).assigned_wing_ids(user_id),
        }
    )


async def _states(user_ids: list[str]) -> dict[str, dict[str, Any]]:
    """Sign-in state of these accounts (empty when accounts are off)."""
    client = IdentityAdminClient(get_settings())
    lookup = getattr(client, "account_states", None)
    if not client.configured() or lookup is None:
        return {}
    return await lookup(user_ids)


def _raise_identity(exc: IdentityProvisionError) -> NoReturn:
    raise HTTPException(
        status_code=exc.status_code,
        detail=humanize_identity_error(str(exc)),
    ) from exc


async def _resolve_identity_profile(
    client: IdentityAdminClient, membership: Membership, context: TenantContext
) -> dict[str, Any] | None:
    """The member's account. Found by email only among this organization's accounts: an
    email typed into a membership must not reach someone else's account."""
    profile = await client.get_user(membership.user_id)
    if profile is None and membership.email:
        profile = await client.find_user_by_email(
            membership.email, organization_id=context.auth_org_id
        )
    return profile


async def _sync_identity_update(
    *,
    context: TenantContext,
    membership: Membership,
    display_name: str | None,
    email: str | None,
    role: Role | None,
    password: str | None,
) -> None:
    identity_fields = any(
        value is not None for value in (display_name, email, role, password)
    )
    if not identity_fields:
        return
    if is_pending_user_id(membership.user_id):
        if password:
            raise HTTPException(
                status_code=400,
                detail="This user does not have a sign-in account yet",
            )
        return
    if membership.role == Role.platform_admin:
        raise HTTPException(
            status_code=403,
            detail="Cannot edit or reset a platform administrator",
        )

    settings = get_settings()
    client = IdentityAdminClient(settings)
    if not client.configured():
        if password:
            raise HTTPException(
                status_code=503,
                detail=ACCOUNTS_OFF,
            )
        return
    if membership.user_id.startswith("local:"):
        if password:
            raise HTTPException(
                status_code=400,
                detail="This user does not have a sign-in account yet",
            )
        return
    try:
        profile = await _resolve_identity_profile(client, membership, context)
        if profile is None:
            raise HTTPException(status_code=404, detail="Identity user not found")
        current_email = (membership.email or "").strip().lower()
        identity_email = email
        if identity_email is not None and identity_email.strip().lower() == current_email:
            identity_email = None
        await client.update_org_user(
            str(profile.get("id") or membership.user_id),
            email=identity_email,
            display_name=display_name,
            role=role,
            password=password,
            organization_id=context.auth_org_id,
        )
    except IdentityProvisionError as exc:
        _raise_identity(exc)


async def _provision_or_raise(
    *,
    context: TenantContext,
    email: str,
    display_name: str,
    role: Role,
    password: str | None = None,
):
    from app.auth.identity_admin import ProvisionedIdentity

    settings = get_settings()
    client = IdentityAdminClient(settings)
    if client.configured():
        try:
            return await client.provision_tenant_user(
                email=email,
                display_name=display_name,
                role=role,
                organization_id=context.auth_org_id,
                inviter_user_id=context.user_id,
                redirect_url=f"{settings.app_public_url.rstrip('/')}/sign-in",
                password=password,
            )
        except IdentityProvisionError as exc:
            _raise_identity(exc)
    if settings.identity_invite_enabled and not password:
        try:
            return await client.provision_pending_invite(
                email=email,
                display_name=display_name,
                role=role,
                organization_id=context.auth_org_id,
                inviter_user_id=context.user_id,
                redirect_url=f"{settings.app_public_url.rstrip('/')}/sign-in",
            )
        except IdentityProvisionError as exc:
            _raise_identity(exc)
    if settings.auth_disabled and password:
        normalized = email.strip().lower()
        return ProvisionedIdentity(
            user_id=f"local:{normalized}",
            email=normalized,
            invite_pending=False,
        )
    if not password:
        raise HTTPException(status_code=400, detail="Password is required")
    raise HTTPException(
        status_code=503,
        detail=ACCOUNTS_OFF,
    )


@router.get("", response_model=list[TenantUserOut])
async def list_users(context: AdminContext, session: TenantSession) -> list[TenantUserOut]:
    users = MembershipRepository(session, context)
    workflows = WorkflowRepository(session, context)
    teams = TeamRepository(session, context)
    rows = await users.list_users()
    states = await _states([row.user_id for row in rows])
    departments = await people.department_names(session, context)
    return [
        await _user_out(row, workflows, teams, states=states, departments=departments)
        for row in rows
    ]


class UsersSummaryOut(BaseModel):
    total: int
    admins: int
    regular: int
    recent: int
    departments: int
    service_accounts: int


BULK_MAX_ROWS = 200
BULK_ROLES: dict[str, Role] = {
    "admin": Role.tenant_admin,
    "tenant_admin": Role.tenant_admin,
    "builder": Role.builder,
    "user": Role.end_user,
    "end_user": Role.end_user,
    "support_l1": Role.support_l1,
    "support_l2": Role.support_l2,
}


class BulkUserRow(BaseModel):
    """One CSV row: email, name, department and designation, a role, wings."""

    email: str = Field(max_length=320)
    display_name: str = Field(default="", max_length=255)
    department: str = Field(default="", max_length=120)
    designation: str = Field(default="", max_length=120)
    role: str = Field(default="end_user", max_length=40)
    wings: list[str] = Field(default_factory=list, max_length=50)
    send_email: bool = True


class BulkUsersIn(BaseModel):
    rows: list[BulkUserRow] = Field(min_length=1, max_length=BULK_MAX_ROWS)


class BulkUserResult(BaseModel):
    row: int
    email: str
    ok: bool
    detail: str
    sign_in_url: str | None = None


class BulkUsersOut(BaseModel):
    created: int
    failed: int
    results: list[BulkUserResult]


async def _bulk_one(
    session: AsyncSession,
    context: TenantContext,
    client: IdentityAdminClient,
    row: BulkUserRow,
    wing_refs: dict[str, uuid.UUID],
) -> tuple[str, str | None]:
    """Create one person; raises ValueError with a short reason when the row is wrong."""
    email = row.email.strip().lower()
    if "@" not in email or email.startswith("@") or email.endswith("@"):
        raise ValueError("Not a valid email")
    role = BULK_ROLES.get(row.role.strip().lower() or "end_user")
    if role is None:
        raise ValueError("Unknown role (use admin, builder, user, support_l1 or support_l2)")
    wing_ids: list[uuid.UUID] = []
    for ref in row.wings:
        key = ref.strip().lower()
        if not key:
            continue
        if key not in wing_refs:
            raise ValueError(f"No wing named {ref.strip()}")
        wing_ids.append(wing_refs[key])
    if await email_taken_across_tenants(session, email):
        raise ValueError(EMAIL_ALREADY_IN_USE)
    name = row.display_name.strip() or email.split("@", 1)[0]
    try:
        provisioned = await client.create_org_user(
            email=email,
            display_name=name,
            role=role,
            organization_id=context.auth_org_id,
            password=None,
            email_verified=False,
        )
    except IdentityProvisionError as exc:
        raise ValueError(humanize_identity_error(str(exc))) from exc
    try:
        async with session.begin_nested():
            department_id = None
            if row.department.strip():
                wings = WingRepository(session, context)
                department_id = (await wings.ensure_department(row.department)).id
            membership = await MembershipRepository(session, context).create(
                user_id=provisioned.user_id,
                display_name=name,
                email=email,
                phone=None,
                role=role,
                is_active=True,
                timezone="UTC",
                department_id=department_id,
                designation=row.designation.strip(),
            )
            if wing_ids:
                await WingRepository(session, context).set_user_wings(
                    membership.user_id, wing_ids
                )
    except Exception:
        await client.delete_user(provisioned.user_id)
        raise
    if not row.send_email:
        return "Created; no email sent", None
    try:
        link = await client.create_sign_in_link(
            provisioned.user_id,
            created_by=context.user_id,
            purpose="invite",
            organization_id=context.auth_org_id,
        )
    except IdentityProvisionError:
        return "Created; the invitation could not be made, send it from their page", None
    return ("Invitation emailed" if link.emailed else "Share the invite link"), link.url


@router.post("/bulk", response_model=BulkUsersOut)
async def bulk_create_users(
    body: BulkUsersIn,
    context: AdminContext,
    session: Annotated[AsyncSession, Depends(tenant_session, scope="function")],
) -> BulkUsersOut:
    """Add up to 200 people at once. Each row stands alone: a bad row is reported and
    the others still go in. Nobody gets a password; they set one from the invitation."""
    client = IdentityAdminClient(get_settings())
    if not client.configured():
        raise HTTPException(status_code=503, detail=ACCOUNTS_OFF)
    wing_refs: dict[str, uuid.UUID] = {}
    for wing in await WingRepository(session, context).list_wings():
        wing_refs[str(wing.id)] = wing.id
        wing_refs[wing.slug.lower()] = wing.id
        wing_refs.setdefault(wing.name.strip().lower(), wing.id)
    results: list[BulkUserResult] = []
    seen: set[str] = set()
    for index, row in enumerate(body.rows, start=1):
        email = row.email.strip().lower()
        if email in seen:
            results.append(BulkUserResult(row=index, email=email, ok=False, detail="Repeated"))
            continue
        seen.add(email)
        try:
            detail, url = await _bulk_one(session, context, client, row, wing_refs)
        except (ValueError, LookupError) as exc:
            results.append(BulkUserResult(row=index, email=email, ok=False, detail=str(exc)))
            continue
        except Exception:
            logger.exception("bulk_user_failed", row=index)
            results.append(
                BulkUserResult(row=index, email=email, ok=False, detail="Could not add this person")
            )
            continue
        results.append(
            BulkUserResult(row=index, email=email, ok=True, detail=detail, sign_in_url=url)
        )
    created = sum(1 for item in results if item.ok)
    session.add(
        AuditEvent(
            id=uuid.uuid4(),
            tenant_id=context.tenant_id,
            actor_id=context.user_id,
            action="user.bulk_create",
            resource_type="membership",
            resource_id="bulk",
            details={"rows": len(body.rows), "created": created},
        )
    )
    return BulkUsersOut(created=created, failed=len(results) - created, results=results)


OWN_SIGN_IN = (
    "Change your own password or email from your account settings, "
    "where your current password is asked for"
)


def _guard_sign_in_change(context: TenantContext, membership: Any) -> None:
    """Sign-in changes made for someone else, never for yourself or in Support Mode.

    Doing it for yourself here would skip the current-password check (a stolen
    access token or API key could set a new password for good). In a support
    session a platform admin acts as someone; they must not leave with that
    person's, or anyone's, sign-in.
    """
    if context.support_session:
        raise HTTPException(status_code=403, detail="Not allowed in a support session")
    if membership.user_id == context.user_id:
        raise HTTPException(status_code=403, detail=OWN_SIGN_IN)


@router.get("/summary", response_model=UsersSummaryOut)
async def users_summary(context: AdminContext, session: TenantSession) -> UsersSummaryOut:
    """Counters: people, admins, everyone else, joined in 7 days, departments in use."""
    return UsersSummaryOut(**await people.summary(session, context))


@router.post("/me/password", status_code=status.HTTP_204_NO_CONTENT)
async def change_my_password(
    body: TenantUserPasswordChangeIn,
    context: AnyUserContext,
) -> Response:
    settings = get_settings()
    client = IdentityAdminClient(settings)
    if not client.configured():
        raise HTTPException(
            status_code=503,
            detail=ACCOUNTS_OFF,
        )
    try:
        await client.change_password(
            user_id=context.user_id,
            username=context.user_id,
            current_password=body.current_password.get_secret_value(),
            new_password=body.new_password.get_secret_value(),
            keep_session_id=context.session_id,
        )
    except IdentityProvisionError as exc:
        _raise_identity(exc)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("", response_model=TenantUserOut, status_code=status.HTTP_201_CREATED)
async def create_user(
    body: TenantUserCreateIn,
    context: AdminContext,
    session: TenantSession,
) -> TenantUserOut:
    users = MembershipRepository(session, context)
    workflows = WorkflowRepository(session, context)
    teams = TeamRepository(session, context)

    if await email_taken_across_tenants(session, body.email):
        raise HTTPException(status_code=409, detail=EMAIL_ALREADY_IN_USE)
    try:
        await people.check_department(session, context, body.department_id)
    except LookupError as exc:
        raise HTTPException(status_code=422, detail="Department not found") from exc

    password = body.password.get_secret_value() if body.password is not None else None
    provisioned = await _provision_or_raise(
        context=context,
        email=body.email,
        display_name=body.display_name,
        role=Role(body.role),
        password=password,
    )
    rollback_identity = (
        not provisioned.invite_pending and not provisioned.user_id.startswith("local:")
    )

    try:
        membership = await users.create(
            user_id=provisioned.user_id,
            display_name=body.display_name,
            email=body.email,
            phone=body.phone,
            role=Role(body.role),
            is_active=body.is_active,
            timezone=body.timezone,
            department_id=body.department_id,
            designation=body.designation,
        )
        if body.workflow_ids:
            await workflows.replace_user_assignments(membership.user_id, body.workflow_ids)
        if body.team_ids:
            await teams.replace_user_assignments(membership.user_id, body.team_ids)
        if body.wing_ids:
            await WingRepository(session, context).set_user_wings(
                membership.user_id, body.wing_ids
            )
    except Exception as exc:
        if rollback_identity:
            settings = get_settings()
            client = IdentityAdminClient(settings)
            if client.configured():
                await client.delete_user(provisioned.user_id)
        if isinstance(exc, ValueError):
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if isinstance(exc, LookupError):
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        raise
    return await _user_out(
        membership,
        workflows,
        teams,
        temporary_password=None,
        sign_in_url=provisioned.sign_in_url,
    )


@router.post("/{membership_id}/password", status_code=status.HTTP_204_NO_CONTENT)
async def set_user_password(
    membership_id: uuid.UUID,
    body: TenantUserPasswordIn,
    context: AdminContext,
    session: TenantSession,
) -> Response:
    users = MembershipRepository(session, context)
    membership = await users.get(membership_id)
    if membership is None:
        raise HTTPException(status_code=404, detail="User not found")
    if is_pending_user_id(membership.user_id):
        raise HTTPException(
            status_code=400,
            detail="This user does not have a sign-in account yet",
        )
    if membership.role == Role.platform_admin:
        raise HTTPException(
            status_code=403,
            detail="Cannot edit or reset a platform administrator",
        )
    _guard_sign_in_change(context, membership)
    settings = get_settings()
    client = IdentityAdminClient(settings)
    if not client.configured():
        raise HTTPException(
            status_code=503,
            detail=ACCOUNTS_OFF,
        )
    try:
        profile = await _resolve_identity_profile(client, membership, context)
        if profile is None:
            raise HTTPException(status_code=404, detail="Identity user not found")
        await client.set_password(
            str(profile.get("id") or membership.user_id),
            body.password.get_secret_value(),
            organization_id=context.auth_org_id,
        )
    except IdentityProvisionError as exc:
        _raise_identity(exc)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


async def _send_link(
    membership_id: uuid.UUID,
    context: TenantContext,
    session: AsyncSession,
    *,
    want: str | None = None,
) -> SignInLinkOut:
    """A one-time link to set a password, emailed when email is set up.

    ``want`` is ``invite`` (only for people who have never signed in) or
    ``reset_password`` (only for people who have); None picks the one that fits.
    """
    users = MembershipRepository(session, context)
    membership = await users.get(membership_id)
    if membership is None:
        raise HTTPException(status_code=404, detail="User not found")
    if is_pending_user_id(membership.user_id) or membership.user_id.startswith("local:"):
        raise HTTPException(
            status_code=400, detail="This user does not have a sign-in account yet"
        )
    if membership.role == Role.platform_admin:
        raise HTTPException(
            status_code=403, detail="Cannot edit or reset a platform administrator"
        )
    _guard_sign_in_change(context, membership)
    if not membership.is_active:
        raise HTTPException(status_code=409, detail="Turn this user on first")
    client = IdentityAdminClient(get_settings())
    if not client.configured():
        raise HTTPException(status_code=503, detail=ACCOUNTS_OFF)
    try:
        profile = await _resolve_identity_profile(client, membership, context)
        if profile is None:
            raise HTTPException(status_code=404, detail="Identity user not found")
        states = await _states([str(profile["id"])])
        pending = bool((states.get(str(profile["id"])) or {}).get("pending"))
        if want is None:
            purpose = "reset_password" if profile.get("has_password") else "invite"
        else:
            purpose = want
            if want == "invite" and states and not pending:
                raise HTTPException(
                    status_code=409,
                    detail="They have already signed in; send a password reset instead",
                )
            if want == "reset_password" and pending:
                raise HTTPException(
                    status_code=409,
                    detail="They haven't signed in yet; resend the invitation instead",
                )
        link = await client.create_sign_in_link(
            str(profile["id"]),
            created_by=context.user_id,
            purpose=purpose,
            organization_id=context.auth_org_id,
        )
    except IdentityProvisionError as exc:
        _raise_identity(exc)
    session.add(
        AuditEvent(
            id=uuid.uuid4(),
            tenant_id=context.tenant_id,
            actor_id=context.user_id,
            action="user.sign_in_link",
            resource_type="membership",
            resource_id=str(membership.id),
            details={"purpose": purpose, "emailed": link.emailed},
        )
    )
    return SignInLinkOut(url=link.url, expires_at=link.expires_at, emailed=link.emailed)


@router.post("/{membership_id}/sign-in-link", response_model=SignInLinkOut)
async def create_sign_in_link(
    membership_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
) -> SignInLinkOut:
    """An invitation or a password reset link, whichever fits the account."""
    return await _send_link(membership_id, context, session)


@router.post("/{membership_id}/invite", response_model=SignInLinkOut)
async def resend_invitation(
    membership_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
) -> SignInLinkOut:
    """Resend the invitation to someone who hasn't signed in yet."""
    return await _send_link(membership_id, context, session, want="invite")


@router.post("/{membership_id}/password-reset", response_model=SignInLinkOut)
async def send_password_reset(
    membership_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
) -> SignInLinkOut:
    """Email a password reset link (the link is also returned to the admin)."""
    return await _send_link(membership_id, context, session, want="reset_password")


class WingAccessOut(BaseModel):
    id: uuid.UUID
    name: str
    slug: str
    designation: str
    category: str | None
    status: str
    department: str | None
    teams: list[str]
    flows: list[str]
    tools: list[str]
    assigned: bool


class KeptAboutOut(BaseModel):
    memory_facts: int
    memory_waiting: int
    impressions: int
    impression_facts: int
    agent_memories: int | None
    connected_apps: int
    personal_secrets: int
    personal_schedules: int
    api_keys: int = 0
    last_learned_at: datetime | None


async def _member(
    session: AsyncSession, context: TenantContext, membership_id: uuid.UUID
) -> Membership:
    membership = await MembershipRepository(session, context).get(membership_id)
    if membership is None:
        raise HTTPException(status_code=404, detail="User not found")
    return membership


@router.get("/{membership_id}/wings", response_model=list[WingAccessOut])
async def user_wing_access(
    membership_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> list[WingAccessOut]:
    """Every wing with what it gives, and whether this person has it."""
    membership = await _member(session, context, membership_id)
    rows = await people.wing_access(session, context, membership.user_id)
    return [WingAccessOut.model_validate(row, from_attributes=True) for row in rows]


@router.get("/{membership_id}/kept", response_model=KeptAboutOut)
async def kept_about_user(
    membership_id: uuid.UUID, context: AdminContext, session: TenantSession
) -> KeptAboutOut:
    """How much is kept only for this person (memory, impressions, ...), never the contents."""
    membership = await _member(session, context, membership_id)
    return KeptAboutOut(**await people.kept_about(session, context, membership.user_id))


@router.post("/{membership_id}/sync-identity", response_model=TenantUserOut)
async def sync_user_identity(
    membership_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
) -> TenantUserOut:
    """Link the membership to the Atlas account with the same email."""
    users = MembershipRepository(session, context)
    workflows = WorkflowRepository(session, context)
    teams = TeamRepository(session, context)
    membership = await users.get(membership_id)
    if membership is None:
        raise HTTPException(status_code=404, detail="User not found")
    if not membership.email:
        raise HTTPException(status_code=400, detail="Email is required to sync identity")

    settings = get_settings()
    client = IdentityAdminClient(settings)
    if client.configured():
        try:
            profile = await client.find_user_by_email(
                membership.email, organization_id=context.auth_org_id
            )
        except IdentityProvisionError as exc:
            _raise_identity(exc)
            raise
        if profile is None or not profile.get("id"):
            raise HTTPException(
                status_code=400,
                detail="No Atlas account exists for this email — create the user first",
            )
        provisioned_user_id = str(profile["id"])
    else:
        provisioned = await _provision_or_raise(
            context=context,
            email=membership.email,
            display_name=membership.display_name or membership.email,
            role=membership.role,
        )
        provisioned_user_id = provisioned.user_id
    try:
        membership = await users.rebind_user_id(
            membership_id, new_user_id=provisioned_user_id
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if membership is None:
        raise HTTPException(status_code=404, detail="User not found")
    return await _user_out(membership, workflows, teams)


@router.get("/{membership_id}", response_model=TenantUserOut)
async def get_user(
    membership_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
) -> TenantUserOut:
    users = MembershipRepository(session, context)
    workflows = WorkflowRepository(session, context)
    teams = TeamRepository(session, context)
    membership = await users.get(membership_id)
    if membership is None:
        raise HTTPException(status_code=404, detail="User not found")
    return await _user_out(membership, workflows, teams)


@router.patch("/{membership_id}", response_model=TenantUserOut)
async def update_user(
    membership_id: uuid.UUID,
    body: TenantUserUpdateIn,
    context: AdminContext,
    session: TenantSession,
) -> TenantUserOut:
    users = MembershipRepository(session, context)
    workflows = WorkflowRepository(session, context)
    teams = TeamRepository(session, context)
    membership = await users.get(membership_id)
    if membership is None:
        raise HTTPException(status_code=404, detail="User not found")
    if membership.user_id == context.user_id:
        # Nobody locks themselves out or changes their own access.
        if body.role is not None and body.role != membership.role.value:
            raise HTTPException(status_code=403, detail="You can't change your own role")
        if body.is_active is False:
            raise HTTPException(status_code=403, detail="You can't disable yourself")
    if body.password is not None or (
        body.email is not None
        and body.email.strip().lower() != (membership.email or "").strip().lower()
    ):
        _guard_sign_in_change(context, membership)
    if membership.role == Role.platform_admin and (
        body.role is not None or body.is_active is not None
    ):
        raise HTTPException(
            status_code=403, detail="Cannot edit or reset a platform administrator"
        )
    set_department = "department_id" in body.model_fields_set
    if set_department:
        try:
            await people.check_department(session, context, body.department_id)
        except LookupError as exc:
            raise HTTPException(status_code=422, detail="Department not found") from exc
    try:
        if body.email is not None:
            current_email = (membership.email or "").strip().lower()
            if body.email != current_email and await email_taken_across_tenants(
                session, body.email, exclude_membership_id=membership_id
            ):
                raise HTTPException(status_code=409, detail=EMAIL_ALREADY_IN_USE)
        dump = body.model_dump(exclude_unset=True)
        password = (
            body.password.get_secret_value() if body.password is not None else None
        )
        await _sync_identity_update(
            context=context,
            membership=membership,
            display_name=body.display_name,
            email=body.email,
            role=Role(body.role) if body.role else None,
            password=password,
        )
        membership = await users.update(
            membership_id,
            display_name=body.display_name,
            email=body.email,
            phone=dump.get("phone") if dump.get("phone") else None,
            clear_phone="phone" in dump and not dump.get("phone"),
            role=Role(body.role) if body.role else None,
            is_active=body.is_active,
            timezone=body.timezone,
            department_id=body.department_id,
            set_department=set_department,
            designation=body.designation,
        )
        if membership is None:
            raise HTTPException(status_code=404, detail="User not found")
        if body.is_active is not None and not is_pending_user_id(membership.user_id):
            client = IdentityAdminClient(get_settings())
            if client.configured() and membership.role != Role.platform_admin:
                await client.set_active(
                    membership.user_id, body.is_active, organization_id=context.auth_org_id
                )
        if body.workflow_ids is not None:
            await workflows.replace_user_assignments(membership.user_id, body.workflow_ids)
        if body.team_ids is not None:
            await teams.replace_user_assignments(membership.user_id, body.team_ids)
        if body.wing_ids is not None:
            await WingRepository(session, context).set_user_wings(
                membership.user_id, body.wing_ids
            )
        await session.refresh(membership)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return await _user_out(membership, workflows, teams)


_PROTECTED_DELETE_ROLES = {Role.tenant_admin, Role.platform_admin}


@router.delete("/{membership_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_user(
    membership_id: uuid.UUID,
    context: AdminContext,
    session: TenantSession,
) -> Response:
    users = MembershipRepository(session, context)
    membership = await users.get(membership_id)
    if membership is None:
        raise HTTPException(status_code=404, detail="User not found")
    if membership.user_id == context.user_id:
        raise HTTPException(status_code=403, detail="You can't remove yourself")
    if membership.role in _PROTECTED_DELETE_ROLES:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Admin users cannot be deleted",
        )
    user_id = membership.user_id
    removed = await people.forget_member(session, context, user_id)
    deleted = await users.delete(membership_id)
    if deleted is None:
        raise HTTPException(status_code=404, detail="User not found")
    await users.audit(
        action="user.forget",
        resource_type="membership",
        resource_id=str(membership_id),
        details={"user_id": user_id, "removed": {k: v for k, v in removed.items() if v}},
    )
    run_after_commit(
        session,
        lambda: people.forget_agent_memories(context, user_id),
        name="users.forget_agent_memories",
    )
    client = IdentityAdminClient(get_settings())
    if client.configured() and not is_pending_user_id(membership.user_id):
        # The account goes with its home workspace; other workspaces keep theirs.
        await client.delete_if_home(membership.user_id, organization_id=context.auth_org_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
