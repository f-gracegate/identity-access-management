"""Privileged access: just-in-time elevation and break-glass emergency accounts.

Privileged roles are not held permanently by default. People request elevation for a reason
and a limited time; approvers (two different people for critical roles) approve it; the
elevation ends automatically and everything that happened during it is logged.
"""

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import APIError
from app.iam import access, findings, lifecycle, policy, provisioning
from app.iam.governance import _notify, users_with
from app.models import (
    AccessRole,
    AccessRoleEntitlement,
    Application,
    BreakGlassAccount,
    Entitlement,
    Identity,
    PrivilegedActivity,
    PrivilegedRequest,
    RoleAssignment,
    User,
)
from app.security.rbac import Perm
from app.services import webhooks


def activity(db: Session, req: PrivilegedRequest, event: str, **details) -> None:
    db.add(
        PrivilegedActivity(
            organisation_id=req.organisation_id, request_id=req.id, event=event, details=details
        )
    )


def _is_critical(db: Session, role: AccessRole) -> bool:
    return bool(
        db.scalar(
            select(Application.id)
            .join(Entitlement, Entitlement.application_id == Application.id)
            .join(AccessRoleEntitlement, AccessRoleEntitlement.entitlement_id == Entitlement.id)
            .where(
                AccessRoleEntitlement.access_role_id == role.id,
                Application.risk_level == "critical",
            )
            .limit(1)
        )
    )


def request_elevation(
    db: Session,
    identity: Identity,
    role: AccessRole,
    reason: str,
    minutes: int,
    ticket: str | None,
    requester: User,
) -> PrivilegedRequest:
    if not role.privileged:
        raise APIError(422, "not_privileged", "Time-limited elevation is for privileged roles.")
    if identity.status != "active" and identity.status != "invited":
        raise APIError(409, "identity_inactive", "The identity is not active.")
    values = policy.effective(db, identity.organisation_id)
    if minutes < 15 or minutes > values["max_privileged_minutes"]:
        raise APIError(
            422,
            "invalid_duration",
            f"Choose between 15 and {values['max_privileged_minutes']} minutes.",
        )
    if db.scalar(
        select(PrivilegedRequest.id).where(
            PrivilegedRequest.identity_id == identity.id,
            PrivilegedRequest.access_role_id == role.id,
            PrivilegedRequest.status.in_(("pending", "active")),
        )
    ):
        raise APIError(
            409,
            "duplicate_request",
            "There is already a pending or active elevation for this role.",
        )
    conflicts = access.sod_conflicts(db, identity, {role.id})
    if any(c["enforcement"] == "block" for c in conflicts):
        raise APIError(409, "sod_conflict", "Blocked by a separation-of-duties rule.")
    required = 2 if values["dual_approval_critical"] and _is_critical(db, role) else 1
    req = PrivilegedRequest(
        id=uuid.uuid4(),
        organisation_id=identity.organisation_id,
        identity_id=identity.id,
        access_role_id=role.id,
        requested_by_user_id=requester.id,
        reason=reason.strip()[:1000],
        ticket_ref=ticket,
        duration_minutes=minutes,
        approvals_required=required,
        expires_at=datetime.now(UTC) + timedelta(hours=24),
    )
    db.add(req)
    db.flush()
    activity(db, req, "requested", by=requester.email, minutes=minutes)
    approvers = [
        u
        for u in users_with(db, identity.organisation_id, Perm.PRIVILEGED_ACCESS_APPROVE)
        if u not in (requester.id, identity.user_id)
    ]
    _notify(
        db,
        identity.organisation_id,
        approvers,
        f"Privileged access request: {identity.display_name} → {role.name}",
        f"{minutes} minutes. {req.reason}",
        f"/privileged/{req.id}",
        severity="medium",
        kind="privileged",
    )
    return req


