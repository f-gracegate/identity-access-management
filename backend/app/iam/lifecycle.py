"""Joiner, mover and leaver workflows, plus suspension and credential resets."""

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.core.errors import APIError
from app.engine import EngineError, get_engine
from app.engine.base import (
    ACTION_CONFIGURE_TOTP,
    ACTION_UPDATE_PASSWORD,
    MFA_CREDENTIAL_TYPES,
    PASSKEY_CREDENTIAL_TYPES,
)
from app.iam import access, policy, provisioning
from app.models import (
    AccessGrant,
    AccessRequest,
    AccessReview,
    AccessReviewItem,
    AccessRole,
    Application,
    DirectEntitlement,
    Entitlement,
    GroupMember,
    Identity,
    LifecycleEvent,
    Organisation,
    PrivilegedRequest,
    ProvisioningJob,
    RoleAssignment,
    ServiceAccount,
    User,
)
from app.services import webhooks

MOVER_FIELDS = ("department_id", "job_title", "location", "manager_id", "identity_type")


def log(
    db: Session,
    identity: Identity,
    event_type: str,
    summary: str,
    *,
    actor: User | None = None,
    actor_label: str | None = None,
    details: dict[str, Any] | None = None,
) -> None:
    db.add(
        LifecycleEvent(
            organisation_id=identity.organisation_id,
            identity_id=identity.id,
            event_type=event_type,
            summary=summary[:300],
            details=details or {},
            actor_id=actor.id if actor else None,
            actor_label=actor_label or (actor.email if actor else "System"),
        )
    )


def mfa_required_for(db: Session, identity: Identity) -> bool:
    level = policy.effective(db, identity.organisation_id)["mfa_requirement"]
    if identity.identity_type == "service":
        return False
    return level == "everyone" or (level == "privileged" and identity.privileged)


def _initial_actions(db: Session, identity: Identity, temp_password: bool) -> list[str]:
    actions = [ACTION_UPDATE_PASSWORD]
    if mfa_required_for(db, identity):
        actions.append(ACTION_CONFIGURE_TOTP)
    return actions


def create_identity(
    db: Session,
    org: Organisation,
    data: dict[str, Any],
    *,
    actor: User | None = None,
    actor_label: str | None = None,
    setup: str = "email",
    source: str = "manual",
) -> tuple[Identity, str | None]:
    """Joiner. ``setup`` is ``email`` (engine sends a set-up link), ``temporary_password``
    (returned once to the caller) or ``none`` (federated or directory sign-in)."""
    email = data["email"].strip().lower()
    if db.scalar(
        select(Identity.id).where(Identity.organisation_id == org.id, Identity.email.ilike(email))
    ):
        raise APIError(409, "identity_exists", "An identity with this email already exists.")
    username = (data.get("username") or email).strip().lower()
    if db.scalar(
        select(Identity.id).where(
            Identity.organisation_id == org.id, Identity.username.ilike(username)
        )
    ):
        raise APIError(409, "username_taken", "That username is already used.")
    if data.get("employee_id") and db.scalar(
        select(Identity.id).where(
            Identity.organisation_id == org.id, Identity.employee_id == data["employee_id"]
        )
    ):
        raise APIError(409, "employee_id_taken", "Another identity has that employee ID.")
    identity = Identity(
        id=uuid.uuid4(),
        organisation_id=org.id,
        email=email,
        username=username,
        first_name=(data.get("first_name") or "").strip(),
        last_name=(data.get("last_name") or "").strip(),
        phone=data.get("phone"),
        employee_id=data.get("employee_id") or None,
        identity_type=data.get("identity_type") or "employee",
        department_id=data.get("department_id"),
        job_title=data.get("job_title"),
        location=data.get("location"),
        manager_id=data.get("manager_id"),
        start_date=data.get("start_date"),
        end_date=data.get("end_date"),
        attributes=data.get("attributes") or {},
        source=source,
        external_id=data.get("external_id"),
        status="invited",
        created_by=actor.id if actor else None,
    )
    if identity.identity_type in ("contractor", "temporary") and identity.end_date is None:
        days = policy.effective(db, org.id)["contractor_max_days"]
        identity.end_date = (datetime.now(UTC) + timedelta(days=days)).date()
    _check_manager(db, identity, identity.manager_id)
    db.add(identity)
    db.flush()
    _link_console_user(db, identity)
    log(
        db,
        identity,
        "joiner",
        f"{identity.display_name} joined as {identity.identity_type}",
        actor=actor,
        actor_label=actor_label,
        details={"source": source},
    )
    access.sync_dynamic_groups(db, identity)
    identity.privileged = access.would_be_privileged(db, identity)

    temp_password = None
    payload: dict[str, Any] = {}
    if setup == "temporary_password":
        temp_password = provisioning.generate_temporary_password()
        payload["temporary_password_encrypted"] = provisioning.protect(temp_password)
        payload["required_actions"] = _initial_actions(db, identity, True)
    elif setup == "email":
        payload["send_setup_email"] = True
        payload["required_actions"] = _initial_actions(db, identity, False)
    elif mfa_required_for(db, identity):
        payload["required_actions"] = [ACTION_CONFIGURE_TOTP]
    provisioning.enqueue(
        db,
        org.id,
        "engine",
        "user.upsert",
        identity=identity,
        payload=payload,
        key=f"create:{identity.id}",
    )
    # Now that the account exists (or is queued), push the joiner's access.
    access.reconcile(db, identity, actor_id=actor.id if actor else None, reason="Joiner")
    webhooks.emit(
        db, org.id, "identity.created", {"identity_id": str(identity.id), "email": identity.email}
    )
    return identity, temp_password


