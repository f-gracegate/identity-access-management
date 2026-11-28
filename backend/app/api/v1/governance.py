"""Access requests, approvals and access review campaigns."""

import csv
import io
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

from fastapi import APIRouter, Depends
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import OrgContext, org_scope
from app.api.v1.common import Paging, identity_brief, iso, owned, user_brief
from app.billing.service import ensure_feature
from app.core.db import get_db
from app.core.errors import APIError
from app.iam import governance
from app.models import (
    AccessRequest,
    AccessReview,
    AccessReviewItem,
    AccessRole,
    Application,
    Department,
    Entitlement,
    Identity,
)
from app.security.rbac import Perm
from app.services import audit

router = APIRouter(tags=["Governance"])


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


# --- Access requests -----------------------------------------------------------------------------


class RequestBody(BaseModel):
    identity_id: uuid.UUID
    kind: Literal["role", "entitlement"]
    target_id: uuid.UUID
    justification: str = Field(min_length=10, max_length=1000)
    duration_days: int | None = Field(default=None, ge=1, le=3650)


class Decision(BaseModel):
    approve: bool
    comment: str | None = Field(default=None, max_length=500)


def request_out(db: Session, r: AccessRequest, user_id: uuid.UUID | None = None) -> dict[str, Any]:
    if r.kind == "role":
        role = db.get(AccessRole, r.access_role_id)
        target = {
            "type": "role",
            "id": str(role.id),
            "name": role.name,
            "privileged": role.privileged,
        }
    else:
        ent = db.get(Entitlement, r.entitlement_id)
        app = db.get(Application, ent.application_id)
        target = {
            "type": "entitlement",
            "id": str(ent.id),
            "name": f"{app.name}: {ent.name}",
            "privileged": ent.privileged,
            "application": app.name,
        }
    identity = db.get(Identity, r.identity_id)
    steps = governance.steps_for(db, "access", r.id)
    current = next((s for s in steps if s.step == r.current_step), None)
    return {
        "id": str(r.id),
        "status": r.status,
        "kind": r.kind,
        "target": target,
        "identity": identity_brief(db.get(Identity, r.identity_id)),
        "requested_by": user_brief(db, r.requested_by_user_id)
        or identity_brief(
            db.get(Identity, r.requested_by_identity_id) if r.requested_by_identity_id else None
        ),
        "justification": r.justification,
        "duration_days": r.duration_days,
        "sod_conflicts": r.sod_conflicts,
        "current_step": r.current_step,
        "steps": [
            {
                "step": s.step,
                "approver_type": s.approver_type,
                "decision": s.decision,
                "approvers": [user_brief(db, uuid.UUID(u)) for u in s.approver_user_ids],
                "decided_by": user_brief(db, s.decided_by),
                "decided_at": iso(s.decided_at),
                "comment": s.comment,
            }
            for s in steps
        ],
        "can_decide": bool(
            r.status == "pending"
            and current
            and user_id
            and user_id not in (r.requested_by_user_id, identity.user_id)
            and governance.can_decide_step(db, r.organisation_id, current, user_id)
        ),
        "created_at": iso(r.created_at),
        "decided_at": iso(r.decided_at),
        "expires_at": iso(r.expires_at),
    }


@router.get("/access-requests")
def list_requests(
    status: str | None = None,
    mine: bool = False,
    to_approve: bool = False,
    identity_id: uuid.UUID | None = None,
    paging: Paging = Depends(),
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REQUESTS_CREATE)),
    db: Session = Depends(get_db),
):
    stmt = select(AccessRequest).where(AccessRequest.organisation_id == ctx.org_id)
    if status:
        stmt = stmt.where(AccessRequest.status.in_(status.split(",")))
    if mine:
        stmt = stmt.where(AccessRequest.requested_by_user_id == ctx.user.id)
    if identity_id:
        stmt = stmt.where(AccessRequest.identity_id == identity_id)
    if to_approve:
        pending = [
            r
            for r in db.scalars(
                stmt.where(AccessRequest.status == "pending").order_by(AccessRequest.created_at)
            )
        ]
        mine_to_decide = [r for r in pending if request_out(db, r, ctx.user.id)["can_decide"]]
        return paging.out(
            [request_out(db, r, ctx.user.id) for r in mine_to_decide], len(mine_to_decide)
        )
    rows, total = paging.apply(db, stmt.order_by(AccessRequest.created_at.desc()))
    return paging.out([request_out(db, r[0], ctx.user.id) for r in rows], total)


