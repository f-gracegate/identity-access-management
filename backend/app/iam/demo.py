"""Demo workspace for development and pilots: a Ghanaian fintech with departments, people,
applications, roles, rules, a review campaign and some sign-in history.

Everything is fictional; emails use the reserved ``.example`` domain and demo sign-in events
are tagged ``SYN-`` so they can't be mistaken for real activity.
"""

import logging
import random
import uuid
from datetime import UTC, date, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.iam import access, findings, governance, lifecycle
from app.models import (
    AccessReview,
    AccessRole,
    AccessRoleEntitlement,
    Application,
    Department,
    Entitlement,
    Group,
    Identity,
    Organisation,
    RoleRule,
    SecurityEvent,
    SodRule,
    User,
)

log = logging.getLogger("app.demo")

PEOPLE = [
    ("Kwame", "Mensah", "IT", "Head of IT", None, "employee"),
    ("Ama", "Owusu", "Finance", "Finance Manager", None, "employee"),
    ("Kofi", "Boateng", "Operations", "Operations Manager", None, "employee"),
    ("Akosua", "Asante", "Human Resources", "HR Manager", None, "employee"),
    ("Yaw", "Darko", "Customer Service", "Customer Service Lead", None, "employee"),
    ("Abena", "Ofori", "Finance", "Accountant", "Ama", "employee"),
    ("Kwesi", "Appiah", "Finance", "Payments Officer", "Ama", "employee"),
    ("Efua", "Amoah", "Finance", "Payments Approver", "Ama", "employee"),
    ("Kojo", "Agyeman", "IT", "Systems Administrator", "Kwame", "employee"),
    ("Adwoa", "Sarpong", "IT", "Security Analyst", "Kwame", "employee"),
    ("Yaa", "Frimpong", "IT", "Developer", "Kwame", "contractor"),
    ("Nana", "Acheampong", "Operations", "Operations Officer", "Kofi", "employee"),
    ("Esi", "Badu", "Operations", "Agent Network Officer", "Kofi", "employee"),
    ("Fiifi", "Quaye", "Operations", "Reconciliation Officer", "Kofi", "employee"),
    ("Afua", "Tetteh", "Human Resources", "HR Officer", "Akosua", "employee"),
    ("Kwabena", "Nkansah", "Customer Service", "Customer Service Officer", "Yaw", "employee"),
    ("Akua", "Addo", "Customer Service", "Customer Service Officer", "Yaw", "employee"),
    ("Kweku", "Antwi", "Customer Service", "Customer Service Officer", "Yaw", "temporary"),
    ("Adjoa", "Gyamfi", "Customer Service", "Customer Service Officer", "Yaw", "employee"),
    ("Mawuli", "Kpodo", "Operations", "Operations Officer", "Kofi", "employee"),
    ("Selorm", "Agbeko", "Finance", "Treasury Analyst", "Ama", "employee"),
    ("Dzifa", "Amenyo", "IT", "Network Engineer", "Kwame", "employee"),
    ("Ibrahim", "Mohammed", "Operations", "Compliance Officer", "Kofi", "employee"),
    ("Fatima", "Abubakar", "Customer Service", "Customer Service Officer", "Yaw", "employee"),
]


def _ent(
    db: Session, app: Application, key: str, name: str, privileged: bool = False
) -> Entitlement:
    e = db.scalar(
        select(Entitlement).where(Entitlement.application_id == app.id, Entitlement.key == key)
    )
    if e is None:
        e = Entitlement(
            organisation_id=app.organisation_id,
            application_id=app.id,
            key=key,
            name=name,
            privileged=privileged,
        )
        db.add(e)
        db.flush()
    return e


def _role(
    db: Session,
    org: Organisation,
    key: str,
    name: str,
    ents: list[Entitlement],
    privileged: bool = False,
    description: str | None = None,
    requires_approval: bool = True,
) -> AccessRole:
    r = AccessRole(
        organisation_id=org.id,
        key=key,
        name=name,
        privileged=privileged,
        description=description,
        requires_approval=requires_approval or privileged,
    )
    db.add(r)
    db.flush()
    for e in ents:
        db.add(
            AccessRoleEntitlement(organisation_id=org.id, access_role_id=r.id, entitlement_id=e.id)
        )
    db.flush()
    return r