def _check_manager(db: Session, identity: Identity, manager_id: uuid.UUID | None) -> None:
    if manager_id is None:
        return
    if manager_id == identity.id:
        raise APIError(422, "invalid_manager", "An identity can't be their own manager.")
    mgr = db.get(Identity, manager_id)
    if mgr is None or mgr.organisation_id != identity.organisation_id:
        raise APIError(422, "invalid_manager", "Manager not found.")
    # Refuse reporting loops.
    seen = {identity.id}
    cur = mgr
    while cur is not None and cur.manager_id is not None:
        if cur.manager_id in seen:
            raise APIError(422, "invalid_manager", "That would create a reporting loop.")
        seen.add(cur.id)
        cur = db.get(Identity, cur.manager_id)


def _link_console_user(db: Session, identity: Identity) -> None:
    """Link an identity to the console account with the same verified email, if any."""
    from app.models import Membership

    user = db.scalar(select(User).where(User.email == identity.email))
    if user is None:
        return
    member = db.scalar(
        select(Membership).where(
            Membership.organisation_id == identity.organisation_id,
            Membership.user_id == user.id,
            Membership.status == "active",
        )
    )
    if member is not None:
        identity.user_id = user.id


def update_identity(
    db: Session,
    identity: Identity,
    changes: dict[str, Any],
    *,
    actor: User | None = None,
    actor_label: str | None = None,
) -> dict[str, Any]:
    if identity.status == "deactivated":
        raise APIError(409, "identity_deactivated", "Restore the identity before changing it.")
    if "manager_id" in changes:
        _check_manager(db, identity, changes["manager_id"])
    if "email" in changes:
        email = changes["email"].strip().lower()
        clash = db.scalar(
            select(Identity.id).where(
                Identity.organisation_id == identity.organisation_id,
                Identity.email.ilike(email),
                Identity.id != identity.id,
            )
        )
        if clash:
            raise APIError(409, "identity_exists", "An identity with this email already exists.")
        changes["email"] = email
    before = {k: getattr(identity, k) for k in changes}
    held_before = {s.role.id: s for s in access.held_roles(db, identity) if s.via == "rule"}
    for k, v in changes.items():
        setattr(identity, k, v)
    diff = {
        k: {"from": _plain(before[k]), "to": _plain(v)}
        for k, v in changes.items()
        if before[k] != v
    }
    if not diff:
        return {}
    db.flush()
    moved = any(k in MOVER_FIELDS for k in diff)
    if moved:
        log(
            db,
            identity,
            "mover",
            f"{identity.display_name} moved: " + ", ".join(diff),
            actor=actor,
            actor_label=actor_label,
            details=diff,
        )
        _mover_hold(db, identity, held_before, actor)
    else:
        log(
            db,
            identity,
            "profile",
            "Profile updated: " + ", ".join(diff),
            actor=actor,
            actor_label=actor_label,
            details=diff,
        )
    access.reconcile(
        db,
        identity,
        actor_id=actor.id if actor else None,
        reason="Mover" if moved else "Profile change",
    )
    provisioning.enqueue(db, identity.organisation_id, "engine", "user.upsert", identity=identity)
    webhooks.emit(
        db,
        identity.organisation_id,
        "identity.updated",
        {"identity_id": str(identity.id), "changes": list(diff)},
    )
    return diff


