"""Audit chain, sign-in risk, findings, applications, SCIM (both ways), portal and API keys."""

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from app.engine.base import EngineEvent
from app.main import app
from tests.conftest import access_role, entitlement, fake_engine, oidc_app, person, realm_of


def test_audit_chain_is_intact_and_detects_tampering(org, owner_engine):
    person(org, "a@acme.example.com")
    person(org, "b@acme.example.com")
    r = org.get("/api/v1/audit-logs/verify").json()
    assert r["valid"] and r["checked"] >= 3
    entries = org.get("/api/v1/audit-logs").json()["items"]
    assert all(e["entry_hash"] for e in entries)
    from sqlalchemy import text

    with owner_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE audit_logs SET details = '{\"forged\": true}' WHERE sequence = 2 "
                "AND organisation_id = :o"
            ),
            {"o": org.org_id},
        )
    r = org.get("/api/v1/audit-logs/verify").json()
    assert not r["valid"] and r["break_at"] == 2


def _event(realm, uid, kind, minutes_ago=0, ip="102.176.4.20", country="GH"):
    fake_engine().add_event(
        realm,
        EngineEvent(
            id=uuid.uuid4().hex,
            time=datetime.now(UTC) - timedelta(minutes=minutes_ago),
            type=kind,
            user_id=uid,
            session_id=None,
            client_id="finance-erp",
            ip_address=ip,
            error="invalid_user_credentials" if kind == "LOGIN_ERROR" else None,
            details={"country": country, "username": "x"},
        ),
    )


def test_sign_in_events_update_identities_and_raise_findings(org):
    ident = person(org, "risk@acme.example.com")
    realm = realm_of(org.org_id)
    uid = next(
        u.id
        for u in fake_engine().realms[realm].users.values()
        if u.email == "risk@acme.example.com"
    )
    _event(realm, uid, "LOGIN", 90)
    for n in range(5):
        _event(realm, uid, "LOGIN_ERROR", 10 - n, ip="41.190.12.77", country="NG")
    _event(realm, uid, "LOGIN", 1, ip="41.190.12.77", country="NG")
    r = org.post("/api/v1/security-events/collect")
    assert r.status_code == 200 and r.json()["collected"] == 7
    assert org.post("/api/v1/security-events/collect").json()["collected"] == 0  # de-duplicated
    after = org.get(f"/api/v1/identities/{ident['id']}").json()
    assert after["status"] == "active" and after["last_login_at"]
    kinds = {f["kind"] for f in org.get("/api/v1/findings").json()["items"]}
    assert {"failed_login_burst", "impossible_travel", "unexpected_country"} <= kinds
    risky = org.get("/api/v1/security-events", params={"risky": True}).json()["items"]
    assert risky and "impossible_travel" in risky[0]["risk_reasons"]
    # A finding is an indicator; only a person escalates it.
    f = org.get("/api/v1/findings", params={"kind": "impossible_travel"}).json()["items"][0]
    assert f["is_incident"] is False
    assert org.patch(f"/api/v1/findings/{f['id']}", {"status": "incident"}).status_code == 422
    r = org.patch(
        f"/api/v1/findings/{f['id']}",
        {"status": "incident", "note": "Confirmed with the user: not them."},
    )
    assert r.json()["is_incident"] is True


def test_detectors_find_dormant_and_privileged_without_mfa(org):
    from app.core.db import SessionLocal
    from app.iam import findings
    from app.models import Identity, Organisation

    cloud = oidc_app(org, name="Cloud")
    admin = access_role(
        org,
        "Cloud admin",
        [entitlement(org, cloud["id"], "admin", privileged=True)],
        privileged=True,
    )
    ident = person(org, "old@acme.example.com")
    db = SessionLocal()
    db.info["rls"] = {"bypass": True}
    row = db.get(Identity, uuid.UUID(ident["id"]))
    row.created_at = datetime.now(UTC) - timedelta(days=200)
    from app.models import RoleAssignment

    db.add(
        RoleAssignment(
            organisation_id=row.organisation_id,
            identity_id=row.id,
            access_role_id=uuid.UUID(admin),
            source="direct",
        )
    )
    db.flush()
    from app.iam import access

    access.reconcile(db, row)
    counts = findings.run_detectors(db, db.get(Organisation, uuid.UUID(org.org_id)))
    db.commit()
    assert counts["dormant_identity"] == 1 and counts["privileged_without_mfa"] == 1
    # Conditions that clear resolve their findings automatically.
    row.last_login_at = datetime.now(UTC)
    row.mfa_enrolled = True
    findings.run_detectors(db, db.get(Organisation, uuid.UUID(org.org_id)))
    db.commit()
    db.close()
    open_kinds = {f["kind"] for f in org.get("/api/v1/findings").json()["items"]}
    assert "dormant_identity" not in open_kinds and "privileged_without_mfa" not in open_kinds


