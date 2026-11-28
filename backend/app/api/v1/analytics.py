"""Dashboard metrics: identities, MFA adoption, privileged access, dormancy, failures."""

from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, Query
from sqlalchemy import Integer, cast, func, select
from sqlalchemy.orm import Session

from app.api.deps import OrgContext, org_scope
from app.api.v1.common import iso
from app.core.db import get_db
from app.iam import policy
from app.models import (
    AccessGrant,
    AccessRequest,
    AccessReview,
    AccessReviewItem,
    Application,
    ChangeApproval,
    Department,
    Entitlement,
    Finding,
    Identity,
    PrivilegedRequest,
    ProvisioningJob,
    SecurityEvent,
)
from app.security.rbac import Perm

router = APIRouter(prefix="/analytics", tags=["Analytics"])

LIVE = ("active", "invited", "locked")


@router.get("/overview")
def overview(
    days: int = Query(30, ge=1, le=365),
    ctx: OrgContext = Depends(org_scope(Perm.ANALYTICS_READ)),
    db: Session = Depends(get_db),
):
    org = ctx.org_id
    now = datetime.now(UTC)
    since = now - timedelta(days=days)
    values = policy.effective(db, org)
    db.commit()

    def count(stmt) -> int:
        return db.scalar(stmt) or 0

    people = (
        select(func.count())
        .select_from(Identity)
        .where(Identity.organisation_id == org, Identity.identity_type != "service")
    )
    total = count(select(func.count()).select_from(Identity).where(Identity.organisation_id == org))
    live = count(people.where(Identity.status.in_(LIVE)))
    active = count(people.where(Identity.status == "active"))
    mfa = count(people.where(Identity.status.in_(LIVE), Identity.mfa_enrolled.is_(True)))
    passkeys = count(people.where(Identity.status.in_(LIVE), Identity.passkey_enrolled.is_(True)))
    privileged = count(people.where(Identity.status.in_(LIVE), Identity.privileged.is_(True)))
    privileged_mfa = count(
        people.where(
            Identity.status.in_(LIVE),
            Identity.privileged.is_(True),
            Identity.mfa_enrolled.is_(True),
        )
    )
    dormant_cut = now - timedelta(days=values["dormant_days"])
    dormant = count(
        people.where(
            Identity.status.in_(LIVE),
            func.coalesce(Identity.last_login_at, Identity.created_at) < dormant_cut,
        )
    )
    failed = count(
        select(func.count())
        .select_from(SecurityEvent)
        .where(
            SecurityEvent.organisation_id == org,
            SecurityEvent.category == "login_failed",
            SecurityEvent.occurred_at >= since,
        )
    )
    logins = count(
        select(func.count())
        .select_from(SecurityEvent)
        .where(
            SecurityEvent.organisation_id == org,
            SecurityEvent.category == "login",
            SecurityEvent.occurred_at >= since,
        )
    )
    pending_review_items = count(
        select(func.count())
        .select_from(AccessReviewItem)
        .join(AccessReview, AccessReview.id == AccessReviewItem.review_id)
        .where(
            AccessReview.organisation_id == org,
            AccessReview.status == "active",
            AccessReviewItem.decision == "pending",
        )
    )
    review_items = count(
        select(func.count())
        .select_from(AccessReviewItem)
        .join(AccessReview, AccessReview.id == AccessReviewItem.review_id)
        .where(AccessReview.organisation_id == org, AccessReview.status == "active")
    )
    orphaned = count(
        select(func.count())
        .select_from(Finding)
        .where(
            Finding.organisation_id == org,
            Finding.kind == "orphaned_account",
            Finding.status.in_(("open", "acknowledged")),
        )
    )
    prov_fail = count(
        select(func.count())
        .select_from(ProvisioningJob)
        .where(
            ProvisioningJob.organisation_id == org, ProvisioningJob.status.in_(("failed", "dead"))
        )
    )
    prov_manual = count(
        select(func.count())
        .select_from(ProvisioningJob)
        .where(
            ProvisioningJob.organisation_id == org,
            ProvisioningJob.status == "awaiting_confirmation",
        )
    )
    findings_by_sev = dict(
        db.execute(
            select(Finding.severity, func.count())
            .where(Finding.organisation_id == org, Finding.status.in_(("open", "acknowledged")))
            .group_by(Finding.severity)
        ).all()
    )
    incidents = count(
        select(func.count())
        .select_from(Finding)
        .where(Finding.organisation_id == org, Finding.status == "incident")
    )
    pending_requests = count(
        select(func.count())
        .select_from(AccessRequest)
        .where(AccessRequest.organisation_id == org, AccessRequest.status == "pending")
    )
    active_elevations = count(
        select(func.count())
        .select_from(PrivilegedRequest)
        .where(PrivilegedRequest.organisation_id == org, PrivilegedRequest.status == "active")
    )
    pending_elevations = count(
        select(func.count())
        .select_from(PrivilegedRequest)
        .where(PrivilegedRequest.organisation_id == org, PrivilegedRequest.status == "pending")
    )
    pending_changes = count(
        select(func.count())
        .select_from(ChangeApproval)
        .where(ChangeApproval.organisation_id == org, ChangeApproval.status == "pending")
    )
    by_status = dict(
        db.execute(
            select(Identity.status, func.count())
            .where(Identity.organisation_id == org)
            .group_by(Identity.status)
        ).all()
    )
    by_type = dict(
        db.execute(
            select(Identity.identity_type, func.count())
            .where(Identity.organisation_id == org, Identity.status != "deactivated")
            .group_by(Identity.identity_type)
        ).all()
    )
    apps = count(
        select(func.count())
        .select_from(Application)
        .where(Application.organisation_id == org, Application.protocol != "system")
    )

    day = func.date_trunc("day", SecurityEvent.occurred_at)
    trend_rows = db.execute(
        select(
            day,
            func.sum(cast(SecurityEvent.category == "login", Integer)),
            func.sum(cast(SecurityEvent.category == "login_failed", Integer)),
            func.sum(cast(SecurityEvent.risk_score >= 25, Integer)),
        )
        .where(SecurityEvent.organisation_id == org, SecurityEvent.occurred_at >= since)
        .group_by(day)
        .order_by(day)
    ).all()
    leavers = count(
        select(func.count())
        .select_from(Identity)
        .where(Identity.organisation_id == org, Identity.deactivated_at >= since)
    )
    joiners = count(
        select(func.count())
        .select_from(Identity)
        .where(Identity.organisation_id == org, Identity.created_at >= since)
    )

    return {
        "period_days": days,
        "identities": {
            "total": total,
            "people": live,
            "active": active,
            "by_status": by_status,
            "by_type": by_type,
        },
        "mfa": {
            "enrolled": mfa,
            "eligible": live,
            "adoption": round(mfa / live * 100, 1) if live else 0.0,
            "passkeys": passkeys,
            "requirement": values["mfa_requirement"],
        },
        "privileged": {
            "identities": privileged,
            "with_mfa": privileged_mfa,
            "active_elevations": active_elevations,
            "pending_elevations": pending_elevations,
        },
        "dormant": {"count": dormant, "threshold_days": values["dormant_days"]},
        "sign_ins": {
            "successful": logins,
            "failed": failed,
            "failure_rate": round(failed / (logins + failed) * 100, 1) if logins + failed else 0.0,
        },
        "reviews": {
            "pending_items": pending_review_items,
            "total_items": review_items,
            "completion": round((review_items - pending_review_items) / review_items * 100, 1)
            if review_items
            else 100.0,
        },
        "orphaned_accounts": orphaned,
        "provisioning": {"failures": prov_fail, "awaiting_confirmation": prov_manual},
        "findings": {
            "by_severity": findings_by_sev,
            "open": sum(findings_by_sev.values()),
            "confirmed_incidents": incidents,
        },
        "approvals": {"access_requests": pending_requests, "changes": pending_changes},
        "lifecycle": {"joiners": joiners, "leavers": leavers},
        "applications": apps,
        "trend": [
            {
                "date": d.date().isoformat(),
                "sign_ins": int(s or 0),
                "failed": int(f or 0),
                "risky": int(r or 0),
            }
            for d, s, f, r in trend_rows
        ],
        "engine": {"state": ctx.organisation.engine_state, "error": ctx.organisation.engine_error},
        "generated_at": iso(now),
    }


