"""Tenant isolation and console authorisation: the scenarios the release rule depends on."""

import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import ProgrammingError

from app.core.db import SessionLocal, set_tenant_context
from app.models import AuditLog, Identity
from tests.conftest import create_org, enable_mfa, invite_and_join, person, register, set_plan


@pytest.fixture
def two_tenants():
    a = register("a@alpha.example.com")
    create_org(a, "Alpha Ltd")
    b = register("b@beta.example.com")
    create_org(b, "Beta Ltd")
    ident_b = person(b, "staff@beta.example.com")
    return a, b, ident_b


def test_user_cannot_read_another_organisations_identity(two_tenants):
    a, b, ident_b = two_tenants
    assert a.get(f"/api/v1/identities/{ident_b['id']}").status_code == 404
    r = a.get(f"/api/v1/identities/{ident_b['id']}", headers={"x-organisation-id": b.org_id})
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "organisation_not_found"
    assert a.get(f"/api/v1/organisations/{b.org_id}/members").status_code == 404
    assert a.get("/api/v1/identities").json()["total"] == 0
    # Acting on it is refused the same way.
    r = a.post(f"/api/v1/identities/{ident_b['id']}/suspend", {"reason": "not yours"})
    assert r.status_code == 404


def test_each_organisation_gets_its_own_realm(two_tenants):
    from tests.conftest import fake_engine, realm_of

    a, b, ident_b = two_tenants
    engine = fake_engine()
    realm_a, realm_b = realm_of(a.org_id), realm_of(b.org_id)
    assert realm_a != realm_b and realm_a in engine.realms and realm_b in engine.realms
    emails_b = {u.email for u in engine.realms[realm_b].users.values()}
    assert "staff@beta.example.com" in emails_b
    assert not engine.realms[realm_a].users


def test_row_level_security_blocks_cross_tenant_rows_in_the_database(two_tenants):
    a, b, _ = two_tenants
    person(a, "staff@alpha.example.com")
    db = SessionLocal()
    db.info["rls"] = {}
    assert db.scalars(select(Identity)).all() == []
    db.rollback()
    set_tenant_context(db, org=a.org_id)
    rows = db.scalars(select(Identity)).all()
    assert rows and {str(r.organisation_id) for r in rows} == {a.org_id}
    db.close()


def test_audit_and_lifecycle_history_are_append_only(owner):
    person(owner, "kofi@acme.example.com")
    db = SessionLocal()
    db.info["rls"] = {}
    set_tenant_context(db, org=owner.org_id)
    assert db.scalars(select(AuditLog)).first() is not None
    for table, column in (("audit_logs", "action"), ("identity_lifecycle_events", "summary")):
        with pytest.raises(ProgrammingError):
            db.execute(text(f"UPDATE {table} SET {column} = 'tampered'"))  # noqa: S608
        db.rollback()
        set_tenant_context(db, org=owner.org_id)
        with pytest.raises(ProgrammingError):
            db.execute(text(f"DELETE FROM {table}"))  # noqa: S608
        db.rollback()
        set_tenant_context(db, org=owner.org_id)
    db.close()


def test_removed_member_loses_access_immediately(owner):
    member = invite_and_join(owner, "tech@acme.example.com", "viewer")
    assert member.get("/api/v1/identities").status_code == 200
    members = owner.get(f"/api/v1/organisations/{owner.org_id}/members").json()
    tech = next(m for m in members if m["email"] == "tech@acme.example.com")
    r = owner.delete(f"/api/v1/organisations/{owner.org_id}/members/{tech['id']}")
    assert r.status_code == 204
    assert member.get("/api/v1/identities").status_code == 404


def test_suspended_member_loses_access(owner):
    member = invite_and_join(owner, "temp@acme.example.com", "viewer")
    mid = next(
        m["id"]
        for m in owner.get(f"/api/v1/organisations/{owner.org_id}/members").json()
        if m["email"] == "temp@acme.example.com"
    )
    owner.patch(f"/api/v1/organisations/{owner.org_id}/members/{mid}", {"status": "suspended"})
    assert member.get("/api/v1/identities").status_code == 404


def test_privilege_escalation_is_refused(owner):
    admin = invite_and_join(owner, "admin@acme.example.com", "identity_admin")
    members = admin.get(f"/api/v1/organisations/{owner.org_id}/members").json()
    me = next(m for m in members if m["is_you"])
    the_owner = next(m for m in members if m["role"] == "owner")
    base = f"/api/v1/organisations/{owner.org_id}/members"
    assert admin.patch(f"{base}/{me['id']}", {"role": "owner"}).status_code == 403
    assert admin.patch(f"{base}/{the_owner['id']}", {"role": "viewer"}).status_code == 403
    assert admin.delete(f"{base}/{the_owner['id']}").status_code == 403
    r = admin.post(
        f"/api/v1/organisations/{owner.org_id}/invitations",
        {"email": "boss@acme.example.com", "role": "owner"},
    )
    assert r.status_code == 403  # identity administrators don't manage console members


