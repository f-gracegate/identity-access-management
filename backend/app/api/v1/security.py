"""Security policy, dual-control changes, findings, sign-in events, signing keys and audit."""

import csv
import io
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

from fastapi import APIRouter, Depends, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import OrgContext, org_scope
from app.api.v1.common import Paging, app_brief, identity_brief, iso, owned, user_brief
from app.core.db import get_db
from app.core.errors import APIError
from app.engine import EngineError, get_engine
from app.iam import changes, policy
from app.iam.findings import FINDING_LABELS
from app.models import (
    Application,
    AuditLog,
    ChangeApproval,
    Finding,
    Identity,
    PolicyVersion,
    SecurityEvent,
)
from app.security.passwords import verify_password
from app.security.rbac import Perm
from app.services import audit

router = APIRouter(tags=["Security"])


def _audit(db, ctx: OrgContext, action: str, rtype: str, rid, **details) -> None:
    audit.record(
        db,
        action,
        actor=ctx.user,
        organisation_id=ctx.org_id,
        resource_type=rtype,
        resource_id=rid,
        details=details,
        request=ctx.request,
    )


def _reauth(ctx: OrgContext, password: str | None) -> None:
    """Critical actions ask for the administrator's password again."""
    if not password or not verify_password(password, ctx.user.password_hash):
        raise APIError(
            403, "reauthentication_required", "Confirm your password to make this change."
        )


# --- Policy --------------------------------------------------------------------------------------


class PolicyUpdate(BaseModel):
    changes: dict[str, Any] = Field(min_length=1)
    password: str | None = Field(default=None, max_length=200)


@router.get("/security/policy")
def get_policy(
    ctx: OrgContext = Depends(org_scope(Perm.POLICIES_READ)), db: Session = Depends(get_db)
):
    row = policy.get_policy(db, ctx.org_id)
    pending = db.scalars(
        select(ChangeApproval).where(
            ChangeApproval.organisation_id == ctx.org_id,
            ChangeApproval.kind == "policy_change",
            ChangeApproval.status == "pending",
        )
    ).all()
    db.commit()
    return {
        "version": row.version,
        "settings": policy.DEFAULT_POLICY | row.settings,
        "defaults": policy.DEFAULT_POLICY,
        "limits": {k: list(v) for k, v in policy.LIMITS.items()},
        "updated_at": iso(row.updated_at),
        "updated_by": user_brief(db, row.updated_by),
        "pending_changes": [change_out(db, c) for c in pending],
    }


@router.put("/security/policy")
def update_policy(
    body: PolicyUpdate,
    ctx: OrgContext = Depends(org_scope(Perm.POLICIES_MANAGE)),
    db: Session = Depends(get_db),
):
    clean = policy.validate(body.changes)
    current = policy.effective(db, ctx.org_id)
    clean = {k: v for k, v in clean.items() if current.get(k) != v}
    if not clean:
        return {"status": "unchanged", "version": policy.get_policy(db, ctx.org_id).version}
    weaker = policy.weakening_changes(current, clean)
    if weaker:
        _reauth(ctx, body.password)
        change = changes.request_change(
            db,
            ctx.organisation,
            "policy_change",
            "Weaken security policy: " + ", ".join(weaker),
            {"changes": clean, "weakening": weaker},
            ctx.user,
            ctx.request,
        )
        db.commit()
        return {
            "status": change.status,
            "change": change_out(db, change),
            "message": "Applied (no second administrator is available)."
            if change.status == "approved"
            else "A second administrator must approve this change.",
        }
    version = changes.apply_policy(db, ctx.organisation, clean, ctx.user.id, None)
    _audit(db, ctx, "policy.updated", "policy", version, changes=clean)
    db.commit()
    return {"status": "applied", "version": version}


