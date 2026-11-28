"""Access requests with approval chains, and access review (certification) campaigns."""

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import APIError
from app.iam import access, findings, policy
from app.models import (
    AccessGrant,
    AccessRequest,
    AccessReview,
    AccessReviewItem,
    AccessRole,
    AccessRoleEntitlement,
    Application,
    ApprovalStep,
    ConsoleRole,
    DirectEntitlement,
    Entitlement,
    GroupMember,
    Identity,
    Membership,
    Notification,
    RoleAssignment,
    User,
)
from app.security.rbac import Perm, permissions_for
from app.services import webhooks

ELEVATED_RISK = ("high", "critical")


def users_with(db: Session, org_id: uuid.UUID, perm: Perm) -> list[uuid.UUID]:
    custom = {
        r.key: r.permissions
        for r in db.scalars(select(ConsoleRole).where(ConsoleRole.organisation_id == org_id))
    }
    return [
        m.user_id
        for m in db.scalars(
            select(Membership).where(
                Membership.organisation_id == org_id, Membership.status == "active"
            )
        )
        if perm in permissions_for(m.role, custom)
    ]


def _manager_user(db: Session, identity: Identity) -> uuid.UUID | None:
    if identity.manager_id is None:
        return None
    mgr = db.get(Identity, identity.manager_id)
    if mgr is None or mgr.status == "deactivated" or mgr.user_id is None:
        return None
    member = db.scalar(
        select(Membership).where(
            Membership.organisation_id == identity.organisation_id,
            Membership.user_id == mgr.user_id,
            Membership.status == "active",
        )
    )
    return mgr.user_id if member else None


def _owner_user(db: Session, owner_identity_id: uuid.UUID | None) -> uuid.UUID | None:
    if owner_identity_id is None:
        return None
    owner = db.get(Identity, owner_identity_id)
    return owner.user_id if owner and owner.status != "deactivated" else None


def _notify(
    db: Session,
    org_id: uuid.UUID,
    user_ids: list[str] | list[uuid.UUID],
    title: str,
    body: str,
    link: str,
    severity: str = "info",
    kind: str = "approval",
) -> None:
    for uid in {str(u) for u in user_ids}:
        db.add(
            Notification(
                user_id=uuid.UUID(uid),
                organisation_id=org_id,
                kind=kind,
                severity=severity,
                title=title[:200],
                body=body[:1000],
                link=link,
            )
        )


# --- Access requests -----------------------------------------------------------------------------


def _target(db: Session, req: AccessRequest) -> tuple[str, bool, str | None, Application | None]:
    """(name, privileged, owner identity, application) of what is requested."""
    if req.kind == "role":
        role = db.get(AccessRole, req.access_role_id)
        apps = list(
            db.scalars(
                select(Application)
                .join(Entitlement, Entitlement.application_id == Application.id)
                .join(AccessRoleEntitlement, AccessRoleEntitlement.entitlement_id == Entitlement.id)
                .where(AccessRoleEntitlement.access_role_id == role.id)
            )
        )
        risky = next((a for a in apps if a.risk_level in ELEVATED_RISK), None)
        return role.name, role.privileged or risky is not None, role.owner_identity_id, risky
    ent = db.get(Entitlement, req.entitlement_id)
    app = db.get(Application, ent.application_id)
    return (
        f"{app.name}: {ent.name}",
        ent.privileged or app.risk_level in ELEVATED_RISK,
        app.owner_identity_id,
        app,
    )


