"""Groups, access roles, attribute rules, separation of duties and custom console roles."""

import re
import uuid
from typing import Any, Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import OrgContext, org_scope
from app.api.v1.common import identity_brief, identity_out, iso, owned
from app.core.db import get_db
from app.core.errors import APIError
from app.iam import access
from app.models import (
    AccessGrant,
    AccessRole,
    AccessRoleEntitlement,
    Application,
    ConsoleRole,
    Entitlement,
    Group,
    GroupMember,
    GroupRole,
    Identity,
    Membership,
    RoleAssignment,
    RoleRule,
    SodRule,
)
from app.security.rbac import PERMISSION_GROUPS, Perm, is_system_role
from app.services import audit

router = APIRouter(tags=["Roles and groups"])


def _key(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_")[:60] or "role"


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


class Condition(BaseModel):
    attribute: str = Field(max_length=60)
    operator: Literal["equals", "not_equals", "in", "contains", "starts_with"] = "equals"
    value: Any = None


# --- Groups --------------------------------------------------------------------------------------


class GroupBody(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    description: str | None = Field(default=None, max_length=300)
    kind: Literal["static", "dynamic"] = "static"
    conditions: list[Condition] = Field(default_factory=list)
    owner_identity_id: uuid.UUID | None = None


class GroupUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=120)
    description: str | None = Field(default=None, max_length=300)
    conditions: list[Condition] | None = None
    owner_identity_id: uuid.UUID | None = None


class MembersBody(BaseModel):
    identity_ids: list[uuid.UUID] = Field(min_length=1, max_length=500)


class RoleLink(BaseModel):
    role_id: uuid.UUID


def _group_out(db: Session, g: Group) -> dict[str, Any]:
    roles = db.scalars(
        select(AccessRole)
        .join(GroupRole, GroupRole.access_role_id == AccessRole.id)
        .where(GroupRole.group_id == g.id)
    )
    return {
        "id": str(g.id),
        "name": g.name,
        "description": g.description,
        "kind": g.kind,
        "conditions": g.conditions,
        "owner": identity_brief(db.get(Identity, g.owner_identity_id))
        if g.owner_identity_id
        else None,
        "member_count": db.scalar(
            select(func.count()).select_from(GroupMember).where(GroupMember.group_id == g.id)
        ),
        "roles": [{"id": str(r.id), "name": r.name, "privileged": r.privileged} for r in roles],
        "created_at": iso(g.created_at),
    }


@router.get("/groups")
def list_groups(
    ctx: OrgContext = Depends(org_scope(Perm.USERS_READ)), db: Session = Depends(get_db)
):
    return [
        _group_out(db, g)
        for g in db.scalars(
            select(Group).where(Group.organisation_id == ctx.org_id).order_by(Group.name)
        )
    ]


def _sync_dynamic(db: Session, group: Group) -> None:
    for identity in db.scalars(
        select(Identity).where(
            Identity.organisation_id == group.organisation_id, Identity.status != "deactivated"
        )
    ):
        access.reconcile(db, identity, reason=f"Group {group.name} rules changed")


@router.post("/groups", status_code=201)
def create_group(
    body: GroupBody,
    ctx: OrgContext = Depends(org_scope(Perm.GROUPS_MANAGE)),
    db: Session = Depends(get_db),
):
    if db.scalar(
        select(Group.id).where(
            Group.organisation_id == ctx.org_id, func.lower(Group.name) == body.name.lower()
        )
    ):
        raise APIError(409, "name_taken", "A group with this name exists.")
    conditions = (
        access.validate_conditions([c.model_dump() for c in body.conditions])
        if body.kind == "dynamic"
        else []
    )
    if body.owner_identity_id:
        owned(db, Identity, body.owner_identity_id, ctx.org_id, "Owner")
    g = Group(
        organisation_id=ctx.org_id,
        name=body.name.strip(),
        description=body.description,
        kind=body.kind,
        conditions=conditions,
        owner_identity_id=body.owner_identity_id,
    )
    db.add(g)
    db.flush()
    if g.kind == "dynamic":
        _sync_dynamic(db, g)
    _audit(db, ctx, "group.created", "group", g.id, name=g.name, kind=g.kind)
    db.commit()
    return _group_out(db, g)


@router.get("/groups/{group_id}")
def get_group(
    group_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.USERS_READ)),
    db: Session = Depends(get_db),
):
    g = owned(db, Group, group_id, ctx.org_id, "Group")
    members = db.execute(
        select(GroupMember, Identity)
        .join(Identity, Identity.id == GroupMember.identity_id)
        .where(GroupMember.group_id == g.id)
        .order_by(Identity.last_name)
    ).all()
    return _group_out(db, g) | {
        "members": [identity_out(db, i) | {"membership_source": m.source} for m, i in members]
    }