def approve(
    db: Session, req: PrivilegedRequest, user: User, perms: frozenset, comment: str | None
) -> PrivilegedRequest:
    if req.status != "pending":
        raise APIError(409, "not_pending", "This request is not waiting for approval.")
    if req.expires_at <= datetime.now(UTC):
        req.status = "cancelled"
        req.end_reason = "Approval window expired"
        raise APIError(409, "expired", "The approval window has expired.")
    identity = db.get(Identity, req.identity_id)
    if user.id in (req.requested_by_user_id, identity.user_id):
        raise APIError(403, "self_approval", "You can't approve your own elevation.")
    if Perm.PRIVILEGED_ACCESS_APPROVE not in perms:
        raise APIError(403, "forbidden", "You can't approve privileged access.")
    if any(a["user_id"] == str(user.id) for a in req.approvals):
        raise APIError(
            409,
            "already_approved",
            "You already approved this request; a different person must too.",
        )
    req.approvals = [
        *req.approvals,
        {
            "user_id": str(user.id),
            "email": user.email,
            "at": datetime.now(UTC).isoformat(),
            "comment": comment,
        },
    ]
    activity(db, req, "approved", by=user.email)
    if len(req.approvals) >= req.approvals_required:
        activate(db, req, user)
    return req


def reject(db: Session, req: PrivilegedRequest, user: User, comment: str) -> None:
    if req.status != "pending":
        raise APIError(409, "not_pending", "This request is not waiting for approval.")
    identity = db.get(Identity, req.identity_id)
    if user.id in (req.requested_by_user_id, identity.user_id):
        raise APIError(403, "self_approval", "You can't decide your own elevation.")
    req.status = "rejected"
    req.ended_at = datetime.now(UTC)
    req.ended_by = user.id
    req.end_reason = comment[:300]
    activity(db, req, "rejected", by=user.email, comment=comment)


def activate(db: Session, req: PrivilegedRequest, user: User | None) -> None:
    now = datetime.now(UTC)
    identity = db.get(Identity, req.identity_id)
    role = db.get(AccessRole, req.access_role_id)
    req.status = "active"
    req.activated_at = now
    req.ends_at = now + timedelta(minutes=req.duration_minutes)
    ra = db.scalar(
        select(RoleAssignment).where(
            RoleAssignment.identity_id == identity.id, RoleAssignment.access_role_id == role.id
        )
    )
    if ra is None:
        db.add(
            RoleAssignment(
                organisation_id=identity.organisation_id,
                identity_id=identity.id,
                access_role_id=role.id,
                source="privileged",
                source_ref=str(req.id),
                expires_at=req.ends_at,
                granted_by=user.id if user else None,
            )
        )
    elif ra.source == "privileged":
        ra.expires_at = req.ends_at
    db.flush()
    access.reconcile(
        db, identity, actor_id=user.id if user else None, reason="Privileged elevation"
    )
    activity(db, req, "activated", until=req.ends_at.isoformat())
    lifecycle.log(
        db,
        identity,
        "access_changed",
        f"Elevated to {role.name} until {req.ends_at:%H:%M} UTC ({req.kind})",
        actor=user,
    )
    webhooks.emit(
        db,
        req.organisation_id,
        "privileged_access.activated",
        {
            "request_id": str(req.id),
            "identity_id": str(identity.id),
            "role": role.key,
            "ends_at": req.ends_at.isoformat(),
        },
    )


def end(db: Session, req: PrivilegedRequest, user: User | None, reason: str) -> None:
    if req.status != "active":
        raise APIError(409, "not_active", "This elevation is not active.")
    now = datetime.now(UTC)
    identity = db.get(Identity, req.identity_id)
    db.execute(
        RoleAssignment.__table__.delete().where(
            RoleAssignment.identity_id == identity.id,
            RoleAssignment.access_role_id == req.access_role_id,
            RoleAssignment.source == "privileged",
        )
    )
    req.status = "revoked" if user else "expired"
    req.ended_at = now
    req.ended_by = user.id if user else None
    req.end_reason = reason[:300]
    db.flush()
    access.reconcile(
        db, identity, actor_id=user.id if user else None, reason=f"Elevation ended: {reason}"
    )
    provisioning.enqueue(
        db,
        identity.organisation_id,
        "engine",
        "user.logout",
        identity=identity,
        key=f"pam-logout:{req.id}",
    )
    activity(db, req, "ended", reason=reason, by=user.email if user else "system")
    if req.kind == "break_glass":
        provisioning.enqueue(
            db,
            identity.organisation_id,
            "engine",
            "user.disable",
            identity=identity,
            key=f"bg-disable:{req.id}",
        )
        identity.status = "suspended"
        identity.suspended_reason = "Break-glass account sealed"