def create_request(
    db: Session,
    identity: Identity,
    *,
    kind: str,
    target_id: uuid.UUID,
    justification: str,
    duration_days: int | None,
    requested_by_user: User | None = None,
    requested_by_identity: Identity | None = None,
) -> AccessRequest:
    if identity.status in ("deactivated", "suspended"):
        raise APIError(
            409, "identity_inactive", "Access can't be requested for an inactive identity."
        )
    org_id = identity.organisation_id
    values = policy.effective(db, org_id)
    role = ent = None
    if kind == "role":
        role = db.get(AccessRole, target_id)
        if role is None or role.organisation_id != org_id:
            raise APIError(404, "not_found", "Role not found.")
        if requested_by_identity is not None and not role.requestable:
            raise APIError(
                403, "not_requestable", "This role can't be requested; ask an administrator."
            )
        if any(s.role.id == role.id for s in access.held_roles(db, identity)):
            raise APIError(409, "already_held", f"{identity.display_name} already has {role.name}.")
        if role.max_duration_days and (
            duration_days is None or duration_days > role.max_duration_days
        ):
            duration_days = role.max_duration_days
        conflicts = access.sod_conflicts(db, identity, {role.id})
        if any(c["enforcement"] == "block" for c in conflicts):
            names = ", ".join(c["rule"] for c in conflicts if c["enforcement"] == "block")
            raise APIError(409, "sod_conflict", f"Blocked by separation-of-duties rule: {names}.")
    elif kind == "entitlement":
        ent = db.get(Entitlement, target_id)
        if ent is None or ent.organisation_id != org_id:
            raise APIError(404, "not_found", "Entitlement not found.")
        if db.scalar(
            select(AccessGrant.id).where(
                AccessGrant.identity_id == identity.id,
                AccessGrant.entitlement_id == ent.id,
                AccessGrant.status == "active",
            )
        ):
            raise APIError(409, "already_held", f"{identity.display_name} already has that access.")
        conflicts = []
    else:
        raise APIError(422, "invalid_kind", "Request a role or an entitlement.")
    if db.scalar(
        select(AccessRequest.id).where(
            AccessRequest.identity_id == identity.id,
            AccessRequest.status == "pending",
            AccessRequest.access_role_id == (role.id if role else None),
            AccessRequest.entitlement_id == (ent.id if ent else None),
        )
    ):
        raise APIError(
            409, "duplicate_request", "There is already a pending request for this access."
        )

    req = AccessRequest(
        id=uuid.uuid4(),
        organisation_id=org_id,
        identity_id=identity.id,
        kind=kind,
        access_role_id=role.id if role else None,
        entitlement_id=ent.id if ent else None,
        justification=justification.strip()[:1000],
        duration_days=duration_days,
        requested_by_user_id=requested_by_user.id if requested_by_user else None,
        requested_by_identity_id=requested_by_identity.id if requested_by_identity else None,
        sod_conflicts=conflicts,
        status="pending",
        expires_at=datetime.now(UTC) + timedelta(days=values["request_expiry_days"]),
    )
    db.add(req)
    db.flush()
    name, privileged, owner_identity_id, risky_app = _target(db, req)
    needs_approval = privileged or bool(conflicts) or (role.requires_approval if role else True)
    if not needs_approval:
        _fulfil(db, req, None)
        return req

    excluded = {
        str(u) for u in (requested_by_user.id if requested_by_user else None, identity.user_id) if u
    }
    security = [
        str(u)
        for u in users_with(db, org_id, Perm.ACCESS_REQUESTS_APPROVE)
        if _is_security(db, org_id, u)
    ]
    steps: list[tuple[str, list[str]]] = []
    mgr = _manager_user(db, identity)
    if mgr is not None and str(mgr) not in excluded:
        steps.append(("manager", [str(mgr)]))
    owner = _owner_user(
        db, owner_identity_id or (risky_app.owner_identity_id if risky_app else None)
    )
    if (
        owner is not None
        and str(owner) not in excluded
        and (not steps or steps[-1][1] != [str(owner)])
    ):
        steps.append(("app_owner" if kind == "entitlement" else "role_owner", [str(owner)]))
    if privileged or conflicts or not steps:
        approvers = [u for u in security if u not in excluded]
        if not approvers:
            approvers = [
                str(u)
                for u in users_with(db, org_id, Perm.ACCESS_REQUESTS_APPROVE)
                if str(u) not in excluded
            ]
        steps.append(("security", approvers))
    for n, (atype, users) in enumerate(steps, start=1):
        db.add(
            ApprovalStep(
                organisation_id=org_id,
                request_type="access",
                request_id=req.id,
                step=n,
                approver_type=atype,
                approver_user_ids=users,
            )
        )
    db.flush()
    _notify(
        db,
        org_id,
        steps[0][1],
        f"Access request: {identity.display_name} → {name}",
        req.justification,
        f"/requests/{req.id}",
    )
    return req