@router.get("/mfa-adoption")
def mfa_adoption(
    ctx: OrgContext = Depends(org_scope(Perm.ANALYTICS_READ)), db: Session = Depends(get_db)
):
    rows = db.execute(
        select(
            Department.name,
            func.count(Identity.id),
            func.sum(cast(Identity.mfa_enrolled, Integer)),
            func.sum(cast(Identity.passkey_enrolled, Integer)),
        )
        .select_from(Identity)
        .outerjoin(Department, Department.id == Identity.department_id)
        .where(
            Identity.organisation_id == ctx.org_id,
            Identity.status.in_(LIVE),
            Identity.identity_type != "service",
        )
        .group_by(Department.name)
        .order_by(Department.name)
    ).all()
    return [
        {
            "department": name or "No department",
            "people": n,
            "enrolled": int(m or 0),
            "passkeys": int(p or 0),
            "adoption": round(int(m or 0) / n * 100, 1) if n else 0.0,
        }
        for name, n, m, p in rows
    ]


@router.get("/privileged-access")
def privileged_access(
    ctx: OrgContext = Depends(org_scope(Perm.ANALYTICS_READ)), db: Session = Depends(get_db)
):
    standing = db.execute(
        select(Identity, func.count(AccessGrant.id))
        .join(AccessGrant, AccessGrant.identity_id == Identity.id)
        .join(Entitlement, Entitlement.id == AccessGrant.entitlement_id)
        .where(
            Identity.organisation_id == ctx.org_id,
            AccessGrant.status == "active",
            Entitlement.privileged.is_(True),
        )
        .group_by(Identity.id)
        .order_by(func.count(AccessGrant.id).desc())
        .limit(50)
    ).all()
    since = datetime.now(UTC) - timedelta(days=90)
    elevations = dict(
        db.execute(
            select(PrivilegedRequest.status, func.count())
            .where(
                PrivilegedRequest.organisation_id == ctx.org_id,
                PrivilegedRequest.created_at >= since,
            )
            .group_by(PrivilegedRequest.status)
        ).all()
    )
    return {
        "standing": [
            {
                "id": str(i.id),
                "name": i.display_name,
                "email": i.email,
                "mfa": i.mfa_enrolled,
                "privileged_entitlements": n,
                "last_login_at": iso(i.last_login_at),
            }
            for i, n in standing
        ],
        "elevations_90d": elevations,
    }