@router.patch("/groups/{group_id}")
def update_group(
    group_id: uuid.UUID,
    body: GroupUpdate,
    ctx: OrgContext = Depends(org_scope(Perm.GROUPS_MANAGE)),
    db: Session = Depends(get_db),
):
    g = owned(db, Group, group_id, ctx.org_id, "Group")
    data = body.model_dump(exclude_unset=True)
    if "conditions" in data:
        if g.kind != "dynamic":
            raise APIError(422, "static_group", "Only dynamic groups have conditions.")
        g.conditions = access.validate_conditions(data.pop("conditions"))
    for k, v in data.items():
        setattr(g, k, v)
    db.flush()
    if g.kind == "dynamic" and body.conditions is not None:
        _sync_dynamic(db, g)
    _audit(
        db, ctx, "group.updated", "group", g.id, fields=sorted(body.model_dump(exclude_unset=True))
    )
    db.commit()
    return _group_out(db, g)


@router.delete("/groups/{group_id}", status_code=204)
def delete_group(
    group_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.GROUPS_MANAGE)),
    db: Session = Depends(get_db),
):
    g = owned(db, Group, group_id, ctx.org_id, "Group")
    members = list(
        db.scalars(
            select(Identity)
            .join(GroupMember, GroupMember.identity_id == Identity.id)
            .where(GroupMember.group_id == g.id)
        )
    )
    name = g.name
    db.delete(g)
    db.flush()
    access.reconcile_many(db, members, actor_id=ctx.user.id, reason=f"Group {name} deleted")
    _audit(db, ctx, "group.deleted", "group", group_id, name=name)
    db.commit()


@router.post("/groups/{group_id}/members")
def add_members(
    group_id: uuid.UUID,
    body: MembersBody,
    ctx: OrgContext = Depends(org_scope(Perm.GROUPS_MANAGE)),
    db: Session = Depends(get_db),
):
    g = owned(db, Group, group_id, ctx.org_id, "Group")
    if g.kind == "dynamic":
        raise APIError(422, "dynamic_group", "Members of a dynamic group follow its conditions.")
    added = []
    for iid in body.identity_ids:
        identity = owned(db, Identity, iid, ctx.org_id, "Identity")
        if identity.status == "deactivated":
            continue
        if identity.user_id == ctx.user.id and db.scalar(
            select(GroupRole.id).where(GroupRole.group_id == g.id).limit(1)
        ):
            raise APIError(
                403,
                "self_assignment",
                "Ask another administrator to add you to a group that grants access.",
            )
        if db.scalar(
            select(GroupMember.id).where(
                GroupMember.group_id == g.id, GroupMember.identity_id == iid
            )
        ):
            continue
        role_ids = set(
            db.scalars(select(GroupRole.access_role_id).where(GroupRole.group_id == g.id))
        )
        if any(c["enforcement"] == "block" for c in access.sod_conflicts(db, identity, role_ids)):
            raise APIError(
                409, "sod_conflict", f"{identity.display_name} would hold conflicting roles."
            )
        db.add(
            GroupMember(
                organisation_id=ctx.org_id, group_id=g.id, identity_id=iid, added_by=ctx.user.id
            )
        )
        added.append(identity)
    db.flush()
    access.reconcile_many(db, added, actor_id=ctx.user.id, reason=f"Added to {g.name}")
    _audit(db, ctx, "group.members_added", "group", g.id, count=len(added))
    db.commit()
    return {"added": len(added)}