def _is_security(db: Session, org_id: uuid.UUID, user_id: uuid.UUID) -> bool:
    m = db.scalar(
        select(Membership).where(
            Membership.organisation_id == org_id, Membership.user_id == user_id
        )
    )
    return m is not None and m.role in ("owner", "security_admin", "identity_admin")


def can_decide_step(db: Session, org_id: uuid.UUID, step: ApprovalStep, user_id: uuid.UUID) -> bool:
    """Listed approvers decide; security steps are also open to anyone who holds the security
    approval role now (people may join after the request was raised)."""
    if str(user_id) in step.approver_user_ids:
        return True
    return (
        step.approver_type == "security"
        and _is_security(db, org_id, user_id)
        and user_id in users_with(db, org_id, Perm.ACCESS_REQUESTS_APPROVE)
    )


def steps_for(db: Session, request_type: str, request_id: uuid.UUID) -> list[ApprovalStep]:
    return list(
        db.scalars(
            select(ApprovalStep)
            .where(ApprovalStep.request_type == request_type, ApprovalStep.request_id == request_id)
            .order_by(ApprovalStep.step)
        )
    )


def decide_request(
    db: Session, req: AccessRequest, user: User, approve: bool, comment: str | None
) -> AccessRequest:
    if req.status != "pending":
        raise APIError(409, "not_pending", "This request has already been decided.")
    if req.expires_at <= datetime.now(UTC):
        req.status = "expired"
        raise APIError(409, "expired", "This request expired.")
    identity = db.get(Identity, req.identity_id)
    if user.id in (req.requested_by_user_id, identity.user_id):
        raise APIError(
            403, "self_approval", "You can't approve a request you made or that is for you."
        )
    step = next((s for s in steps_for(db, "access", req.id) if s.step == req.current_step), None)
    if step is None or not can_decide_step(db, req.organisation_id, step, user.id):
        raise APIError(403, "not_an_approver", "You are not an approver for this step.")
    if not approve and not (comment and len(comment.strip()) >= 3):
        raise APIError(422, "comment_required", "Give a reason when rejecting.")
    now = datetime.now(UTC)
    step.decision = "approved" if approve else "rejected"
    step.decided_by = user.id
    step.decided_at = now
    step.comment = (comment or "").strip()[:500] or None
    name, *_ = _target(db, req)
    if not approve:
        req.status = "rejected"
        req.decided_at = now
        _notify_requester(db, req, identity, f"Request for {name} was rejected", step.comment or "")
        webhooks.emit(
            db,
            req.organisation_id,
            "access_request.decided",
            {"request_id": str(req.id), "status": "rejected"},
        )
        return req
    steps = steps_for(db, "access", req.id)
    if req.current_step < len(steps):
        req.current_step += 1
        nxt = steps[req.current_step - 1]
        _notify(
            db,
            req.organisation_id,
            nxt.approver_user_ids,
            f"Access request: {identity.display_name} → {name}",
            req.justification,
            f"/requests/{req.id}",
        )
        return req
    req.status = "approved"
    req.decided_at = now
    _fulfil(db, req, user)
    return req


def _notify_requester(
    db: Session, req: AccessRequest, identity: Identity, title: str, body: str
) -> None:
    targets = [u for u in (req.requested_by_user_id, identity.user_id) if u]
    _notify(db, req.organisation_id, targets, title, body, f"/requests/{req.id}")


