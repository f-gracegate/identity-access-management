"""Identity directory and lifecycle (joiner, mover, leaver)."""

import csv
import io
import uuid
from datetime import date, datetime
from typing import Any, Literal

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.api.deps import OrgContext, org_scope
from app.api.v1.common import Paging, identity_out, iso, owned, strip, user_brief
from app.billing.service import ensure_identity_capacity
from app.core.db import get_db
from app.core.errors import APIError
from app.engine import EngineError, get_engine
from app.iam import access, lifecycle
from app.models import (
    AccessRole,
    Department,
    DirectEntitlement,
    Entitlement,
    Identity,
    LifecycleEvent,
    Membership,
    RoleAssignment,
    SecurityEvent,
    TrustedDevice,
)
from app.security.rbac import Perm
from app.services import audit

router = APIRouter(prefix="/identities", tags=["Identities"])

IdentityType = Literal["employee", "contractor", "student", "temporary", "service"]


class IdentityCreate(BaseModel):
    email: EmailStr
    first_name: str = Field(min_length=1, max_length=100)
    last_name: str = Field(default="", max_length=100)
    username: str | None = Field(default=None, max_length=120)
    phone: str | None = Field(default=None, max_length=40)
    employee_id: str | None = Field(default=None, max_length=64)
    identity_type: IdentityType = "employee"
    department_id: uuid.UUID | None = None
    job_title: str | None = Field(default=None, max_length=120)
    location: str | None = Field(default=None, max_length=120)
    manager_id: uuid.UUID | None = None
    start_date: date | None = None
    end_date: date | None = None
    attributes: dict[str, str] = Field(default_factory=dict)
    # How the person sets up their sign-in.
    setup: Literal["email", "temporary_password", "none"] = "email"


class IdentityUpdate(BaseModel):
    email: EmailStr | None = None
    first_name: str | None = Field(default=None, min_length=1, max_length=100)
    last_name: str | None = Field(default=None, max_length=100)
    phone: str | None = Field(default=None, max_length=40)
    employee_id: str | None = Field(default=None, max_length=64)
    identity_type: IdentityType | None = None
    department_id: uuid.UUID | None = None
    job_title: str | None = Field(default=None, max_length=120)
    location: str | None = Field(default=None, max_length=120)
    manager_id: uuid.UUID | None = None
    start_date: date | None = None
    end_date: date | None = None
    attributes: dict[str, str] | None = None


class Reason(BaseModel):
    reason: str = Field(min_length=3, max_length=300)


class OffboardBody(Reason):
    effective_at: datetime | None = None


class PasswordReset(BaseModel):
    method: Literal["email", "temporary_password"] = "email"


class RoleGrant(BaseModel):
    role_id: uuid.UUID
    expires_at: datetime | None = None


class EntitlementGrant(BaseModel):
    entitlement_id: uuid.UUID
    expires_at: datetime | None = None
    reason: str = Field(min_length=3, max_length=300)


class LinkUser(BaseModel):
    user_id: uuid.UUID | None = None


class ImportBody(BaseModel):
    csv: str = Field(min_length=10, max_length=2_000_000)
    setup: Literal["email", "temporary_password", "none"] = "email"
    dry_run: bool = False


def _identity(db: Session, ctx: OrgContext, identity_id: uuid.UUID) -> Identity:
    return owned(db, Identity, identity_id, ctx.org_id, "Identity")


def _validate_refs(db: Session, ctx: OrgContext, data: dict[str, Any]) -> None:
    if data.get("department_id"):
        owned(db, Department, data["department_id"], ctx.org_id, "Department")
    if data.get("manager_id"):
        owned(db, Identity, data["manager_id"], ctx.org_id, "Manager")
    if data.get("end_date") and data.get("start_date") and data["end_date"] < data["start_date"]:
        raise APIError(422, "invalid_dates", "The end date is before the start date.")


def _audit(db: Session, ctx: OrgContext, action: str, identity: Identity, **details) -> None:
    audit.record(
        db,
        action,
        actor=ctx.user,
        organisation_id=ctx.org_id,
        resource_type="identity",
        resource_id=identity.id,
        details={"email": identity.email, **details},
        request=ctx.request,
    )


