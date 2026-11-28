"""Inbound SCIM 2.0 (for HR systems and other identity providers) and the enterprise REST API.

Both authenticate with an enterprise API key (``Authorization: Bearer iak_...``). SCIM needs
the ``scim`` scope; the REST endpoints need ``identities:read`` / ``identities:write``.
Deleting or deactivating a user through SCIM runs the full leaver workflow.
"""

import re
import uuid
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import ApiClient, api_scope, authenticate_api_key
from app.api.v1.common import identity_out, iso
from app.core.db import get_db
from app.core.errors import APIError
from app.iam import access, lifecycle
from app.models import Group, GroupMember, Identity
from app.security.rbac import Perm
from app.services import audit

USER = "urn:ietf:params:scim:schemas:core:2.0:User"
ENTERPRISE = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User"
GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group"
LIST = "urn:ietf:params:scim:api:messages:2.0:ListResponse"
ERROR = "urn:ietf:params:scim:api:messages:2.0:Error"
PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp"

scim = APIRouter(prefix="/scim/v2", tags=["SCIM 2.0"])
api = APIRouter(prefix="/enterprise", tags=["Enterprise API"])


def _scim_error(status: int, detail: str, scim_type: str | None = None) -> JSONResponse:
    body = {"schemas": [ERROR], "status": str(status), "detail": detail}
    if scim_type:
        body["scimType"] = scim_type
    return JSONResponse(body, status_code=status, media_type="application/scim+json")


def scim_client(request: Request, db: Session = Depends(get_db)) -> ApiClient:
    client = authenticate_api_key(request, db)
    if "scim" not in client.key.scopes:
        raise APIError(403, "insufficient_scope", "This API key does not have the scim scope.")
    return client


def _user(i: Identity, request: Request) -> dict[str, Any]:
    return {
        "schemas": [USER, ENTERPRISE],
        "id": str(i.id),
        "externalId": i.external_id,
        "userName": i.username,
        "name": {"givenName": i.first_name, "familyName": i.last_name, "formatted": i.display_name},
        "displayName": i.display_name,
        "emails": [{"value": i.email, "primary": True, "type": "work"}],
        "phoneNumbers": [{"value": i.phone, "type": "work"}] if i.phone else [],
        "title": i.job_title,
        "userType": i.identity_type,
        "active": i.status in ("active", "invited", "locked"),
        ENTERPRISE: {"employeeNumber": i.employee_id, "department": None},
        "meta": {
            "resourceType": "User",
            "created": iso(i.created_at),
            "lastModified": iso(i.updated_at),
            "location": str(request.url_for("scim_get_user", user_id=str(i.id))),
        },
    }


def _fields(body: dict[str, Any]) -> dict[str, Any]:
    name = body.get("name") or {}
    emails = body.get("emails") or []
    primary = next((e.get("value") for e in emails if e.get("primary")), None) or (
        emails[0].get("value") if emails else None
    )
    ent = body.get(ENTERPRISE) or {}
    out: dict[str, Any] = {}
    if body.get("userName"):
        out["username"] = body["userName"]
    if primary or (body.get("userName") and "@" in body["userName"]):
        out["email"] = primary or body["userName"]
    if "givenName" in name:
        out["first_name"] = name.get("givenName") or ""
    if "familyName" in name:
        out["last_name"] = name.get("familyName") or ""
    if "title" in body:
        out["job_title"] = body.get("title")
    if ent.get("employeeNumber"):
        out["employee_id"] = ent["employeeNumber"]
    if body.get("externalId"):
        out["external_id"] = body["externalId"]
    if body.get("userType") in ("employee", "contractor", "student", "temporary"):
        out["identity_type"] = body["userType"]
    return out


def _get(db: Session, client: ApiClient, user_id: str) -> Identity | None:
    try:
        uid = uuid.UUID(user_id)
    except ValueError:
        return None
    i = db.get(Identity, uid)
    return i if i is not None and i.organisation_id == client.org_id else None


