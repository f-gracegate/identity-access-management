"""Set up and maintain each organisation's realm in the identity engine."""

import re
import secrets

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.engine import EngineError, get_engine
from app.engine.base import ClientSpec
from app.iam import access, policy
from app.models import Application, Organisation
from app.security.tokens import decrypt_secret, encrypt_secret

PORTAL_CLIENT_ID = "iam-portal"


def slugify(name: str) -> str:
    base = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:32] or "org"
    return base


def unique_slug(db: Session, name: str) -> str:
    base = slugify(name)
    slug = base
    while db.scalar(select(Organisation.id).where(Organisation.slug == slug)):
        slug = f"{base}-{secrets.token_hex(2)}"
    return slug


def portal_redirect(org: Organisation) -> str:
    return f"{settings.api_public_url.rstrip('/')}/api/v1/portal/{org.slug}/callback"


def portal_url(org: Organisation) -> str:
    return f"{settings.web_base_url.rstrip('/')}/portal/{org.slug}"


def setup(db: Session, org: Organisation) -> bool:
    """Create or update the realm and the employee-portal client. Safe to repeat."""
    if not org.slug:
        org.slug = unique_slug(db, org.name)
    if not org.realm_name:
        org.realm_name = f"org-{org.id.hex[:16]}"
    engine = get_engine()
    values = policy.effective(db, org.id)
    try:
        engine.ensure_realm(org.realm_name, policy.realm_policy(org, values))
        portal = db.scalar(
            select(Application).where(
                Application.organisation_id == org.id, Application.client_id == PORTAL_CLIENT_ID
            )
        )
        spec = ClientSpec(
            client_id=PORTAL_CLIENT_ID,
            name="Employee portal",
            protocol="oidc",
            redirect_uris=[portal_redirect(org)],
            post_logout_redirect_uris=[portal_url(org)],
            web_origins=[settings.web_base_url.rstrip("/")],
            base_url=portal_url(org),
        )
        if (
            portal is None
            or not portal.engine_client_id
            or not engine.client_exists(org.realm_name, portal.engine_client_id)
        ):
            info = engine.create_client(org.realm_name, spec)
            if portal is None:
                portal = Application(
                    organisation_id=org.id,
                    name="Employee portal",
                    description="Where people see their apps, sessions and access.",
                    protocol="system",
                    client_id=PORTAL_CLIENT_ID,
                    assignment="open",
                    risk_level="low",
                    launch_url=portal_url(org),
                )
                db.add(portal)
                db.flush()
            portal.engine_client_id = info.engine_id
            org.portal_client_secret_encrypted = encrypt_secret(info.secret or "")
        else:
            engine.update_client(org.realm_name, portal.engine_client_id, spec)
        portal.engine_state = "synced"
        portal.redirect_uris = spec.redirect_uris
        access.ensure_default_entitlement(db, portal)
    except EngineError as exc:
        org.engine_state = "error"
        org.engine_error = str(exc)[:500]
        return False
    org.engine_state = "ready"
    org.engine_error = None
    return True


def portal_secret(org: Organisation) -> str:
    return decrypt_secret(org.portal_client_secret_encrypted or "") or ""


def push_policy(db: Session, org: Organisation) -> None:
    if org.engine_state != "ready":
        return
    values = policy.effective(db, org.id)
    get_engine().update_realm(org.realm_name, policy.realm_policy(org, values))


def retry_pending(db: Session) -> int:
    from app.core.db import system_context

    n = 0
    with system_context(db):
        for org in db.scalars(
            select(Organisation).where(
                Organisation.engine_state.in_(("pending", "error")),
                Organisation.deleted_at.is_(None),
            )
        ):
            if setup(db, org):
                n += 1
    return n


def teardown(org: Organisation) -> None:
    if org.realm_name:
        try:
            get_engine().delete_realm(org.realm_name)
        except EngineError:
            pass
