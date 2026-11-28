"""Joiner, mover, leaver, suspension and credential operations against the engine."""

from datetime import UTC, datetime, timedelta

from tests.conftest import (
    access_role,
    department,
    entitlement,
    fake_engine,
    oidc_app,
    person,
    realm_of,
)


def test_joiner_creates_the_account_with_set_up_actions(org):
    r = org.post(
        "/api/v1/identities",
        {
            "email": "Abena@Acme.example.com",
            "first_name": "Abena",
            "last_name": "Ofori",
            "setup": "temporary_password",
        },
    )
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["email"] == "abena@acme.example.com" and body["status"] == "invited"
    assert body["temporary_password"] and body["engine_state"] == "synced"
    realm = fake_engine().realms[realm_of(org.org_id)]
    uid = next(u.id for u in realm.users.values() if u.email == "abena@acme.example.com")
    # MFA is required for everyone by default, so set-up includes an authenticator.
    assert realm.required_actions[uid] == ["UPDATE_PASSWORD", "CONFIGURE_TOTP"]
    # The temporary password is never kept in the job payload.
    jobs = org.get("/api/v1/provisioning/jobs").json()["items"]
    assert all("temporary_password_encrypted" not in str(j["result"]) for j in jobs)
    assert (
        org.post(
            "/api/v1/identities", {"email": "abena@acme.example.com", "first_name": "A"}
        ).status_code
        == 409
    )


def test_setup_email_needs_a_realm_mail_server(org):
    r = org.post(
        "/api/v1/identities", {"email": "e@acme.example.com", "first_name": "E", "setup": "email"}
    )
    job = next(
        j
        for j in org.get("/api/v1/provisioning/jobs").json()["items"]
        if j["operation"] == "user.upsert"
    )
    assert r.status_code == 201
    assert job["status"] == "succeeded" and job["result"]["setup_email"].startswith("not sent")


def test_engine_outage_queues_and_retries(org):
    from app.core.db import SessionLocal
    from app.iam import provisioning

    fake_engine().fail_next = 1
    ident = person(org, "late@acme.example.com")
    assert ident["engine_state"] == "pending"
    job = next(
        j
        for j in org.get("/api/v1/provisioning/jobs").json()["items"]
        if j["operation"] == "user.upsert"
    )
    assert job["status"] == "failed" and job["attempts"] == 1
    r = org.post(f"/api/v1/provisioning/jobs/{job['id']}/retry")
    assert r.status_code == 200 and r.json()["status"] == "succeeded"
    db = SessionLocal()
    db.info["rls"] = {"bypass": True}
    assert provisioning.run_due(db) == 0
    db.close()
    assert org.get(f"/api/v1/identities/{ident['id']}").json()["engine_state"] == "synced"


def test_attribute_rules_give_joiners_and_movers_the_right_access(org):
    finance, ops = department(org, "Finance"), department(org, "Operations")
    app = oidc_app(org)
    clerk = entitlement(org, app["id"], "ap_clerk")
    ops_ent = entitlement(org, app["id"], "ops_view")
    finance_role = access_role(org, "Finance clerk", [clerk])
    ops_role = access_role(org, "Operations", [ops_ent])
    for role, dept in ((finance_role, "Finance"), (ops_role, "Operations")):
        r = org.post(
            "/api/v1/role-rules",
            {
                "role_id": role,
                "name": f"{dept} staff",
                "conditions": [{"attribute": "department", "operator": "equals", "value": dept}],
            },
        )
        assert r.status_code == 201, r.text
    ident = person(org, "kwesi@acme.example.com", department_id=finance)
    grants = org.get(f"/api/v1/identities/{ident['id']}/access").json()["grants"]
    assert {g["entitlement_key"] for g in grants} == {"ap_clerk"}
    assert grants[0]["sources"][0]["via"] == "rule"
    engine_id = org.get(f"/api/v1/applications/{app['id']}").json()
    realm = fake_engine().realms[realm_of(org.org_id)]
    uid = next(u.id for u in realm.users.values() if u.email == "kwesi@acme.example.com")
    client = next(
        k for k, (spec, _) in realm.clients.items() if spec.client_id == engine_id["client_id"]
    )
    assert realm.role_mappings[(uid, client)] == {"ap_clerk"}

    # Mover: new department's access arrives now; the old one is held for a manager review.
    r = org.patch(f"/api/v1/identities/{ident['id']}", {"department_id": ops})
    assert r.status_code == 200
    access = org.get(f"/api/v1/identities/{ident['id']}/access").json()
    keys = {g["entitlement_key"] for g in access["grants"]}
    assert keys == {"ap_clerk", "ops_view"}
    held = next(r for r in access["roles"] if r["name"] == "Finance clerk")
    assert held["via"] == "mover_hold" and held["expires_at"]
    review = next(r for r in org.get("/api/v1/access-reviews").json() if r["scope"] == "identity")
    assert review["status"] == "active" and "Mover review" in review["name"]
    history = org.get(f"/api/v1/identities/{ident['id']}/history").json()
    assert [h["type"] for h in history][:2] == ["mover", "access_changed"] or history[0][
        "type"
    ] == "mover"