def _plain(v: Any) -> Any:
    return str(v) if isinstance(v, uuid.UUID) else (v.isoformat() if hasattr(v, "isoformat") else v)


def _mover_hold(db: Session, identity: Identity, held_before: dict, actor: User | None) -> None:
    """Rule-based roles the mover no longer qualifies for are kept for a short review."""
    values = policy.effective(db, identity.organisation_id)
    still = {s.role.id for s in access.held_roles(db, identity) if s.via == "rule"}
    lost = [s for rid, s in held_before.items() if rid not in still]
    if not lost or not values["mover_review"]:
        return
    until = datetime.now(UTC) + timedelta(days=values["mover_review_days"])
    for s in lost:
        exists = db.scalar(
            select(RoleAssignment).where(
                RoleAssignment.identity_id == identity.id,
                RoleAssignment.access_role_id == s.role.id,
            )
        )
        if exists is None:
            db.add(
                RoleAssignment(
                    organisation_id=identity.organisation_id,
                    identity_id=identity.id,
                    access_role_id=s.role.id,
                    source="mover_hold",
                    expires_at=until,
                    granted_by=actor.id if actor else None,
                )
            )
    db.flush()
    from app.iam import governance

    governance.start_mover_review(db, identity, [s.role for s in lost], until, actor)


def set_status(db: Session, identity: Identity, status: str) -> None:
    identity.status = status


def suspend(
    db: Session,
    identity: Identity,
    reason: str,
    *,
    actor: User | None = None,
    actor_label: str | None = None,
) -> None:
    if identity.status in ("suspended", "deactivated"):
        raise APIError(409, "invalid_status", f"The identity is already {identity.status}.")
    identity.status = "suspended"
    identity.suspended_reason = reason[:300]
    log(db, identity, "suspended", f"Suspended: {reason}", actor=actor, actor_label=actor_label)
    provisioning.enqueue(
        db,
        identity.organisation_id,
        "engine",
        "user.disable",
        identity=identity,
        key=f"suspend:{identity.id}:{uuid.uuid4().hex[:8]}",
    )
    _end_privileged(db, identity, actor, "Identity suspended")
    for app in _provisioned_apps(db, identity):
        access.sync_application_account(db, identity, app)
    webhooks.emit(
        db, identity.organisation_id, "identity.suspended", {"identity_id": str(identity.id)}
    )


def restore(
    db: Session, identity: Identity, *, actor: User | None = None, reason: str = ""
) -> None:
    if identity.status not in ("suspended", "deactivated", "locked"):
        raise APIError(
            409,
            "invalid_status",
            "Only suspended, locked or offboarded identities can be restored.",
        )
    was = identity.status
    identity.status = "active" if identity.last_login_at else "invited"
    identity.suspended_reason = None
    identity.offboard_at = None
    if was == "deactivated":
        identity.deactivated_at = None
        identity.deactivation_reason = None
        provisioning.enqueue(
            db,
            identity.organisation_id,
            "engine",
            "user.upsert",
            identity=identity,
            payload={"required_actions": [ACTION_UPDATE_PASSWORD]},
        )
    if was == "locked" and identity.engine_user_id:
        _unlock_engine(db, identity)
    provisioning.enqueue(
        db,
        identity.organisation_id,
        "engine",
        "user.enable",
        identity=identity,
        key=f"enable:{identity.id}:{uuid.uuid4().hex[:8]}",
    )
    log(
        db,
        identity,
        "restored",
        f"Restored from {was}" + (f": {reason}" if reason else ""),
        actor=actor,
    )
    access.reconcile(db, identity, actor_id=actor.id if actor else None, reason="Restored")
    for app in _provisioned_apps(db, identity):
        access.sync_application_account(db, identity, app)


