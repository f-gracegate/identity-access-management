"""Test setup: a dedicated database and Redis DB, migrated once and truncated between tests.

Run inside the dev stack:  docker compose run --rm backend pytest
"""

import os
import tempfile
import uuid
from datetime import UTC, datetime, timedelta

os.environ["ENVIRONMENT"] = "test"
os.environ["DATABASE_URL"] = os.environ.get(
    "TEST_DATABASE_URL", "postgresql+psycopg://iam_app:iam_app_dev@localhost:5832/iam_test"
)
os.environ["MIGRATION_DATABASE_URL"] = os.environ.get(
    "TEST_MIGRATION_DATABASE_URL",
    "postgresql+psycopg://iam_owner:iam_owner_dev@localhost:5832/iam_test",
)
os.environ["REDIS_URL"] = os.environ.get("TEST_REDIS_URL", "redis://localhost:6779/1")
os.environ.pop("ALEMBIC_DATABASE_URL", None)
# Evidence and reports go to a throwaway directory, never the real object store.
os.environ["STORAGE_DIR"] = tempfile.mkdtemp(prefix="iam-objects-")
os.environ["ALLOW_SYNTHETIC_DATA"] = "true"
# Tests drive an in-memory identity engine; tests/engine/ runs against a real Keycloak.
os.environ["IDENTITY_ENGINE"] = os.environ.get("TEST_IDENTITY_ENGINE", "fake")
os.environ["INLINE_PROVISIONING"] = "true"
os.environ["ENABLE_DEMO_SCIM_TARGET"] = "true"
os.environ["KEYCLOAK_SMTP_HOST"] = ""

import pyotp  # noqa: E402
import pytest  # noqa: E402
from alembic import command  # noqa: E402
from alembic.config import Config  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine, text  # noqa: E402
from sqlalchemy.orm import close_all_sessions  # noqa: E402

from app.core.config import settings  # noqa: E402
from app.core.redis import redis_client  # noqa: E402
from app.main import app  # noqa: E402
from app.models import Base  # noqa: E402

PASSWORD = "Correct-Horse-Battery-9"


@pytest.fixture(scope="session")
def owner_engine():
    command.upgrade(Config("alembic.ini"), "head")
    engine = create_engine(settings.migration_database_url)
    yield engine
    engine.dispose()


@pytest.fixture(autouse=True)
def clean_state(owner_engine):
    # A test that failed mid-way can leave a session open; close it so TRUNCATE can't hang.
    close_all_sessions()
    tables = ", ".join(t.name for t in Base.metadata.sorted_tables)
    with owner_engine.begin() as conn:
        conn.execute(text(f"TRUNCATE {tables} RESTART IDENTITY CASCADE"))
    redis_client.flushdb()
    from app.engine import get_engine

    engine = get_engine()
    if hasattr(engine, "reset"):
        engine.reset()
    yield


class Api:
    """A signed-in browser: keeps cookies, sends the CSRF header and the organisation header."""

    def __init__(self) -> None:
        self.client = TestClient(app)
        self.org_id: str | None = None

    def _headers(self, extra: dict | None = None) -> dict:
        headers = {}
        csrf = self.client.cookies.get("iam_csrf")
        if csrf:
            headers["x-csrf-token"] = csrf
        if self.org_id:
            headers["x-organisation-id"] = self.org_id
        headers.update(extra or {})
        return headers

    def get(self, url, **kw):
        return self.client.get(url, headers=self._headers(kw.pop("headers", None)), **kw)

    def post(self, url, json=None, **kw):
        return self.client.post(
            url, json=json, headers=self._headers(kw.pop("headers", None)), **kw
        )

    def patch(self, url, json=None, **kw):
        return self.client.patch(
            url, json=json, headers=self._headers(kw.pop("headers", None)), **kw
        )

    def put(self, url, json=None, **kw):
        return self.client.put(url, json=json, headers=self._headers(kw.pop("headers", None)), **kw)

    def delete(self, url, **kw):
        return self.client.delete(url, headers=self._headers(kw.pop("headers", None)), **kw)


def register(
    email: str, name: str = "Test User", password: str = PASSWORD, verify: bool = True, **extra
) -> Api:
    api = Api()
    r = api.post(
        "/api/v1/auth/register", {"email": email, "password": password, "full_name": name, **extra}
    )
    assert r.status_code == 201, r.text
    if verify and "invitation_token" not in extra:
        verify_email(api, email)
    return api