def _apply_active(db: Session, client: ApiClient, i: Identity, active: bool) -> None:
    if active and i.status in ("suspended", "deactivated"):
        lifecycle.restore(db, i, reason="Re-activated by SCIM client")
    elif not active and i.status not in ("deactivated",):
        lifecycle.offboard(db, i, "Deactivated by SCIM client", actor_label=client.label)


@scim.get("/ServiceProviderConfig")
def service_provider_config():
    return {
        "schemas": ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
        "patch": {"supported": True},
        "bulk": {"supported": False, "maxOperations": 0, "maxPayloadSize": 0},
        "filter": {"supported": True, "maxResults": 200},
        "changePassword": {"supported": False},
        "sort": {"supported": False},
        "etag": {"supported": False},
        "authenticationSchemes": [
            {
                "type": "oauthbearertoken",
                "name": "Bearer token",
                "primary": True,
                "description": "Enterprise API key with the scim scope",
            }
        ],
    }


@scim.get("/ResourceTypes")
def resource_types():
    return {
        "schemas": [LIST],
        "totalResults": 2,
        "Resources": [
            {
                "schemas": ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"],
                "id": "User",
                "name": "User",
                "endpoint": "/Users",
                "schema": USER,
                "schemaExtensions": [{"schema": ENTERPRISE, "required": False}],
            },
            {
                "schemas": ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"],
                "id": "Group",
                "name": "Group",
                "endpoint": "/Groups",
                "schema": GROUP,
            },
        ],
    }


@scim.get("/Users")
def list_users(
    request: Request,
    filter: str | None = None,
    startIndex: int = 1,
    count: int = 100,  # noqa: A002, N803
    client: ApiClient = Depends(scim_client),
    db: Session = Depends(get_db),
):
    stmt = select(Identity).where(Identity.organisation_id == client.org_id)
    if filter:
        m = re.fullmatch(r'\s*(userName|externalId|emails(?:\.value)?)\s+eq\s+"([^"]*)"\s*', filter)
        if not m:
            return _scim_error(
                400,
                "Only 'eq' filters on userName, externalId or emails are supported.",
                "invalidFilter",
            )
        attr, value = m.groups()
        col = {"userName": Identity.username, "externalId": Identity.external_id}.get(
            attr, Identity.email
        )
        stmt = stmt.where(col.ilike(value) if col is not Identity.external_id else col == value)
    count = max(0, min(count, 200))
    rows = list(
        db.scalars(stmt.order_by(Identity.created_at).offset(max(startIndex, 1) - 1).limit(count))
    )
    total = len(list(db.scalars(stmt)))
    return {
        "schemas": [LIST],
        "totalResults": total,
        "startIndex": startIndex,
        "itemsPerPage": len(rows),
        "Resources": [_user(i, request) for i in rows],
    }


@scim.get("/Users/{user_id}", name="scim_get_user")
def get_user(
    user_id: str,
    request: Request,
    client: ApiClient = Depends(scim_client),
    db: Session = Depends(get_db),
):
    i = _get(db, client, user_id)
    if i is None:
        return _scim_error(404, "User not found")
    return _user(i, request)


@scim.post("/Users", status_code=201)
async def create_user(
    request: Request, client: ApiClient = Depends(scim_client), db: Session = Depends(get_db)
):
    body = await request.json()
    data = _fields(body)
    if not data.get("email"):
        return _scim_error(
            400, "An email (or an email-shaped userName) is required.", "invalidValue"
        )
    from app.billing.service import ensure_identity_capacity

    try:
        ensure_identity_capacity(db, client.org_id, 1)
        i, _ = lifecycle.create_identity(
            db, client.organisation, data, actor_label=client.label, setup="email", source="scim"
        )
    except APIError as exc:
        if exc.status_code == 409:
            return _scim_error(409, exc.message, "uniqueness")
        return _scim_error(exc.status_code, exc.message)
    if body.get("active") is False:
        lifecycle.suspend(db, i, "Created inactive by SCIM client", actor_label=client.label)
    audit.record(
        db,
        "scim.user_created",
        organisation_id=client.org_id,
        resource_type="identity",
        resource_id=i.id,
        actor_label=client.label,
        details={"email": i.email},
        request=request,
    )
    db.commit()
    return JSONResponse(_user(i, request), status_code=201, media_type="application/scim+json")