@router.post("/access-requests", status_code=201)
def create_request(
    body: RequestBody,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REQUESTS_CREATE)),
    db: Session = Depends(get_db),
):
    ensure_feature(db, ctx.org_id, "governance")
    identity = owned(db, Identity, body.identity_id, ctx.org_id, "Identity")
    req = governance.create_request(
        db,
        identity,
        kind=body.kind,
        target_id=body.target_id,
        justification=body.justification,
        duration_days=body.duration_days,
        requested_by_user=ctx.user,
    )
    _audit(
        db,
        ctx,
        "access_request.created",
        "access_request",
        req.id,
        identity=identity.email,
        kind=body.kind,
        status=req.status,
    )
    db.commit()
    return request_out(db, req, ctx.user.id)


@router.get("/access-requests/{request_id}")
def get_request(
    request_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REQUESTS_CREATE)),
    db: Session = Depends(get_db),
):
    return request_out(db, owned(db, AccessRequest, request_id, ctx.org_id, "Request"), ctx.user.id)


@router.post("/access-requests/{request_id}/decide")
def decide(
    request_id: uuid.UUID,
    body: Decision,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REQUESTS_APPROVE)),
    db: Session = Depends(get_db),
):
    req = owned(db, AccessRequest, request_id, ctx.org_id, "Request")
    governance.decide_request(db, req, ctx.user, body.approve, body.comment)
    _audit(
        db,
        ctx,
        "access_request.approved" if body.approve else "access_request.rejected",
        "access_request",
        req.id,
        status=req.status,
        comment=body.comment,
    )
    db.commit()
    return request_out(db, req, ctx.user.id)


@router.post("/access-requests/{request_id}/approve")
def approve(
    request_id: uuid.UUID,
    body: Decision | None = None,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REQUESTS_APPROVE)),
    db: Session = Depends(get_db),
):
    return decide(
        request_id, Decision(approve=True, comment=body.comment if body else None), ctx, db
    )


@router.post("/access-requests/{request_id}/reject")
def reject(
    request_id: uuid.UUID,
    body: Decision,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REQUESTS_APPROVE)),
    db: Session = Depends(get_db),
):
    return decide(request_id, Decision(approve=False, comment=body.comment), ctx, db)


@router.post("/access-requests/{request_id}/cancel")
def cancel(
    request_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REQUESTS_CREATE)),
    db: Session = Depends(get_db),
):
    req = owned(db, AccessRequest, request_id, ctx.org_id, "Request")
    governance.cancel_request(db, req, ctx.user.id, None)
    _audit(db, ctx, "access_request.cancelled", "access_request", req.id)
    db.commit()
    return request_out(db, req, ctx.user.id)


# --- Access reviews ------------------------------------------------------------------------------


class ReviewBody(BaseModel):
    name: str = Field(min_length=3, max_length=160)
    scope: Literal["all", "department", "application", "privileged"]
    scope_id: uuid.UUID | None = None
    reviewer_mode: Literal["manager", "app_owner", "specific"] = "manager"
    reviewer_user_id: uuid.UUID | None = None
    due_in_days: int = Field(default=14, ge=1, le=120)
    auto_revoke: bool = True
    recurrence_days: int | None = Field(default=None, ge=30, le=365)
    start_now: bool = True


class ItemDecision(BaseModel):
    decision: Literal["keep", "revoke"]
    comment: str | None = Field(default=None, max_length=500)