def _app(
    db: Session,
    org: Organisation,
    name: str,
    protocol: str,
    *,
    description: str,
    risk: str = "standard",
    assignment: str = "assigned",
    launch: str | None = None,
    provisioning: str = "none",
) -> Application:
    from app.engine import EngineError, get_engine
    from app.engine.base import ClientSpec

    slug = name.lower().replace(" ", "-").replace("&", "and")
    app = Application(
        organisation_id=org.id,
        name=name,
        protocol=protocol,
        description=description,
        risk_level=risk,
        assignment=assignment,
        launch_url=launch or f"https://{slug}.example/",
        client_id=f"https://{slug}.example/saml" if protocol == "saml" else slug,
        redirect_uris=[f"https://{slug}.example/oauth/callback"] if protocol == "oidc" else [],
        saml_acs_url=f"https://{slug}.example/saml/acs" if protocol == "saml" else None,
        provisioning=provisioning,
    )
    if provisioning == "scim":
        from app.security.tokens import encrypt_secret

        app.scim_base_url = f"{settings.api_internal_url}/api/dev/scim/{slug}/v2"
        app.scim_token_encrypted = encrypt_secret("dev-scim-token")
    if protocol == "bookmark":
        app.engine_state = "synced"
    db.add(app)
    db.flush()
    access.ensure_default_entitlement(db, app)
    if protocol in ("oidc", "saml") and org.engine_state == "ready":
        try:
            info = get_engine().create_client(
                org.realm_name,
                ClientSpec(
                    client_id=app.client_id,
                    name=app.name,
                    protocol=protocol,
                    redirect_uris=app.redirect_uris,
                    saml_acs_url=app.saml_acs_url,
                    base_url=app.launch_url,
                ),
            )
            app.engine_client_id = info.engine_id
            app.engine_state = "synced"
        except EngineError:
            app.engine_state = "error"
    return app