def _unlock_engine(db: Session, identity: Identity) -> None:
    org = db.get(Organisation, identity.organisation_id)
    try:
        get_engine().unlock(org.realm_name, identity.engine_user_id)
    except EngineError as exc:
        raise APIError(503, "engine_unavailable", f"Could not unlock: {exc}") from exc


def unlock(db: Session, identity: Identity, *, actor: User | None = None) -> None:
    if identity.engine_user_id:
        _unlock_engine(db, identity)
    if identity.status == "locked":
        identity.status = "active" if identity.last_login_at else "invited"
    log(db, identity, "unlocked", "Sign-in lockout cleared", actor=actor)


def _provisioned_apps(db: Session, identity: Identity) -> list[Application]:
    return list(
        db.scalars(
            select(Application)
            .join(AccessGrant, AccessGrant.application_id == Application.id)
            .where(AccessGrant.identity_id == identity.id, Application.provisioning != "none")
            .distinct()
        )
    )


def _end_privileged(db: Session, identity: Identity, actor: User | None, reason: str) -> None:
    now = datetime.now(UTC)
    for req in db.scalars(
        select(PrivilegedRequest).where(
            PrivilegedRequest.identity_id == identity.id,
            PrivilegedRequest.status.in_(("pending", "active")),
        )
    ):
        req.status = "revoked" if req.status == "active" else "cancelled"
        req.ended_at = now
        req.ended_by = actor.id if actor else None
        req.end_reason = reason
    db.execute(
        RoleAssignment.__table__.delete().where(
            RoleAssignment.identity_id == identity.id, RoleAssignment.source == "privileged"
        )
    )


