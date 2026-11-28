"""Access-risk findings and the detectors that keep them current.

A finding is a risk indicator (a dormant account, missing MFA, a burst of failed sign-ins),
never proof of compromise. Detectors resolve their own findings automatically when the
condition clears; only a person can escalate a finding to a confirmed incident.
"""

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.iam import access, policy
from app.models import (
    AccessGrant,
    Application,
    ApplicationAccount,
    Entitlement,
    Finding,
    Identity,
    Membership,
    Notification,
    Organisation,
    ProvisioningJob,
    ServiceAccount,
)
from app.security.rbac import Perm, permissions_for
from app.services import webhooks

SEVERITY_ORDER = {"info": 0, "low": 1, "medium": 2, "high": 3, "critical": 4}

FINDING_LABELS = {
    "dormant_identity": "Dormant identity",
    "orphaned_account": "Orphaned account",
    "mfa_not_enrolled": "MFA not set up",
    "privileged_without_mfa": "Privileged access without MFA",
    "excessive_access": "Excessive access",
    "unused_access": "Unused access",
    "sod_violation": "Separation-of-duties conflict",
    "failed_login_burst": "Repeated failed sign-ins",
    "new_location": "Sign-in from a new network",
    "unexpected_country": "Sign-in from an unexpected country",
    "impossible_travel": "Impossible travel",
    "login_while_deactivated": "Sign-in by an offboarded identity",
    "privileged_off_hours": "Privileged sign-in outside expected hours",
    "provisioning_failure": "Provisioning failure",
    "stale_service_secret": "Service account secret overdue for rotation",
    "break_glass_used": "Emergency access used",
    "no_manager": "No active manager",
    "account_locked": "Account locked after failed sign-ins",
    "review_overdue": "Access review overdue",
}


def notify_admins(
    db: Session,
    org_id: uuid.UUID,
    perm: Perm,
    kind: str,
    severity: str,
    title: str,
    body: str,
    link: str | None = None,
    exclude: set[uuid.UUID] | None = None,
) -> int:
    from app.models import ConsoleRole

    custom = {
        r.key: r.permissions
        for r in db.scalars(select(ConsoleRole).where(ConsoleRole.organisation_id == org_id))
    }
    count = 0
    for m in db.scalars(
        select(Membership).where(
            Membership.organisation_id == org_id, Membership.status == "active"
        )
    ):
        if exclude and m.user_id in exclude:
            continue
        if perm in permissions_for(m.role, custom):
            db.add(
                Notification(
                    user_id=m.user_id,
                    organisation_id=org_id,
                    kind=kind,
                    severity=severity,
                    title=title[:200],
                    body=body[:1000],
                    link=link,
                )
            )
            count += 1
    return count


def raise_finding(
    db: Session,
    org_id: uuid.UUID,
    kind: str,
    severity: str,
    title: str,
    description: str,
    *,
    key: str,
    identity: Identity | None = None,
    application: Application | None = None,
    recommendation: str | None = None,
    evidence: dict[str, Any] | None = None,
    notify: bool = True,
) -> Finding:
    now = datetime.now(UTC)
    existing = db.scalar(
        select(Finding).where(
            Finding.organisation_id == org_id,
            Finding.dedupe_key == key,
            Finding.status.in_(("open", "acknowledged")),
        )
    )
    if existing is not None:
        existing.last_seen_at = now
        existing.occurrences += 1
        existing.description = description[:1000]
        if SEVERITY_ORDER[severity] > SEVERITY_ORDER[existing.severity]:
            existing.severity = severity
        if evidence:
            existing.evidence = (existing.evidence or {}) | evidence
        return existing
    f = Finding(
        organisation_id=org_id,
        kind=kind,
        severity=severity,
        title=title[:200],
        description=description[:1000],
        recommendation=recommendation,
        dedupe_key=key,
        identity_id=identity.id if identity else None,
        application_id=application.id if application else None,
        evidence=evidence or {},
        first_seen_at=now,
        last_seen_at=now,
    )
    db.add(f)
    db.flush()
    if notify and SEVERITY_ORDER[severity] >= SEVERITY_ORDER["high"]:
        notify_admins(
            db,
            org_id,
            Perm.FINDINGS_MANAGE,
            "finding",
            severity,
            title,
            description,
            link=f"/findings/{f.id}",
        )
        webhooks.emit(
            db,
            org_id,
            "finding.created",
            {"finding_id": str(f.id), "kind": kind, "severity": severity, "title": title},
        )
    return f


def _resolve_missing(db: Session, org_id: uuid.UUID, kind: str, keep_keys: set[str]) -> int:
    now = datetime.now(UTC)
    n = 0
    for f in db.scalars(
        select(Finding).where(
            Finding.organisation_id == org_id,
            Finding.kind == kind,
            Finding.status.in_(("open", "acknowledged")),
        )
    ):
        if f.dedupe_key not in keep_keys:
            f.status = "resolved"
            f.resolved_at = now
            f.resolution_note = "Resolved automatically: the condition no longer applies."
            n += 1
    return n