@router.get("")
def list_identities(
    q: str | None = None,
    status: str | None = None,
    identity_type: str | None = Query(None, alias="type"),
    department_id: uuid.UUID | None = None,
    privileged: bool | None = None,
    mfa: bool | None = None,
    manager_id: uuid.UUID | None = None,
    paging: Paging = Depends(),
    ctx: OrgContext = Depends(org_scope(Perm.USERS_READ)),
    db: Session = Depends(get_db),
):
    stmt = select(Identity).where(Identity.organisation_id == ctx.org_id)
    if q:
        like = f"%{q.strip()}%"
        stmt = stmt.where(
            or_(
                Identity.email.ilike(like),
                Identity.first_name.ilike(like),
                Identity.last_name.ilike(like),
                Identity.employee_id.ilike(like),
                Identity.username.ilike(like),
                Identity.job_title.ilike(like),
            )
        )
    if status:
        stmt = stmt.where(Identity.status.in_(status.split(",")))
    if identity_type:
        stmt = stmt.where(Identity.identity_type.in_(identity_type.split(",")))
    if department_id:
        stmt = stmt.where(Identity.department_id == department_id)
    if privileged is not None:
        stmt = stmt.where(Identity.privileged.is_(privileged))
    if mfa is not None:
        stmt = stmt.where(Identity.mfa_enrolled.is_(mfa))
    if manager_id:
        stmt = stmt.where(Identity.manager_id == manager_id)
    rows, total = paging.apply(db, stmt.order_by(Identity.last_name, Identity.first_name))
    return paging.out([identity_out(db, r[0]) for r in rows], total)


@router.post("", status_code=201)
def create_identity(
    body: IdentityCreate,
    ctx: OrgContext = Depends(org_scope(Perm.USERS_CREATE)),
    db: Session = Depends(get_db),
):
    data = body.model_dump()
    _validate_refs(db, ctx, data)
    ensure_identity_capacity(db, ctx.org_id, 1)
    setup = data.pop("setup")
    identity, temp = lifecycle.create_identity(
        db, ctx.organisation, data, actor=ctx.user, setup=setup
    )
    _audit(db, ctx, "identity.created", identity, setup=setup)
    db.commit()
    out = identity_out(db, identity, full=True)
    if temp:
        out["temporary_password"] = temp
    return out


@router.post("/import")
def import_identities(
    body: ImportBody,
    ctx: OrgContext = Depends(org_scope(Perm.USERS_CREATE)),
    db: Session = Depends(get_db),
):
    """CSV columns: email, first_name, last_name, employee_id, identity_type, department,
    job_title, location, manager_email, start_date, end_date."""
    reader = csv.DictReader(io.StringIO(body.csv.strip()))
    if not reader.fieldnames or "email" not in [f.strip().lower() for f in reader.fieldnames]:
        raise APIError(
            422, "invalid_csv", "The first row must be a header with at least an 'email' column."
        )
    rows = [{(k or "").strip().lower(): (v or "").strip() for k, v in r.items()} for r in reader]
    if len(rows) > 2000:
        raise APIError(422, "too_many_rows", "Import at most 2,000 people at a time.")
    depts = {
        d.name.lower(): d
        for d in db.scalars(select(Department).where(Department.organisation_id == ctx.org_id))
    }
    results, created = [], []
    if not body.dry_run:
        ensure_identity_capacity(db, ctx.org_id, len(rows))
    pending_managers: list[tuple[Identity, str]] = []
    for n, r in enumerate(rows, start=2):
        try:
            email = r.get("email", "")
            if "@" not in email:
                raise APIError(422, "invalid_email", "Missing or invalid email.")
            dept = None
            if r.get("department"):
                dept = depts.get(r["department"].lower())
                if dept is None and not body.dry_run:
                    dept = Department(organisation_id=ctx.org_id, name=r["department"])
                    db.add(dept)
                    db.flush()
                    depts[dept.name.lower()] = dept
            itype = r.get("identity_type") or "employee"
            if itype not in ("employee", "contractor", "student", "temporary", "service"):
                raise APIError(422, "invalid_type", f"Unknown identity type '{itype}'.")
            data = {
                "email": email,
                "first_name": r.get("first_name", ""),
                "last_name": r.get("last_name", ""),
                "employee_id": r.get("employee_id") or None,
                "identity_type": itype,
                "department_id": dept.id if dept else None,
                "job_title": r.get("job_title") or None,
                "location": r.get("location") or None,
                "start_date": date.fromisoformat(r["start_date"]) if r.get("start_date") else None,
                "end_date": date.fromisoformat(r["end_date"]) if r.get("end_date") else None,
            }
            if body.dry_run:
                if db.scalar(
                    select(Identity.id).where(
                        Identity.organisation_id == ctx.org_id, Identity.email.ilike(email)
                    )
                ):
                    raise APIError(409, "identity_exists", "Already in the directory.")
                results.append({"row": n, "email": email, "status": "ok"})
                continue
            with db.begin_nested():
                identity, temp = lifecycle.create_identity(
                    db, ctx.organisation, data, actor=ctx.user, setup=body.setup, source="import"
                )
            created.append(identity)
            if r.get("manager_email"):
                pending_managers.append((identity, r["manager_email"].lower()))
            results.append(
                {
                    "row": n,
                    "email": email,
                    "status": "created",
                    "id": str(identity.id),
                    **({"temporary_password": temp} if temp else {}),
                }
            )
        except (APIError, ValueError) as exc:
            msg = exc.message if isinstance(exc, APIError) else f"Invalid value: {exc}"
            results.append({"row": n, "email": r.get("email"), "status": "error", "error": msg})
    for identity, mgr_email in pending_managers:
        mgr = db.scalar(
            select(Identity).where(
                Identity.organisation_id == ctx.org_id, Identity.email.ilike(mgr_email)
            )
        )
        if mgr is not None and mgr.id != identity.id:
            identity.manager_id = mgr.id
    if not body.dry_run:
        audit.record(
            db,
            "identity.imported",
            actor=ctx.user,
            organisation_id=ctx.org_id,
            resource_type="identity",
            details={"created": len(created), "rows": len(rows)},
            request=ctx.request,
        )
        db.commit()
    return {
        "rows": len(rows),
        "created": len(created),
        "errors": sum(1 for r in results if r["status"] == "error"),
        "results": results,
    }


