"""Employee portal: people sign in through their organisation's realm (OIDC authorisation code
with PKCE, handled by this backend as a confidential client) and see their apps, access,
requests, sessions and security settings.

The portal session is a short-lived signed cookie scoped to /api/v1/portal; it never grants
console access.
"""

import base64
import hashlib
import hmac
import json
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.v1.common import iso
from app.core.config import settings
from app.core.db import get_db, set_tenant_context, system_context
from app.core.errors import APIError
from app.core.redis import rate_limit, redis_client
from app.engine import EngineError, get_engine
from app.engine.base import ACTION_CONFIGURE_TOTP, ACTION_REGISTER_PASSKEY, ACTION_UPDATE_PASSWORD
from app.iam import access, governance, lifecycle, realms
from app.models import (
    AccessGrant,
    AccessRequest,
    AccessRole,
    Application,
    DirectoryConnection,
    Entitlement,
    Identity,
    Organisation,
)
from app.security.tokens import _encode, decode_token
from app.services import audit

router = APIRouter(prefix="/portal", tags=["Employee portal"])

COOKIE = "iam_portal"
CSRF_COOKIE = "iam_portal_csrf"
TTL = timedelta(hours=1)
ACTIONS = {
    "totp": ACTION_CONFIGURE_TOTP,
    "passkey": ACTION_REGISTER_PASSKEY,
    "password": ACTION_UPDATE_PASSWORD,
}


def _org(db: Session, slug: str) -> Organisation:
    with system_context(db):
        org = db.scalar(
            select(Organisation).where(Organisation.slug == slug, Organisation.deleted_at.is_(None))
        )
    if org is None or org.status != "active":
        raise APIError(404, "not_found", "Sign-in page not found.")
    set_tenant_context(db, org=org.id, bypass=False)
    return org


class PortalContext:
    def __init__(
        self, org: Organisation, identity: Identity, session_id: str | None, request: Request
    ):
        self.org = org
        self.identity = identity
        self.session_id = session_id
        self.request = request


def portal_ctx(slug: str, request: Request, db: Session = Depends(get_db)) -> PortalContext:
    org = _org(db, slug)
    claims = decode_token(request.cookies.get(COOKIE, ""), "portal")
    if claims is None or claims.get("org") != str(org.id):
        raise APIError(401, "not_authenticated", "Please sign in.")
    if request.method in ("POST", "PUT", "PATCH", "DELETE"):
        sent, expected = (
            request.headers.get("x-csrf-token", ""),
            request.cookies.get(CSRF_COOKIE, ""),
        )
        if not sent or not hmac.compare_digest(sent, expected):
            raise APIError(403, "csrf_failed", "Security check failed. Refresh the page.")
    identity = db.get(Identity, uuid.UUID(claims["sub"]))
    if (
        identity is None
        or identity.organisation_id != org.id
        or identity.status not in ("active", "invited")
    ):
        raise APIError(401, "account_inactive", "Your account is not active.")
    return PortalContext(org, identity, claims.get("sid"), request)


def _pkce() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(48)
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    )
    return verifier, challenge


@router.get("/{slug}")
def portal_info(slug: str, db: Session = Depends(get_db)):
    org = _org(db, slug)
    providers = [
        {"alias": d.engine_ref, "name": d.name, "kind": d.kind}
        for d in db.scalars(
            select(DirectoryConnection).where(
                DirectoryConnection.organisation_id == org.id,
                DirectoryConnection.status == "connected",
                DirectoryConnection.kind.in_(("entra_id", "google_workspace")),
            )
        )
    ]
    return {
        "name": org.name,
        "slug": org.slug,
        "ready": org.engine_state == "ready",
        "providers": providers,
    }


@router.get("/{slug}/login")
def login(
    slug: str,
    request: Request,
    action: Literal["totp", "passkey", "password"] | None = None,
    db: Session = Depends(get_db),
):
    org = _org(db, slug)
    if org.engine_state != "ready":
        raise APIError(
            503,
            "engine_not_ready",
            "Sign-in for this organisation is being set up. Try again shortly.",
        )
    ip = request.client.host if request.client else "unknown"
    rate_limit(f"portal-login:{ip}", limit=30, window_seconds=300)
    state, nonce = secrets.token_urlsafe(24), secrets.token_urlsafe(16)
    verifier, challenge = _pkce()
    redis_client.setex(
        f"portal-state:{state}",
        600,
        json.dumps({"slug": slug, "verifier": verifier, "nonce": nonce}),
    )
    url = get_engine().authorize_url(
        org.realm_name,
        realms.PORTAL_CLIENT_ID,
        realms.portal_redirect(org),
        state,
        nonce,
        challenge,
        ACTIONS.get(action) if action else None,
    )
    return RedirectResponse(url, status_code=302)