@scim.put("/Users/{user_id}")
async def replace_user(
    user_id: str,
    request: Request,
    client: ApiClient = Depends(scim_client),
    db: Session = Depends(get_db),
):
    i = _get(db, client, user_id)
    if i is None:
        return _scim_error(404, "User not found")
    body = await request.json()
    changes = {k: v for k, v in _fields(body).items() if k not in ("username",)}
    if i.status != "deactivated":
        lifecycle.update_identity(db, i, changes, actor_label=client.label)
    if "active" in body:
        _apply_active(db, client, i, bool(body["active"]))
    audit.record(
        db,
        "scim.user_replaced",
        organisation_id=client.org_id,
        resource_type="identity",
        resource_id=i.id,
        actor_label=client.label,
        request=request,
    )
    db.commit()
    return _user(i, request)


@scim.patch("/Users/{user_id}")
async def patch_user(
    user_id: str,
    request: Request,
    client: ApiClient = Depends(scim_client),
    db: Session = Depends(get_db),
):
    i = _get(db, client, user_id)
    if i is None:
        return _scim_error(404, "User not found")
    body = await request.json()
    changes: dict[str, Any] = {}
    active: bool | None = None
    for op in body.get("Operations", []):
        if (op.get("op") or "").lower() not in ("replace", "add"):
            continue
        path, value = op.get("path"), op.get("value")
        if path is None and isinstance(value, dict):
            if "active" in value:
                active = (
                    bool(value["active"])
                    if not isinstance(value["active"], str)
                    else value["active"].lower() == "true"
                )
            changes |= _fields(value)
        elif path == "active":
            active = value if isinstance(value, bool) else str(value).lower() == "true"
        elif path in ("name.givenName", "name.familyName", "title", "externalId"):
            key = {
                "name.givenName": "first_name",
                "name.familyName": "last_name",
                "title": "job_title",
                "externalId": "external_id",
            }[path]
            changes[key] = value
        elif path and path.startswith("emails"):
            changes["email"] = (
                value if isinstance(value, str) else (value[0].get("value") if value else None)
            )
    changes.pop("username", None)
    changes = {k: v for k, v in changes.items() if v is not None}
    if changes and i.status != "deactivated":
        lifecycle.update_identity(db, i, changes, actor_label=client.label)
    if active is not None:
        _apply_active(db, client, i, active)
    audit.record(
        db,
        "scim.user_patched",
        organisation_id=client.org_id,
        resource_type="identity",
        resource_id=i.id,
        actor_label=client.label,
        details={"fields": sorted(changes), "active": active},
        request=request,
    )
    db.commit()
    return _user(i, request)


@scim.delete("/Users/{user_id}", status_code=204)
def delete_user(
    user_id: str,
    request: Request,
    client: ApiClient = Depends(scim_client),
    db: Session = Depends(get_db),
):
    i = _get(db, client, user_id)
    if i is None:
        return _scim_error(404, "User not found")
    if i.status != "deactivated":
        lifecycle.offboard(db, i, "Deleted by SCIM client", actor_label=client.label)
    audit.record(
        db,
        "scim.user_deleted",
        organisation_id=client.org_id,
        resource_type="identity",
        resource_id=i.id,
        actor_label=client.label,
        request=request,
    )
    db.commit()
    return JSONResponse(None, status_code=204)


def _group(db: Session, g: Group) -> dict[str, Any]:
    members = db.scalars(select(GroupMember.identity_id).where(GroupMember.group_id == g.id))
    return {
        "schemas": [GROUP],
        "id": str(g.id),
        "displayName": g.name,
        "members": [{"value": str(m)} for m in members],
        "meta": {"resourceType": "Group"},
    }