def expire_due(db: Session) -> int:
    now = datetime.now(UTC)
    n = 0
    for req in db.scalars(
        select(PrivilegedRequest).where(
            PrivilegedRequest.status == "active", PrivilegedRequest.ends_at <= now
        )
    ):
        end(db, req, None, "Time limit reached")
        n += 1
    for req in db.scalars(
        select(PrivilegedRequest).where(
            PrivilegedRequest.status == "pending", PrivilegedRequest.expires_at <= now
        )
    ):
        req.status = "cancelled"
        req.end_reason = "Approval window expired"
        n += 1
    return n


# --- Break glass ---------------------------------------------------------------------------------


def activate_break_glass(
    db: Session, account: BreakGlassAccount, user: User, reason: str, minutes: int | None
) -> PrivilegedRequest:
    if len(reason.strip()) < 10:
        raise APIError(422, "reason_required", "Describe the emergency (at least 10 characters).")
    identity = db.get(Identity, account.identity_id)
    if db.scalar(
        select(PrivilegedRequest.id).where(
            PrivilegedRequest.identity_id == identity.id, PrivilegedRequest.status == "active"
        )
    ):
        raise APIError(409, "already_active", "This emergency account is already in use.")
    minutes = min(minutes or account.max_minutes, account.max_minutes)
    now = datetime.now(UTC)
    req = PrivilegedRequest(
        id=uuid.uuid4(),
        organisation_id=account.organisation_id,
        identity_id=identity.id,
        access_role_id=account.access_role_id,
        requested_by_user_id=user.id,
        reason=reason.strip()[:1000],
        duration_minutes=minutes,
        approvals_required=0,
        kind="break_glass",
        post_review_status="pending",
        expires_at=now + timedelta(minutes=minutes),
    )
    db.add(req)
    db.flush()
    identity.status = "active"
    identity.suspended_reason = None
    provisioning.enqueue(
        db,
        identity.organisation_id,
        "engine",
        "user.enable",
        identity=identity,
        key=f"bg-enable:{req.id}",
    )
    account.last_used_at = now
    activity(db, req, "break_glass_activated", by=user.email, reason=reason)
    activate(db, req, user)
    findings.raise_finding(
        db,
        account.organisation_id,
        "break_glass_used",
        "critical",
        f"Emergency account '{account.label}' activated by {user.full_name or user.email}",
        f"Reason: {reason.strip()[:600]}. It closes automatically at {req.ends_at:%H:%M} UTC.",
        recommendation="Review everything done with the account and complete the post-use review.",
        key=f"break-glass:{req.id}",
        identity=identity,
    )
    webhooks.emit(
        db,
        account.organisation_id,
        "break_glass.activated",
        {"request_id": str(req.id), "account": account.label, "by": user.email},
    )
    return req


def post_review(db: Session, req: PrivilegedRequest, user: User, notes: str, outcome: str) -> None:
    if req.kind != "break_glass" or req.post_review_status != "pending":
        raise APIError(409, "not_pending", "There is no pending review for this activation.")
    if user.id == req.requested_by_user_id:
        raise APIError(
            403, "self_review", "Someone other than the person who activated it must review it."
        )
    if outcome not in ("justified", "unjustified"):
        raise APIError(422, "invalid_outcome", "Choose justified or unjustified.")
    req.post_review_status = outcome
    req.post_reviewed_by = user.id
    req.post_review_notes = notes[:1000]
    activity(db, req, "post_review", by=user.email, outcome=outcome)