@router.get("/{slug}/callback")
def callback(
    slug: str,
    request: Request,
    code: str | None = None,
    state: str | None = None,
    error: str | None = None,
    db: Session = Depends(get_db),
):
    org = _org(db, slug)
    home = realms.portal_url(org)
    if error:
        # The person cancelled an action (e.g. passkey set-up) or the engine refused.
        return RedirectResponse(f"{home}?error={quote(error[:60])}", status_code=302)
    raw = redis_client.getdel(f"portal-state:{state}") if state else None
    if not raw or not code:
        return RedirectResponse(f"{home}?error=expired", status_code=302)
    saved = json.loads(raw)
    if saved["slug"] != slug:
        return RedirectResponse(f"{home}?error=expired", status_code=302)
    try:
        claims = get_engine().exchange_code(
            org.realm_name,
            realms.PORTAL_CLIENT_ID,
            realms.portal_secret(org),
            code,
            realms.portal_redirect(org),
            saved["verifier"],
            saved["nonce"],
        )
    except EngineError:
        return RedirectResponse(f"{home}?error=signin_failed", status_code=302)
    identity = db.scalar(
        select(Identity).where(
            Identity.organisation_id == org.id, Identity.engine_user_id == claims.subject
        )
    )
    if identity is None or identity.status not in ("active", "invited"):
        return RedirectResponse(f"{home}?error=no_access", status_code=302)
    if identity.status == "invited":
        identity.status = "active"
    identity.last_login_at = datetime.now(UTC)
    audit.record(
        db,
        "portal.signed_in",
        organisation_id=org.id,
        resource_type="identity",
        resource_id=identity.id,
        actor_label=identity.email,
        request=request,
    )
    db.commit()
    token = _encode(
        {"sub": str(identity.id), "org": str(org.id), "sid": claims.session_id, "typ": "portal"},
        TTL,
    )
    resp = RedirectResponse(home, status_code=302)
    resp.set_cookie(
        COOKIE,
        token,
        max_age=int(TTL.total_seconds()),
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
        path="/api/v1/portal",
    )
    resp.set_cookie(
        CSRF_COOKIE,
        secrets.token_urlsafe(24),
        max_age=int(TTL.total_seconds()),
        httponly=False,
        secure=settings.cookie_secure,
        samesite="lax",
        path="/",
    )
    return resp


@router.post("/{slug}/logout")
def logout(slug: str, response: Response, ctx: PortalContext = Depends(portal_ctx)):
    response.delete_cookie(COOKIE, path="/api/v1/portal")
    response.delete_cookie(CSRF_COOKIE, path="/")
    return {
        "end_session_url": get_engine().end_session_url(
            ctx.org.realm_name, realms.PORTAL_CLIENT_ID, realms.portal_url(ctx.org)
        )
    }


@router.get("/{slug}/me")
def me(ctx: PortalContext = Depends(portal_ctx), db: Session = Depends(get_db)):
    i = ctx.identity
    try:
        creds = lifecycle.refresh_credentials(db, i)
        db.commit()
    except EngineError:
        creds = {"methods": i.mfa_methods, "credentials": []}
    manager = db.get(Identity, i.manager_id) if i.manager_id else None
    return {
        "id": str(i.id),
        "name": i.display_name,
        "email": i.email,
        "job_title": i.job_title,
        "manager": manager.display_name if manager else None,
        "organisation": ctx.org.name,
        "mfa_enrolled": i.mfa_enrolled,
        "passkey_enrolled": i.passkey_enrolled,
        "mfa_required": lifecycle.mfa_required_for(db, i),
        "credentials": [
            {"type": c["type"], "label": c["label"], "created_at": c["created_at"]}
            for c in creds.get("credentials", [])
            if not c["type"].endswith("-history")
        ],
    }


@router.get("/{slug}/apps")
def my_apps(ctx: PortalContext = Depends(portal_ctx), db: Session = Depends(get_db)):
    rows = db.execute(
        select(Application)
        .join(AccessGrant, AccessGrant.application_id == Application.id)
        .where(
            AccessGrant.identity_id == ctx.identity.id,
            AccessGrant.status == "active",
            Application.status == "active",
            Application.protocol != "system",
        )
        .distinct()
        .order_by(Application.name)
    ).scalars()
    return [
        {
            "id": str(a.id),
            "name": a.name,
            "description": a.description,
            "launch_url": a.launch_url,
            "protocol": a.protocol,
        }
        for a in rows
    ]


@router.get("/{slug}/access")
def my_access(ctx: PortalContext = Depends(portal_ctx), db: Session = Depends(get_db)):
    return {
        "roles": lifecycle.describe_roles(db, ctx.identity),
        "grants": [
            g for g in lifecycle.describe_access(db, ctx.identity) if g["protocol"] != "system"
        ],
    }