@router.delete("/groups/{group_id}/members/{identity_id}", status_code=204)
def remove_member(
    group_id: uuid.UUID,
    identity_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.GROUPS_MANAGE)),
    db: Session = Depends(get_db),
):
    g = owned(db, Group, group_id, ctx.org_id, "Group")
    m = db.scalar(
        select(GroupMember).where(
            GroupMember.group_id == g.id, GroupMember.identity_id == identity_id
        )
    )
    if m is None:
        raise APIError(404, "not_found", "Not a member.")
    if m.source == "rule":
        raise APIError(422, "dynamic_member", "This membership comes from the group's conditions.")
    db.delete(m)
    db.flush()
    access.reconcile(
        db, db.get(Identity, identity_id), actor_id=ctx.user.id, reason=f"Removed from {g.name}"
    )
    _audit(db, ctx, "group.member_removed", "group", g.id, identity_id=str(identity_id))
    db.commit()


@router.post("/groups/{group_id}/roles", status_code=201)
def add_group_role(
    group_id: uuid.UUID,
    body: RoleLink,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_ASSIGN)),
    db: Session = Depends(get_db),
):
    g = owned(db, Group, group_id, ctx.org_id, "Group")
    role = owned(db, AccessRole, body.role_id, ctx.org_id, "Role")
    if role.privileged:
        raise APIError(
            409, "privileged_role", "Privileged roles can't be granted to a whole group."
        )
    if not db.scalar(
        select(GroupRole.id).where(GroupRole.group_id == g.id, GroupRole.access_role_id == role.id)
    ):
        db.add(GroupRole(organisation_id=ctx.org_id, group_id=g.id, access_role_id=role.id))
        db.flush()
    members = list(
        db.scalars(
            select(Identity)
            .join(GroupMember, GroupMember.identity_id == Identity.id)
            .where(GroupMember.group_id == g.id)
        )
    )
    access.reconcile_many(db, members, actor_id=ctx.user.id, reason=f"{g.name} granted {role.name}")
    _audit(db, ctx, "group.role_added", "group", g.id, role=role.key)
    db.commit()
    return _group_out(db, g)


@router.delete("/groups/{group_id}/roles/{role_id}")
def remove_group_role(
    group_id: uuid.UUID,
    role_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_ASSIGN)),
    db: Session = Depends(get_db),
):
    g = owned(db, Group, group_id, ctx.org_id, "Group")
    link = db.scalar(
        select(GroupRole).where(GroupRole.group_id == g.id, GroupRole.access_role_id == role_id)
    )
    if link is None:
        raise APIError(404, "not_found", "The group doesn't grant that role.")
    db.delete(link)
    db.flush()
    members = list(
        db.scalars(
            select(Identity)
            .join(GroupMember, GroupMember.identity_id == Identity.id)
            .where(GroupMember.group_id == g.id)
        )
    )
    access.reconcile_many(
        db, members, actor_id=ctx.user.id, reason=f"{g.name} no longer grants a role"
    )
    _audit(db, ctx, "group.role_removed", "group", g.id, role_id=str(role_id))
    db.commit()
    return _group_out(db, g)


# --- Access roles --------------------------------------------------------------------------------


