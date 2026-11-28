"""Privileged access: time-limited elevation requests and break-glass accounts."""

import uuid
from typing import Any

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import OrgContext, org_scope
from app.api.v1.common import Paging, identity_brief, iso, owned, user_brief
from app.billing.service import ensure_feature
from app.core.db import get_db
from app.core.errors import APIError
from app.iam import lifecycle, pam, provisioning
from app.models import (
    AccessRole,
    BreakGlassAccount,
    Identity,
    PrivilegedActivity,
    PrivilegedRequest,
)
from app.security.rbac import Perm
from app.services import audit

router = APIRouter(prefix="/privileged-access", tags=["Privileged access"])


def _audit(db, ctx: OrgContext, action: str, rid, **details) -> None:
    audit.record(
        db,
        action,
        actor=ctx.user,
        organisation_id=ctx.org_id,
        resource_type="privileged_access",
        resource_id=rid,
        details=details,
        request=ctx.request,
    )


class ElevationBody(BaseModel):
    identity_id: uuid.UUID | None = None  # default: the requester's own linked identity
    role_id: uuid.UUID
    reason: str = Field(min_length=10, max_length=1000)
    ticket_ref: str | None = Field(default=None, max_length=80)
    duration_minutes: int = Field(ge=15, le=1440)


class Comment(BaseModel):
    comment: str | None = Field(default=None, max_length=500)


class Required(BaseModel):
    comment: str = Field(min_length=3, max_length=500)


class BreakGlassBody(BaseModel):
    identity_id: uuid.UUID
    role_id: uuid.UUID
    label: str = Field(min_length=3, max_length=120)
    max_minutes: int = Field(default=240, ge=15, le=720)


class Activate(BaseModel):
    reason: str = Field(min_length=10, max_length=1000)
    minutes: int | None = Field(default=None, ge=15, le=720)


class PostReview(BaseModel):
    outcome: str = Field(pattern="^(justified|unjustified)$")
    notes: str = Field(min_length=10, max_length=1000)


def request_out(
    db: Session, r: PrivilegedRequest, user_id: uuid.UUID | None = None
) -> dict[str, Any]:
    role = db.get(AccessRole, r.access_role_id)
    identity = db.get(Identity, r.identity_id)
    return {
        "id": str(r.id),
        "kind": r.kind,
        "status": r.status,
        "identity": identity_brief(identity),
        "role": {"id": str(role.id), "name": role.name} if role else None,
        "requested_by": user_brief(db, r.requested_by_user_id),
        "reason": r.reason,
        "ticket_ref": r.ticket_ref,
        "duration_minutes": r.duration_minutes,
        "approvals_required": r.approvals_required,
        "approvals": r.approvals,
        "activated_at": iso(r.activated_at),
        "ends_at": iso(r.ends_at),
        "ended_at": iso(r.ended_at),
        "ended_by": user_brief(db, r.ended_by),
        "end_reason": r.end_reason,
        "post_review_status": r.post_review_status,
        "post_reviewed_by": user_brief(db, r.post_reviewed_by),
        "post_review_notes": r.post_review_notes,
        "created_at": iso(r.created_at),
        "expires_at": iso(r.expires_at),
        "can_approve": bool(
            user_id
            and r.status == "pending"
            and user_id not in (r.requested_by_user_id, identity.user_id)
            and not any(a["user_id"] == str(user_id) for a in r.approvals)
        ),
    }


@router.get("/roles")
def privileged_roles(
    ctx: OrgContext = Depends(org_scope(Perm.PRIVILEGED_ACCESS_REQUEST)),
    db: Session = Depends(get_db),
):
    return [
        {
            "id": str(r.id),
            "name": r.name,
            "description": r.description,
            "critical": pam._is_critical(db, r),
        }
        for r in db.scalars(
            select(AccessRole)
            .where(AccessRole.organisation_id == ctx.org_id, AccessRole.privileged.is_(True))
            .order_by(AccessRole.name)
        )
    ]


@router.get("/requests")
def list_requests(
    status: str | None = None,
    kind: str | None = None,
    paging: Paging = Depends(),
    ctx: OrgContext = Depends(org_scope(Perm.PRIVILEGED_ACCESS_REQUEST)),
    db: Session = Depends(get_db),
):
    stmt = select(PrivilegedRequest).where(PrivilegedRequest.organisation_id == ctx.org_id)
    if status:
        stmt = stmt.where(PrivilegedRequest.status.in_(status.split(",")))
    if kind:
        stmt = stmt.where(PrivilegedRequest.kind == kind)
    if not (ctx.has(Perm.PRIVILEGED_ACCESS_APPROVE) or ctx.has(Perm.PRIVILEGED_ACCESS_MANAGE)):
        stmt = stmt.where(PrivilegedRequest.requested_by_user_id == ctx.user.id)
    rows, total = paging.apply(db, stmt.order_by(PrivilegedRequest.created_at.desc()))
    return paging.out([request_out(db, r[0], ctx.user.id) for r in rows], total)


