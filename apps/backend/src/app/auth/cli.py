"""Manage Atlas sign-in accounts from the command line.

    python -m app.auth.cli create-user EMAIL --org org_demo_acme [--name NAME] [--platform-admin]
    python -m app.auth.cli set-password EMAIL
    python -m app.auth.cli invite-link EMAIL           one-time link to set a password
    python -m app.auth.cli seed-dev                    the two local demo accounts
    python -m app.auth.cli import-keycloak REALM.json  move users off Keycloak
    python -m app.auth.cli rotate-key                  start signing with a new key

Passwords are read from the terminal (or ATLAS_PASSWORD), never from arguments,
so they do not end up in shell history.
"""

from __future__ import annotations

import argparse
import asyncio
import getpass
import json
import os
import sys
import uuid
from pathlib import Path
from typing import Any

from sqlalchemy import select

from app.auth import accounts, passwords
from app.db import session as db_session
from app.db.models import Membership, Role, Tenant

DEV_ACCOUNTS = (
    # email, password, name, platform admin
    ("admin@atlas.local", "atlas-admin", "Atlas Admin", True),
    ("ops@acme.atlas.local", "atlas-acme", "Acme Ops", False),
)
DEV_ORG = "org_demo_acme"


def _read_password(prompt: str = "Password: ") -> str:
    env = os.environ.get("ATLAS_PASSWORD")
    if env:
        return env
    first = getpass.getpass(prompt)
    second = getpass.getpass("Repeat password: ")
    if first != second:
        raise SystemExit("Passwords do not match")
    return first


async def _membership_user_id(db: Any, email: str) -> uuid.UUID | None:
    """The user_id an existing membership already uses for this email, if any.

    Keeping it means agents, assignments and history stay with the person.
    """
    normalized = email.strip().lower()
    for tenant in (await db.scalars(select(Tenant))).all():
        await db_session.apply_tenant_guc(db, tenant.id)
        row = await db.scalar(
            select(Membership).where(
                Membership.tenant_id == tenant.id, Membership.email == normalized
            )
        )
        parsed = accounts.parse_user_id(row.user_id) if row else None
        if parsed is not None:
            return parsed
    return None


async def _ensure_admin_membership(db: Any, user_id: uuid.UUID, email: str, name: str) -> None:
    tenant = await db.scalar(select(Tenant).where(Tenant.auth_org_id == DEV_ORG))
    if tenant is None:
        print(f"  (no tenant {DEV_ORG}; skipped membership)")
        return
    await db_session.apply_tenant_guc(db, tenant.id)
    existing = await db.scalar(
        select(Membership).where(
            Membership.tenant_id == tenant.id, Membership.user_id == str(user_id)
        )
    )
    if existing is None:
        db.add(
            Membership(
                tenant_id=tenant.id,
                user_id=str(user_id),
                display_name=name,
                email=email,
                role=Role.tenant_admin,
                is_active=True,
            )
        )


async def create_user(
    email: str, org: str | None, name: str, platform_admin: bool, password: str | None
) -> accounts.AuthUser:
    async with db_session.SessionFactory() as db:
        user = await accounts.create_user(
            db,
            email=email,
            display_name=name,
            password=password,
            org_id=org,
            platform_admin=platform_admin,
            user_id=await _membership_user_id(db, email),
        )
        await db.commit()
        return user


async def set_password(email: str, password: str) -> None:
    async with db_session.SessionFactory() as db:
        user = await accounts.find_by_email(db, email)
        if user is None:
            raise SystemExit(f"No account for {email}")
        await accounts.set_password(db, user, password, reason="password_set_by_cli")
        await db.commit()


async def invite_link(email: str) -> str:
    from app.auth.session_api import link_url
    from app.core.settings import get_settings

    async with db_session.SessionFactory() as db:
        user = await accounts.find_by_email(db, email)
        if user is None:
            raise SystemExit(f"No account for {email}")
        purpose = "reset_password" if user.password_hash else "invite"
        token, _ = await accounts.create_action_token(db, user, purpose, created_by="cli")
        await db.commit()
    return link_url(get_settings(), token, purpose)


async def seed_dev() -> None:
    for email, password, name, platform_admin in DEV_ACCOUNTS:
        async with db_session.SessionFactory() as db:
            user = await accounts.find_by_email(db, email)
            if user is None:
                user = await accounts.create_user(
                    db,
                    email=email,
                    display_name=name,
                    password=password,
                    org_id=DEV_ORG,
                    platform_admin=platform_admin,
                    user_id=await _membership_user_id(db, email),
                )
                print(f"created {email}")
            else:
                print(f"exists  {email}")
            if not platform_admin:
                await _ensure_admin_membership(db, user.id, email, name)
            await db.commit()


