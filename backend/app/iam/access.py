"""Effective access: from roles, groups, attribute rules and exceptions to concrete grants.

``reconcile`` is the single place that decides what an identity should hold. It compares the
desired entitlements with the active grants, records why each grant exists, and queues the
provisioning jobs to add or remove access in the engine and in applications.
"""

import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.iam import provisioning
from app.models import (
    AccessGrant,
    AccessRole,
    AccessRoleEntitlement,
    Application,
    Department,
    DirectEntitlement,
    Entitlement,
    Group,
    GroupMember,
    GroupRole,
    Identity,
    ProvisioningJob,
    RoleAssignment,
    RoleRule,
    SodRule,
)

ATTRIBUTES = ("department", "location", "identity_type", "job_title", "employee_id")
OPERATORS = ("equals", "not_equals", "in", "contains", "starts_with")
DEFAULT_ENTITLEMENT = "user"


def attribute_value(db: Session, identity: Identity, attribute: str) -> str:
    if attribute == "department":
        if identity.department_id is None:
            return ""
        dept = db.get(Department, identity.department_id)
        return dept.name if dept else ""
    if attribute in ("location", "identity_type", "job_title", "employee_id"):
        return getattr(identity, attribute) or ""
    if attribute.startswith("attributes."):
        return str((identity.attributes or {}).get(attribute.split(".", 1)[1], ""))
    return ""


def matches(db: Session, identity: Identity, conditions: list[dict[str, Any]]) -> bool:
    if not conditions:
        return False
    for cond in conditions:
        actual = attribute_value(db, identity, cond.get("attribute", "")).strip().lower()
        op = cond.get("operator", "equals")
        value = cond.get("value")
        if op == "in":
            wanted = [str(v).strip().lower() for v in (value or [])]
            ok = actual in wanted
        else:
            v = str(value or "").strip().lower()
            ok = {
                "equals": actual == v,
                "not_equals": actual != v,
                "contains": bool(v) and v in actual,
                "starts_with": bool(v) and actual.startswith(v),
            }.get(op, False)
        if not ok:
            return False
    return True