@router.post("/requests", status_code=201)
def create_request(
    body: ElevationBody,
    ctx: OrgContext = Depends(org_scope(Perm.PRIVILEGED_ACCESS_REQUEST)),
    db: Session = Depends(get_db),
):
    ensure_feature(db, ctx.org_id, "privileged_access")
    if body.identity_id:
        identity = owned(db, Identity, body.identity_id, ctx.org_id, "Identity")
        if identity.user_id != ctx.user.id and not ctx.has(Perm.PRIVILEGED_ACCESS_MANAGE):
            raise APIError(403, "forbidden", "You can only request elevation for yourself.")
    else:
        identity = db.scalar(
            select(Identity).where(
                Identity.organisation_id == ctx.org_id, Identity.user_id == ctx.user.id
            )
        )
        if identity is None:
            raise APIError(
                409,
                "no_identity",
                "Your console account isn't linked to an identity in the directory.",
            )
    role = owned(db, AccessRole, body.role_id, ctx.org_id, "Role")
    req = pam.request_elevation(
        db, identity, role, body.reason, body.duration_minutes, body.ticket_ref, ctx.user
    )
    _audit(
        db,
        ctx,
        "privileged_access.requested",
        req.id,
        identity=identity.email,
        role=role.key,
        minutes=body.duration_minutes,
    )
    db.commit()
    return request_out(db, req, ctx.user.id)


@router.get("/requests/{request_id}")
def get_request(
    request_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.PRIVILEGED_ACCESS_REQUEST)),
    db: Session = Depends(get_db),
):
    r = owned(db, PrivilegedRequest, request_id, ctx.org_id, "Request")
    acts = db.scalars(
        select(PrivilegedActivity)
        .where(PrivilegedActivity.request_id == r.id)
        .order_by(PrivilegedActivity.created_at)
    )
    return request_out(db, r, ctx.user.id) | {
        "activity": [
            {"event": a.event, "details": a.details, "at": iso(a.created_at)} for a in acts
        ]
    }


@router.post("/requests/{request_id}/approve")
def approve(
    request_id: uuid.UUID,
    body: Comment,
    ctx: OrgContext = Depends(org_scope(Perm.PRIVILEGED_ACCESS_APPROVE)),
    db: Session = Depends(get_db),
):
    r = owned(db, PrivilegedRequest, request_id, ctx.org_id, "Request")
    pam.approve(db, r, ctx.user, ctx.permissions, body.comment)
    _audit(db, ctx, "privileged_access.approved", r.id, status=r.status)
    db.commit()
    return request_out(db, r, ctx.user.id)


@router.post("/requests/{request_id}/reject")
def reject(
    request_id: uuid.UUID,
    body: Required,
    ctx: OrgContext = Depends(org_scope(Perm.PRIVILEGED_ACCESS_APPROVE)),
    db: Session = Depends(get_db),
):
    r = owned(db, PrivilegedRequest, request_id, ctx.org_id, "Request")
    pam.reject(db, r, ctx.user, body.comment)
    _audit(db, ctx, "privileged_access.rejected", r.id, comment=body.comment)
    db.commit()
    return request_out(db, r, ctx.user.id)


@router.post("/requests/{request_id}/revoke")
def revoke(
    request_id: uuid.UUID,
    body: Required,
    ctx: OrgContext = Depends(org_scope(Perm.PRIVILEGED_ACCESS_REQUEST)),
    db: Session = Depends(get_db),
):
    r = owned(db, PrivilegedRequest, request_id, ctx.org_id, "Request")
    if r.requested_by_user_id != ctx.user.id and not ctx.has(Perm.PRIVILEGED_ACCESS_MANAGE):
        raise APIError(
            403, "forbidden", "Only the requester or a privileged-access manager can end this."
        )
    if r.status == "pending":
        r.status = "cancelled"
        r.end_reason = body.comment
    else:
        pam.end(db, r, ctx.user, body.comment)
    _audit(db, ctx, "privileged_access.revoked", r.id, comment=body.comment)
    db.commit()
    return request_out(db, r, ctx.user.id)


@router.post("/requests/{request_id}/post-review")
def post_review(
    request_id: uuid.UUID,
    body: PostReview,
    ctx: OrgContext = Depends(org_scope(Perm.PRIVILEGED_ACCESS_MANAGE)),
    db: Session = Depends(get_db),
):
    r = owned(db, PrivilegedRequest, request_id, ctx.org_id, "Request")
    pam.post_review(db, r, ctx.user, body.notes, body.outcome)
    _audit(db, ctx, "break_glass.reviewed", r.id, outcome=body.outcome)
    db.commit()
    return request_out(db, r, ctx.user.id)


@router.get("/sessions")
def active_sessions(
    ctx: OrgContext = Depends(org_scope(Perm.PRIVILEGED_ACCESS_REQUEST)),
    db: Session = Depends(get_db),
):
    rows = db.scalars(
        select(PrivilegedRequest)
        .where(
            PrivilegedRequest.organisation_id == ctx.org_id, PrivilegedRequest.status == "active"
        )
        .order_by(PrivilegedRequest.ends_at)
    )
    return [request_out(db, r, ctx.user.id) for r in rows]