def test_leaver_revokes_everything_and_proves_it(org):
    app = oidc_app(org)
    ent = entitlement(org, app["id"], "ap_clerk")
    role = access_role(org, "Clerk", [ent], requires_approval=False)
    ident = person(org, "leaver@acme.example.com")
    assert org.post(f"/api/v1/identities/{ident['id']}/roles", {"role_id": role}).status_code == 201
    realm = fake_engine().realms[realm_of(org.org_id)]
    uid = next(u.id for u in realm.users.values() if u.email == "leaver@acme.example.com")
    fake_engine().add_session(realm_of(org.org_id), uid)

    r = org.post(f"/api/v1/identities/{ident['id']}/offboard", {"reason": "Resigned"})
    assert r.status_code == 200, r.text
    report = r.json()
    assert report["complete"] and report["verified"], report
    actions = {i["action"] for i in report["items"]}
    assert "Sign-in account disabled and sessions ended" in actions
    assert any(a.startswith("Removed 'ap_clerk'") for a in actions)
    assert not realm.users[uid].enabled and realm.sessions[uid] == []
    assert all(not roles for (u, _), roles in realm.role_mappings.items() if u == uid)
    after = org.get(f"/api/v1/identities/{ident['id']}").json()
    assert after["status"] == "deactivated"
    assert org.get(f"/api/v1/identities/{ident['id']}/access").json()["grants"] == []
    # History keeps what they had.
    leaver = next(
        h
        for h in org.get(f"/api/v1/identities/{ident['id']}/history").json()
        if h["type"] == "leaver"
    )
    assert leaver["details"]["roles"][0]["role"] == "Clerk"
    assert (
        org.post(f"/api/v1/identities/{ident['id']}/offboard", {"reason": "again"}).status_code
        == 409
    )


def test_scheduled_offboarding_and_contract_end(org, monkeypatch):
    from app.core.db import SessionLocal
    from app.iam import lifecycle

    later = person(org, "later@acme.example.com")
    when = (datetime.now(UTC) + timedelta(days=3)).isoformat()
    r = org.post(
        f"/api/v1/identities/{later['id']}/offboard",
        {"reason": "Notice period", "effective_at": when},
    )
    assert r.json()["scheduled_for"]
    contractor = person(org, "temp@acme.example.com", identity_type="contractor")
    assert contractor["end_date"]  # contractors always get an end date
    db = SessionLocal()
    db.info["rls"] = {"bypass": True}
    from app.models import Identity

    db.get(Identity, __import__("uuid").UUID(contractor["id"])).end_date = (
        datetime.now(UTC) - timedelta(days=1)
    ).date()
    db.get(Identity, __import__("uuid").UUID(later["id"])).offboard_at = datetime.now(
        UTC
    ) - timedelta(minutes=5)
    db.commit()
    assert lifecycle.process_scheduled(db) == 2
    db.commit()
    db.close()
    assert org.get(f"/api/v1/identities/{later['id']}").json()["status"] == "deactivated"
    assert org.get(f"/api/v1/identities/{contractor['id']}").json()["status"] == "deactivated"