@router.get("/security/policy/history")
def policy_history(
    ctx: OrgContext = Depends(org_scope(Perm.POLICIES_READ)), db: Session = Depends(get_db)
):
    rows = db.scalars(
        select(PolicyVersion)
        .where(PolicyVersion.organisation_id == ctx.org_id)
        .order_by(PolicyVersion.version.desc())
        .limit(100)
    )
    return [
        {
            "version": v.version,
            "changes": v.changes,
            "changed_by": user_brief(db, v.changed_by),
            "approved_by": user_brief(db, v.approved_by),
            "created_at": iso(v.created_at),
        }
        for v in rows
    ]


# --- Changes needing a second administrator ------------------------------------------------------


class ChangeDecision(BaseModel):
    approve: bool
    comment: str | None = Field(default=None, max_length=500)
    password: str | None = Field(default=None, max_length=200)


def change_out(db: Session, c: ChangeApproval, user_id: uuid.UUID | None = None) -> dict[str, Any]:
    return {
        "id": str(c.id),
        "kind": c.kind,
        "summary": c.summary,
        "payload": c.payload,
        "status": c.status,
        "requested_by": user_brief(db, c.requested_by),
        "decided_by": user_brief(db, c.decided_by),
        "decided_at": iso(c.decided_at),
        "decision_comment": c.decision_comment,
        "result": c.result,
        "created_at": iso(c.created_at),
        "expires_at": iso(c.expires_at),
        "can_decide": bool(user_id and c.status == "pending" and c.requested_by != user_id),
    }


@router.get("/security/changes")
def list_changes(
    status: str | None = None,
    ctx: OrgContext = Depends(org_scope(Perm.POLICIES_READ)),
    db: Session = Depends(get_db),
):
    stmt = select(ChangeApproval).where(ChangeApproval.organisation_id == ctx.org_id)
    if status:
        stmt = stmt.where(ChangeApproval.status.in_(status.split(",")))
    can = ctx.has(Perm.CHANGES_APPROVE)
    return [
        change_out(db, c, ctx.user.id if can else None)
        for c in db.scalars(stmt.order_by(ChangeApproval.created_at.desc()).limit(200))
    ]


@router.post("/security/changes/{change_id}/decide")
def decide_change(
    change_id: uuid.UUID,
    body: ChangeDecision,
    ctx: OrgContext = Depends(org_scope(Perm.CHANGES_APPROVE)),
    db: Session = Depends(get_db),
):
    c = owned(db, ChangeApproval, change_id, ctx.org_id, "Change")
    if body.approve:
        _reauth(ctx, body.password)
    changes.decide(db, ctx.organisation, c, ctx.user, body.approve, body.comment, ctx.request)
    db.commit()
    return change_out(db, c, ctx.user.id)


@router.post("/security/changes/{change_id}/cancel")
def cancel_change(
    change_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.POLICIES_READ)),
    db: Session = Depends(get_db),
):
    c = owned(db, ChangeApproval, change_id, ctx.org_id, "Change")
    if c.requested_by != ctx.user.id or c.status != "pending":
        raise APIError(403, "forbidden", "Only the requester can cancel a pending change.")
    c.status = "cancelled"
    _audit(db, ctx, "change.cancelled", "change", c.id)
    db.commit()
    return change_out(db, c, ctx.user.id)


# --- Findings ------------------------------------------------------------------------------------


class FindingUpdate(BaseModel):
    status: Literal["open", "acknowledged", "resolved", "dismissed", "incident"]
    note: str | None = Field(default=None, max_length=1000)


def finding_out(db: Session, f: Finding) -> dict[str, Any]:
    return {
        "id": str(f.id),
        "kind": f.kind,
        "kind_label": FINDING_LABELS.get(f.kind, f.kind),
        "severity": f.severity,
        "title": f.title,
        "description": f.description,
        "recommendation": f.recommendation,
        "status": f.status,
        "occurrences": f.occurrences,
        "identity": identity_brief(db.get(Identity, f.identity_id)) if f.identity_id else None,
        "application": app_brief(db.get(Application, f.application_id))
        if f.application_id
        else None,
        "evidence": f.evidence,
        "first_seen_at": iso(f.first_seen_at),
        "last_seen_at": iso(f.last_seen_at),
        "resolved_at": iso(f.resolved_at),
        "resolved_by": user_brief(db, f.resolved_by),
        "resolution_note": f.resolution_note,
        "is_incident": f.status == "incident",
    }