@scim.get("/Groups")
def list_groups(
    filter: str | None = None,
    client: ApiClient = Depends(scim_client),
    db: Session = Depends(get_db),
):  # noqa: A002
    stmt = select(Group).where(Group.organisation_id == client.org_id, Group.kind == "static")
    if filter:
        m = re.fullmatch(r'\s*displayName\s+eq\s+"([^"]*)"\s*', filter)
        if not m:
            return _scim_error(400, "Only displayName eq filters are supported.", "invalidFilter")
        stmt = stmt.where(Group.name.ilike(m.group(1)))
    rows = list(db.scalars(stmt))
    return {
        "schemas": [LIST],
        "totalResults": len(rows),
        "startIndex": 1,
        "itemsPerPage": len(rows),
        "Resources": [_group(db, g) for g in rows],
    }


@scim.post("/Groups", status_code=201)
async def create_group(
    request: Request, client: ApiClient = Depends(scim_client), db: Session = Depends(get_db)
):
    body = await request.json()
    name = (body.get("displayName") or "").strip()
    if len(name) < 2:
        return _scim_error(400, "displayName is required", "invalidValue")
    if db.scalar(
        select(Group.id).where(Group.organisation_id == client.org_id, Group.name.ilike(name))
    ):
        return _scim_error(409, "A group with this name exists", "uniqueness")
    g = Group(
        organisation_id=client.org_id, name=name, description="Provisioned by SCIM", kind="static"
    )
    db.add(g)
    db.flush()
    await _set_members(
        db, client, g, [m.get("value") for m in body.get("members") or []], replace=True
    )
    db.commit()
    return JSONResponse(_group(db, g), status_code=201, media_type="application/scim+json")


async def _set_members(
    db: Session,
    client: ApiClient,
    g: Group,
    ids: list[str],
    *,
    replace: bool = False,
    remove: bool = False,
) -> None:
    wanted = set()
    for v in ids:
        i = _get(db, client, v or "")
        if i is not None:
            wanted.add(i.id)
    current = {
        m.identity_id: m
        for m in db.scalars(select(GroupMember).where(GroupMember.group_id == g.id))
    }
    touched = set()
    if remove:
        for iid in wanted & set(current):
            db.delete(current[iid])
            touched.add(iid)
    else:
        for iid in wanted - set(current):
            db.add(GroupMember(organisation_id=client.org_id, group_id=g.id, identity_id=iid))
            touched.add(iid)
        if replace:
            for iid in set(current) - wanted:
                db.delete(current[iid])
                touched.add(iid)
    db.flush()
    for identity in db.scalars(select(Identity).where(Identity.id.in_(touched))):
        access.reconcile(db, identity, reason=f"SCIM group {g.name} changed")


@scim.patch("/Groups/{group_id}")
async def patch_group(
    group_id: str,
    request: Request,
    client: ApiClient = Depends(scim_client),
    db: Session = Depends(get_db),
):
    try:
        g = db.get(Group, uuid.UUID(group_id))
    except ValueError:
        g = None
    if g is None or g.organisation_id != client.org_id:
        return _scim_error(404, "Group not found")
    body = await request.json()
    for op in body.get("Operations", []):
        kind, path, value = (op.get("op") or "").lower(), op.get("path") or "", op.get("value")
        if path.startswith("members"):
            m = re.match(r'members\[value eq "([^"]+)"\]', path)
            ids = [m.group(1)] if m else [v.get("value") for v in (value or [])]
            await _set_members(
                db, client, g, ids, replace=kind == "replace", remove=kind == "remove"
            )
        elif path == "displayName" and kind == "replace" and isinstance(value, str):
            g.name = value.strip()[:120]
    db.commit()
    return _group(db, g)


@scim.delete("/Groups/{group_id}", status_code=204)
def delete_group(
    group_id: str, client: ApiClient = Depends(scim_client), db: Session = Depends(get_db)
):
    try:
        g = db.get(Group, uuid.UUID(group_id))
    except ValueError:
        g = None
    if g is None or g.organisation_id != client.org_id:
        return _scim_error(404, "Group not found")
    members = list(
        db.scalars(
            select(Identity)
            .join(GroupMember, GroupMember.identity_id == Identity.id)
            .where(GroupMember.group_id == g.id)
        )
    )
    db.delete(g)
    db.flush()
    access.reconcile_many(db, members, reason="SCIM group deleted")
    db.commit()
    return JSONResponse(None, status_code=204)


