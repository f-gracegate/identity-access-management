"""Small helpers shared by the IAM routers: ownership checks, serialisation, paging."""

import uuid
from datetime import date, datetime
from typing import Any, TypeVar

from fastapi import Query
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.errors import APIError
from app.models import Application, Department, Identity, User

T = TypeVar("T")


def owned[M](db: Session, model: type[M], obj_id: uuid.UUID, org_id: uuid.UUID, label: str) -> M:
    obj = db.get(model, obj_id)
    if obj is None or getattr(obj, "organisation_id", None) != org_id:
        raise APIError(404, "not_found", f"{label} not found.")
    return obj


class Paging:
    def __init__(self, page: int = Query(1, ge=1), page_size: int = Query(25, ge=1, le=200)):
        self.page = page
        self.page_size = page_size

    def apply(self, db: Session, stmt) -> tuple[list, int]:
        total = db.scalar(select(func.count()).select_from(stmt.order_by(None).subquery())) or 0
        rows = db.execute(stmt.limit(self.page_size).offset((self.page - 1) * self.page_size)).all()
        return rows, total

    def out(self, items: list, total: int) -> dict[str, Any]:
        return {"items": items, "total": total, "page": self.page, "page_size": self.page_size}


def iso(v: datetime | date | None) -> str | None:
    return v.isoformat() if v is not None else None


def identity_brief(i: Identity | None) -> dict[str, Any] | None:
    if i is None:
        return None
    return {"id": str(i.id), "name": i.display_name, "email": i.email, "status": i.status}


def user_brief(db: Session, user_id: uuid.UUID | None) -> dict[str, Any] | None:
    if user_id is None:
        return None
    u = db.get(User, user_id)
    if u is None:
        return {"id": str(user_id), "name": "Deleted user", "email": None}
    return {"id": str(u.id), "name": u.full_name or u.email, "email": u.email}


def identity_out(db: Session, i: Identity, *, full: bool = False) -> dict[str, Any]:
    dept = db.get(Department, i.department_id) if i.department_id else None
    mgr = db.get(Identity, i.manager_id) if i.manager_id else None
    out = {
        "id": str(i.id),
        "username": i.username,
        "email": i.email,
        "first_name": i.first_name,
        "last_name": i.last_name,
        "display_name": i.display_name,
        "employee_id": i.employee_id,
        "identity_type": i.identity_type,
        "status": i.status,
        "department": {"id": str(dept.id), "name": dept.name} if dept else None,
        "job_title": i.job_title,
        "location": i.location,
        "manager": identity_brief(mgr),
        "source": i.source,
        "mfa_enrolled": i.mfa_enrolled,
        "passkey_enrolled": i.passkey_enrolled,
        "mfa_methods": i.mfa_methods,
        "privileged": i.privileged,
        "risk_level": i.risk_level,
        "last_login_at": iso(i.last_login_at),
        "engine_state": i.engine_state,
        "start_date": iso(i.start_date),
        "end_date": iso(i.end_date),
        "offboard_at": iso(i.offboard_at),
        "created_at": iso(i.created_at),
    }
    if full:
        out |= {
            "phone": i.phone,
            "attributes": i.attributes,
            "external_id": i.external_id,
            "linked_user": user_brief(db, i.user_id),
            "last_login_ip": i.last_login_ip,
            "suspended_reason": i.suspended_reason,
            "deactivated_at": iso(i.deactivated_at),
            "deactivation_reason": i.deactivation_reason,
            "updated_at": iso(i.updated_at),
        }
    return out


def app_brief(a: Application | None) -> dict[str, Any] | None:
    if a is None:
        return None
    return {"id": str(a.id), "name": a.name, "protocol": a.protocol, "risk_level": a.risk_level}


def strip(v: str | None) -> str | None:
    if v is None:
        return None
    v = v.strip()
    return v or None