def offboard(
    db: Session,
    identity: Identity,
    reason: str,
    *,
    actor: User | None = None,
    actor_label: str | None = None,
    effective_at: datetime | None = None,
) -> dict[str, Any]:
    """Leaver. Scheduled for later, or carried out now: the account is disabled, sessions end,
    every grant is revoked in the engine and in provisioned applications, and pending
    requests and elevations are cancelled. Returns the offboarding report."""
    if identity.status == "deactivated":
        raise APIError(409, "already_offboarded", "This identity has already been offboarded.")
    now = datetime.now(UTC)
    if effective_at and effective_at > now + timedelta(minutes=1):
        identity.offboard_at = effective_at
        identity.deactivation_reason = reason[:300]
        log(
            db,
            identity,
            "leaver",
            f"Offboarding scheduled for {effective_at:%d %b %Y %H:%M} UTC: {reason}",
            actor=actor,
            actor_label=actor_label,
        )
        return {"scheduled_for": effective_at.isoformat()}

    snapshot = {
        "roles": [{"role": s.role.name, "via": s.label} for s in access.held_roles(db, identity)],
        "groups": [
            str(g)
            for g in db.scalars(
                select(GroupMember.group_id).where(GroupMember.identity_id == identity.id)
            )
        ],
        "applications": sorted(
            {
                str(g.application_id)
                for g in db.scalars(
                    select(AccessGrant).where(
                        AccessGrant.identity_id == identity.id, AccessGrant.status == "active"
                    )
                )
            }
        ),
    }
    identity.status = "deactivated"
    identity.deactivated_at = now
    identity.deactivation_reason = reason[:300]
    identity.offboard_at = None
    identity.privileged = False
    # Remove everything that grants access; history stays in the lifecycle event and audit log.
    db.execute(RoleAssignment.__table__.delete().where(RoleAssignment.identity_id == identity.id))
    db.execute(
        DirectEntitlement.__table__.delete().where(DirectEntitlement.identity_id == identity.id)
    )
    db.execute(GroupMember.__table__.delete().where(GroupMember.identity_id == identity.id))
    db.execute(
        update(AccessRequest)
        .where(AccessRequest.identity_id == identity.id, AccessRequest.status == "pending")
        .values(status="cancelled", decided_at=now)
    )
    _end_privileged(db, identity, actor, "Identity offboarded")
    db.flush()
    provisioning.enqueue(
        db,
        identity.organisation_id,
        "engine",
        "user.disable",
        identity=identity,
        key=f"offboard-disable:{identity.id}:{now.timestamp():.0f}",
    )
    access.reconcile(
        db, identity, actor_id=actor.id if actor else None, reason=f"Offboarded: {reason}"
    )
    for app in _provisioned_apps(db, identity):
        access.sync_application_account(db, identity, app)
    log(
        db,
        identity,
        "leaver",
        f"Offboarded: {reason}",
        actor=actor,
        actor_label=actor_label,
        details=snapshot,
    )

    # Things a person needs to pick up.
    orphans = list(
        db.scalars(select(ServiceAccount).where(ServiceAccount.owner_identity_id == identity.id))
    )
    reports = list(
        db.scalars(
            select(Identity).where(
                Identity.manager_id == identity.id, Identity.status != "deactivated"
            )
        )
    )
    from app.iam import findings

    for sa in orphans:
        findings.raise_finding(
            db,
            identity.organisation_id,
            "orphaned_account",
            "medium",
            f"Service account {sa.name} has no owner",
            f"Its owner, {identity.display_name}, was offboarded.",
            recommendation="Assign a new owner or disable the service account.",
            key=f"sa-owner:{sa.id}",
            identity=None,
        )
    for r in reports:
        findings.raise_finding(
            db,
            identity.organisation_id,
            "no_manager",
            "low",
            f"{r.display_name} has no active manager",
            f"Their manager, {identity.display_name}, was offboarded. Access requests and reviews "
            "for them go to security administrators until a new manager is set.",
            key=f"no-manager:{r.id}",
            identity=r,
        )
    webhooks.emit(
        db,
        identity.organisation_id,
        "identity.offboarded",
        {"identity_id": str(identity.id), "reason": reason},
    )
    return offboarding_report(db, identity)


def offboarding_report(db: Session, identity: Identity) -> dict[str, Any]:
    """Verifiable revocation: what was removed where, and whether it was confirmed."""
    jobs = list(
        db.scalars(
            select(ProvisioningJob)
            .where(
                ProvisioningJob.identity_id == identity.id,
                ProvisioningJob.operation.in_(
                    (
                        "user.disable",
                        "user.logout",
                        "revoke",
                        "account.disable",
                        "account.delete",
                        "user.delete",
                    )
                ),
            )
            .order_by(ProvisioningJob.created_at)
        )
    )
    if identity.deactivated_at:
        jobs = [j for j in jobs if j.created_at >= identity.deactivated_at - timedelta(minutes=5)]
    apps = {
        a.id: a
        for a in db.scalars(
            select(Application).where(
                Application.id.in_({j.application_id for j in jobs if j.application_id})
            )
        )
    }
    items = []
    for j in jobs:
        app = apps.get(j.application_id) if j.application_id else None
        label = {
            "user.disable": "Sign-in account disabled and sessions ended",
            "user.logout": "Sessions ended",
            "user.delete": "Sign-in account deleted",
            "revoke": f"Removed '{j.payload.get('entitlement')}' in "
            f"{app.name if app else 'application'}",
            "account.disable": f"Account disabled in {app.name if app else 'application'}",
            "account.delete": f"Account deleted in {app.name if app else 'application'}",
        }[j.operation]
        items.append(
            {
                "job_id": str(j.id),
                "target": j.target,
                "application": app.name if app else None,
                "action": label,
                "status": j.status,
                "verification": j.verification,
                "completed_at": j.completed_at.isoformat() if j.completed_at else None,
                "error": j.last_error,
            }
        )
    remaining = db.scalar(
        select(AccessGrant.id)
        .where(AccessGrant.identity_id == identity.id, AccessGrant.status == "active")
        .limit(1)
    )
    done = all(i["status"] == "succeeded" for i in items)
    verified = done and all(i["verification"] in ("verified", None) for i in items)
    return {
        "identity_id": str(identity.id),
        "status": identity.status,
        "deactivated_at": identity.deactivated_at.isoformat() if identity.deactivated_at else None,
        "reason": identity.deactivation_reason,
        "items": items,
        "complete": done and remaining is None,
        "verified": verified and remaining is None,
        "outstanding": sum(1 for i in items if i["status"] != "succeeded"),
    }


