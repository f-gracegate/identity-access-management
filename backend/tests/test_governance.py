"""Access requests, reviews, separation of duties, privileged access and break glass."""

from tests.conftest import (
    PASSWORD,
    access_role,
    department,
    entitlement,
    fake_engine,
    invite_and_join,
    oidc_app,
    person,
    realm_of,
)


def _setup_manager(org):
    """A manager with a console account, and a report."""
    manager_api = invite_and_join(org, "boss@acme.example.com", "manager")
    boss = person(org, "boss@acme.example.com", "Ama", "Boss")
    assert boss["status"] == "invited"
    report = person(org, "staff@acme.example.com", "Kojo", "Staff", manager_id=boss["id"])
    return manager_api, boss, report


def test_access_request_goes_to_the_manager_then_security(org):
    manager_api, boss, report = _setup_manager(org)
    app = oidc_app(org, risk_level="high")
    ent = entitlement(org, app["id"], "payments")
    role = access_role(org, "Payments", [ent])
    r = org.post(
        "/api/v1/access-requests",
        {
            "identity_id": report["id"],
            "kind": "role",
            "target_id": role,
            "justification": "Covering payments while Efua is on leave.",
        },
    )
    assert r.status_code == 201, r.text
    req = r.json()
    assert [s["approver_type"] for s in req["steps"]] == ["manager", "security"]
    assert req["can_decide"] is False  # the owner raised it, and step 1 is the manager's

    pending = manager_api.get("/api/v1/access-requests", params={"to_approve": True}).json()[
        "items"
    ]
    assert [p["id"] for p in pending] == [req["id"]]
    r = manager_api.post(f"/api/v1/access-requests/{req['id']}/reject", {"approve": False})
    assert r.status_code == 422  # a reason is required
    r = manager_api.post(f"/api/v1/access-requests/{req['id']}/approve", {"approve": True})
    assert r.status_code == 200 and r.json()["current_step"] == 2

    security = invite_and_join(org, "sec@acme.example.com", "identity_admin")
    r = security.post(f"/api/v1/access-requests/{req['id']}/approve", {"approve": True})
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "fulfilled"
    grants = org.get(f"/api/v1/identities/{report['id']}/access").json()["grants"]
    assert {g["entitlement_key"] for g in grants} == {"payments"}


def test_no_one_approves_their_own_access(org):
    me = person(org, "owner@acme.example.com", "Ama", "Owner")
    app = oidc_app(org)
    role = access_role(org, "Reports", [entitlement(org, app["id"], "reports")])
    req = org.post(
        "/api/v1/access-requests",
        {
            "identity_id": me["id"],
            "kind": "role",
            "target_id": role,
            "justification": "I need the monthly reports now.",
        },
    ).json()
    r = org.post(f"/api/v1/access-requests/{req['id']}/approve", {"approve": True})
    assert r.status_code == 403 and r.json()["error"]["code"] == "self_approval"
    # Admins can't assign themselves roles directly either.
    r = org.post(f"/api/v1/identities/{me['id']}/roles", {"role_id": role})
    assert r.status_code == 403


def test_separation_of_duties_blocks_conflicting_roles(org):
    app = oidc_app(org)
    maker = access_role(org, "Payment maker", [entitlement(org, app["id"], "maker")])
    checker = access_role(org, "Payment checker", [entitlement(org, app["id"], "checker")])
    r = org.post(
        "/api/v1/sod-rules", {"name": "Maker and checker", "role_a_id": maker, "role_b_id": checker}
    )
    assert r.status_code == 201
    ident = person(org, "pay@acme.example.com")
    assert (
        org.post(f"/api/v1/identities/{ident['id']}/roles", {"role_id": maker}).status_code == 201
    )
    r = org.post(f"/api/v1/identities/{ident['id']}/roles", {"role_id": checker})
    assert r.status_code == 409 and r.json()["error"]["code"] == "sod_conflict"
    r = org.post(
        "/api/v1/access-requests",
        {
            "identity_id": ident["id"],
            "kind": "role",
            "target_id": checker,
            "justification": "Want to approve my own payments.",
        },
    )
    assert r.status_code == 409