def generate(
    db: Session, org: Organisation, owner: User | None = None, seed: int = 4
) -> dict[str, int]:
    rng = random.Random(seed)  # noqa: S311 - demo data, not security
    if db.scalar(select(Identity.id).where(Identity.organisation_id == org.id).limit(1)):
        return {"identities": 0}
    now = datetime.now(UTC)
    depts = {}
    for name in ("Finance", "Operations", "IT", "Human Resources", "Customer Service"):
        d = Department(organisation_id=org.id, name=name)
        db.add(d)
        depts[name] = d
    db.flush()

    # Applications and their entitlements.
    m365 = _app(
        db,
        org,
        "Email and Office",
        "oidc",
        description="Company email, calendar and documents.",
        assignment="open",
        risk="standard",
    )
    core = _app(
        db,
        org,
        "Core Banking",
        "saml",
        description="Customer accounts and transactions.",
        risk="critical",
    )
    erp = _app(
        db,
        org,
        "Finance ERP",
        "oidc",
        description="General ledger, payables and payments.",
        risk="high",
        provisioning="scim" if settings.enable_demo_scim_target else "none",
    )
    hr = _app(
        db,
        org,
        "HR Portal",
        "oidc",
        description="Staff records, leave and payroll inputs.",
        risk="high",
    )
    crm = _app(
        db,
        org,
        "Customer Desk",
        "oidc",
        description="Customer tickets and complaints.",
        provisioning="scim" if settings.enable_demo_scim_target else "none",
    )
    cloud = _app(
        db,
        org,
        "Cloud Console",
        "oidc",
        description="Production cloud infrastructure.",
        risk="critical",
    )
    momo = _app(
        db,
        org,
        "Agent Network Portal",
        "bookmark",
        description="Mobile money agent management.",
        launch="https://agents.example/",
        provisioning="manual",
    )

    e = {
        "core_view": _ent(db, core, "account_view", "View accounts"),
        "core_post": _ent(db, core, "post_transactions", "Post transactions"),
        "core_admin": _ent(db, core, "core_admin", "Core banking administrator", True),
        "erp_clerk": _ent(db, erp, "ap_clerk", "Payables clerk"),
        "erp_maker": _ent(db, erp, "payment_maker", "Create payments"),
        "erp_checker": _ent(db, erp, "payment_checker", "Approve payments"),
        "hr_officer": _ent(db, hr, "hr_officer", "HR officer"),
        "hr_payroll": _ent(db, hr, "payroll_admin", "Payroll administrator", True),
        "crm_agent": _ent(db, crm, "agent", "Support agent"),
        "cloud_read": _ent(db, cloud, "viewer", "Read-only"),
        "cloud_admin": _ent(db, cloud, "administrator", "Administrator", True),
        "momo_officer": _ent(db, momo, "officer", "Agent network officer"),
    }
    db.flush()
    roles = {
        "staff": _role(
            db,
            org,
            "all_staff",
            "All staff",
            [],
            requires_approval=False,
            description="Baseline access everyone gets.",
        ),
        "finance": _role(
            db,
            org,
            "finance_clerk",
            "Finance clerk",
            [_ent(db, erp, "user", "Access"), e["erp_clerk"]],
            description="Day-to-day finance work.",
        ),
        "maker": _role(
            db,
            org,
            "payment_maker",
            "Payment maker",
            [e["erp_maker"]],
            description="Creates supplier and agent payments.",
        ),
        "checker": _role(
            db,
            org,
            "payment_checker",
            "Payment checker",
            [e["erp_checker"]],
            description="Approves payments created by others.",
        ),
        "ops": _role(
            db,
            org,
            "operations_officer",
            "Operations officer",
            [_ent(db, core, "user", "Access"), e["core_view"], e["core_post"], e["momo_officer"]],
        ),
        "cs": _role(
            db,
            org,
            "customer_service",
            "Customer service",
            [_ent(db, crm, "user", "Access"), e["crm_agent"], e["core_view"]],
            requires_approval=False,
        ),
        "hr": _role(
            db, org, "hr_officer", "HR officer", [_ent(db, hr, "user", "Access"), e["hr_officer"]]
        ),
        "it": _role(
            db, org, "it_staff", "IT staff", [_ent(db, cloud, "user", "Access"), e["cloud_read"]]
        ),
        "cloud_admin": _role(
            db,
            org,
            "cloud_admin",
            "Cloud administrator",
            [e["cloud_admin"]],
            privileged=True,
            description="Production infrastructure changes. Time-limited only.",
        ),
        "core_admin": _role(
            db, org, "core_admin", "Core banking administrator", [e["core_admin"]], privileged=True
        ),
        "payroll": _role(
            db, org, "payroll_admin", "Payroll administrator", [e["hr_payroll"]], privileged=True
        ),
    }
    for dept_name, role_key in (
        ("Finance", "finance"),
        ("Operations", "ops"),
        ("Customer Service", "cs"),
        ("Human Resources", "hr"),
        ("IT", "it"),
    ):
        db.add(
            RoleRule(
                organisation_id=org.id,
                access_role_id=roles[role_key].id,
                name=f"{dept_name} department",
                conditions=[{"attribute": "department", "operator": "equals", "value": dept_name}],
            )
        )
    db.add(
        SodRule(
            organisation_id=org.id,
            name="Payment maker and checker",
            description="No one should both create and approve a payment.",
            role_a_id=roles["maker"].id,
            role_b_id=roles["checker"].id,
            enforcement="block",
        )
    )
    db.add(
        Group(
            organisation_id=org.id,
            name="Contractors",
            kind="dynamic",
            description="Everyone engaged as a contractor or temporary staff.",
            conditions=[
                {
                    "attribute": "identity_type",
                    "operator": "in",
                    "value": ["contractor", "temporary"],
                }
            ],
        )
    )
    db.flush()

    by_first: dict[str, Identity] = {}
    for first, last, dept, title, mgr, itype in PEOPLE:
        data = {
            "email": f"{first}.{last}@demo-momo.example".lower(),
            "first_name": first,
            "last_name": last,
            "employee_id": f"EMP-{1000 + len(by_first)}",
            "identity_type": itype,
            "department_id": depts[dept].id,
            "job_title": title,
            "location": rng.choice(["Accra", "Accra", "Kumasi", "Takoradi"]),
            "manager_id": by_first[mgr].id if mgr else None,
            "start_date": date(2021 + rng.randint(0, 4), rng.randint(1, 12), 1),
            "end_date": (now + timedelta(days=rng.randint(20, 160))).date()
            if itype != "employee"
            else None,
        }
        identity, _ = lifecycle.create_identity(
            db, org, data, actor=owner, setup="none", source="import"
        )
        by_first[first] = identity
        # Simulated history: most people sign in regularly and use MFA.
        identity.created_at = now - timedelta(days=rng.randint(120, 600))
        if rng.random() < 0.85:
            identity.status = "active"
            identity.last_login_at = now - timedelta(hours=rng.randint(1, 72))
        if rng.random() < 0.75:
            identity.mfa_enrolled = True
            identity.mfa_methods = ["otp"] if rng.random() < 0.6 else ["webauthn-passwordless"]
            identity.passkey_enrolled = "webauthn-passwordless" in identity.mfa_methods
    db.flush()
    # A dormant account and a missing-MFA privileged user, so the findings have something to say.
    by_first["Mawuli"].last_login_at = now - timedelta(days=140)
    by_first["Mawuli"].status = "active"
    by_first["Kojo"].mfa_enrolled = False
    by_first["Kojo"].mfa_methods = []
    if owner is not None:
        by_first["Kwame"].email = (
            owner.email if owner.email.endswith(".example") else by_first["Kwame"].email
        )

    # Direct assignments: makers and checkers in finance; a standing privileged grant for review.
    from app.models import RoleAssignment

    for first, key in (("Kwesi", "maker"), ("Efua", "checker"), ("Selorm", "maker")):
        db.add(
            RoleAssignment(
                organisation_id=org.id,
                identity_id=by_first[first].id,
                access_role_id=roles[key].id,
                source="direct",
            )
        )
    db.add(
        RoleAssignment(
            organisation_id=org.id,
            identity_id=by_first["Kojo"].id,
            access_role_id=roles["cloud_admin"].id,
            source="direct",
        )
    )
    db.flush()
    for identity in by_first.values():
        access.reconcile(db, identity, reason="Demo set-up")

    # Owners of applications (for reviews and manual provisioning).
    core.owner_identity_id = by_first["Kofi"].id
    erp.owner_identity_id = by_first["Ama"].id
    hr.owner_identity_id = by_first["Akosua"].id
    cloud.owner_identity_id = by_first["Kwame"].id
    momo.owner_identity_id = by_first["Kofi"].id
    if owner is not None:
        by_first["Kwame"].user_id = owner.id

    # Sign-in history.
    events = 0
    for identity in by_first.values():
        if identity.last_login_at is None:
            continue
        for k in range(rng.randint(4, 16)):
            when = now - timedelta(hours=rng.randint(1, 24 * 29), minutes=rng.randint(0, 59))
            failed = rng.random() < 0.08
            db.add(
                SecurityEvent(
                    organisation_id=org.id,
                    engine_event_id=f"SYN-{seed}-{identity.id.hex[:8]}-{k}",
                    identity_id=identity.id,
                    category="login_failed" if failed else "login",
                    engine_type="LOGIN_ERROR" if failed else "LOGIN",
                    outcome="failure" if failed else "success",
                    application_id=rng.choice([m365.id, core.id, erp.id, crm.id]),
                    client_id=None,
                    ip_address=f"102.176.{rng.randint(1, 250)}.{rng.randint(1, 250)}",
                    country="GH",
                    username=identity.username,
                    error="invalid_user_credentials" if failed else None,
                    occurred_at=when,
                    details={"synthetic": True},
                )
            )
            events += 1
    # A burst of failures against one account and an unexpected country.
    target = by_first["Kwabena"]
    for k in range(6):
        db.add(
            SecurityEvent(
                organisation_id=org.id,
                engine_event_id=f"SYN-{seed}-burst-{k}",
                identity_id=target.id,
                category="login_failed",
                engine_type="LOGIN_ERROR",
                outcome="failure",
                ip_address="41.190.12.77",
                country="NG",
                username=target.username,
                error="invalid_user_credentials",
                risk_score=35,
                risk_reasons=["unexpected_country"],
                occurred_at=now - timedelta(minutes=40 - k * 3),
                details={"synthetic": True},
            )
        )
    db.flush()
    findings.raise_finding(
        db,
        org.id,
        "failed_login_burst",
        "medium",
        f"6 failed sign-ins for {target.display_name}",
        "Within 15 minutes, from 41.190.12.77 (NG). This may be a forgotten password or a "
        "guessing attack.",
        key=f"fail-burst:{target.id}:demo",
        identity=target,
        recommendation="Check with the person; reset the password if needed.",
        notify=False,
    )
    findings.run_detectors(db, org)

    # A quarterly access review and a pending request.
    review = AccessReview(
        organisation_id=org.id,
        name="Quarterly review: Finance",
        scope="department",
        scope_id=depts["Finance"].id,
        reviewer_mode="manager",
        reviewer_user_id=owner.id if owner else None,
        recurrence_days=90,
        status="draft",
        due_at=now + timedelta(days=14),
        created_by=owner.id if owner else None,
    )
    db.add(review)
    db.flush()
    governance.start_review(db, review, owner)
    try:
        governance.create_request(
            db,
            by_first["Nana"],
            kind="role",
            target_id=roles["hr"].id,
            justification="Covering HR onboarding paperwork for the Kumasi branch this month.",
            duration_days=30,
            requested_by_identity=by_first["Nana"],
        )
    except Exception:  # noqa: BLE001 - demo data is best effort
        log.warning("demo access request was not created", exc_info=True)
    db.flush()
    return {"identities": len(by_first), "events": events, "applications": 7, "roles": len(roles)}


__all__ = ["uuid", "Group"]