def process_scheduled(db: Session) -> int:
    """Carry out scheduled offboarding and end contractors whose end date passed."""
    from app.core.db import system_context

    now = datetime.now(UTC)
    count = 0
    with system_context(db):
        due = list(
            db.scalars(
                select(Identity).where(
                    Identity.offboard_at <= now, Identity.status != "deactivated"
                )
            )
        )
        for identity in due:
            offboard(
                db,
                identity,
                identity.deactivation_reason or "Scheduled offboarding",
                actor_label="Scheduled offboarding",
            )
            count += 1
        ended = list(
            db.scalars(
                select(Identity).where(
                    Identity.end_date < now.date(),
                    Identity.status.in_(("active", "invited", "suspended")),
                    Identity.identity_type.in_(("contractor", "temporary", "student")),
                )
            )
        )
        for identity in ended:
            offboard(
                db,
                identity,
                f"Engagement ended on {identity.end_date:%d %b %Y}",
                actor_label="Contract end date",
            )
            count += 1
        # Delete engine accounts of leavers after the retention delay (records stay here).
        for org in db.scalars(select(Organisation).where(Organisation.deleted_at.is_(None))):
            days = policy.effective(db, org.id)["leaver_delete_after_days"]
            if days <= 0:
                continue
            cutoff = now - timedelta(days=days)
            for identity in db.scalars(
                select(Identity).where(
                    Identity.organisation_id == org.id,
                    Identity.status == "deactivated",
                    Identity.deactivated_at <= cutoff,
                    Identity.engine_user_id.is_not(None),
                )
            ):
                provisioning.enqueue(
                    db,
                    org.id,
                    "engine",
                    "user.delete",
                    identity=identity,
                    key=f"delete:{identity.id}:{identity.deactivated_at.timestamp():.0f}",
                )
    return count


def refresh_credentials(db: Session, identity: Identity) -> dict[str, Any]:
    """Read MFA and passkey enrolment back from the engine."""
    org = db.get(Organisation, identity.organisation_id)
    if not identity.engine_user_id or org.engine_state != "ready":
        return {"methods": identity.mfa_methods}
    creds = get_engine().list_credentials(org.realm_name, identity.engine_user_id)
    methods = sorted({c.type for c in creds if c.type in MFA_CREDENTIAL_TYPES})
    identity.mfa_methods = methods
    identity.mfa_enrolled = bool(methods)
    identity.passkey_enrolled = any(c.type in PASSKEY_CREDENTIAL_TYPES for c in creds)
    return {
        "methods": methods,
        "credentials": [
            {
                "id": c.id,
                "type": c.type,
                "label": c.label,
                "created_at": c.created_at.isoformat() if c.created_at else None,
            }
            for c in creds
        ],
    }


def reset_mfa(db: Session, identity: Identity, *, actor: User | None = None) -> int:
    org = db.get(Organisation, identity.organisation_id)
    if not identity.engine_user_id:
        raise APIError(409, "no_account", "The sign-in account has not been created yet.")
    engine = get_engine()
    try:
        creds = engine.list_credentials(org.realm_name, identity.engine_user_id)
        removed = 0
        for c in creds:
            if c.type in MFA_CREDENTIAL_TYPES:
                engine.remove_credential(org.realm_name, identity.engine_user_id, c.id)
                removed += 1
        engine.set_required_actions(
            org.realm_name, identity.engine_user_id, [ACTION_CONFIGURE_TOTP]
        )
        engine.logout_user(org.realm_name, identity.engine_user_id)
    except EngineError as exc:
        raise APIError(
            503, "engine_unavailable", f"The sign-in service did not respond: {exc}"
        ) from exc
    identity.mfa_enrolled = False
    identity.passkey_enrolled = False
    identity.mfa_methods = []
    log(
        db,
        identity,
        "mfa_reset",
        f"MFA reset ({removed} method(s) removed); re-enrolment required",
        actor=actor,
    )
    return removed


