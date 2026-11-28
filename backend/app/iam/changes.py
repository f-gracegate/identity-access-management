"""Dual control for critical changes.

Weakening the security policy, granting the owner or security-administrator console roles and
rotating signing keys need a second administrator. If the organisation has nobody else who can
approve (a one-person SME), the change applies after re-authentication and is flagged as
self-approved in the audit trail.
"""

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import APIError
from app.engine import EngineError, get_engine
from app.iam import policy, realms
from app.iam.governance import _notify, users_with
from app.models import ChangeApproval, Membership, Organisation, PolicyVersion, User
from app.security.rbac import Perm
from app.services import audit

KINDS = ("policy_change", "console_role_grant", "signing_key_rotation")


def apply_policy(
    db: Session,
    org: Organisation,
    changes: dict[str, Any],
    by: uuid.UUID | None,
    approved_by: uuid.UUID | None,
) -> int:
    row = policy.get_policy(db, org.id)
    before = policy.DEFAULT_POLICY | (row.settings or {})
    new = before | changes
    row.settings = new
    row.version += 1
    row.updated_by = by
    db.add(
        PolicyVersion(
            organisation_id=org.id,
            version=row.version,
            settings=new,
            changes={k: {"from": before.get(k), "to": v} for k, v in changes.items()},
            changed_by=by,
            approved_by=approved_by,
        )
    )
    db.flush()
    try:
        realms.push_policy(db, org)
    except EngineError as exc:
        org.engine_error = f"Policy saved but not yet applied to sign-in: {exc}"[:500]
    return row.version


def _apply(db: Session, org: Organisation, change: ChangeApproval, approver: User | None) -> str:
    p = change.payload
    if change.kind == "policy_change":
        version = apply_policy(
            db, org, p["changes"], change.requested_by, approver.id if approver else None
        )
        return f"Policy version {version} applied."
    if change.kind == "console_role_grant":
        m = db.get(Membership, uuid.UUID(p["membership_id"]))
        if m is None or m.organisation_id != org.id:
            raise APIError(404, "not_found", "The member no longer exists.")
        m.role = p["role"]
        return f"Role changed to {p['role']}."
    if change.kind == "signing_key_rotation":
        kid = get_engine().rotate_signing_key(org.realm_name)
        return (
            f"New signing key {kid} is active. "
            "Tokens signed with the old key stay valid until they expire."
        )
    raise APIError(422, "unknown_change", "Unknown change type.")


def request_change(
    db: Session,
    org: Organisation,
    kind: str,
    summary: str,
    payload: dict[str, Any],
    user: User,
    request=None,
) -> ChangeApproval:
    approvers = [u for u in users_with(db, org.id, Perm.CHANGES_APPROVE) if u != user.id]
    change = ChangeApproval(
        id=uuid.uuid4(),
        organisation_id=org.id,
        kind=kind,
        summary=summary[:300],
        payload=payload,
        requested_by=user.id,
        expires_at=datetime.now(UTC) + timedelta(days=3),
    )
    db.add(change)
    db.flush()
    if not approvers:
        change.status = "approved"
        change.decided_by = user.id
        change.decided_at = datetime.now(UTC)
        change.decision_comment = "Self-approved: no second administrator is available."
        change.result = _apply(db, org, change, user)
        audit.record(
            db,
            "change.self_approved",
            actor=user,
            organisation_id=org.id,
            resource_type="change",
            resource_id=change.id,
            details={"kind": kind, "summary": summary},
            request=request,
        )
        return change
    _notify(
        db,
        org.id,
        approvers,
        f"Approval needed: {summary}",
        f"Requested by {user.full_name or user.email}.",
        f"/changes/{change.id}",
        severity="high",
        kind="change",
    )
    audit.record(
        db,
        "change.requested",
        actor=user,
        organisation_id=org.id,
        resource_type="change",
        resource_id=change.id,
        details={"kind": kind, "summary": summary},
        request=request,
    )
    return change


def decide(
    db: Session,
    org: Organisation,
    change: ChangeApproval,
    user: User,
    approve: bool,
    comment: str | None,
    request=None,
) -> ChangeApproval:
    if change.status != "pending":
        raise APIError(409, "not_pending", "This change has already been decided.")
    if change.expires_at <= datetime.now(UTC):
        change.status = "expired"
        raise APIError(409, "expired", "This change request expired.")
    if change.requested_by == user.id:
        raise APIError(403, "self_approval", "A different administrator must approve this change.")
    change.decided_by = user.id
    change.decided_at = datetime.now(UTC)
    change.decision_comment = (comment or "")[:500] or None
    if approve:
        try:
            change.result = _apply(db, org, change, user)
            change.status = "approved"
        except EngineError as exc:
            change.status = "failed"
            change.result = str(exc)[:500]
    else:
        change.status = "rejected"
    audit.record(
        db,
        f"change.{change.status}",
        actor=user,
        organisation_id=org.id,
        resource_type="change",
        resource_id=change.id,
        details={"kind": change.kind, "summary": change.summary},
        request=request,
    )
    return change


def pending_count(db: Session, org_id: uuid.UUID) -> int:
    return len(
        db.scalars(
            select(ChangeApproval.id).where(
                ChangeApproval.organisation_id == org_id, ChangeApproval.status == "pending"
            )
        ).all()
    )