def test_suspend_restore_unlock_and_resets(org):
    ident = person(org, "s@acme.example.com")
    realm = fake_engine().realms[realm_of(org.org_id)]
    uid = next(u.id for u in realm.users.values() if u.email == "s@acme.example.com")
    assert (
        org.post(
            f"/api/v1/identities/{ident['id']}/suspend", {"reason": "Investigation"}
        ).status_code
        == 200
    )
    assert not realm.users[uid].enabled
    assert (
        org.post(f"/api/v1/identities/{ident['id']}/restore", {"reason": "Cleared"}).status_code
        == 200
    )
    assert realm.users[uid].enabled

    fake_engine().add_credential(realm_of(org.org_id), uid, "otp", "Phone")
    creds = org.get(f"/api/v1/identities/{ident['id']}/credentials").json()
    assert creds["methods"] == ["otp"]
    assert org.get(f"/api/v1/identities/{ident['id']}").json()["mfa_enrolled"] is True
    assert org.post(f"/api/v1/identities/{ident['id']}/reset-mfa").json()["removed"] == 1
    assert realm.required_actions[uid] == ["CONFIGURE_TOTP"]

    fake_engine().lock(realm_of(org.org_id), uid)
    assert org.post(f"/api/v1/identities/{ident['id']}/unlock").status_code == 200
    assert uid not in realm.locked
    r = org.post(
        f"/api/v1/identities/{ident['id']}/reset-password", {"method": "temporary_password"}
    )
    assert r.status_code == 200 and r.json()["temporary_password"]

    sid = fake_engine().add_session(realm_of(org.org_id), uid)
    sessions = org.get(f"/api/v1/identities/{ident['id']}/sessions").json()
    assert [s["id"] for s in sessions] == [sid]
    assert org.delete(f"/api/v1/identities/{ident['id']}/sessions/{sid}").status_code == 204
    assert org.get(f"/api/v1/identities/{ident['id']}/sessions").json() == []


def test_csv_import(org):
    csv = (
        "email,first_name,last_name,department,job_title,manager_email,identity_type\n"
        "boss@acme.example.com,Kofi,Boss,Operations,Head,,employee\n"
        "staff@acme.example.com,Esi,Staff,Operations,Officer,boss@acme.example.com,employee\n"
        "bad-email,No,Email,,,,employee\n"
    )
    dry = org.post("/api/v1/identities/import", {"csv": csv, "dry_run": True}).json()
    assert dry["errors"] == 1 and dry["created"] == 0
    r = org.post("/api/v1/identities/import", {"csv": csv, "setup": "none"}).json()
    assert r["created"] == 2 and r["errors"] == 1
    staff = org.get("/api/v1/identities", params={"q": "staff@"}).json()["items"][0]
    assert staff["manager"]["email"] == "boss@acme.example.com"
    assert staff["department"]["name"] == "Operations"


def test_plan_limits_identities(owner):
    from tests.conftest import set_plan

    set_plan(owner.org_id, "starter")
    for n in range(25):
        assert (
            owner.post(
                "/api/v1/identities",
                {"email": f"u{n}@acme.example.com", "first_name": "U", "setup": "none"},
            ).status_code
            == 201
        )
    r = owner.post(
        "/api/v1/identities",
        {"email": "one-more@acme.example.com", "first_name": "U", "setup": "none"},
    )
    assert r.status_code == 402 and r.json()["error"]["code"] == "identity_limit"
    # Starter has no SSO.
    r = owner.post(
        "/api/v1/applications",
        {"name": "ERP", "protocol": "oidc", "redirect_uris": ["https://erp.example/cb"]},
    )
    assert r.status_code == 402


def test_reporting_loops_are_refused(org):
    a = person(org, "a@acme.example.com")
    b = person(org, "b@acme.example.com", manager_id=a["id"])
    r = org.patch(f"/api/v1/identities/{a['id']}", {"manager_id": b["id"]})
    assert r.status_code == 422 and r.json()["error"]["code"] == "invalid_manager"