def validate_conditions(conditions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    from app.core.errors import APIError

    clean = []
    for c in conditions:
        attr = c.get("attribute", "")
        if attr not in ATTRIBUTES and not (attr.startswith("attributes.") and len(attr) > 11):
            raise APIError(422, "invalid_condition", f"Unknown attribute: {attr}.")
        if c.get("operator") not in OPERATORS:
            raise APIError(422, "invalid_condition", "Choose a valid operator.")
        if c["operator"] == "in" and not isinstance(c.get("value"), list):
            raise APIError(422, "invalid_condition", "'in' needs a list of values.")
        clean.append({"attribute": attr, "operator": c["operator"], "value": c.get("value")})
    if not clean:
        raise APIError(422, "invalid_condition", "Add at least one condition.")
    return clean


def sync_dynamic_groups(db: Session, identity: Identity) -> None:
    groups = db.scalars(
        select(Group).where(
            Group.organisation_id == identity.organisation_id, Group.kind == "dynamic"
        )
    ).all()
    current = {
        m.group_id: m
        for m in db.scalars(
            select(GroupMember).where(
                GroupMember.identity_id == identity.id, GroupMember.source == "rule"
            )
        )
    }
    active = identity.status != "deactivated"
    for g in groups:
        should = active and matches(db, identity, g.conditions)
        if should and g.id not in current:
            exists = db.scalar(
                select(GroupMember).where(
                    GroupMember.group_id == g.id, GroupMember.identity_id == identity.id
                )
            )
            if exists is None:
                db.add(
                    GroupMember(
                        organisation_id=identity.organisation_id,
                        group_id=g.id,
                        identity_id=identity.id,
                        source="rule",
                    )
                )
        elif not should and g.id in current:
            db.delete(current[g.id])
    db.flush()


@dataclass
class RoleSource:
    role: AccessRole
    via: str  # direct | request | privileged | mover_hold | group | rule
    label: str
    expires_at: datetime | None = None
    ref: str | None = None


def held_roles(db: Session, identity: Identity, now: datetime | None = None) -> list[RoleSource]:
    """Every access role the identity holds, with how it holds it."""
    now = now or datetime.now(UTC)
    out: list[RoleSource] = []
    for ra, role in db.execute(
        select(RoleAssignment, AccessRole)
        .join(AccessRole, AccessRole.id == RoleAssignment.access_role_id)
        .where(RoleAssignment.identity_id == identity.id)
    ):
        if ra.expires_at is not None and ra.expires_at <= now:
            continue
        label = {
            "direct": "Assigned directly",
            "request": "Approved request",
            "privileged": "Time-limited elevation",
            "mover_hold": "Kept pending mover review",
        }.get(ra.source, ra.source)
        out.append(RoleSource(role, ra.source, label, ra.expires_at, str(ra.id)))
    for group, role in db.execute(
        select(Group, AccessRole)
        .join(GroupMember, GroupMember.group_id == Group.id)
        .join(GroupRole, GroupRole.group_id == Group.id)
        .join(AccessRole, AccessRole.id == GroupRole.access_role_id)
        .where(GroupMember.identity_id == identity.id)
    ):
        out.append(RoleSource(role, "group", f"Member of {group.name}", None, str(group.id)))
    rules = db.execute(
        select(RoleRule, AccessRole)
        .join(AccessRole, AccessRole.id == RoleRule.access_role_id)
        .where(RoleRule.organisation_id == identity.organisation_id, RoleRule.enabled.is_(True))
    ).all()
    for rule, role in rules:
        if matches(db, identity, rule.conditions):
            out.append(RoleSource(role, "rule", f"Rule: {rule.name}", None, str(rule.id)))
    return out


def desired_entitlements(db: Session, identity: Identity) -> dict[uuid.UUID, list[dict]]:
    now = datetime.now(UTC)
    want: dict[uuid.UUID, list[dict]] = {}
    if identity.status == "deactivated":
        return want
    sources = held_roles(db, identity, now)
    role_ids = {s.role.id for s in sources}
    ents_by_role: dict[uuid.UUID, list[uuid.UUID]] = {}
    if role_ids:
        for are in db.scalars(
            select(AccessRoleEntitlement).where(AccessRoleEntitlement.access_role_id.in_(role_ids))
        ):
            ents_by_role.setdefault(are.access_role_id, []).append(are.entitlement_id)
    for s in sources:
        for ent_id in ents_by_role.get(s.role.id, []):
            want.setdefault(ent_id, []).append(
                {
                    "type": "role",
                    "role_id": str(s.role.id),
                    "role": s.role.name,
                    "via": s.via,
                    "label": s.label,
                    "ref": s.ref,
                    "expires_at": s.expires_at.isoformat() if s.expires_at else None,
                }
            )
    for de in db.scalars(
        select(DirectEntitlement).where(DirectEntitlement.identity_id == identity.id)
    ):
        if de.expires_at is not None and de.expires_at <= now:
            continue
        want.setdefault(de.entitlement_id, []).append(
            {
                "type": "entitlement",
                "via": de.source,
                "label": "Granted directly" if de.source == "direct" else "Approved request",
                "ref": str(de.id),
                "expires_at": de.expires_at.isoformat() if de.expires_at else None,
            }
        )
    if identity.identity_type != "service":
        open_apps = db.execute(
            select(Entitlement.id)
            .join(Application, Application.id == Entitlement.application_id)
            .where(
                Application.organisation_id == identity.organisation_id,
                Application.assignment == "open",
                Application.status == "active",
                Entitlement.key == DEFAULT_ENTITLEMENT,
            )
        ).all()
        for (ent_id,) in open_apps:
            want.setdefault(ent_id, []).append(
                {
                    "type": "open",
                    "via": "open",
                    "label": "Available to everyone",
                    "ref": None,
                    "expires_at": None,
                }
            )
    return want


def would_be_privileged(db: Session, identity: Identity) -> bool:
    if any(s.role.privileged for s in held_roles(db, identity)):
        return True
    want = desired_entitlements(db, identity)
    if not want:
        return False
    return bool(
        db.scalar(
            select(Entitlement.id)
            .where(Entitlement.id.in_(set(want)), Entitlement.privileged.is_(True))
            .limit(1)
        )
    )


def _expiry(sources: list[dict]) -> datetime | None:
    if not sources or any(s.get("expires_at") is None for s in sources):
        return None
    return max(datetime.fromisoformat(s["expires_at"]) for s in sources)


@dataclass
class Change:
    added: list[AccessGrant] = field(default_factory=list)
    removed: list[AccessGrant] = field(default_factory=list)


def reconcile(
    db: Session,
    identity: Identity,
    *,
    actor_id: uuid.UUID | None = None,
    reason: str = "Access changed",
    provision: bool = True,
) -> Change:
    sync_dynamic_groups(db, identity)
    want = desired_entitlements(db, identity)
    active = {
        g.entitlement_id: g
        for g in db.scalars(
            select(AccessGrant).where(
                AccessGrant.identity_id == identity.id, AccessGrant.status == "active"
            )
        )
    }
    change = Change()
    now = datetime.now(UTC)
    ents = {
        e.id: e
        for e in db.scalars(select(Entitlement).where(Entitlement.id.in_(set(want) | set(active))))
    }
    apps = {
        a.id: a
        for a in db.scalars(
            select(Application).where(Application.id.in_({e.application_id for e in ents.values()}))
        )
    }

    for ent_id, sources in want.items():
        ent = ents.get(ent_id)
        if ent is None:
            continue
        grant = active.get(ent_id)
        if grant is not None:
            grant.sources = sources
            grant.expires_at = _expiry(sources)
            continue
        app = apps[ent.application_id]
        grant = AccessGrant(
            id=uuid.uuid4(),
            organisation_id=identity.organisation_id,
            identity_id=identity.id,
            entitlement_id=ent_id,
            application_id=app.id,
            sources=sources,
            expires_at=_expiry(sources),
            provisioning_state="pending"
            if app.engine_client_id or app.protocol in ("oidc", "saml")
            else "not_required",
            granted_at=now,
        )
        db.add(grant)
        change.added.append(grant)

    for ent_id, grant in active.items():
        if ent_id in want:
            continue
        grant.status = "revoked"
        grant.revoked_at = now
        grant.revoked_by = actor_id
        grant.revoke_reason = reason[:200]
        change.removed.append(grant)
    db.flush()

    identity.privileged = (
        any(
            ents[g.entitlement_id].privileged
            for g in active.values()
            if g.status == "active" and g.entitlement_id in ents
        )
        or any(ents[g.entitlement_id].privileged for g in change.added)
        or any(s.role.privileged for s in held_roles(db, identity))
    )

    if provision:
        _provision(db, identity, change, apps, ents)
    return change


def _provision(db: Session, identity: Identity, change: Change, apps: dict, ents: dict) -> None:
    touched_apps: set[uuid.UUID] = set()
    for grant in change.added:
        app = apps[grant.application_id]
        ent = ents[grant.entitlement_id]
        touched_apps.add(app.id)
        if app.protocol in ("oidc", "saml"):
            provisioning.enqueue(
                db,
                identity.organisation_id,
                "engine",
                "grant",
                identity=identity,
                application=app,
                grant=grant,
                payload={"entitlement": ent.key},
                key=f"grant:{grant.id}",
            )
        elif app.provisioning == "none":
            grant.provisioning_state = "not_required"
    for grant in change.removed:
        app = apps[grant.application_id]
        ent = ents[grant.entitlement_id]
        touched_apps.add(app.id)
        if app.protocol in ("oidc", "saml"):
            provisioning.enqueue(
                db,
                identity.organisation_id,
                "engine",
                "revoke",
                identity=identity,
                application=app,
                grant=grant,
                payload={"entitlement": ent.key},
                key=f"revoke:{grant.id}",
            )
        elif app.provisioning == "none":
            grant.provisioning_state = "removed"
    for app_id in touched_apps:
        sync_application_account(db, identity, apps[app_id])


def sync_application_account(db: Session, identity: Identity, app: Application) -> None:
    """Create, update or disable the identity's account inside a provisioned application."""
    if app.provisioning == "none" or app.status != "active":
        return
    still_has = db.scalar(
        select(AccessGrant.id)
        .where(
            AccessGrant.identity_id == identity.id,
            AccessGrant.application_id == app.id,
            AccessGrant.status == "active",
        )
        .limit(1)
    )
    active = still_has is not None and identity.status in ("active", "invited")
    op = (
        ("account.upsert" if active else "account.disable")
        if app.provisioning == "scim"
        else ("account.update" if active else "account.disable")
    )
    # A newer change supersedes older ones that haven't run yet (or that wait for the owner).
    waiting = list(
        db.scalars(
            select(ProvisioningJob).where(
                ProvisioningJob.application_id == app.id,
                ProvisioningJob.identity_id == identity.id,
                ProvisioningJob.status.in_(("pending", "failed", "awaiting_confirmation")),
            )
        )
    )
    if (
        any(j.operation == op and j.status == "awaiting_confirmation" for j in waiting)
        and app.provisioning != "scim"
    ):
        return
    for j in waiting:
        j.status = "cancelled"
        j.last_error = "Superseded by a newer change"
    stamp = uuid.uuid4().hex[:8]
    if app.provisioning == "scim":
        provisioning.enqueue(
            db,
            identity.organisation_id,
            "scim",
            "account.upsert" if active else "account.disable",
            identity=identity,
            application=app,
            key=f"scim:{app.id}:{identity.id}:{stamp}",
        )
    else:
        provisioning.enqueue(
            db,
            identity.organisation_id,
            "manual",
            "account.update" if active else "account.disable",
            identity=identity,
            application=app,
            payload={
                "instruction": (
                    f"Update {identity.display_name}'s access in {app.name} to: "
                    + ", ".join(provisioning.app_roles_for(db, identity.id, app.id))
                    if active
                    else f"Disable {identity.display_name}'s account in {app.name}."
                )
            },
            key=f"manual:{app.id}:{identity.id}:{stamp}",
        )


def ensure_default_entitlement(db: Session, app: Application) -> Entitlement:
    ent = db.scalar(
        select(Entitlement).where(
            Entitlement.application_id == app.id, Entitlement.key == DEFAULT_ENTITLEMENT
        )
    )
    if ent is None:
        ent = Entitlement(
            organisation_id=app.organisation_id,
            application_id=app.id,
            key=DEFAULT_ENTITLEMENT,
            name="Access",
            description=f"Can sign in to {app.name}",
        )
        db.add(ent)
        db.flush()
    return ent


def sod_conflicts(db: Session, identity: Identity, adding_role_ids: set[uuid.UUID]) -> list[dict]:
    held = {s.role.id for s in held_roles(db, identity)}
    combined = held | adding_role_ids
    out = []
    for rule in db.scalars(
        select(SodRule).where(
            SodRule.organisation_id == identity.organisation_id, SodRule.enabled.is_(True)
        )
    ):
        if (
            rule.role_a_id in combined
            and rule.role_b_id in combined
            and (
                rule.role_a_id in adding_role_ids
                or rule.role_b_id in adding_role_ids
                or not adding_role_ids
            )
        ):
            out.append(
                {"rule_id": str(rule.id), "rule": rule.name, "enforcement": rule.enforcement}
            )
    return out


def identities_affected_by_role(db: Session, role_id: uuid.UUID) -> list[Identity]:
    """Everyone who could hold the role (for reconciling after the role changes)."""
    org_id = db.get(AccessRole, role_id).organisation_id
    ids = set(
        db.scalars(
            select(RoleAssignment.identity_id).where(RoleAssignment.access_role_id == role_id)
        )
    )
    ids |= set(
        db.scalars(
            select(GroupMember.identity_id)
            .join(GroupRole, GroupRole.group_id == GroupMember.group_id)
            .where(GroupRole.access_role_id == role_id)
        )
    )
    if db.scalar(select(RoleRule.id).where(RoleRule.access_role_id == role_id).limit(1)):
        ids |= set(
            db.scalars(
                select(Identity.id).where(
                    Identity.organisation_id == org_id, Identity.status != "deactivated"
                )
            )
        )
    ids |= set(
        db.scalars(
            select(AccessGrant.identity_id).where(
                AccessGrant.status == "active",
                AccessGrant.sources.contains([{"role_id": str(role_id)}]),
            )
        )
    )
    if not ids:
        return []
    return list(db.scalars(select(Identity).where(Identity.id.in_(ids))))


def reconcile_many(db: Session, identities: list[Identity], *, actor_id=None, reason: str) -> int:
    changed = 0
    for identity in identities:
        c = reconcile(db, identity, actor_id=actor_id, reason=reason)
        changed += len(c.added) + len(c.removed)
    return changed


def expire_time_limited(db: Session, org_id: uuid.UUID | None = None) -> int:
    """Remove expired role assignments and exceptions, then reconcile those identities."""
    now = datetime.now(UTC)
    q1 = select(RoleAssignment.identity_id).where(RoleAssignment.expires_at <= now)
    q2 = select(DirectEntitlement.identity_id).where(DirectEntitlement.expires_at <= now)
    if org_id:
        q1 = q1.where(RoleAssignment.organisation_id == org_id)
        q2 = q2.where(DirectEntitlement.organisation_id == org_id)
    ids = set(db.scalars(q1)) | set(db.scalars(q2))
    if not ids:
        return 0
    db.execute(
        delete(RoleAssignment).where(
            RoleAssignment.expires_at <= now, RoleAssignment.identity_id.in_(ids)
        )
    )
    db.execute(
        delete(DirectEntitlement).where(
            DirectEntitlement.expires_at <= now, DirectEntitlement.identity_id.in_(ids)
        )
    )
    for identity in db.scalars(select(Identity).where(Identity.id.in_(ids))):
        reconcile(db, identity, reason="Time-limited access ended")
    return len(ids)