def _fulfil(db: Session, req: AccessRequest, approver: User | None) -> None:
    identity = db.get(Identity, req.identity_id)
    expires = datetime.now(UTC) + timedelta(days=req.duration_days) if req.duration_days else None
    if req.kind == "role":
        existing = db.scalar(
            select(RoleAssignment).where(
                RoleAssignment.identity_id == identity.id,
                RoleAssignment.access_role_id == req.access_role_id,
            )
        )
        if existing is None:
            db.add(
                RoleAssignment(
                    organisation_id=identity.organisation_id,
                    identity_id=identity.id,
                    access_role_id=req.access_role_id,
                    source="request",
                    source_ref=str(req.id),
                    expires_at=expires,
                    granted_by=approver.id if approver else None,
                )
            )
    else:
        existing = db.scalar(
            select(DirectEntitlement).where(
                DirectEntitlement.identity_id == identity.id,
                DirectEntitlement.entitlement_id == req.entitlement_id,
            )
        )
        if existing is None:
            db.add(
                DirectEntitlement(
                    organisation_id=identity.organisation_id,
                    identity_id=identity.id,
                    entitlement_id=req.entitlement_id,
                    source="request",
                    source_ref=str(req.id),
                    expires_at=expires,
                    granted_by=approver.id if approver else None,
                )
            )
    db.flush()
    access.reconcile(
        db, identity, actor_id=approver.id if approver else None, reason="Access request approved"
    )
    req.status = "fulfilled"
    req.decided_at = req.decided_at or datetime.now(UTC)
    name, *_ = _target(db, req)
    from app.iam import lifecycle

    lifecycle.log(
        db,
        identity,
        "access_changed",
        f"Granted {name} by request",
        actor=approver,
        actor_label=None if approver else "Automatic (no approval needed)",
        details={"request_id": str(req.id), "expires_at": expires.isoformat() if expires else None},
    )
    _notify_requester(db, req, identity, f"Access granted: {name}", "Your request was approved.")
    webhooks.emit(
        db,
        req.organisation_id,
        "access_request.decided",
        {"request_id": str(req.id), "status": "fulfilled"},
    )


def cancel_request(
    db: Session, req: AccessRequest, user_id: uuid.UUID | None, identity_id: uuid.UUID | None
) -> None:
    if req.status != "pending":
        raise APIError(409, "not_pending", "Only pending requests can be cancelled.")
    if user_id != req.requested_by_user_id and identity_id not in (
        req.requested_by_identity_id,
        req.identity_id,
    ):
        raise APIError(403, "forbidden", "Only the requester can cancel this request.")
    req.status = "cancelled"
    req.decided_at = datetime.now(UTC)


def expire_requests(db: Session) -> int:
    now = datetime.now(UTC)
    n = 0
    for req in db.scalars(
        select(AccessRequest).where(
            AccessRequest.status == "pending", AccessRequest.expires_at <= now
        )
    ):
        req.status = "expired"
        req.decided_at = now
        n += 1
    return n


# --- Access reviews ------------------------------------------------------------------------------


def _scope_grants(
    db: Session, review: AccessReview
) -> list[tuple[AccessGrant, Identity, Entitlement, Application]]:
    q = (
        select(AccessGrant, Identity, Entitlement, Application)
        .join(Identity, Identity.id == AccessGrant.identity_id)
        .join(Entitlement, Entitlement.id == AccessGrant.entitlement_id)
        .join(Application, Application.id == AccessGrant.application_id)
        .where(
            AccessGrant.organisation_id == review.organisation_id,
            AccessGrant.status == "active",
            Identity.status != "deactivated",
            Application.protocol != "system",
        )
    )
    if review.scope == "department":
        q = q.where(Identity.department_id == review.scope_id)
    elif review.scope == "application":
        q = q.where(Application.id == review.scope_id)
    elif review.scope == "privileged":
        q = q.where(Entitlement.privileged.is_(True))
    elif review.scope == "identity":
        q = q.where(Identity.id == review.scope_id)
    return list(db.execute(q.order_by(Identity.last_name, Application.name)).all())