@router.get("/{identity_id}")
def get_identity(
    identity_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.USERS_READ)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    out = identity_out(db, identity, full=True)
    out["reports"] = len(
        db.scalars(
            select(Identity.id).where(
                Identity.manager_id == identity.id, Identity.status != "deactivated"
            )
        ).all()
    )
    return out


@router.patch("/{identity_id}")
def update_identity(
    identity_id: uuid.UUID,
    body: IdentityUpdate,
    ctx: OrgContext = Depends(org_scope(Perm.USERS_UPDATE)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    changes = body.model_dump(exclude_unset=True)
    for k in ("phone", "job_title", "location", "employee_id"):
        if k in changes:
            changes[k] = strip(changes[k])
    _validate_refs(
        db,
        ctx,
        changes
        | {
            "start_date": changes.get("start_date", identity.start_date),
            "end_date": changes.get("end_date", identity.end_date),
        },
    )
    diff = lifecycle.update_identity(db, identity, changes, actor=ctx.user)
    if diff:
        _audit(db, ctx, "identity.updated", identity, changes=list(diff))
    db.commit()
    return identity_out(db, identity, full=True)


@router.post("/{identity_id}/suspend")
def suspend(
    identity_id: uuid.UUID,
    body: Reason,
    ctx: OrgContext = Depends(org_scope(Perm.USERS_SUSPEND)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    lifecycle.suspend(db, identity, body.reason, actor=ctx.user)
    _audit(db, ctx, "identity.suspended", identity, reason=body.reason)
    db.commit()
    return identity_out(db, identity, full=True)


@router.post("/{identity_id}/restore")
def restore(
    identity_id: uuid.UUID,
    body: Reason,
    ctx: OrgContext = Depends(org_scope(Perm.USERS_SUSPEND)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    if identity.status == "deactivated":
        ctx.require(Perm.USERS_OFFBOARD)
    lifecycle.restore(db, identity, actor=ctx.user, reason=body.reason)
    _audit(db, ctx, "identity.restored", identity, reason=body.reason)
    db.commit()
    return identity_out(db, identity, full=True)


@router.post("/{identity_id}/offboard")
def offboard(
    identity_id: uuid.UUID,
    body: OffboardBody,
    ctx: OrgContext = Depends(org_scope(Perm.USERS_OFFBOARD)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    if identity.user_id == ctx.user.id:
        raise APIError(409, "cannot_offboard_self", "You can't offboard yourself.")
    report = lifecycle.offboard(
        db, identity, body.reason, actor=ctx.user, effective_at=body.effective_at
    )
    _audit(
        db,
        ctx,
        "identity.offboarded" if "items" in report else "identity.offboard_scheduled",
        identity,
        reason=body.reason,
        effective_at=iso(body.effective_at),
    )
    db.commit()
    return report


@router.post("/{identity_id}/cancel-offboarding")
def cancel_offboarding(
    identity_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.USERS_OFFBOARD)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    if identity.offboard_at is None:
        raise APIError(409, "not_scheduled", "No offboarding is scheduled.")
    identity.offboard_at = None
    lifecycle.log(db, identity, "leaver", "Scheduled offboarding cancelled", actor=ctx.user)
    _audit(db, ctx, "identity.offboard_cancelled", identity)
    db.commit()
    return identity_out(db, identity, full=True)


@router.get("/{identity_id}/offboarding")
def offboarding_report(
    identity_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.USERS_READ)),
    db: Session = Depends(get_db),
):
    return lifecycle.offboarding_report(db, _identity(db, ctx, identity_id))


@router.post("/{identity_id}/unlock")
def unlock(
    identity_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.CREDENTIALS_RESET)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    lifecycle.unlock(db, identity, actor=ctx.user)
    _audit(db, ctx, "identity.unlocked", identity)
    db.commit()
    return identity_out(db, identity, full=True)


@router.post("/{identity_id}/reset-mfa")
def reset_mfa(
    identity_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.CREDENTIALS_RESET)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    removed = lifecycle.reset_mfa(db, identity, actor=ctx.user)
    _audit(db, ctx, "identity.mfa_reset", identity, removed=removed)
    db.commit()
    return {"removed": removed}


@router.post("/{identity_id}/reset-password")
def reset_password(
    identity_id: uuid.UUID,
    body: PasswordReset,
    ctx: OrgContext = Depends(org_scope(Perm.CREDENTIALS_RESET)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    temp = lifecycle.reset_password(db, identity, body.method, actor=ctx.user)
    _audit(db, ctx, "identity.password_reset", identity, method=body.method)
    db.commit()
    return {"method": body.method, **({"temporary_password": temp} if temp else {})}


@router.get("/{identity_id}/credentials")
def credentials(
    identity_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.USERS_READ)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    try:
        out = lifecycle.refresh_credentials(db, identity)
    except EngineError as exc:
        raise APIError(
            503, "engine_unavailable", f"The sign-in service did not respond: {exc}"
        ) from exc
    db.commit()
    return out


@router.get("/{identity_id}/sessions")
def sessions(
    identity_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.SESSIONS_READ)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    if not identity.engine_user_id or ctx.organisation.engine_state != "ready":
        return []
    try:
        items = get_engine().list_sessions(ctx.organisation.realm_name, identity.engine_user_id)
    except EngineError as exc:
        raise APIError(
            503, "engine_unavailable", f"The sign-in service did not respond: {exc}"
        ) from exc
    return [
        {
            "id": s.id,
            "ip_address": s.ip_address,
            "started_at": iso(s.started_at),
            "last_access_at": iso(s.last_access_at),
            "applications": s.clients,
        }
        for s in items
    ]


@router.delete("/{identity_id}/sessions/{session_id}", status_code=204)
def end_session(
    identity_id: uuid.UUID,
    session_id: str,
    ctx: OrgContext = Depends(org_scope(Perm.SESSIONS_REVOKE)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    lifecycle.revoke_sessions(db, identity, actor=ctx.user, session_id=session_id)
    _audit(db, ctx, "identity.session_revoked", identity, session_id=session_id)
    db.commit()


@router.post("/{identity_id}/sessions/revoke-all")
def end_all_sessions(
    identity_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.SESSIONS_REVOKE)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    lifecycle.revoke_sessions(db, identity, actor=ctx.user)
    _audit(db, ctx, "identity.sessions_revoked", identity)
    db.commit()
    return {"message": "All sessions ended."}


@router.get("/{identity_id}/access")
def identity_access(
    identity_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.USERS_READ)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    exceptions = [
        {
            "id": str(de.id),
            "entitlement_id": str(de.entitlement_id),
            "source": de.source,
            "expires_at": iso(de.expires_at),
            "granted_by": user_brief(db, de.granted_by),
        }
        for de in db.scalars(
            select(DirectEntitlement).where(DirectEntitlement.identity_id == identity.id)
        )
    ]
    return {
        "roles": lifecycle.describe_roles(db, identity),
        "grants": lifecycle.describe_access(db, identity),
        "exceptions": exceptions,
    }


@router.post("/{identity_id}/roles", status_code=201)
def assign_role(
    identity_id: uuid.UUID,
    body: RoleGrant,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_ASSIGN)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    role = owned(db, AccessRole, body.role_id, ctx.org_id, "Role")
    if identity.status == "deactivated":
        raise APIError(409, "identity_deactivated", "Restore the identity first.")
    if identity.user_id == ctx.user.id:
        raise APIError(
            403, "self_assignment", "Ask another administrator to change your own access."
        )
    if role.privileged:
        raise APIError(
            409,
            "privileged_role",
            "Privileged roles are granted through time-limited elevation requests, "
            "or through an access request approved by security.",
        )
    conflicts = access.sod_conflicts(db, identity, {role.id})
    if any(c["enforcement"] == "block" for c in conflicts):
        raise APIError(
            409,
            "sod_conflict",
            "Blocked by separation-of-duties rule: " + ", ".join(c["rule"] for c in conflicts),
        )
    existing = db.scalar(
        select(RoleAssignment).where(
            RoleAssignment.identity_id == identity.id, RoleAssignment.access_role_id == role.id
        )
    )
    if existing is not None:
        existing.source, existing.expires_at = "direct", body.expires_at
    else:
        db.add(
            RoleAssignment(
                organisation_id=ctx.org_id,
                identity_id=identity.id,
                access_role_id=role.id,
                source="direct",
                expires_at=body.expires_at,
                granted_by=ctx.user.id,
            )
        )
    db.flush()
    change = access.reconcile(
        db, identity, actor_id=ctx.user.id, reason=f"Role {role.name} assigned"
    )
    lifecycle.log(
        db,
        identity,
        "access_changed",
        f"Assigned role {role.name}",
        actor=ctx.user,
        details={"sod_warnings": conflicts} if conflicts else None,
    )
    _audit(
        db, ctx, "identity.role_assigned", identity, role=role.key, expires_at=iso(body.expires_at)
    )
    db.commit()
    return {"added": len(change.added), "sod_warnings": conflicts}


@router.delete("/{identity_id}/roles/{role_id}")
def remove_role(
    identity_id: uuid.UUID,
    role_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_ASSIGN)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    role = owned(db, AccessRole, role_id, ctx.org_id, "Role")
    ra = db.scalar(
        select(RoleAssignment).where(
            RoleAssignment.identity_id == identity.id, RoleAssignment.access_role_id == role.id
        )
    )
    if ra is None:
        raise APIError(
            404,
            "not_assigned",
            "The role isn't assigned directly; it comes from a group or a rule.",
        )
    db.delete(ra)
    db.flush()
    change = access.reconcile(
        db, identity, actor_id=ctx.user.id, reason=f"Role {role.name} removed"
    )
    lifecycle.log(db, identity, "access_changed", f"Removed role {role.name}", actor=ctx.user)
    _audit(db, ctx, "identity.role_removed", identity, role=role.key)
    db.commit()
    return {"removed": len(change.removed)}


@router.post("/{identity_id}/entitlements", status_code=201)
def grant_entitlement(
    identity_id: uuid.UUID,
    body: EntitlementGrant,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_ASSIGN)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    ent = owned(db, Entitlement, body.entitlement_id, ctx.org_id, "Entitlement")
    if identity.user_id == ctx.user.id:
        raise APIError(
            403, "self_assignment", "Ask another administrator to change your own access."
        )
    if ent.privileged:
        raise APIError(
            409, "privileged_entitlement", "Privileged access needs an approved request."
        )
    if identity.status == "deactivated":
        raise APIError(409, "identity_deactivated", "Restore the identity first.")
    existing = db.scalar(
        select(DirectEntitlement).where(
            DirectEntitlement.identity_id == identity.id, DirectEntitlement.entitlement_id == ent.id
        )
    )
    if existing is None:
        db.add(
            DirectEntitlement(
                organisation_id=ctx.org_id,
                identity_id=identity.id,
                entitlement_id=ent.id,
                expires_at=body.expires_at,
                granted_by=ctx.user.id,
            )
        )
    else:
        existing.expires_at = body.expires_at
    db.flush()
    access.reconcile(db, identity, actor_id=ctx.user.id, reason="Exception granted")
    lifecycle.log(
        db,
        identity,
        "access_changed",
        f"Granted exception: {ent.name} ({body.reason})",
        actor=ctx.user,
    )
    _audit(
        db, ctx, "identity.entitlement_granted", identity, entitlement=ent.key, reason=body.reason
    )
    db.commit()
    return {"message": "Access granted."}


@router.delete("/{identity_id}/entitlements/{entitlement_id}")
def remove_entitlement(
    identity_id: uuid.UUID,
    entitlement_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_ASSIGN)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    de = db.scalar(
        select(DirectEntitlement).where(
            DirectEntitlement.identity_id == identity.id,
            DirectEntitlement.entitlement_id == entitlement_id,
        )
    )
    if de is None:
        raise APIError(404, "not_granted", "That access isn't granted directly.")
    db.delete(de)
    db.flush()
    access.reconcile(db, identity, actor_id=ctx.user.id, reason="Exception removed")
    lifecycle.log(db, identity, "access_changed", "Removed an access exception", actor=ctx.user)
    _audit(db, ctx, "identity.entitlement_removed", identity, entitlement_id=str(entitlement_id))
    db.commit()
    return {"message": "Access removed."}


@router.get("/{identity_id}/history")
def history(
    identity_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.USERS_READ)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    rows = db.scalars(
        select(LifecycleEvent)
        .where(LifecycleEvent.identity_id == identity.id)
        .order_by(LifecycleEvent.created_at.desc())
        .limit(300)
    )
    return [
        {
            "id": str(e.id),
            "type": e.event_type,
            "summary": e.summary,
            "details": e.details,
            "actor": e.actor_label,
            "created_at": iso(e.created_at),
        }
        for e in rows
    ]


@router.get("/{identity_id}/events")
def sign_in_events(
    identity_id: uuid.UUID,
    paging: Paging = Depends(),
    ctx: OrgContext = Depends(org_scope(Perm.SESSIONS_READ)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    from app.api.v1.security import event_out

    rows, total = paging.apply(
        db,
        select(SecurityEvent)
        .where(SecurityEvent.identity_id == identity.id)
        .order_by(SecurityEvent.occurred_at.desc()),
    )
    return paging.out([event_out(db, r[0]) for r in rows], total)


@router.get("/{identity_id}/devices")
def devices(
    identity_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.SESSIONS_READ)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    rows = db.scalars(
        select(TrustedDevice)
        .where(TrustedDevice.identity_id == identity.id)
        .order_by(TrustedDevice.registered_at.desc())
    )
    return [
        {
            "id": str(d.id),
            "name": d.name,
            "platform": d.platform,
            "status": d.status,
            "registered_at": iso(d.registered_at),
            "last_seen_at": iso(d.last_seen_at),
        }
        for d in rows
    ]


@router.delete("/{identity_id}/devices/{device_id}", status_code=204)
def revoke_device(
    identity_id: uuid.UUID,
    device_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.SESSIONS_REVOKE)),
    db: Session = Depends(get_db),
):
    identity = _identity(db, ctx, identity_id)
    d = owned(db, TrustedDevice, device_id, ctx.org_id, "Device")
    if d.identity_id != identity.id:
        raise APIError(404, "not_found", "Device not found.")
    from datetime import UTC

    d.status = "revoked"
    d.revoked_at = datetime.now(UTC)
    _audit(db, ctx, "identity.device_revoked", identity, device=d.name)
    db.commit()


@router.post("/{identity_id}/link-user")
def link_user(
    identity_id: uuid.UUID,
    body: LinkUser,
    ctx: OrgContext = Depends(org_scope(Perm.MEMBERS_MANAGE)),
    db: Session = Depends(get_db),
):
    """Link the identity to a console account (needed for managers who approve and review)."""
    identity = _identity(db, ctx, identity_id)
    if body.user_id is not None:
        member = db.scalar(
            select(Membership).where(
                Membership.organisation_id == ctx.org_id, Membership.user_id == body.user_id
            )
        )
        if member is None:
            raise APIError(
                404, "not_found", "That person is not a console member of this organisation."
            )
        clash = db.scalar(
            select(Identity.id).where(
                Identity.organisation_id == ctx.org_id,
                Identity.user_id == body.user_id,
                Identity.id != identity.id,
            )
        )
        if clash:
            raise APIError(
                409, "already_linked", "That console account is linked to another identity."
            )
    identity.user_id = body.user_id
    _audit(
        db,
        ctx,
        "identity.console_link",
        identity,
        user_id=str(body.user_id) if body.user_id else None,
    )
    db.commit()
    return identity_out(db, identity, full=True)