def test_access_review_campaign_revokes_rejected_access_and_exports_evidence(org):
    manager_api, boss, report = _setup_manager(org)
    finance = department(org, "Finance")
    org.patch(f"/api/v1/identities/{report['id']}", {"department_id": finance})
    app = oidc_app(org)
    keep = access_role(
        org, "Ledger", [entitlement(org, app["id"], "ledger")], requires_approval=False
    )
    drop = access_role(
        org, "Old payroll", [entitlement(org, app["id"], "payroll")], requires_approval=False
    )
    for role in (keep, drop):
        assert (
            org.post(f"/api/v1/identities/{report['id']}/roles", {"role_id": role}).status_code
            == 201
        )
    r = org.post(
        "/api/v1/access-reviews",
        {
            "name": "Q4 Finance",
            "scope": "department",
            "scope_id": finance,
            "reviewer_mode": "manager",
            "due_in_days": 7,
        },
    )
    assert r.status_code == 201, r.text
    review = r.json()
    assert review["status"] == "active" and review["summary"]["total"] == 2
    mine = manager_api.get(f"/api/v1/access-reviews/{review['id']}").json()["items"]
    assert len(mine) == 2 and all(i["reviewer"]["email"] == "boss@acme.example.com" for i in mine)
    for item in mine:
        decision = "revoke" if item["entitlement"]["name"] == "Payroll" else "keep"
        r = manager_api.post(
            f"/api/v1/access-reviews/{review['id']}/items/{item['id']}",
            {"decision": decision, "comment": "No longer in payroll"},
        )
        assert r.status_code == 200, r.text
    r = org.post(f"/api/v1/access-reviews/{review['id']}/complete", {"force": False})
    assert r.status_code == 200 and r.json()["result"]["revoked"] == 1
    keys = {
        g["entitlement_key"]
        for g in org.get(f"/api/v1/identities/{report['id']}/access").json()["grants"]
    }
    assert keys == {"ledger"}
    csv = org.get(f"/api/v1/access-reviews/{review['id']}/evidence.csv")
    assert csv.status_code == 200 and "No longer in payroll" in csv.text


def test_reviewers_cannot_certify_their_own_access(org):
    me = person(org, "owner@acme.example.com", "Ama", "Owner")
    app = oidc_app(org)
    role = access_role(
        org, "Basic", [entitlement(org, app["id"], "basic")], requires_approval=False
    )
    other = invite_and_join(org, "admin2@acme.example.com", "identity_admin")
    assert other.post(f"/api/v1/identities/{me['id']}/roles", {"role_id": role}).status_code == 201
    review = org.post(
        "/api/v1/access-reviews",
        {
            "name": "All",
            "scope": "all",
            "reviewer_mode": "specific",
            "reviewer_user_id": org.get("/api/v1/auth/me").json()["user"]["id"],
        },
    ).json()
    item = org.get(f"/api/v1/access-reviews/{review['id']}").json()["items"][0]
    r = org.post(f"/api/v1/access-reviews/{review['id']}/items/{item['id']}", {"decision": "keep"})
    assert r.status_code == 403 and r.json()["error"]["code"] == "self_review"


def test_privileged_elevation_needs_two_approvers_for_critical_roles_and_expires(org):
    from app.core.db import SessionLocal
    from app.iam import pam
    from app.models import PrivilegedRequest

    requester = invite_and_join(org, "ops@acme.example.com", "app_admin")
    ops = person(org, "ops@acme.example.com", "Kojo", "Ops")
    cloud = oidc_app(org, name="Cloud console", risk_level="critical")
    admin_ent = entitlement(org, cloud["id"], "administrator", privileged=True)
    role = access_role(org, "Cloud admin", [admin_ent], privileged=True)
    r = org.post(f"/api/v1/identities/{ops['id']}/roles", {"role_id": role})
    assert r.status_code == 409  # privileged roles are never assigned directly

    r = requester.post(
        "/api/v1/privileged-access/requests",
        {
            "role_id": role,
            "duration_minutes": 60,
            "reason": "Patch the database cluster (CHG-1042).",
        },
    )
    assert r.status_code == 201, r.text
    req = r.json()
    assert req["approvals_required"] == 2
    assert (
        requester.post(f"/api/v1/privileged-access/requests/{req['id']}/approve", {}).status_code
        == 403
    )
    sec1 = invite_and_join(org, "sec1@acme.example.com", "security_admin")
    sec2 = invite_and_join(org, "sec2@acme.example.com", "security_admin")
    r = sec1.post(f"/api/v1/privileged-access/requests/{req['id']}/approve", {})
    assert r.json()["status"] == "pending"
    assert (
        sec1.post(f"/api/v1/privileged-access/requests/{req['id']}/approve", {}).status_code == 409
    )
    r = sec2.post(f"/api/v1/privileged-access/requests/{req['id']}/approve", {})
    assert r.json()["status"] == "active" and r.json()["ends_at"]
    grants = org.get(f"/api/v1/identities/{ops['id']}/access").json()["grants"]
    assert {g["entitlement_key"] for g in grants} == {"administrator"}

    db = SessionLocal()
    db.info["rls"] = {"bypass": True}
    from datetime import UTC, datetime, timedelta

    row = db.get(PrivilegedRequest, __import__("uuid").UUID(req["id"]))
    row.ends_at = datetime.now(UTC) - timedelta(seconds=1)
    db.commit()
    assert pam.expire_due(db) == 1
    db.commit()
    db.close()
    assert org.get(f"/api/v1/identities/{ops['id']}/access").json()["grants"] == []
    detail = org.get(f"/api/v1/privileged-access/requests/{req['id']}").json()
    assert detail["status"] == "expired"
    assert [a["event"] for a in detail["activity"]][:3] == ["requested", "approved", "approved"]