class RoleBody(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    key: str | None = Field(default=None, max_length=64)
    description: str | None = Field(default=None, max_length=400)
    privileged: bool = False
    requires_approval: bool = True
    requestable: bool = True
    max_duration_days: int | None = Field(default=None, ge=1, le=3650)
    owner_identity_id: uuid.UUID | None = None
    entitlement_ids: list[uuid.UUID] = Field(default_factory=list)


class RoleUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=120)
    description: str | None = Field(default=None, max_length=400)
    privileged: bool | None = None
    requires_approval: bool | None = None
    requestable: bool | None = None
    max_duration_days: int | None = Field(default=None, ge=1, le=3650)
    owner_identity_id: uuid.UUID | None = None
    entitlement_ids: list[uuid.UUID] | None = None


def role_out(db: Session, r: AccessRole, *, detail: bool = False) -> dict[str, Any]:
    ents = db.execute(
        select(Entitlement, Application)
        .join(AccessRoleEntitlement, AccessRoleEntitlement.entitlement_id == Entitlement.id)
        .join(Application, Application.id == Entitlement.application_id)
        .where(AccessRoleEntitlement.access_role_id == r.id)
        .order_by(Application.name)
    ).all()
    out = {
        "id": str(r.id),
        "key": r.key,
        "name": r.name,
        "description": r.description,
        "privileged": r.privileged,
        "requires_approval": r.requires_approval,
        "requestable": r.requestable,
        "max_duration_days": r.max_duration_days,
        "owner": identity_brief(db.get(Identity, r.owner_identity_id))
        if r.owner_identity_id
        else None,
        "entitlements": [
            {
                "id": str(e.id),
                "key": e.key,
                "name": e.name,
                "privileged": e.privileged,
                "application": {"id": str(a.id), "name": a.name},
            }
            for e, a in ents
        ],
        "holders": db.scalar(
            select(func.count(func.distinct(AccessGrant.identity_id))).where(
                AccessGrant.status == "active",
                AccessGrant.sources.contains([{"role_id": str(r.id)}]),
            )
        )
        or 0,
        "created_at": iso(r.created_at),
    }
    if detail:
        out["rules"] = [
            rule_out(x) for x in db.scalars(select(RoleRule).where(RoleRule.access_role_id == r.id))
        ]
        out["groups"] = [
            {"id": str(g.id), "name": g.name}
            for g in db.scalars(
                select(Group)
                .join(GroupRole, GroupRole.group_id == Group.id)
                .where(GroupRole.access_role_id == r.id)
            )
        ]
        out["direct_assignments"] = [
            {"identity": identity_brief(i), "source": ra.source, "expires_at": iso(ra.expires_at)}
            for ra, i in db.execute(
                select(RoleAssignment, Identity)
                .join(Identity, Identity.id == RoleAssignment.identity_id)
                .where(RoleAssignment.access_role_id == r.id)
            )
        ]
    return out


def _set_entitlements(db: Session, ctx: OrgContext, role: AccessRole, ids: list[uuid.UUID]) -> None:
    wanted = set()
    for eid in ids:
        ent = owned(db, Entitlement, eid, ctx.org_id, "Entitlement")
        wanted.add(ent.id)
        if ent.privileged and not role.privileged:
            raise APIError(
                422,
                "privileged_entitlement",
                f"'{ent.name}' is privileged, so the role must be marked privileged.",
            )
    current = {
        x.entitlement_id: x
        for x in db.scalars(
            select(AccessRoleEntitlement).where(AccessRoleEntitlement.access_role_id == role.id)
        )
    }
    for eid in wanted - set(current):
        db.add(
            AccessRoleEntitlement(
                organisation_id=ctx.org_id, access_role_id=role.id, entitlement_id=eid
            )
        )
    for eid in set(current) - wanted:
        db.delete(current[eid])
    db.flush()


@router.get("/access-roles")
def list_roles(
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_READ)), db: Session = Depends(get_db)
):
    return [
        role_out(db, r)
        for r in db.scalars(
            select(AccessRole)
            .where(AccessRole.organisation_id == ctx.org_id)
            .order_by(AccessRole.name)
        )
    ]