def run_detectors(db: Session, org: Organisation) -> dict[str, int]:
    values = policy.effective(db, org.id)
    now = datetime.now(UTC)
    counts: dict[str, int] = {}
    identities = list(db.scalars(select(Identity).where(Identity.organisation_id == org.id)))
    live = [
        i
        for i in identities
        if i.status in ("active", "invited", "locked") and i.identity_type != "service"
    ]

    # Dormant identities
    keys = set()
    cutoff = now - timedelta(days=values["dormant_days"])
    for i in live:
        last = i.last_login_at or i.created_at
        if last < cutoff:
            k = f"dormant:{i.id}"
            keys.add(k)
            days = (now - last).days
            raise_finding(
                db,
                org.id,
                "dormant_identity",
                "high" if i.privileged else "medium",
                f"{i.display_name} has not signed in for {days} days",
                (
                    "Never signed in since the account was created"
                    if not i.last_login_at
                    else f"Last sign-in {i.last_login_at:%d %b %Y}"
                )
                + f"; the policy threshold is {values['dormant_days']} days.",
                recommendation=(
                    "Confirm with their manager, then suspend or offboard if no longer needed."
                ),
                key=k,
                identity=i,
                evidence={
                    "last_login_at": i.last_login_at.isoformat() if i.last_login_at else None
                },
                notify=False,
            )
    counts["dormant_identity"] = len(keys)
    _resolve_missing(db, org.id, "dormant_identity", keys)

    # MFA enrolment
    mfa_keys, priv_keys = set(), set()
    level = values["mfa_requirement"]
    for i in live:
        if i.mfa_enrolled:
            continue
        if i.privileged:
            k = f"priv-nomfa:{i.id}"
            priv_keys.add(k)
            raise_finding(
                db,
                org.id,
                "privileged_without_mfa",
                "high",
                f"{i.display_name} holds privileged access without MFA",
                "Privileged access should always be protected by an authenticator app or passkey.",
                recommendation=(
                    "Require MFA enrolment at next sign-in, or remove the privileged access."
                ),
                key=k,
                identity=i,
                notify=False,
            )
        elif level == "everyone" and i.created_at < now - timedelta(days=7):
            k = f"nomfa:{i.id}"
            mfa_keys.add(k)
            raise_finding(
                db,
                org.id,
                "mfa_not_enrolled",
                "medium",
                f"{i.display_name} has not set up MFA",
                "The organisation requires MFA for everyone and this identity has had more than "
                "a week to enrol.",
                recommendation="Send a reminder or reset their set-up.",
                key=k,
                identity=i,
                notify=False,
            )
    counts["privileged_without_mfa"] = len(priv_keys)
    counts["mfa_not_enrolled"] = len(mfa_keys)
    _resolve_missing(db, org.id, "privileged_without_mfa", priv_keys)
    _resolve_missing(db, org.id, "mfa_not_enrolled", mfa_keys)

    # Separation of duties
    sod_keys = set()
    for i in identities:
        if i.status == "deactivated":
            continue
        for c in access.sod_conflicts(db, i, set()):
            k = f"sod:{c['rule_id']}:{i.id}"
            sod_keys.add(k)
            raise_finding(
                db,
                org.id,
                "sod_violation",
                "high",
                f"{i.display_name} holds conflicting roles",
                f"Rule: {c['rule']}.",
                recommendation="Remove one of the roles or record an approved exception.",
                key=k,
                identity=i,
                evidence=c,
                notify=False,
            )
    counts["sod_violation"] = len(sod_keys)
    _resolve_missing(db, org.id, "sod_violation", sod_keys)

    # Orphaned application accounts: no identity, or the identity was offboarded.
    orphan_keys = set()
    for acct, ident in db.execute(
        select(ApplicationAccount, Identity)
        .outerjoin(Identity, Identity.id == ApplicationAccount.identity_id)
        .where(
            ApplicationAccount.organisation_id == org.id,
            ApplicationAccount.status.in_(("active", "orphaned")),
        )
    ):
        if ident is None or ident.status == "deactivated":
            k = f"orphan:{acct.id}"
            orphan_keys.add(k)
            app = db.get(Application, acct.application_id)
            raise_finding(
                db,
                org.id,
                "orphaned_account",
                "high",
                f"Active account {acct.username} in {app.name} has no valid owner",
                "The account belongs to no current identity, so nobody is accountable for it.",
                recommendation="Disable the account in the application or link it to an identity.",
                key=k,
                application=app,
                notify=False,
            )
    counts["orphaned_account"] = len(orphan_keys)
    _resolve_missing(db, org.id, "orphaned_account", orphan_keys)

    # Unused privileged access (granted over 90 days ago and never used).
    unused_keys = set()
    for g, e, i in db.execute(
        select(AccessGrant, Entitlement, Identity)
        .join(Entitlement, Entitlement.id == AccessGrant.entitlement_id)
        .join(Identity, Identity.id == AccessGrant.identity_id)
        .where(
            AccessGrant.organisation_id == org.id,
            AccessGrant.status == "active",
            Entitlement.privileged.is_(True),
            AccessGrant.last_used_at.is_(None),
            AccessGrant.granted_at < now - timedelta(days=90),
        )
    ):
        k = f"unused:{g.id}"
        unused_keys.add(k)
        raise_finding(
            db,
            org.id,
            "unused_access",
            "low",
            f"{i.display_name} has not used privileged access '{e.name}'",
            "Granted more than 90 days ago with no recorded use.",
            recommendation="Remove standing privileged access; use time-limited elevation instead.",
            key=k,
            identity=i,
            notify=False,
        )
    counts["unused_access"] = len(unused_keys)
    _resolve_missing(db, org.id, "unused_access", unused_keys)

    # Excessive access: far more entitlements than peers in the same department.
    excessive_keys = set()
    counts_by_identity = dict(
        db.execute(
            select(AccessGrant.identity_id, func.count())
            .where(AccessGrant.organisation_id == org.id, AccessGrant.status == "active")
            .group_by(AccessGrant.identity_id)
        ).all()
    )
    by_dept: dict[Any, list[int]] = {}
    for i in live:
        by_dept.setdefault(i.department_id, []).append(counts_by_identity.get(i.id, 0))
    for i in live:
        peers = sorted(by_dept.get(i.department_id, []))
        if len(peers) < 4:
            continue
        median = peers[len(peers) // 2]
        mine = counts_by_identity.get(i.id, 0)
        if mine >= max(6, median * 2 + 2):
            k = f"excessive:{i.id}"
            excessive_keys.add(k)
            raise_finding(
                db,
                org.id,
                "excessive_access",
                "medium",
                f"{i.display_name} has much more access than their peers",
                f"{mine} entitlements against a department median of {median}.",
                recommendation="Review their access in the next certification campaign.",
                key=k,
                identity=i,
                notify=False,
            )
    counts["excessive_access"] = len(excessive_keys)
    _resolve_missing(db, org.id, "excessive_access", excessive_keys)

    # Service account secrets overdue for rotation.
    stale_keys = set()
    for sa in db.scalars(
        select(ServiceAccount).where(
            ServiceAccount.organisation_id == org.id, ServiceAccount.status == "active"
        )
    ):
        rotated = sa.secret_rotated_at or sa.created_at
        if rotated < now - timedelta(days=sa.rotation_days):
            k = f"stale-secret:{sa.id}"
            stale_keys.add(k)
            raise_finding(
                db,
                org.id,
                "stale_service_secret",
                "medium",
                f"Rotate the secret of service account {sa.name}",
                f"Last rotated {rotated:%d %b %Y}; the rotation period is {sa.rotation_days} days.",
                key=k,
                notify=False,
            )
    counts["stale_service_secret"] = len(stale_keys)
    _resolve_missing(db, org.id, "stale_service_secret", stale_keys)

    # Provisioning jobs that gave up.
    prov_keys = set()
    for job in db.scalars(
        select(ProvisioningJob).where(
            ProvisioningJob.organisation_id == org.id,
            ProvisioningJob.status == "dead",
            ProvisioningJob.created_at > now - timedelta(days=30),
        )
    ):
        k = f"prov:{job.id}"
        prov_keys.add(k)
        app = db.get(Application, job.application_id) if job.application_id else None
        ident = db.get(Identity, job.identity_id) if job.identity_id else None
        raise_finding(
            db,
            org.id,
            "provisioning_failure",
            "high" if "disable" in job.operation or job.operation == "revoke" else "medium",
            f"Could not {job.operation.replace('.', ' ')}"
            + (f" in {app.name}" if app else "")
            + (f" for {ident.display_name}" if ident else ""),
            (job.last_error or "The change failed after every retry.")[:900],
            recommendation="Fix the connection, then retry the job from Provisioning.",
            key=k,
            identity=ident,
            application=app,
            notify=False,
        )
    counts["provisioning_failure"] = len(prov_keys)
    _resolve_missing(db, org.id, "provisioning_failure", prov_keys)
    return counts


def run_all(db: Session) -> int:
    from app.core.db import system_context

    total = 0
    with system_context(db):
        for org in db.scalars(
            select(Organisation).where(
                Organisation.deleted_at.is_(None), Organisation.status == "active"
            )
        ):
            total += sum(run_detectors(db, org).values())
    return total