class BulkDecision(BaseModel):
    item_ids: list[uuid.UUID] = Field(min_length=1, max_length=500)
    decision: Literal["keep", "revoke"]
    comment: str | None = Field(default=None, max_length=500)


class Reassign(BaseModel):
    item_ids: list[uuid.UUID] = Field(min_length=1, max_length=500)
    reviewer_user_id: uuid.UUID


class CompleteBody(BaseModel):
    force: bool = False


def review_out(db: Session, r: AccessReview) -> dict[str, Any]:
    scope_name = None
    if r.scope == "department" and r.scope_id:
        d = db.get(Department, r.scope_id)
        scope_name = d.name if d else None
    elif r.scope == "application" and r.scope_id:
        a = db.get(Application, r.scope_id)
        scope_name = a.name if a else None
    elif r.scope == "identity" and r.scope_id:
        i = db.get(Identity, r.scope_id)
        scope_name = i.display_name if i else None
    return {
        "id": str(r.id),
        "name": r.name,
        "scope": r.scope,
        "scope_id": str(r.scope_id) if r.scope_id else None,
        "scope_name": scope_name,
        "reviewer_mode": r.reviewer_mode,
        "reviewer": user_brief(db, r.reviewer_user_id),
        "auto_revoke": r.auto_revoke,
        "recurrence_days": r.recurrence_days,
        "status": r.status,
        "due_at": iso(r.due_at),
        "started_at": iso(r.started_at),
        "completed_at": iso(r.completed_at),
        "completed_by": user_brief(db, r.completed_by),
        "overdue": r.status == "active" and r.due_at < datetime.now(UTC),
        "reason": r.reason,
        "summary": governance.review_summary(db, r),
        "created_at": iso(r.created_at),
    }


def item_out(db: Session, i: AccessReviewItem) -> dict[str, Any]:
    ent = db.get(Entitlement, i.entitlement_id)
    app = db.get(Application, ent.application_id) if ent else None
    ident = db.get(Identity, i.identity_id)
    return {
        "id": str(i.id),
        "identity": identity_brief(ident)
        | {
            "job_title": ident.job_title,
            "last_login_at": iso(ident.last_login_at),
            "type": ident.identity_type,
        },
        "application": {"id": str(app.id), "name": app.name} if app else None,
        "entitlement": {"id": str(ent.id), "name": ent.name, "privileged": ent.privileged}
        if ent
        else None,
        "sources": i.sources,
        "flags": i.flags,
        "reviewer": user_brief(db, i.reviewer_user_id),
        "decision": i.decision,
        "comment": i.comment,
        "decided_by": user_brief(db, i.decided_by),
        "decided_at": iso(i.decided_at),
        "outcome": i.outcome,
    }


@router.get("/access-reviews")
def list_reviews(
    status: str | None = None,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REVIEWS_APPROVE)),
    db: Session = Depends(get_db),
):
    stmt = select(AccessReview).where(AccessReview.organisation_id == ctx.org_id)
    if status:
        stmt = stmt.where(AccessReview.status.in_(status.split(",")))
    reviews = list(db.scalars(stmt.order_by(AccessReview.created_at.desc())))
    if not ctx.has(Perm.ACCESS_REVIEWS_MANAGE):
        mine = set(
            db.scalars(
                select(AccessReviewItem.review_id).where(
                    AccessReviewItem.reviewer_user_id == ctx.user.id
                )
            )
        )
        reviews = [r for r in reviews if r.id in mine]
    out = []
    for r in reviews:
        o = review_out(db, r)
        o["my_pending"] = len(
            db.scalars(
                select(AccessReviewItem.id).where(
                    AccessReviewItem.review_id == r.id,
                    AccessReviewItem.reviewer_user_id == ctx.user.id,
                    AccessReviewItem.decision == "pending",
                )
            ).all()
        )
        out.append(o)
    return out