@router.post("/access-roles", status_code=201)
def create_role(
    body: RoleBody,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_MANAGE)),
    db: Session = Depends(get_db),
):
    key = _key(body.key or body.name)
    if db.scalar(
        select(AccessRole.id).where(AccessRole.organisation_id == ctx.org_id, AccessRole.key == key)
    ):
        raise APIError(409, "key_taken", "A role with this key exists.")
    if body.owner_identity_id:
        owned(db, Identity, body.owner_identity_id, ctx.org_id, "Owner")
    role = AccessRole(
        organisation_id=ctx.org_id,
        key=key,
        name=body.name.strip(),
        description=body.description,
        privileged=body.privileged,
        requires_approval=body.requires_approval or body.privileged,
        requestable=body.requestable,
        max_duration_days=body.max_duration_days,
        owner_identity_id=body.owner_identity_id,
        created_by=ctx.user.id,
    )
    db.add(role)
    db.flush()
    _set_entitlements(db, ctx, role, body.entitlement_ids)
    _audit(
        db, ctx, "access_role.created", "access_role", role.id, key=key, privileged=role.privileged
    )
    db.commit()
    return role_out(db, role, detail=True)


@router.get("/access-roles/{role_id}")
def get_role(
    role_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_READ)),
    db: Session = Depends(get_db),
):
    return role_out(db, owned(db, AccessRole, role_id, ctx.org_id, "Role"), detail=True)


@router.patch("/access-roles/{role_id}")
def update_role(
    role_id: uuid.UUID,
    body: RoleUpdate,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_MANAGE)),
    db: Session = Depends(get_db),
):
    role = owned(db, AccessRole, role_id, ctx.org_id, "Role")
    data = body.model_dump(exclude_unset=True)
    ent_ids = data.pop("entitlement_ids", None)
    if data.get("privileged") is False and role.privileged:
        if db.scalar(
            select(Entitlement.id)
            .join(AccessRoleEntitlement, AccessRoleEntitlement.entitlement_id == Entitlement.id)
            .where(
                AccessRoleEntitlement.access_role_id == role.id, Entitlement.privileged.is_(True)
            )
            .limit(1)
        ):
            raise APIError(
                422, "privileged_entitlement", "The role contains privileged entitlements."
            )
    for k, v in data.items():
        setattr(role, k, v)
    if role.privileged:
        role.requires_approval = True
    if ent_ids is not None:
        _set_entitlements(db, ctx, role, ent_ids)
    affected = access.identities_affected_by_role(db, role.id)
    access.reconcile_many(db, affected, actor_id=ctx.user.id, reason=f"Role {role.name} changed")
    _audit(
        db,
        ctx,
        "access_role.updated",
        "access_role",
        role.id,
        fields=sorted(body.model_dump(exclude_unset=True)),
        affected=len(affected),
    )
    db.commit()
    return role_out(db, role, detail=True)


@router.delete("/access-roles/{role_id}", status_code=204)
def delete_role(
    role_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_MANAGE)),
    db: Session = Depends(get_db),
):
    role = owned(db, AccessRole, role_id, ctx.org_id, "Role")
    affected = access.identities_affected_by_role(db, role.id)
    key = role.key
    db.delete(role)
    db.flush()
    access.reconcile_many(db, affected, actor_id=ctx.user.id, reason=f"Role {key} deleted")
    _audit(db, ctx, "access_role.deleted", "access_role", role_id, key=key, affected=len(affected))
    db.commit()


# --- Attribute rules (ABAC assignment) -----------------------------------------------------------


class RuleBody(BaseModel):
    role_id: uuid.UUID
    name: str = Field(min_length=2, max_length=120)
    conditions: list[Condition] = Field(min_length=1, max_length=10)
    enabled: bool = True


class RuleUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=120)
    conditions: list[Condition] | None = None
    enabled: bool | None = None