def reset_password(
    db: Session, identity: Identity, method: str, *, actor: User | None = None
) -> str | None:
    org = db.get(Organisation, identity.organisation_id)
    if not identity.engine_user_id:
        raise APIError(409, "no_account", "The sign-in account has not been created yet.")
    engine = get_engine()
    temp = None
    try:
        if method == "temporary_password":
            temp = provisioning.generate_temporary_password()
            engine.set_temporary_password(org.realm_name, identity.engine_user_id, temp)
        else:
            engine.send_actions_email(
                org.realm_name, identity.engine_user_id, [ACTION_UPDATE_PASSWORD], 24 * 3600
            )
        engine.logout_user(org.realm_name, identity.engine_user_id)
    except EngineError as exc:
        raise APIError(
            503, "engine_unavailable", f"The sign-in service could not do that: {exc}"
        ) from exc
    log(
        db,
        identity,
        "password_reset",
        "Temporary password issued" if temp else "Password reset link emailed",
        actor=actor,
    )
    return temp


def revoke_sessions(
    db: Session, identity: Identity, *, actor: User | None = None, session_id: str | None = None
) -> None:
    org = db.get(Organisation, identity.organisation_id)
    if not identity.engine_user_id:
        return
    try:
        if session_id:
            get_engine().delete_session(org.realm_name, session_id)
        else:
            get_engine().logout_user(org.realm_name, identity.engine_user_id)
    except EngineError as exc:
        raise APIError(
            503, "engine_unavailable", f"The sign-in service did not respond: {exc}"
        ) from exc
    log(
        db,
        identity,
        "sessions_revoked",
        "Session ended" if session_id else "All sessions ended",
        actor=actor,
    )


def review_items_for(db: Session, identity_id: uuid.UUID) -> list[AccessReviewItem]:
    return list(
        db.scalars(
            select(AccessReviewItem)
            .join(AccessReview, AccessReview.id == AccessReviewItem.review_id)
            .where(AccessReviewItem.identity_id == identity_id, AccessReview.status == "active")
        )
    )


def describe_roles(db: Session, identity: Identity) -> list[dict[str, Any]]:
    out = []
    for s in access.held_roles(db, identity):
        out.append(
            {
                "role_id": str(s.role.id),
                "key": s.role.key,
                "name": s.role.name,
                "privileged": s.role.privileged,
                "via": s.via,
                "label": s.label,
                "ref": s.ref,
                "expires_at": s.expires_at.isoformat() if s.expires_at else None,
            }
        )
    return out


def describe_access(db: Session, identity: Identity) -> list[dict[str, Any]]:
    rows = db.execute(
        select(AccessGrant, Entitlement, Application)
        .join(Entitlement, Entitlement.id == AccessGrant.entitlement_id)
        .join(Application, Application.id == AccessGrant.application_id)
        .where(
            AccessGrant.identity_id == identity.id,
            AccessGrant.status == "active",
            Application.protocol != "system",
        )
        .order_by(Application.name, Entitlement.name)
    ).all()
    return [
        {
            "grant_id": str(g.id),
            "application_id": str(a.id),
            "application": a.name,
            "protocol": a.protocol,
            "entitlement_id": str(e.id),
            "entitlement": e.name,
            "entitlement_key": e.key,
            "privileged": e.privileged,
            "sources": g.sources,
            "provisioning_state": g.provisioning_state,
            "granted_at": g.granted_at.isoformat(),
            "expires_at": g.expires_at.isoformat() if g.expires_at else None,
            "last_used_at": g.last_used_at.isoformat() if g.last_used_at else None,
        }
        for g, e, a in rows
    ]


__all__ = ["AccessRole"]
