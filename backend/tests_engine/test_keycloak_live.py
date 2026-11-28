"""Live checks of the Keycloak engine adapter against a real Keycloak server.

Runs only when KEYCLOAK_URL points at a server with admin credentials (CI starts one):

    KEYCLOAK_URL=http://localhost:8080 KEYCLOAK_PUBLIC_URL=http://localhost:8080 \
    KEYCLOAK_ADMIN_USERNAME=admin KEYCLOAK_ADMIN_PASSWORD=admin pytest tests_engine

Covers what the in-memory engine can't: real admin API payloads, the browser sign-in with
authorization code + PKCE, and ID-token validation (signature, issuer, audience, nonce).
"""

import base64
import hashlib
import os
import re
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from html import unescape
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

os.environ.setdefault("ENVIRONMENT", "test")
pytestmark = pytest.mark.skipif(
    not os.environ.get("KEYCLOAK_ADMIN_PASSWORD"), reason="no Keycloak server"
)

from app.engine.base import ClientSpec, EngineError, EngineUser, RealmPolicy  # noqa: E402
from app.engine.keycloak import KeycloakEngine  # noqa: E402

PASSWORD = "Live-Test-Passw0rd!"  # noqa: S105 - throwaway test realm


@pytest.fixture(scope="module")
def engine():
    return KeycloakEngine()


@pytest.fixture
def realm(engine):
    name = f"org-live{uuid.uuid4().hex[:8]}"
    engine.ensure_realm(name, RealmPolicy(display_name="Live test", lockout_failures=3))
    yield name
    engine.delete_realm(name)


def _user(engine, realm, email="kofi@live.example") -> str:
    uid = engine.create_user(
        realm,
        EngineUser(
            id="", username=email, email=email, first_name="Kofi", last_name="Mensah", enabled=True
        ),
    )
    engine._req(
        "PUT",
        f"/{realm}/users/{uid}/reset-password",
        json={"type": "password", "value": PASSWORD, "temporary": False},
    )
    return uid


def test_realm_policy_and_users(engine, realm):
    rep = engine._req("GET", f"/{realm}").json()
    assert rep["bruteForceProtected"] and rep["failureFactor"] == 3 and rep["revokeRefreshToken"]
    assert "length(12)" in rep["passwordPolicy"]
    engine.update_realm(
        realm, RealmPolicy(display_name="Live test", password_min_length=14, mfa_everyone=True)
    )
    assert "length(14)" in engine._req("GET", f"/{realm}").json()["passwordPolicy"]
    uid = _user(engine, realm)
    with pytest.raises(EngineError):
        engine.create_user(
            realm,
            EngineUser(
                id="",
                username="kofi@live.example",
                email="kofi@live.example",
                first_name="K",
                last_name="M",
                enabled=True,
            ),
        )
    assert engine.find_user_by_email(realm, "kofi@live.example").id == uid
    engine.set_required_actions(realm, uid, ["CONFIGURE_TOTP"])
    assert engine._req("GET", f"/{realm}/users/{uid}").json()["requiredActions"] == [
        "CONFIGURE_TOTP"
    ]
    engine.set_enabled(realm, uid, False)
    assert engine.get_user(realm, uid).enabled is False


def test_client_roles_grant_and_revoke(engine, realm):
    uid = _user(engine, realm)
    info = engine.create_client(
        realm,
        ClientSpec(
            client_id="erp", name="ERP", protocol="oidc", redirect_uris=["https://erp.example/cb"]
        ),
    )
    assert info.secret
    client = engine._req("GET", f"/{realm}/clients/{info.engine_id}").json()
    assert (
        client["redirectUris"] == ["https://erp.example/cb"]
        and not client["directAccessGrantsEnabled"]
    )
    assert client["attributes"]["pkce.code.challenge.method"] == "S256"
    engine.ensure_client_role(realm, info.engine_id, "clerk", "Clerk")
    engine.grant_client_role(realm, uid, info.engine_id, "clerk")
    assert engine.user_client_roles(realm, uid, info.engine_id) == ["clerk"]
    engine.revoke_client_role(realm, uid, info.engine_id, "clerk")
    assert engine.user_client_roles(realm, uid, info.engine_id) == []
    saml = engine.create_client(
        realm,
        ClientSpec(
            client_id="https://core.example/saml",
            name="Core",
            protocol="saml",
            saml_acs_url="https://core.example/acs",
        ),
    )
    assert engine.client_exists(realm, saml.engine_id)
    assert (
        httpx.get(engine.saml_metadata_url(realm).replace(engine.public, engine.base)).status_code
        == 200
    )