def start_review(db: Session, review: AccessReview, actor: User | None) -> int:
    if review.status != "draft":
        raise APIError(409, "invalid_status", "Only draft campaigns can be started.")
    values = policy.effective(db, review.organisation_id)
    now = datetime.now(UTC)
    dormant_cutoff = now - timedelta(days=values["dormant_days"])
    fallback = review.reviewer_user_id or (actor.id if actor else None)
    count = 0
    for grant, identity, ent, app in _scope_grants(db, review):
        if review.reviewer_mode == "manager":
            reviewer = _manager_user(db, identity) or fallback
        elif review.reviewer_mode == "app_owner":
            reviewer = _owner_user(db, app.owner_identity_id) or fallback
        else:
            reviewer = review.reviewer_user_id
        # Nobody certifies their own access.
        if reviewer is not None and reviewer == identity.user_id:
            reviewer = fallback if fallback != identity.user_id else None
        flags = []
        if ent.privileged:
            flags.append("privileged")
        if (identity.last_login_at or identity.created_at) < dormant_cutoff:
            flags.append("dormant")
        if identity.manager_id is None:
            flags.append("no_manager")
        if any(s.get("type") == "entitlement" for s in grant.sources):
            flags.append("exception")
        if grant.last_used_at is None and grant.granted_at < now - timedelta(days=90):
            flags.append("unused")
        if identity.end_date and identity.end_date <= (now + timedelta(days=30)).date():
            flags.append("ending_soon")
        db.add(
            AccessReviewItem(
                organisation_id=review.organisation_id,
                review_id=review.id,
                identity_id=identity.id,
                grant_id=grant.id,
                entitlement_id=ent.id,
                sources=grant.sources,
                flags=flags,
                reviewer_user_id=reviewer,
            )
        )
        count += 1
    review.status = "active"
    review.started_at = now
    db.flush()
    reviewers = {
        str(i.reviewer_user_id)
        for i in db.scalars(select(AccessReviewItem).where(AccessReviewItem.review_id == review.id))
        if i.reviewer_user_id
    }
    _notify(
        db,
        review.organisation_id,
        list(reviewers),
        f"Access review: {review.name}",
        f"Please review access by {review.due_at:%d %b %Y}.",
        f"/reviews/{review.id}",
        kind="review",
    )
    return count


def decide_item(
    db: Session,
    item: AccessReviewItem,
    user: User,
    decision: str,
    comment: str | None,
    can_manage: bool,
) -> None:
    review = db.get(AccessReview, item.review_id)
    if review.status != "active":
        raise APIError(409, "review_closed", "This campaign is not active.")
    if decision not in ("keep", "revoke"):
        raise APIError(422, "invalid_decision", "Choose keep or revoke.")
    identity = db.get(Identity, item.identity_id)
    if identity.user_id == user.id:
        raise APIError(403, "self_review", "You can't certify your own access.")
    if item.reviewer_user_id != user.id and not can_manage:
        raise APIError(403, "not_reviewer", "This item is assigned to another reviewer.")
    if decision == "revoke" and not (comment and len(comment.strip()) >= 3):
        raise APIError(422, "comment_required", "Say why the access should be removed.")
    item.decision = decision
    item.comment = (comment or "").strip()[:500] or None
    item.decided_by = user.id
    item.decided_at = datetime.now(UTC)


def complete_review(
    db: Session, review: AccessReview, user: User, force: bool = False
) -> dict[str, int]:
    if review.status != "active":
        raise APIError(409, "invalid_status", "Only active campaigns can be completed.")
    items = list(
        db.scalars(select(AccessReviewItem).where(AccessReviewItem.review_id == review.id))
    )
    pending = [i for i in items if i.decision == "pending"]
    if pending and not force:
        raise APIError(409, "items_pending", f"{len(pending)} item(s) still need a decision.")
    counts = {"kept": 0, "revoked": 0, "needs_rule_change": 0, "not_reviewed": len(pending)}
    touched: set[uuid.UUID] = set()
    for item in items:
        if item.decision != "revoke":
            item.outcome = "kept" if item.decision == "keep" else None
            if item.decision == "keep":
                counts["kept"] += 1
            continue
        if not review.auto_revoke:
            item.outcome = "needs_rule_change"
            counts["needs_rule_change"] += 1
            continue
        outcome = _revoke_item(db, item)
        item.outcome = outcome
        counts["revoked" if outcome in ("revoked", "already_removed") else "needs_rule_change"] += 1
        touched.add(item.identity_id)
    db.flush()
    for identity in db.scalars(select(Identity).where(Identity.id.in_(touched))):
        access.reconcile(db, identity, actor_id=user.id, reason=f"Access review: {review.name}")
    review.status = "completed"
    review.completed_at = datetime.now(UTC)
    review.completed_by = user.id
    if review.recurrence_days:
        db.add(
            AccessReview(
                organisation_id=review.organisation_id,
                name=review.name,
                scope=review.scope,
                scope_id=review.scope_id,
                reviewer_mode=review.reviewer_mode,
                reviewer_user_id=review.reviewer_user_id,
                auto_revoke=review.auto_revoke,
                recurrence_days=review.recurrence_days,
                status="draft",
                due_at=review.due_at + timedelta(days=review.recurrence_days),
                created_by=review.created_by,
            )
        )
    webhooks.emit(
        db,
        review.organisation_id,
        "access_review.completed",
        {"review_id": str(review.id), **counts},
    )
    return counts