@router.get("/findings")
def list_findings(
    status: str | None = "open,acknowledged,incident",
    severity: str | None = None,
    kind: str | None = None,
    identity_id: uuid.UUID | None = None,
    paging: Paging = Depends(),
    ctx: OrgContext = Depends(org_scope(Perm.FINDINGS_READ)),
    db: Session = Depends(get_db),
):
    stmt = select(Finding).where(Finding.organisation_id == ctx.org_id)
    if status:
        stmt = stmt.where(Finding.status.in_(status.split(",")))
    if severity:
        stmt = stmt.where(Finding.severity.in_(severity.split(",")))
    if kind:
        stmt = stmt.where(Finding.kind.in_(kind.split(",")))
    if identity_id:
        stmt = stmt.where(Finding.identity_id == identity_id)
    from sqlalchemy import case

    order = case({"critical": 0, "high": 1, "medium": 2, "low": 3}, value=Finding.severity, else_=4)
    rows, total = paging.apply(db, stmt.order_by(order, Finding.last_seen_at.desc()))
    return paging.out([finding_out(db, r[0]) for r in rows], total)


@router.get("/findings/{finding_id}")
def get_finding(
    finding_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.FINDINGS_READ)),
    db: Session = Depends(get_db),
):
    return finding_out(db, owned(db, Finding, finding_id, ctx.org_id, "Finding"))


@router.patch("/findings/{finding_id}")
def update_finding(
    finding_id: uuid.UUID,
    body: FindingUpdate,
    ctx: OrgContext = Depends(org_scope(Perm.FINDINGS_MANAGE)),
    db: Session = Depends(get_db),
):
    f = owned(db, Finding, finding_id, ctx.org_id, "Finding")
    if body.status in ("dismissed", "incident") and not (body.note and len(body.note.strip()) >= 5):
        raise APIError(422, "note_required", "Explain the decision in a note.")
    f.status = body.status
    if body.status in ("resolved", "dismissed"):
        f.resolved_at = datetime.now(UTC)
        f.resolved_by = ctx.user.id
    f.resolution_note = body.note or f.resolution_note
    _audit(db, ctx, f"finding.{body.status}", "finding", f.id, kind=f.kind, note=body.note)
    db.commit()
    return finding_out(db, f)


# --- Sign-in events ------------------------------------------------------------------------------


def event_out(db: Session, e: SecurityEvent) -> dict[str, Any]:
    return {
        "id": str(e.id),
        "category": e.category,
        "type": e.engine_type,
        "outcome": e.outcome,
        "identity": identity_brief(db.get(Identity, e.identity_id)) if e.identity_id else None,
        "application": app_brief(db.get(Application, e.application_id))
        if e.application_id
        else None,
        "client_id": e.client_id,
        "ip_address": e.ip_address,
        "country": e.country,
        "username": e.username,
        "error": e.error,
        "risk_score": e.risk_score,
        "risk_reasons": e.risk_reasons,
        "details": e.details,
        "occurred_at": iso(e.occurred_at),
    }


@router.get("/security-events")
def list_events(
    category: str | None = None,
    outcome: str | None = None,
    risky: bool = False,
    identity_id: uuid.UUID | None = None,
    since: datetime | None = None,
    paging: Paging = Depends(),
    ctx: OrgContext = Depends(org_scope(Perm.SESSIONS_READ)),
    db: Session = Depends(get_db),
):
    stmt = select(SecurityEvent).where(SecurityEvent.organisation_id == ctx.org_id)
    if category:
        stmt = stmt.where(SecurityEvent.category.in_(category.split(",")))
    if outcome:
        stmt = stmt.where(SecurityEvent.outcome == outcome)
    if risky:
        stmt = stmt.where(SecurityEvent.risk_score >= 25)
    if identity_id:
        stmt = stmt.where(SecurityEvent.identity_id == identity_id)
    if since:
        stmt = stmt.where(SecurityEvent.occurred_at >= since)
    rows, total = paging.apply(db, stmt.order_by(SecurityEvent.occurred_at.desc()))
    return paging.out([event_out(db, r[0]) for r in rows], total)