def test_signing_key_rotation(engine, realm):
    before = engine.list_keys(realm)
    kid = engine.rotate_signing_key(realm)
    after = engine.list_keys(realm)
    assert len(after) == len(before) + 1 and kid in {k.kid for k in after}


def _browser_login(engine, url: str, username: str, password: str) -> httpx.Response:
    """Fill in Keycloak's sign-in form like a browser and return the redirect to the app."""
    c = httpx.Client(follow_redirects=False, timeout=10)
    page = c.get(url.replace(engine.public, engine.base))
    action = unescape(re.search(r'action="([^"]+)"', page.text).group(1))
    # Keycloak marks its cookies Secure on localhost (browsers treat it as secure), which an HTTP
    # client won't send over plain http; pass them on explicitly like a browser would.
    cookie = "; ".join(f"{k.name}={k.value}" for k in c.cookies.jar)
    return c.post(
        action.replace(engine.public, engine.base),
        data={"username": username, "password": password},
        headers={"Cookie": cookie},
    )


def test_browser_sign_in_with_pkce_and_token_validation(engine, realm):
    _user(engine, realm)
    info = engine.create_client(
        realm,
        ClientSpec(
            client_id="portal",
            name="Portal",
            protocol="oidc",
            redirect_uris=["https://portal.example/callback"],
        ),
    )
    verifier = secrets.token_urlsafe(48)
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    )
    nonce = secrets.token_urlsafe(12)
    url = engine.authorize_url(
        realm, "portal", "https://portal.example/callback", "st8", nonce, challenge
    )
    resp = _browser_login(engine, url, "kofi@live.example", PASSWORD)
    assert resp.status_code == 302, resp.text[:300]
    q = parse_qs(urlsplit(resp.headers["location"]).query)
    assert q["state"] == ["st8"]
    # Wrong verifier: refused.
    with pytest.raises(EngineError):
        engine.exchange_code(
            realm,
            "portal",
            info.secret,
            q["code"][0],
            "https://portal.example/callback",
            "wrong-verifier-" + "x" * 40,
            nonce,
        )
    resp = _browser_login(engine, url, "kofi@live.example", PASSWORD)
    q = parse_qs(urlsplit(resp.headers["location"]).query)
    claims = engine.exchange_code(
        realm,
        "portal",
        info.secret,
        q["code"][0],
        "https://portal.example/callback",
        verifier,
        nonce,
    )
    assert claims.email == "kofi@live.example" and claims.session_id
    sessions = engine.list_sessions(realm, claims.subject)
    assert sessions
    events = engine.fetch_events(realm, datetime.now(UTC) - timedelta(minutes=5))
    assert any(e.type == "LOGIN" for e in events)
    engine.logout_user(realm, claims.subject)
    assert engine.list_sessions(realm, claims.subject) == []


def test_brute_force_lockout(engine, realm):
    uid = _user(engine, realm, "lock@live.example")
    info = engine.create_client(
        realm,
        ClientSpec(
            client_id="app", name="App", protocol="oidc", redirect_uris=["https://app.example/cb"]
        ),
    )
    assert info
    url = engine.authorize_url(realm, "app", "https://app.example/cb", "s", "n", "c" * 43)
    for _ in range(4):
        _browser_login(engine, url, "lock@live.example", "wrong-password")
    assert engine.is_locked(realm, uid)
    engine.unlock(realm, uid)
    assert not engine.is_locked(realm, uid)
    failures = [
        e
        for e in engine.fetch_events(realm, datetime.now(UTC) - timedelta(minutes=5))
        if e.type == "LOGIN_ERROR"
    ]
    assert failures