def test_break_glass_is_sealed_until_an_emergency_and_needs_a_post_review(org):
    app = oidc_app(org, name="Core", risk_level="critical")
    role = access_role(
        org, "Core admin", [entitlement(org, app["id"], "root", privileged=True)], privileged=True
    )
    bg = person(org, "emergency@acme.example.com", "Emergency", "Admin", identity_type="service")
    r = org.post(
        "/api/v1/privileged-access/break-glass",
        {"identity_id": bg["id"], "role_id": role, "label": "Core banking emergency"},
    )
    assert r.status_code == 201, r.text
    account = r.json()
    realm = fake_engine().realms[realm_of(org.org_id)]
    uid = next(u.id for u in realm.users.values() if u.email == "emergency@acme.example.com")
    assert not realm.users[uid].enabled
    r = org.post(
        f"/api/v1/privileged-access/break-glass/{account['id']}/activate",
        {"reason": "Core banking admin locked out during outage"},
    )
    assert r.status_code == 200, r.text
    req = r.json()
    assert req["kind"] == "break_glass" and req["status"] == "active"
    assert realm.users[uid].enabled
    findings = org.get("/api/v1/findings", params={"kind": "break_glass_used"}).json()["items"]
    assert findings and findings[0]["severity"] == "critical"
    assert (
        org.post(f"/api/v1/privileged-access/break-glass/{account['id']}/seal").status_code == 200
    )
    assert not realm.users[uid].enabled
    r = org.post(
        f"/api/v1/privileged-access/requests/{req['id']}/post-review",
        {"outcome": "justified", "notes": "Outage confirmed by the NOC."},
    )
    assert r.status_code == 403  # someone else must review it
    sec = invite_and_join(org, "sec@acme.example.com", "security_admin")
    r = sec.post(
        f"/api/v1/privileged-access/requests/{req['id']}/post-review",
        {"outcome": "justified", "notes": "Outage confirmed by the NOC."},
    )
    assert r.status_code == 200 and r.json()["post_review_status"] == "justified"


def test_weakening_the_policy_needs_reauthentication_and_a_second_admin(org):
    r = org.put("/api/v1/security/policy", {"changes": {"password_min_length": 14}})
    assert r.json()["status"] == "applied"
    r = org.put("/api/v1/security/policy", {"changes": {"mfa_requirement": "off"}})
    assert r.status_code == 403 and r.json()["error"]["code"] == "reauthentication_required"
    sec = invite_and_join(org, "sec@acme.example.com", "security_admin")
    r = org.put(
        "/api/v1/security/policy", {"changes": {"mfa_requirement": "off"}, "password": PASSWORD}
    )
    assert r.json()["status"] == "pending"
    assert org.get("/api/v1/security/policy").json()["settings"]["mfa_requirement"] == "everyone"
    change = r.json()["change"]
    r = sec.post(
        f"/api/v1/security/changes/{change['id']}/decide", {"approve": True, "password": PASSWORD}
    )
    assert r.status_code == 200 and r.json()["status"] == "approved"
    policy = org.get("/api/v1/security/policy").json()
    assert policy["settings"]["mfa_requirement"] == "off"
    history = org.get("/api/v1/security/policy/history").json()
    assert history[0]["approved_by"]["email"] == "sec@acme.example.com"
    realm = fake_engine().realms[realm_of(org.org_id)]
    assert realm.policy.password_min_length == 14 and realm.policy.mfa_everyone is False


def test_signing_key_rotation(org):
    before = org.get("/api/v1/security/signing-keys").json()
    r = org.post("/api/v1/security/signing-keys/rotate", {"password": "wrong"})
    assert r.status_code == 403
    r = org.post("/api/v1/security/signing-keys/rotate", {"password": PASSWORD})
    assert r.status_code == 200 and r.json()["status"] == "approved"
    after = org.get("/api/v1/security/signing-keys").json()
    assert len(after) == len(before) + 1
    assert sum(1 for k in after if k["status"] == "ACTIVE") == 1