@router.get("/{slug}/catalogue")
def catalogue(ctx: PortalContext = Depends(portal_ctx), db: Session = Depends(get_db)):
    held = {s.role.id for s in access.held_roles(db, ctx.identity)}
    roles = db.scalars(
        select(AccessRole)
        .where(
            AccessRole.organisation_id == ctx.org.id,
            AccessRole.requestable.is_(True),
            AccessRole.privileged.is_(False),
        )
        .order_by(AccessRole.name)
    )
    return [
        {
            "id": str(r.id),
            "name": r.name,
            "description": r.description,
            "held": r.id in held,
            "requires_approval": r.requires_approval,
            "max_duration_days": r.max_duration_days,
        }
        for r in roles
    ]


class PortalRequest(BaseModel):
    role_id: uuid.UUID
    justification: str = Field(min_length=10, max_length=1000)
    duration_days: int | None = Field(default=None, ge=1, le=365)


def _req_out(db: Session, r: AccessRequest) -> dict:
    role = db.get(AccessRole, r.access_role_id) if r.access_role_id else None
    ent = db.get(Entitlement, r.entitlement_id) if r.entitlement_id else None
    return {
        "id": str(r.id),
        "status": r.status,
        "name": role.name if role else (ent.name if ent else "Access"),
        "justification": r.justification,
        "created_at": iso(r.created_at),
        "decided_at": iso(r.decided_at),
        "current_step": r.current_step,
        "steps": [
            {
                "step": s.step,
                "approver_type": s.approver_type,
                "decision": s.decision,
                "comment": s.comment,
            }
            for s in governance.steps_for(db, "access", r.id)
        ],
    }


@router.get("/{slug}/requests")
def my_requests(ctx: PortalContext = Depends(portal_ctx), db: Session = Depends(get_db)):
    rows = db.scalars(
        select(AccessRequest)
        .where(AccessRequest.identity_id == ctx.identity.id)
        .order_by(AccessRequest.created_at.desc())
        .limit(100)
    )
    return [_req_out(db, r) for r in rows]


@router.post("/{slug}/requests", status_code=201)
def request_access(
    body: PortalRequest, ctx: PortalContext = Depends(portal_ctx), db: Session = Depends(get_db)
):
    rate_limit(f"portal-request:{ctx.identity.id}", limit=20, window_seconds=3600)
    role = db.get(AccessRole, body.role_id)
    if role is None or role.organisation_id != ctx.org.id or role.privileged:
        raise APIError(404, "not_found", "That role isn't available to request.")
    req = governance.create_request(
        db,
        ctx.identity,
        kind="role",
        target_id=role.id,
        justification=body.justification,
        duration_days=body.duration_days,
        requested_by_identity=ctx.identity,
    )
    audit.record(
        db,
        "access_request.created",
        organisation_id=ctx.org.id,
        resource_type="access_request",
        resource_id=req.id,
        actor_label=ctx.identity.email,
        details={"role": role.key, "via": "portal"},
        request=ctx.request,
    )
    db.commit()
    return _req_out(db, req)


@router.post("/{slug}/requests/{request_id}/cancel")
def cancel_request(
    request_id: uuid.UUID, ctx: PortalContext = Depends(portal_ctx), db: Session = Depends(get_db)
):
    req = db.get(AccessRequest, request_id)
    if req is None or req.organisation_id != ctx.org.id:
        raise APIError(404, "not_found", "Request not found.")
    governance.cancel_request(db, req, None, ctx.identity.id)
    db.commit()
    return _req_out(db, req)


@router.get("/{slug}/sessions")
def my_sessions(ctx: PortalContext = Depends(portal_ctx)):
    if not ctx.identity.engine_user_id:
        return []
    try:
        items = get_engine().list_sessions(ctx.org.realm_name, ctx.identity.engine_user_id)
    except EngineError as exc:
        raise APIError(503, "engine_unavailable", "Sessions are unavailable right now.") from exc
    return [
        {
            "id": s.id,
            "ip_address": s.ip_address,
            "started_at": iso(s.started_at),
            "last_access_at": iso(s.last_access_at),
            "applications": s.clients,
            "current": s.id == ctx.session_id,
        }
        for s in items
    ]


@router.delete("/{slug}/sessions/{session_id}", status_code=204)
def end_session(
    session_id: str, ctx: PortalContext = Depends(portal_ctx), db: Session = Depends(get_db)
):
    ids = {s["id"] for s in my_sessions(ctx)}
    if session_id not in ids:
        raise APIError(404, "not_found", "Session not found.")
    get_engine().delete_session(ctx.org.realm_name, session_id)
    lifecycle.log(
        db,
        ctx.identity,
        "sessions_revoked",
        "Ended a session from the portal",
        actor_label=ctx.identity.email,
    )
    db.commit()