# --- Enterprise REST API -------------------------------------------------------------------------


class ApiIdentity(BaseModel):
    email: EmailStr
    first_name: str = Field(min_length=1, max_length=100)
    last_name: str = Field(default="", max_length=100)
    employee_id: str | None = Field(default=None, max_length=64)
    identity_type: str = Field(
        default="employee", pattern="^(employee|contractor|student|temporary)$"
    )
    job_title: str | None = Field(default=None, max_length=120)
    location: str | None = Field(default=None, max_length=120)
    manager_email: EmailStr | None = None
    end_date: str | None = None


class ApiOffboard(BaseModel):
    reason: str = Field(min_length=3, max_length=300)
    effective_at: datetime | None = None


def _by_ref(db: Session, client: ApiClient, ref: str) -> Identity:
    stmt = select(Identity).where(Identity.organisation_id == client.org_id)
    try:
        i = db.scalar(stmt.where(Identity.id == uuid.UUID(ref)))
    except ValueError:
        i = db.scalar(stmt.where((Identity.employee_id == ref) | (Identity.email.ilike(ref))))
    if i is None:
        raise APIError(404, "not_found", "Identity not found.")
    return i


@api.get("/identities/{ref}")
def api_get(
    ref: str, client: ApiClient = Depends(api_scope(Perm.USERS_READ)), db: Session = Depends(get_db)
):
    """Look up by identity ID, employee ID or email."""
    return identity_out(db, _by_ref(db, client, ref), full=True)


@api.post("/identities", status_code=201)
def api_create(
    body: ApiIdentity,
    request: Request,
    client: ApiClient = Depends(api_scope(Perm.USERS_CREATE)),
    db: Session = Depends(get_db),
):
    from datetime import date

    from app.billing.service import ensure_identity_capacity

    ensure_identity_capacity(db, client.org_id, 1)
    data = body.model_dump(exclude={"manager_email", "end_date"})
    if body.manager_email:
        mgr = db.scalar(
            select(Identity).where(
                Identity.organisation_id == client.org_id, Identity.email.ilike(body.manager_email)
            )
        )
        data["manager_id"] = mgr.id if mgr else None
    if body.end_date:
        data["end_date"] = date.fromisoformat(body.end_date)
    i, _ = lifecycle.create_identity(
        db, client.organisation, data, actor_label=client.label, setup="email", source="api"
    )
    audit.record(
        db,
        "api.identity_created",
        organisation_id=client.org_id,
        resource_type="identity",
        resource_id=i.id,
        actor_label=client.label,
        details={"email": i.email},
        request=request,
    )
    db.commit()
    return identity_out(db, i, full=True)


@api.post("/identities/{ref}/offboard")
def api_offboard(
    ref: str,
    body: ApiOffboard,
    request: Request,
    client: ApiClient = Depends(api_scope(Perm.USERS_OFFBOARD)),
    db: Session = Depends(get_db),
):
    i = _by_ref(db, client, ref)
    report = lifecycle.offboard(
        db, i, body.reason, actor_label=client.label, effective_at=body.effective_at
    )
    audit.record(
        db,
        "api.identity_offboarded",
        organisation_id=client.org_id,
        resource_type="identity",
        resource_id=i.id,
        actor_label=client.label,
        details={"reason": body.reason},
        request=request,
    )
    db.commit()
    return report


@api.get("/identities/{ref}/access")
def api_access(
    ref: str, client: ApiClient = Depends(api_scope(Perm.USERS_READ)), db: Session = Depends(get_db)
):
    i = _by_ref(db, client, ref)
    return {
        "roles": lifecycle.describe_roles(db, i),
        "grants": lifecycle.describe_access(db, i),
        "as_of": datetime.now(UTC).isoformat(),
    }