def verify_email(api: Api, email: str) -> None:
    """Follow the confirmation link from the development mailbox."""
    from app.services.email import read_dev_mailbox

    mail = next(m for m in read_dev_mailbox() if m["to"] == email and "verify-email" in m["body"])
    token = mail["body"].split("verify-email?token=")[1].split()[0]
    r = api.post("/api/v1/auth/email/verify", {"token": token})
    assert r.status_code == 200, r.text


def create_org(api: Api, name: str = "Acme Ltd") -> str:
    r = api.post(
        "/api/v1/organisations",
        {"name": name, "industry": "fintech", "sector": "fintech"},
    )
    assert r.status_code == 201, r.text
    api.org_id = r.json()["id"]
    return api.org_id


def invite_and_join(owner: Api, email: str, role: str) -> Api:
    sensitive = role in ("owner", "security_admin")
    r = owner.post(
        f"/api/v1/organisations/{owner.org_id}/invitations",
        {"email": email, "role": "viewer" if sensitive else role},
    )
    assert r.status_code == 201, r.text
    token = r.json()["invite_url"].rsplit("/", 1)[1]
    member = register(email, invitation_token=token)
    member.org_id = owner.org_id
    if sensitive:
        # Test shortcut past the dual-approval flow (covered in test_tenancy).
        from app.core.db import SessionLocal
        from app.models import Membership, User

        db = SessionLocal()
        db.info["rls"] = {"bypass": True}
        user = db.query(User).filter(User.email == email).one()
        m = db.query(Membership).filter(Membership.user_id == user.id).one()
        m.role = role
        db.commit()
        db.close()
    return member


def enable_mfa(api: Api) -> pyotp.TOTP:
    r = api.post("/api/v1/auth/mfa/setup")
    assert r.status_code == 200, r.text
    totp = pyotp.TOTP(r.json()["secret"])
    r = api.post("/api/v1/auth/mfa/enable", {"code": totp.now()})
    assert r.status_code == 200, r.text
    return totp


@pytest.fixture
def owner() -> Api:
    api = register("owner@acme.example.com", "Ama Owner")
    create_org(api)
    return api


def set_plan(org_id: str, plan: str = "enterprise") -> None:
    """Move an organisation to a plan (tests exercise paid features)."""
    from app.core.db import SessionLocal
    from app.models import Subscription

    db = SessionLocal()
    db.info["rls"] = {"bypass": True}
    sub = db.query(Subscription).filter(Subscription.organisation_id == uuid.UUID(org_id)).one()
    sub.plan_code, sub.status = plan, "active"
    sub.current_period_end = datetime.now(UTC) + timedelta(days=30)
    db.commit()
    db.close()


def fake_engine():
    from app.engine import get_engine

    return get_engine()


def realm_of(org_id: str) -> str:
    return f"org-{uuid.UUID(org_id).hex[:16]}"


@pytest.fixture
def org(owner) -> Api:
    """An owner on the Enterprise plan, ready to manage identities."""
    set_plan(owner.org_id)
    return owner


def person(api: Api, email: str, first: str = "Kofi", last: str = "Mensah", **extra) -> dict:
    r = api.post(
        "/api/v1/identities",
        {
            "email": email,
            "first_name": first,
            "last_name": last,
            "setup": "temporary_password",
            **extra,
        },
    )
    assert r.status_code == 201, r.text
    return r.json()


def department(api: Api, name: str) -> str:
    r = api.post(f"/api/v1/organisations/{api.org_id}/departments", {"name": name})
    assert r.status_code == 201, r.text
    return r.json()["id"]


def oidc_app(api: Api, name: str = "Finance ERP", **extra) -> dict:
    r = api.post(
        "/api/v1/applications",
        {
            "name": name,
            "protocol": "oidc",
            "redirect_uris": ["https://erp.example/callback"],
            **extra,
        },
    )
    assert r.status_code == 201, r.text
    return r.json()


def entitlement(
    api: Api, app_id: str, key: str, name: str | None = None, privileged: bool = False
) -> str:
    r = api.post(
        f"/api/v1/applications/{app_id}/entitlements",
        {"key": key, "name": name or key.title(), "privileged": privileged},
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


def access_role(api: Api, name: str, entitlement_ids: list[str], **extra) -> str:
    r = api.post(
        "/api/v1/access-roles", {"name": name, "entitlement_ids": entitlement_ids, **extra}
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


def link_identity(api: Api, email: str, first: str = "Ama", last: str = "Owner") -> dict:
    """Give the console user an identity in the directory (for approvals and elevation)."""
    ident = person(api, email, first, last)
    return ident