def rule_out(r: RoleRule) -> dict[str, Any]:
    return {
        "id": str(r.id),
        "role_id": str(r.access_role_id),
        "name": r.name,
        "conditions": r.conditions,
        "enabled": r.enabled,
        "created_at": iso(r.created_at),
    }


@router.get("/role-rules")
def list_rules(
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_READ)), db: Session = Depends(get_db)
):
    out = []
    for r, role in db.execute(
        select(RoleRule, AccessRole)
        .join(AccessRole, AccessRole.id == RoleRule.access_role_id)
        .where(RoleRule.organisation_id == ctx.org_id)
        .order_by(RoleRule.name)
    ):
        matching = sum(
            1
            for i in db.scalars(
                select(Identity).where(
                    Identity.organisation_id == ctx.org_id, Identity.status != "deactivated"
                )
            )
            if access.matches(db, i, r.conditions)
        )
        out.append(
            rule_out(r) | {"role": {"id": str(role.id), "name": role.name}, "matching": matching}
        )
    return out


@router.post("/role-rules/preview")
def preview_rule(
    body: RuleBody,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_READ)),
    db: Session = Depends(get_db),
):
    conditions = access.validate_conditions([c.model_dump() for c in body.conditions])
    hits = [
        i
        for i in db.scalars(
            select(Identity).where(
                Identity.organisation_id == ctx.org_id, Identity.status != "deactivated"
            )
        )
        if access.matches(db, i, conditions)
    ]
    return {"matching": len(hits), "sample": [identity_brief(i) for i in hits[:20]]}


@router.post("/role-rules", status_code=201)
def create_rule(
    body: RuleBody,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_MANAGE)),
    db: Session = Depends(get_db),
):
    role = owned(db, AccessRole, body.role_id, ctx.org_id, "Role")
    if role.privileged:
        raise APIError(422, "privileged_role", "Privileged roles can't be assigned automatically.")
    rule = RoleRule(
        organisation_id=ctx.org_id,
        access_role_id=role.id,
        name=body.name.strip(),
        conditions=access.validate_conditions([c.model_dump() for c in body.conditions]),
        enabled=body.enabled,
        created_by=ctx.user.id,
    )
    db.add(rule)
    db.flush()
    n = access.reconcile_many(
        db,
        list(
            db.scalars(
                select(Identity).where(
                    Identity.organisation_id == ctx.org_id, Identity.status != "deactivated"
                )
            )
        ),
        actor_id=ctx.user.id,
        reason=f"Rule {rule.name} added",
    )
    _audit(
        db,
        ctx,
        "role_rule.created",
        "role_rule",
        rule.id,
        role=role.key,
        conditions=rule.conditions,
        changes=n,
    )
    db.commit()
    return rule_out(rule)


@router.patch("/role-rules/{rule_id}")
def update_rule(
    rule_id: uuid.UUID,
    body: RuleUpdate,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_MANAGE)),
    db: Session = Depends(get_db),
):
    rule = owned(db, RoleRule, rule_id, ctx.org_id, "Rule")
    data = body.model_dump(exclude_unset=True)
    if "conditions" in data:
        rule.conditions = access.validate_conditions(data.pop("conditions"))
    for k, v in data.items():
        setattr(rule, k, v)
    db.flush()
    access.reconcile_many(
        db,
        list(
            db.scalars(
                select(Identity).where(
                    Identity.organisation_id == ctx.org_id, Identity.status != "deactivated"
                )
            )
        ),
        actor_id=ctx.user.id,
        reason=f"Rule {rule.name} changed",
    )
    _audit(
        db,
        ctx,
        "role_rule.updated",
        "role_rule",
        rule.id,
        fields=sorted(body.model_dump(exclude_unset=True)),
    )
    db.commit()
    return rule_out(rule)