@router.get("/dormant-identities")
def dormant(
    ctx: OrgContext = Depends(org_scope(Perm.ANALYTICS_READ)), db: Session = Depends(get_db)
):
    values = policy.effective(db, ctx.org_id)
    cut = datetime.now(UTC) - timedelta(days=values["dormant_days"])
    rows = db.scalars(
        select(Identity)
        .where(
            Identity.organisation_id == ctx.org_id,
            Identity.status.in_(LIVE),
            Identity.identity_type != "service",
            func.coalesce(Identity.last_login_at, Identity.created_at) < cut,
        )
        .order_by(func.coalesce(Identity.last_login_at, Identity.created_at))
        .limit(200)
    )
    return [
        {
            "id": str(i.id),
            "name": i.display_name,
            "email": i.email,
            "privileged": i.privileged,
            "last_login_at": iso(i.last_login_at),
            "created_at": iso(i.created_at),
        }
        for i in rows
    ]


@router.get("/provisioning-failures")
def provisioning_failures(
    ctx: OrgContext = Depends(org_scope(Perm.ANALYTICS_READ)), db: Session = Depends(get_db)
):
    rows = db.execute(
        select(Application.name, ProvisioningJob.status, func.count())
        .select_from(ProvisioningJob)
        .outerjoin(Application, Application.id == ProvisioningJob.application_id)
        .where(
            ProvisioningJob.organisation_id == ctx.org_id,
            ProvisioningJob.status.in_(("failed", "dead", "awaiting_confirmation")),
        )
        .group_by(Application.name, ProvisioningJob.status)
    ).all()
    return [{"application": a or "Sign-in service", "status": s, "count": n} for a, s, n in rows]