@router.post("/security-events/collect")
def collect_now(
    ctx: OrgContext = Depends(org_scope(Perm.SESSIONS_READ)), db: Session = Depends(get_db)
):
    """Pull the latest sign-in events from the engine now (the worker also does this)."""
    from app.iam import events

    if ctx.organisation.engine_state != "ready":
        raise APIError(409, "engine_not_ready", "The sign-in service is still being set up.")
    n = events.collect(db, ctx.organisation)
    db.commit()
    return {"collected": n}


# --- Signing keys --------------------------------------------------------------------------------


class Reauth(BaseModel):
    password: str = Field(min_length=1, max_length=200)


@router.get("/security/signing-keys")
def signing_keys(
    ctx: OrgContext = Depends(org_scope(Perm.POLICIES_READ)), db: Session = Depends(get_db)
):
    if ctx.organisation.engine_state != "ready":
        return []
    try:
        keys = get_engine().list_keys(ctx.organisation.realm_name)
    except EngineError as exc:
        raise APIError(
            503, "engine_unavailable", f"The sign-in service did not respond: {exc}"
        ) from exc
    return [
        {
            "kid": k.kid,
            "algorithm": k.algorithm,
            "status": k.status,
            "provider": k.provider_id,
            "priority": k.priority,
            "valid_to": iso(k.valid_to),
        }
        for k in keys
    ]


@router.post("/security/signing-keys/rotate")
def rotate_keys(
    body: Reauth,
    ctx: OrgContext = Depends(org_scope(Perm.KEYS_MANAGE)),
    db: Session = Depends(get_db),
):
    _reauth(ctx, body.password)
    if ctx.organisation.engine_state != "ready":
        raise APIError(409, "engine_not_ready", "The sign-in service is still being set up.")
    change = changes.request_change(
        db,
        ctx.organisation,
        "signing_key_rotation",
        "Rotate token signing keys",
        {},
        ctx.user,
        ctx.request,
    )
    db.commit()
    return change_out(db, change, ctx.user.id)


# --- Audit ---------------------------------------------------------------------------------------


@router.get("/audit-logs/verify")
def verify_audit(
    ctx: OrgContext = Depends(org_scope(Perm.AUDIT_LOGS_READ)), db: Session = Depends(get_db)
):
    return audit.verify_chain(db, ctx.org_id)


@router.get("/audit-logs/export.csv")
def export_audit(
    days: int = Query(90, ge=1, le=3650),
    ctx: OrgContext = Depends(org_scope(Perm.AUDIT_LOGS_READ)),
    db: Session = Depends(get_db),
):
    since = datetime.now(UTC) - timedelta(days=days)
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(
        [
            "sequence",
            "time",
            "actor",
            "action",
            "resource_type",
            "resource_id",
            "details",
            "ip",
            "hash",
        ]
    )
    for e in db.scalars(
        select(AuditLog)
        .where(AuditLog.organisation_id == ctx.org_id, AuditLog.created_at >= since)
        .order_by(AuditLog.sequence)
    ):
        w.writerow(
            [
                e.sequence,
                iso(e.created_at),
                e.actor_label,
                e.action,
                e.resource_type,
                e.resource_id,
                e.details,
                e.ip_address,
                e.entry_hash,
            ]
        )
    _audit(db, ctx, "audit.exported", "audit", None, days=days)
    db.commit()
    return Response(
        buf.getvalue(),
        media_type="text/csv",
        headers={"Content-Disposition": 'attachment; filename="audit-log.csv"'},
    )