def test_application_registration_rules(org):
    r = org.post(
        "/api/v1/applications",
        {"name": "Bad", "protocol": "oidc", "redirect_uris": ["https://*.example/cb"]},
    )
    assert r.status_code == 422
    r = org.post(
        "/api/v1/applications",
        {"name": "Plain http", "protocol": "oidc", "redirect_uris": ["http://erp.example/cb"]},
    )
    assert r.status_code == 422
    app_ = oidc_app(
        org, name="ERP", redirect_uris=["https://erp.example/cb", "com.example.erp:/oauth"]
    )
    assert app_["client_secret"] and app_["connection"]["issuer"].endswith(realm_of(org.org_id))
    assert app_["connection"]["pkce"]
    secret = org.post(f"/api/v1/applications/{app_['id']}/rotate-secret").json()["client_secret"]
    assert secret != app_["client_secret"]
    saml = org.post(
        "/api/v1/applications",
        {
            "name": "Core",
            "protocol": "saml",
            "saml_entity_id": "https://core.example/saml",
            "saml_acs_url": "https://core.example/saml/acs",
        },
    )
    assert saml.status_code == 201 and saml.json()["connection"]["saml_metadata_url"]
    test = org.post(f"/api/v1/applications/{app_['id']}/test-connection").json()
    assert test["ok"], test


@pytest.fixture
def scim_target(monkeypatch):
    """Route outbound SCIM to this app's development SCIM target."""
    from app.iam import scim_client
    from app.services import webhooks

    monkeypatch.setattr(scim_client, "client_factory", lambda: TestClient(app))
    monkeypatch.setattr(webhooks, "check_target", lambda url: None)


def test_scim_provisioning_creates_updates_and_disables_accounts(org, scim_target):
    crm = oidc_app(org, name="Customer Desk")
    r = org.put(
        f"/api/v1/applications/{crm['id']}/provisioning",
        {
            "mode": "scim",
            "scim_base_url": "http://testserver/api/dev/scim/crm/v2",
            "scim_token": "dev-scim-token",
        },
    )
    assert r.status_code == 200, r.text
    role = access_role(
        org, "Support", [entitlement(org, crm["id"], "agent")], requires_approval=False
    )
    ident = person(org, "agent@acme.example.com", "Akua", "Addo")
    assert org.post(f"/api/v1/identities/{ident['id']}/roles", {"role_id": role}).status_code == 201
    accounts = org.get(f"/api/v1/applications/{crm['id']}/accounts").json()
    assert accounts[0]["status"] == "active" and accounts[0]["entitlements"] == ["agent"]
    report = org.post(
        f"/api/v1/identities/{ident['id']}/offboard", {"reason": "Contract ended"}
    ).json()
    scim_items = [i for i in report["items"] if i["target"] == "scim"]
    assert scim_items and scim_items[0]["verification"] == "verified"
    assert report["verified"]
    target = TestClient(app).get(
        "/api/dev/scim/crm/v2/Users", headers={"authorization": "Bearer dev-scim-token"}
    )
    assert target.json()["Resources"][0]["active"] is False


def test_manual_provisioning_waits_for_the_application_owner(org):
    r = org.post(
        "/api/v1/applications",
        {"name": "Agent portal", "protocol": "bookmark", "launch_url": "https://agents.example/"},
    )
    portal = r.json()
    org.put(f"/api/v1/applications/{portal['id']}/provisioning", {"mode": "manual"})
    role = access_role(
        org, "Agents", [entitlement(org, portal["id"], "officer")], requires_approval=False
    )
    ident = person(org, "m@acme.example.com")
    org.post(f"/api/v1/identities/{ident['id']}/roles", {"role_id": role})
    report = org.post(f"/api/v1/identities/{ident['id']}/offboard", {"reason": "Left"}).json()
    assert not report["complete"]
    task = next(
        j
        for j in org.get(
            "/api/v1/provisioning/jobs", params={"status": "awaiting_confirmation"}
        ).json()["items"]
        if j["operation"] == "account.disable"
    )
    assert "Disable" in task["instruction"]
    assert (
        org.post(f"/api/v1/provisioning/jobs/{task['id']}/confirm", {"done": True}).status_code
        == 200
    )
    assert org.get(f"/api/v1/identities/{ident['id']}/offboarding").json()["complete"]


def _api_key(org, scopes):
    r = org.post("/api/v1/api-keys", {"name": "HR system", "scopes": scopes})
    assert r.status_code == 201, r.text
    return r.json()["secret"]