def _attr(user: dict[str, Any], key: str) -> str | None:
    values = (user.get("attributes") or {}).get(key)
    if isinstance(values, list) and values:
        return str(values[0])
    return str(values) if values else None


def _imported_password(user: dict[str, Any]) -> tuple[str | None, str | None]:
    """(password_hash, plain_password) from a Keycloak user's credentials."""
    for cred in user.get("credentials") or []:
        if cred.get("type") != "password":
            continue
        if cred.get("value"):
            return None, str(cred["value"])  # realm import files carry plain seeds
        try:
            secret = json.loads(cred.get("secretData") or "{}")
            data = json.loads(cred.get("credentialData") or "{}")
            return (
                passwords.legacy_hash(
                    str(data.get("algorithm") or "pbkdf2-sha256"),
                    int(data["hashIterations"]),
                    str(secret["salt"]),
                    str(secret["value"]),
                ),
                None,
            )
        except (KeyError, TypeError, ValueError):
            continue
    return None, None


async def import_keycloak(path: Path) -> None:
    """Import users from a Keycloak realm export. Existing emails are skipped."""
    realm = json.loads(await asyncio.to_thread(path.read_text))
    created = skipped = 0
    for user in realm.get("users") or []:
        email = str(user.get("email") or user.get("username") or "").strip().lower()
        if "@" not in email or email.startswith("service-account-"):
            continue
        org = _attr(user, "org_id")
        if not org:
            groups = [g.strip("/") for g in user.get("groups") or [] if g.strip("/")]
            org = groups[0] if groups else None
        platform_admin = (_attr(user, "platform_admin") or "").lower() == "true" or (
            "platform_admin" in (user.get("realmRoles") or [])
        )
        name = " ".join(
            part for part in (user.get("firstName"), user.get("lastName")) if part
        ) or email.split("@", 1)[0]
        password_hash, plain = _imported_password(user)
        async with db_session.SessionFactory() as db:
            if await accounts.find_by_email(db, email) is not None:
                skipped += 1
                continue
            user_id = accounts.parse_user_id(user.get("id")) or await _membership_user_id(
                db, email
            )
            row = await accounts.create_user(
                db,
                email=email,
                display_name=name,
                password=plain,
                password_hash=password_hash,
                org_id=org,
                platform_admin=platform_admin,
                email_verified=bool(user.get("emailVerified", False)),
                user_id=user_id,
            )
            row.is_active = bool(user.get("enabled", True))
            await db.commit()
            created += 1
            note = "" if (password_hash or plain) else " (no password: send an invite link)"
            print(f"imported {email}{note}")
    print(f"{created} imported, {skipped} already present")


async def rotate_key() -> str:
    from app.auth.tokens import rotate_signing_key

    return await rotate_signing_key()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m app.auth.cli", description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    create = sub.add_parser("create-user", help="create an account")
    create.add_argument("email")
    create.add_argument("--org", help="tenants.auth_org_id of their home workspace")
    create.add_argument("--name", default="")
    create.add_argument("--platform-admin", action="store_true")
    create.add_argument("--no-password", action="store_true", help="print an invite link")
    reset = sub.add_parser("set-password", help="set an account's password")
    reset.add_argument("email")
    link = sub.add_parser("invite-link", help="print a one-time set-password link")
    link.add_argument("email")
    sub.add_parser("seed-dev", help="create the local demo accounts")
    imp = sub.add_parser("import-keycloak", help="import users from a realm export")
    imp.add_argument("path", type=Path)
    sub.add_parser("rotate-key", help="start signing with a new key")
    args = parser.parse_args(argv)

    try:
        if args.command == "create-user":
            if not args.org and not args.platform_admin:
                parser.error("--org is required (or --platform-admin)")
            password = None if args.no_password else _read_password()
            asyncio.run(
                create_user(args.email, args.org, args.name, args.platform_admin, password)
            )
            print(f"created {args.email}")
            if args.no_password:
                print(asyncio.run(invite_link(args.email)))
        elif args.command == "set-password":
            asyncio.run(set_password(args.email, _read_password("New password: ")))
            print("password set; other sessions signed out")
        elif args.command == "invite-link":
            print(asyncio.run(invite_link(args.email)))
        elif args.command == "seed-dev":
            from app.core.settings import get_settings

            if get_settings().environment not in {"development", "test"}:
                print("seed-dev only runs with ENVIRONMENT=development", file=sys.stderr)
                return 1
            asyncio.run(seed_dev())
        elif args.command == "import-keycloak":
            asyncio.run(import_keycloak(args.path))
        elif args.command == "rotate-key":
            print(f"signing with {asyncio.run(rotate_key())}")
    except accounts.AccountError as exc:
        print(exc.message, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