@router.delete("/role-rules/{rule_id}", status_code=204)
def delete_rule(
    rule_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_MANAGE)),
    db: Session = Depends(get_db),
):
    rule = owned(db, RoleRule, rule_id, ctx.org_id, "Rule")
    name = rule.name
    db.delete(rule)
    db.flush()
    access.reconcile_many(
        db,
        list(
            db.scalars(
                select(Identity).where(
                    Identity.organisation_id == ctx.org_id, Identity.status != "deactivated"
                )
            )
        ),
        actor_id=ctx.user.id,
        reason=f"Rule {name} deleted",
    )
    _audit(db, ctx, "role_rule.deleted", "role_rule", rule_id, name=name)
    db.commit()


# --- Separation of duties ------------------------------------------------------------------------


class SodBody(BaseModel):
    name: str = Field(min_length=3, max_length=120)
    description: str | None = Field(default=None, max_length=300)
    role_a_id: uuid.UUID
    role_b_id: uuid.UUID
    enforcement: Literal["block", "warn"] = "block"


def sod_out(db: Session, r: SodRule) -> dict[str, Any]:
    a, b = db.get(AccessRole, r.role_a_id), db.get(AccessRole, r.role_b_id)
    return {
        "id": str(r.id),
        "name": r.name,
        "description": r.description,
        "enforcement": r.enforcement,
        "enabled": r.enabled,
        "role_a": {"id": str(a.id), "name": a.name},
        "role_b": {"id": str(b.id), "name": b.name},
        "created_at": iso(r.created_at),
    }


@router.get("/sod-rules")
def list_sod(ctx: OrgContext = Depends(org_scope(Perm.ROLES_READ)), db: Session = Depends(get_db)):
    return [
        sod_out(db, r)
        for r in db.scalars(select(SodRule).where(SodRule.organisation_id == ctx.org_id))
    ]


@router.post("/sod-rules", status_code=201)
def create_sod(
    body: SodBody,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_MANAGE)),
    db: Session = Depends(get_db),
):
    if body.role_a_id == body.role_b_id:
        raise APIError(422, "same_role", "Choose two different roles.")
    owned(db, AccessRole, body.role_a_id, ctx.org_id, "Role")
    owned(db, AccessRole, body.role_b_id, ctx.org_id, "Role")
    r = SodRule(organisation_id=ctx.org_id, created_by=ctx.user.id, **body.model_dump())
    db.add(r)
    db.flush()
    _audit(db, ctx, "sod_rule.created", "sod_rule", r.id, name=r.name)
    db.commit()
    return sod_out(db, r)


@router.delete("/sod-rules/{rule_id}", status_code=204)
def delete_sod(
    rule_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.ROLES_MANAGE)),
    db: Session = Depends(get_db),
):
    r = owned(db, SodRule, rule_id, ctx.org_id, "Rule")
    _audit(db, ctx, "sod_rule.deleted", "sod_rule", r.id, name=r.name)
    db.delete(r)
    db.commit()


# --- Custom console roles ------------------------------------------------------------------------


class ConsoleRoleBody(BaseModel):
    name: str = Field(min_length=2, max_length=80)
    description: str | None = Field(default=None, max_length=300)
    permissions: list[str] = Field(min_length=1)


@router.get("/permissions")
def permission_catalogue(ctx: OrgContext = Depends(org_scope(Perm.ORG_READ))):
    return [
        {"group": g, "permissions": [p.value for p in perms]}
        for g, perms in PERMISSION_GROUPS.items()
    ]


@router.get("/console-roles")
def list_console_roles(
    ctx: OrgContext = Depends(org_scope(Perm.MEMBERS_READ)), db: Session = Depends(get_db)
):
    return [
        {
            "key": r.key,
            "name": r.name,
            "description": r.description,
            "permissions": r.permissions,
            "members": db.scalar(
                select(func.count())
                .select_from(Membership)
                .where(Membership.organisation_id == ctx.org_id, Membership.role == r.key)
            ),
        }
        for r in db.scalars(select(ConsoleRole).where(ConsoleRole.organisation_id == ctx.org_id))
    ]