@router.post("/access-reviews", status_code=201)
def create_review(
    body: ReviewBody,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REVIEWS_MANAGE)),
    db: Session = Depends(get_db),
):
    ensure_feature(db, ctx.org_id, "governance")
    if body.scope in ("department", "application") and not body.scope_id:
        raise APIError(422, "scope_required", f"Choose the {body.scope} to review.")
    if body.scope == "department":
        owned(db, Department, body.scope_id, ctx.org_id, "Department")
    if body.scope == "application":
        owned(db, Application, body.scope_id, ctx.org_id, "Application")
    if body.reviewer_mode == "specific" and not body.reviewer_user_id:
        raise APIError(422, "reviewer_required", "Choose the reviewer.")
    r = AccessReview(
        organisation_id=ctx.org_id,
        name=body.name.strip(),
        scope=body.scope,
        scope_id=body.scope_id if body.scope in ("department", "application") else None,
        reviewer_mode=body.reviewer_mode,
        reviewer_user_id=body.reviewer_user_id,
        auto_revoke=body.auto_revoke,
        recurrence_days=body.recurrence_days,
        status="draft",
        due_at=datetime.now(UTC) + timedelta(days=body.due_in_days),
        created_by=ctx.user.id,
    )
    db.add(r)
    db.flush()
    if body.start_now:
        governance.start_review(db, r, ctx.user)
    _audit(
        db,
        ctx,
        "access_review.created",
        "access_review",
        r.id,
        name=r.name,
        scope=r.scope,
        status=r.status,
    )
    db.commit()
    return review_out(db, r)


@router.get("/access-reviews/{review_id}")
def get_review(
    review_id: uuid.UUID,
    mine: bool = False,
    decision: str | None = None,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REVIEWS_APPROVE)),
    db: Session = Depends(get_db),
):
    r = owned(db, AccessReview, review_id, ctx.org_id, "Review")
    stmt = select(AccessReviewItem).where(AccessReviewItem.review_id == r.id)
    if mine or not ctx.has(Perm.ACCESS_REVIEWS_MANAGE):
        stmt = stmt.where(AccessReviewItem.reviewer_user_id == ctx.user.id)
    if decision:
        stmt = stmt.where(AccessReviewItem.decision.in_(decision.split(",")))
    items = [item_out(db, i) for i in db.scalars(stmt)]
    return review_out(db, r) | {"items": items}


@router.post("/access-reviews/{review_id}/start")
def start(
    review_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REVIEWS_MANAGE)),
    db: Session = Depends(get_db),
):
    r = owned(db, AccessReview, review_id, ctx.org_id, "Review")
    n = governance.start_review(db, r, ctx.user)
    _audit(db, ctx, "access_review.started", "access_review", r.id, items=n)
    db.commit()
    return review_out(db, r)


@router.post("/access-reviews/{review_id}/items/{item_id}")
def decide_item(
    review_id: uuid.UUID,
    item_id: uuid.UUID,
    body: ItemDecision,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REVIEWS_APPROVE)),
    db: Session = Depends(get_db),
):
    item = owned(db, AccessReviewItem, item_id, ctx.org_id, "Item")
    if item.review_id != review_id:
        raise APIError(404, "not_found", "Item not found.")
    governance.decide_item(
        db, item, ctx.user, body.decision, body.comment, ctx.has(Perm.ACCESS_REVIEWS_MANAGE)
    )
    _audit(
        db,
        ctx,
        "access_review.item_decided",
        "access_review",
        review_id,
        item=str(item.id),
        decision=body.decision,
    )
    db.commit()
    return item_out(db, item)


@router.post("/access-reviews/{review_id}/items")
def bulk_decide(
    review_id: uuid.UUID,
    body: BulkDecision,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REVIEWS_APPROVE)),
    db: Session = Depends(get_db),
):
    done = 0
    for iid in body.item_ids:
        item = owned(db, AccessReviewItem, iid, ctx.org_id, "Item")
        if item.review_id != review_id:
            continue
        governance.decide_item(
            db, item, ctx.user, body.decision, body.comment, ctx.has(Perm.ACCESS_REVIEWS_MANAGE)
        )
        done += 1
    _audit(
        db,
        ctx,
        "access_review.bulk_decided",
        "access_review",
        review_id,
        count=done,
        decision=body.decision,
    )
    db.commit()
    return {"decided": done}