def test_inbound_scim_joiner_and_leaver(org):
    key = _api_key(org, ["scim"])
    c = TestClient(app)
    h = {"authorization": f"Bearer {key}"}
    body = {
        "schemas": ["urn:ietf:params:scim:schemas:core:2.0:User"],
        "userName": "yaw@acme.example.com",
        "name": {"givenName": "Yaw", "familyName": "Darko"},
        "emails": [{"value": "yaw@acme.example.com", "primary": True}],
        "active": True,
    }
    r = c.post("/api/v1/scim/v2/Users", json=body, headers=h)
    assert r.status_code == 201, r.text
    uid = r.json()["id"]
    assert c.post("/api/v1/scim/v2/Users", json=body, headers=h).status_code == 409
    found = c.get(
        "/api/v1/scim/v2/Users", params={"filter": 'userName eq "yaw@acme.example.com"'}, headers=h
    ).json()
    assert found["totalResults"] == 1
    r = c.patch(
        f"/api/v1/scim/v2/Users/{uid}",
        headers=h,
        json={
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
            "Operations": [{"op": "replace", "value": {"active": False}}],
        },
    )
    assert r.status_code == 200 and r.json()["active"] is False
    assert org.get(f"/api/v1/identities/{uid}").json()["status"] == "deactivated"
    # Keys without the scope, and revoked keys, are refused.
    other = _api_key(org, ["identities:read"])
    assert (
        c.get("/api/v1/scim/v2/Users", headers={"authorization": f"Bearer {other}"}).status_code
        == 403
    )
    assert (
        c.get("/api/v1/scim/v2/Users", headers={"authorization": "Bearer iak_nope"}).status_code
        == 401
    )


def test_enterprise_api_scopes(org):
    reader = _api_key(org, ["identities:read"])
    writer = _api_key(org, ["identities:write"])
    c = TestClient(app)
    r = c.post(
        "/api/v1/enterprise/identities",
        headers={"authorization": f"Bearer {reader}"},
        json={"email": "api@acme.example.com", "first_name": "Api"},
    )
    assert r.status_code == 403
    r = c.post(
        "/api/v1/enterprise/identities",
        headers={"authorization": f"Bearer {writer}"},
        json={"email": "api@acme.example.com", "first_name": "Api", "employee_id": "E-9"},
    )
    assert r.status_code == 201
    r = c.get("/api/v1/enterprise/identities/E-9", headers={"authorization": f"Bearer {reader}"})
    assert r.status_code == 200 and r.json()["email"] == "api@acme.example.com"


def test_employee_portal_sign_in_apps_and_requests(org):
    ident = person(org, "emp@acme.example.com", "Esi", "Badu")
    erp = oidc_app(org, launch_url="https://erp.example/")
    role = access_role(
        org, "Finance reports", [entitlement(org, erp["id"], "reports")], requires_approval=False
    )
    slug = org.get(f"/api/v1/organisations/{org.org_id}").json()["slug"]
    c = TestClient(app)
    assert c.get(f"/api/v1/portal/{slug}").json()["ready"] is True
    r = c.get(f"/api/v1/portal/{slug}/login", follow_redirects=False)
    assert r.status_code == 302 and "code_challenge_method=S256" in r.headers["location"]
    from urllib.parse import parse_qs, urlsplit

    q = parse_qs(urlsplit(r.headers["location"]).query)
    realm = realm_of(org.org_id)
    uid = next(
        u.id
        for u in fake_engine().realms[realm].users.values()
        if u.email == "emp@acme.example.com"
    )
    code = fake_engine().issue_code(realm, uid, q["nonce"][0])
    # A forged state is refused.
    r = c.get(
        f"/api/v1/portal/{slug}/callback",
        params={"code": code, "state": "forged"},
        follow_redirects=False,
    )
    assert "error=expired" in r.headers["location"]
    code = fake_engine().issue_code(realm, uid, q["nonce"][0])
    r = c.get(
        f"/api/v1/portal/{slug}/callback",
        params={"code": code, "state": q["state"][0]},
        follow_redirects=False,
    )
    assert r.status_code == 302 and "iam_portal" in c.cookies
    me = c.get(f"/api/v1/portal/{slug}/me").json()
    assert me["email"] == "emp@acme.example.com"
    csrf = {"x-csrf-token": c.cookies.get("iam_portal_csrf")}
    r = c.post(
        f"/api/v1/portal/{slug}/requests",
        json={"role_id": role, "justification": "Month-end reporting."},
        headers=csrf,
    )
    assert r.status_code == 201 and r.json()["status"] == "fulfilled"
    apps = c.get(f"/api/v1/portal/{slug}/apps").json()
    assert [a["name"] for a in apps] == ["Finance ERP"]
    assert (
        c.post(
            f"/api/v1/portal/{slug}/requests",
            json={"role_id": role, "justification": "again please"},
        ).status_code
        == 403
    )
    # The portal session never opens the console.
    assert c.get("/api/v1/identities").status_code in (400, 401)
    # Offboarding ends portal access too.
    org.post(f"/api/v1/identities/{ident['id']}/offboard", {"reason": "Left"})
    assert c.get(f"/api/v1/portal/{slug}/me").status_code == 401


def test_demo_workspace_generates(org):
    from app.core.db import SessionLocal
    from app.iam import demo
    from app.models import Organisation

    db = SessionLocal()
    db.info["rls"] = {"bypass": True}
    counts = demo.generate(db, db.get(Organisation, uuid.UUID(org.org_id)))
    db.commit()
    db.close()
    assert counts["identities"] == 24
    overview = org.get("/api/v1/analytics/overview").json()
    assert overview["identities"]["people"] == 24 and overview["findings"]["open"] >= 1
    assert overview["reviews"]["pending_items"] > 0
    assert org.get("/api/v1/analytics/mfa-adoption").status_code == 200