def _clean_perms(perms: list[str]) -> list[str]:
    valid = set(Perm._value2member_map_)
    bad = [p for p in perms if p not in valid]
    if bad:
        raise APIError(422, "unknown_permission", f"Unknown permission: {bad[0]}.")
    # Custom roles never get the owner-only powers.
    blocked = {Perm.BILLING_MANAGE.value, Perm.CHANGES_APPROVE.value, Perm.BREAK_GLASS_USE.value}
    if blocked & set(perms):
        raise APIError(
            422,
            "reserved_permission",
            "Billing, approving critical changes and emergency access stay with system roles.",
        )
    return sorted(set(perms))


@router.post("/console-roles", status_code=201)
def create_console_role(
    body: ConsoleRoleBody,
    ctx: OrgContext = Depends(org_scope(Perm.MEMBERS_MANAGE)),
    db: Session = Depends(get_db),
):
    if ctx.role != "owner":
        raise APIError(403, "forbidden", "Only owners create console roles.")
    key = "c_" + _key(body.name)[:28]
    if is_system_role(key) or db.scalar(
        select(ConsoleRole.id).where(
            ConsoleRole.organisation_id == ctx.org_id, ConsoleRole.key == key
        )
    ):
        raise APIError(409, "key_taken", "A role with this name exists.")
    r = ConsoleRole(
        organisation_id=ctx.org_id,
        key=key,
        name=body.name.strip(),
        description=body.description,
        permissions=_clean_perms(body.permissions),
        created_by=ctx.user.id,
    )
    db.add(r)
    _audit(db, ctx, "console_role.created", "console_role", key, permissions=r.permissions)
    db.commit()
    return {
        "key": r.key,
        "name": r.name,
        "description": r.description,
        "permissions": r.permissions,
    }


@router.put("/console-roles/{key}")
def update_console_role(
    key: str,
    body: ConsoleRoleBody,
    ctx: OrgContext = Depends(org_scope(Perm.MEMBERS_MANAGE)),
    db: Session = Depends(get_db),
):
    if ctx.role != "owner":
        raise APIError(403, "forbidden", "Only owners change console roles.")
    r = db.scalar(
        select(ConsoleRole).where(ConsoleRole.organisation_id == ctx.org_id, ConsoleRole.key == key)
    )
    if r is None:
        raise APIError(404, "not_found", "Role not found.")
    before = r.permissions
    r.name, r.description, r.permissions = (
        body.name.strip(),
        body.description,
        _clean_perms(body.permissions),
    )
    _audit(
        db,
        ctx,
        "console_role.updated",
        "console_role",
        key,
        added=sorted(set(r.permissions) - set(before)),
        removed=sorted(set(before) - set(r.permissions)),
    )
    db.commit()
    return {
        "key": r.key,
        "name": r.name,
        "description": r.description,
        "permissions": r.permissions,
    }


@router.delete("/console-roles/{key}", status_code=204)
def delete_console_role(
    key: str,
    ctx: OrgContext = Depends(org_scope(Perm.MEMBERS_MANAGE)),
    db: Session = Depends(get_db),
):
    if ctx.role != "owner":
        raise APIError(403, "forbidden", "Only owners delete console roles.")
    r = db.scalar(
        select(ConsoleRole).where(ConsoleRole.organisation_id == ctx.org_id, ConsoleRole.key == key)
    )
    if r is None:
        raise APIError(404, "not_found", "Role not found.")
    if db.scalar(
        select(Membership.id)
        .where(Membership.organisation_id == ctx.org_id, Membership.role == key)
        .limit(1)
    ):
        raise APIError(409, "role_in_use", "Move members to another role first.")
    db.delete(r)
    _audit(db, ctx, "console_role.deleted", "console_role", key)
    db.commit()