def _revoke_item(db: Session, item: AccessReviewItem) -> str:
    """Remove the reason(s) behind a rejected grant. Rule-based access needs a rule change."""
    outcome = "already_removed"
    needs_rule = False
    for src in item.sources:
        via, ref = src.get("via"), src.get("ref")
        if (
            via in ("direct", "request", "privileged", "mover_hold")
            and src.get("type") == "role"
            and ref
        ):
            ra = db.get(RoleAssignment, uuid.UUID(ref))
            if ra is not None:
                db.delete(ra)
                outcome = "revoked"
        elif src.get("type") == "entitlement" and ref:
            de = db.get(DirectEntitlement, uuid.UUID(ref))
            if de is not None:
                db.delete(de)
                outcome = "revoked"
        elif via == "group" and ref:
            gm = db.scalar(
                select(GroupMember).where(
                    GroupMember.group_id == uuid.UUID(ref),
                    GroupMember.identity_id == item.identity_id,
                    GroupMember.source == "manual",
                )
            )
            if gm is not None:
                db.delete(gm)
                outcome = "revoked"
            else:
                needs_rule = True
        elif via in ("rule", "open"):
            needs_rule = True
    if needs_rule and outcome != "revoked":
        return "needs_rule_change"
    return outcome


def start_mover_review(
    db: Session, identity: Identity, roles: list[AccessRole], until: datetime, actor: User | None
) -> AccessReview | None:
    reviewer = _manager_user(db, identity)
    review = AccessReview(
        organisation_id=identity.organisation_id,
        name=f"Mover review: {identity.display_name}",
        scope="identity",
        scope_id=identity.id,
        reviewer_mode="manager",
        reviewer_user_id=reviewer or (actor.id if actor else None),
        auto_revoke=True,
        status="draft",
        due_at=until,
        reason="Role change: confirm whether access from the previous role is still needed: "
        + ", ".join(r.name for r in roles),
        created_by=actor.id if actor else None,
    )
    db.add(review)
    db.flush()
    start_review(db, review, actor)
    return review


def escalate_overdue(db: Session) -> int:
    now = datetime.now(UTC)
    n = 0
    for review in db.scalars(
        select(AccessReview).where(
            AccessReview.status == "active",
            AccessReview.due_at < now,
            AccessReview.escalated_at.is_(None),
        )
    ):
        review.escalated_at = now
        pending = db.scalar(
            select(AccessReviewItem.id)
            .where(AccessReviewItem.review_id == review.id, AccessReviewItem.decision == "pending")
            .limit(1)
        )
        if pending is None:
            continue
        findings.raise_finding(
            db,
            review.organisation_id,
            "review_overdue",
            "medium",
            f"Access review '{review.name}' is overdue",
            f"It was due on {review.due_at:%d %b %Y} and still has undecided items.",
            recommendation="Chase the reviewers or reassign their items.",
            key=f"review-overdue:{review.id}",
        )
        n += 1
    return n


def review_summary(db: Session, review: AccessReview) -> dict[str, Any]:
    items = list(
        db.scalars(select(AccessReviewItem.decision).where(AccessReviewItem.review_id == review.id))
    )
    return {
        "total": len(items),
        "pending": sum(1 for d in items if d == "pending"),
        "kept": sum(1 for d in items if d == "keep"),
        "revoked": sum(1 for d in items if d == "revoke"),
    }