@router.get("/audit")
def privileged_audit(
    paging: Paging = Depends(),
    ctx: OrgContext = Depends(org_scope(Perm.AUDIT_LOGS_READ)),
    db: Session = Depends(get_db),
):
    stmt = (
        select(PrivilegedActivity)
        .where(PrivilegedActivity.organisation_id == ctx.org_id)
        .order_by(PrivilegedActivity.created_at.desc())
    )
    rows, total = paging.apply(db, stmt)
    return paging.out(
        [
            {
                "request_id": str(a.request_id),
                "event": a.event,
                "details": a.details,
                "at": iso(a.created_at),
            }
            for (a,) in rows
        ],
        total,
    )


# --- Break glass ---------------------------------------------------------------------------------


def bg_out(db: Session, a: BreakGlassAccount) -> dict[str, Any]:
    role = db.get(AccessRole, a.access_role_id)
    active = db.scalar(
        select(PrivilegedRequest).where(
            PrivilegedRequest.identity_id == a.identity_id,
            PrivilegedRequest.kind == "break_glass",
            PrivilegedRequest.status == "active",
        )
    )
    return {
        "id": str(a.id),
        "label": a.label,
        "identity": identity_brief(db.get(Identity, a.identity_id)),
        "role": {"id": str(role.id), "name": role.name} if role else None,
        "max_minutes": a.max_minutes,
        "last_used_at": iso(a.last_used_at),
        "active_request_id": str(active.id) if active else None,
        "active_until": iso(active.ends_at) if active else None,
    }


@router.get("/break-glass")
def list_break_glass(
    ctx: OrgContext = Depends(org_scope(Perm.PRIVILEGED_ACCESS_MANAGE)),
    db: Session = Depends(get_db),
):
    return [
        bg_out(db, a)
        for a in db.scalars(
            select(BreakGlassAccount).where(BreakGlassAccount.organisation_id == ctx.org_id)
        )
    ]


@router.post("/break-glass", status_code=201)
def create_break_glass(
    body: BreakGlassBody,
    ctx: OrgContext = Depends(org_scope(Perm.PRIVILEGED_ACCESS_MANAGE)),
    db: Session = Depends(get_db),
):
    identity = owned(db, Identity, body.identity_id, ctx.org_id, "Identity")
    role = owned(db, AccessRole, body.role_id, ctx.org_id, "Role")
    if not role.privileged:
        raise APIError(422, "not_privileged", "Choose a privileged role.")
    if identity.identity_type != "service" and identity.user_id:
        raise APIError(
            422, "personal_identity", "Use a dedicated emergency identity, not a person's account."
        )
    if db.scalar(select(BreakGlassAccount.id).where(BreakGlassAccount.identity_id == identity.id)):
        raise APIError(409, "exists", "That identity is already an emergency account.")
    a = BreakGlassAccount(
        organisation_id=ctx.org_id,
        identity_id=identity.id,
        access_role_id=role.id,
        label=body.label,
        max_minutes=body.max_minutes,
        created_by=ctx.user.id,
    )
    db.add(a)
    # Sealed: disabled until an emergency is declared.
    if identity.status != "suspended":
        identity.status = "suspended"
        identity.suspended_reason = "Break-glass account sealed"
        provisioning.enqueue(db, ctx.org_id, "engine", "user.disable", identity=identity)
        lifecycle.log(
            db,
            identity,
            "suspended",
            "Sealed as an emergency (break-glass) account",
            actor=ctx.user,
        )
    _audit(db, ctx, "break_glass.created", a.id, label=a.label, identity=identity.email)
    db.commit()
    return bg_out(db, a)


@router.post("/break-glass/{account_id}/activate")
def activate_break_glass(
    account_id: uuid.UUID,
    body: Activate,
    ctx: OrgContext = Depends(org_scope(Perm.BREAK_GLASS_USE)),
    db: Session = Depends(get_db),
):
    a = owned(db, BreakGlassAccount, account_id, ctx.org_id, "Account")
    req = pam.activate_break_glass(db, a, ctx.user, body.reason, body.minutes)
    _audit(db, ctx, "break_glass.activated", req.id, label=a.label, reason=body.reason)
    db.commit()
    return request_out(db, req, ctx.user.id)


@router.post("/break-glass/{account_id}/seal")
def seal_break_glass(
    account_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.BREAK_GLASS_USE)),
    db: Session = Depends(get_db),
):
    a = owned(db, BreakGlassAccount, account_id, ctx.org_id, "Account")
    req = db.scalar(
        select(PrivilegedRequest).where(
            PrivilegedRequest.identity_id == a.identity_id, PrivilegedRequest.status == "active"
        )
    )
    if req is None:
        raise APIError(409, "not_active", "The account is not in use.")
    pam.end(db, req, ctx.user, "Emergency over; account sealed")
    _audit(db, ctx, "break_glass.sealed", req.id, label=a.label)
    db.commit()
    return bg_out(db, a)