@router.post("/access-reviews/{review_id}/reassign")
def reassign(
    review_id: uuid.UUID,
    body: Reassign,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REVIEWS_MANAGE)),
    db: Session = Depends(get_db),
):
    n = 0
    for iid in body.item_ids:
        item = owned(db, AccessReviewItem, iid, ctx.org_id, "Item")
        identity = db.get(Identity, item.identity_id)
        if (
            item.review_id == review_id
            and item.decision == "pending"
            and identity.user_id != body.reviewer_user_id
        ):
            item.reviewer_user_id = body.reviewer_user_id
            n += 1
    _audit(
        db,
        ctx,
        "access_review.reassigned",
        "access_review",
        review_id,
        count=n,
        reviewer=str(body.reviewer_user_id),
    )
    db.commit()
    return {"reassigned": n}


@router.post("/access-reviews/{review_id}/complete")
def complete(
    review_id: uuid.UUID,
    body: CompleteBody,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REVIEWS_MANAGE)),
    db: Session = Depends(get_db),
):
    r = owned(db, AccessReview, review_id, ctx.org_id, "Review")
    counts = governance.complete_review(db, r, ctx.user, force=body.force)
    _audit(db, ctx, "access_review.completed", "access_review", r.id, **counts)
    db.commit()
    return review_out(db, r) | {"result": counts}


@router.post("/access-reviews/{review_id}/cancel")
def cancel_review(
    review_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REVIEWS_MANAGE)),
    db: Session = Depends(get_db),
):
    r = owned(db, AccessReview, review_id, ctx.org_id, "Review")
    if r.status not in ("draft", "active"):
        raise APIError(409, "invalid_status", "This campaign is already closed.")
    r.status = "cancelled"
    _audit(db, ctx, "access_review.cancelled", "access_review", r.id)
    db.commit()
    return review_out(db, r)


@router.get("/access-reviews/{review_id}/evidence.csv")
def evidence(
    review_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.ACCESS_REVIEWS_APPROVE)),
    db: Session = Depends(get_db),
):
    """Sign-off evidence for auditors: every item, decision, reviewer, time and outcome."""
    r = owned(db, AccessReview, review_id, ctx.org_id, "Review")
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(
        [
            "Campaign",
            r.name,
            "Status",
            r.status,
            "Due",
            iso(r.due_at),
            "Completed",
            iso(r.completed_at),
        ]
    )
    w.writerow([])
    w.writerow(
        [
            "Person",
            "Email",
            "Application",
            "Access",
            "Privileged",
            "Granted through",
            "Flags",
            "Reviewer",
            "Decision",
            "Comment",
            "Decided by",
            "Decided at",
            "Outcome",
        ]
    )
    for i in db.scalars(select(AccessReviewItem).where(AccessReviewItem.review_id == r.id)):
        o = item_out(db, i)
        w.writerow(
            [
                o["identity"]["name"],
                o["identity"]["email"],
                (o["application"] or {}).get("name"),
                (o["entitlement"] or {}).get("name"),
                (o["entitlement"] or {}).get("privileged"),
                "; ".join(s.get("label", "") for s in o["sources"]),
                ", ".join(o["flags"]),
                (o["reviewer"] or {}).get("name"),
                o["decision"],
                o["comment"],
                (o["decided_by"] or {}).get("name"),
                o["decided_at"],
                o["outcome"],
            ]
        )
    _audit(db, ctx, "access_review.evidence_exported", "access_review", r.id)
    db.commit()
    return Response(
        buf.getvalue(),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="access-review-{r.id}.csv"'},
    )