def test_granting_a_sensitive_role_needs_a_second_administrator(owner):
    second = invite_and_join(owner, "co@acme.example.com", "identity_admin")
    base = f"/api/v1/organisations/{owner.org_id}/members"
    target = next(m for m in owner.get(base).json() if m["email"] == "co@acme.example.com")
    # A single owner with nobody else able to approve: applied, flagged as self-approved.
    r = owner.patch(f"{base}/{target['id']}", {"role": "security_admin"})
    assert r.status_code == 200
    changes = owner.get("/api/v1/security/changes").json()
    assert changes[0]["status"] == "approved"
    assert "Self-approved" in changes[0]["decision_comment"]
    assert second.get("/api/v1/auth/me").json()["memberships"][0]["role"] == "security_admin"

    # Now someone else can approve, so the next grant waits.
    third = invite_and_join(owner, "new@acme.example.com", "viewer")
    target3 = next(m for m in owner.get(base).json() if m["email"] == "new@acme.example.com")
    owner.patch(f"{base}/{target3['id']}", {"role": "owner"})
    assert third.get("/api/v1/auth/me").json()["memberships"][0]["role"] == "viewer"
    pending = next(
        c for c in second.get("/api/v1/security/changes").json() if c["status"] == "pending"
    )
    assert pending["can_decide"]
    from tests.conftest import PASSWORD

    r = second.post(
        f"/api/v1/security/changes/{pending['id']}/decide", {"approve": True, "password": PASSWORD}
    )
    assert r.status_code == 200 and r.json()["status"] == "approved"
    assert third.get("/api/v1/auth/me").json()["memberships"][0]["role"] == "owner"


@pytest.mark.parametrize(
    ("role", "read", "create", "audit", "members", "policy", "apps"),
    [
        ("identity_admin", True, True, False, False, False, False),
        ("security_admin", True, False, True, False, True, False),
        ("app_admin", True, False, False, False, False, True),
        ("manager", True, False, False, False, False, False),
        ("auditor", True, False, True, False, False, False),
        ("viewer", True, False, False, False, False, False),
    ],
)
def test_console_roles_are_enforced_by_the_api(
    owner, role, read, create, audit, members, policy, apps
):
    set_plan(owner.org_id)
    member = invite_and_join(owner, f"{role}@acme.example.com", role)
    assert (member.get("/api/v1/identities").status_code == 200) is read
    r = member.post(
        "/api/v1/identities",
        {"email": f"n-{role}@acme.example.com", "first_name": "N", "setup": "none"},
    )
    assert (r.status_code == 201) is create
    assert (member.get("/api/v1/audit-logs").status_code == 200) is audit
    r = member.post(
        f"/api/v1/organisations/{owner.org_id}/invitations",
        {"email": "x@acme.example.com", "role": "viewer"},
    )
    assert (r.status_code == 201) is members
    r = member.put("/api/v1/security/policy", {"changes": {"password_min_length": 14}})
    assert (r.status_code == 200) is policy
    r = member.post(
        "/api/v1/applications",
        {"name": f"App {role}", "protocol": "oidc", "redirect_uris": ["https://a.example/cb"]},
    )
    assert (r.status_code == 201) is apps


def test_custom_console_roles(owner):
    r = owner.post(
        "/api/v1/console-roles",
        {"name": "Helpdesk", "permissions": ["users.read", "credentials.reset"]},
    )
    assert r.status_code == 201
    key = r.json()["key"]
    r = owner.post("/api/v1/console-roles", {"name": "Sneaky", "permissions": ["changes.approve"]})
    assert r.status_code == 422
    member = invite_and_join(owner, "help@acme.example.com", key)
    assert member.get("/api/v1/identities").status_code == 200
    assert member.get("/api/v1/applications").status_code == 403
    me = member.get("/api/v1/auth/me").json()["memberships"][0]
    assert set(me["permissions"]) == {"users.read", "credentials.reset"}
    assert owner.delete(f"/api/v1/console-roles/{key}").status_code == 409  # in use


def test_invitation_only_works_for_the_invited_email(owner):
    r = owner.post(
        f"/api/v1/organisations/{owner.org_id}/invitations",
        {"email": "right@acme.example.com", "role": "viewer"},
    )
    token = r.json()["invite_url"].rsplit("/", 1)[1]
    wrong = register("wrong@elsewhere.example.com")
    r = wrong.post("/api/v1/auth/invitations/accept", {"token": token})
    assert r.status_code == 403
    assert wrong.get("/api/v1/organisations").json() == []


def test_organisation_mfa_requirement_for_console_users(owner):
    member = invite_and_join(owner, "nomfa@acme.example.com", "viewer")
    r = owner.patch(f"/api/v1/organisations/{owner.org_id}", {"require_mfa": True})
    assert r.status_code == 409
    enable_mfa(owner)
    assert (
        owner.patch(f"/api/v1/organisations/{owner.org_id}", {"require_mfa": True}).status_code
        == 200
    )
    r = member.get("/api/v1/identities")
    assert r.status_code == 403 and r.json()["error"]["code"] == "mfa_enrolment_required"
    enable_mfa(member)
    assert member.get("/api/v1/identities").status_code == 200


def test_platform_console_requires_platform_admin(owner):
    assert owner.get("/api/v1/platform/organisations").status_code == 403


def test_row_level_security_is_forced_on_every_private_table(owner_engine):
    from app.models import Base

    private = {t.name for t in Base.metadata.sorted_tables if "organisation_id" in t.c}
    private |= {"notifications", "push_devices", "memberships", "organisations", "user_consents"}
    with owner_engine.connect() as conn:
        rows = conn.execute(
            text(
                "SELECT relname FROM pg_class WHERE relkind = 'r' AND relrowsecurity "
                "AND relforcerowsecurity AND relnamespace = 'public'::regnamespace"
            )
        ).scalars()
        forced = set(rows)
    assert private - forced == set()
