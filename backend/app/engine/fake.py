"""In-memory identity engine for tests and offline development.

It behaves like the real engine where the control plane depends on it (ids, enabled flags,
sessions, client roles, events) but holds no real credentials and speaks no protocols.
State lives in this process only.
"""

import secrets
import uuid
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from urllib.parse import urlencode

from app.engine.base import (
    ClientInfo,
    ClientSpec,
    Credential,
    EngineError,
    EngineEvent,
    EngineSession,
    EngineUser,
    ExternalIdP,
    LdapConfig,
    RealmPolicy,
    SigningKey,
    TokenClaims,
)


@dataclass
class _Realm:
    policy: RealmPolicy
    users: dict[str, EngineUser] = field(default_factory=dict)
    required_actions: dict[str, list[str]] = field(default_factory=dict)
    credentials: dict[str, list[Credential]] = field(default_factory=dict)
    sessions: dict[str, list[EngineSession]] = field(default_factory=dict)
    locked: set[str] = field(default_factory=set)
    clients: dict[str, tuple[ClientSpec, str | None]] = field(default_factory=dict)
    client_roles: dict[str, set[str]] = field(default_factory=dict)
    role_mappings: dict[tuple[str, str], set[str]] = field(default_factory=dict)
    idps: dict[str, ExternalIdP] = field(default_factory=dict)
    ldap: dict[str, LdapConfig] = field(default_factory=dict)
    keys: list[SigningKey] = field(default_factory=list)
    events: list[EngineEvent] = field(default_factory=list)
    emails: list[tuple[str, list[str]]] = field(default_factory=list)
    codes: dict[str, TokenClaims] = field(default_factory=dict)


class FakeEngine:
    def __init__(self) -> None:
        self.realms: dict[str, _Realm] = {}
        # Tests flip this to simulate an outage.
        self.fail_next: int = 0

    def reset(self) -> None:
        self.realms.clear()
        self.fail_next = 0

    def _maybe_fail(self) -> None:
        if self.fail_next > 0:
            self.fail_next -= 1
            raise EngineError("Simulated engine outage", retryable=True, status=503)

    def _realm(self, realm: str) -> _Realm:
        self._maybe_fail()
        try:
            return self.realms[realm]
        except KeyError as exc:
            raise EngineError(f"Realm {realm} not found", retryable=False, status=404) from exc

    # Realms
    def ensure_realm(self, realm: str, policy: RealmPolicy) -> None:
        self._maybe_fail()
        if realm not in self.realms:
            self.realms[realm] = _Realm(
                policy=policy,
                keys=[
                    SigningKey(
                        kid=secrets.token_hex(8),
                        algorithm="RS256",
                        status="ACTIVE",
                        provider_id="rsa-generated",
                        priority=100,
                    )
                ],
            )
        else:
            self.realms[realm].policy = policy

    def update_realm(self, realm: str, policy: RealmPolicy) -> None:
        self._realm(realm).policy = policy

    def delete_realm(self, realm: str) -> None:
        self.realms.pop(realm, None)

    def issuer(self, realm: str) -> str:
        return f"http://engine.test/realms/{realm}"

    # Users
    def create_user(self, realm: str, user: EngineUser) -> str:
        r = self._realm(realm)
        for existing in r.users.values():
            if existing.username == user.username or (user.email and existing.email == user.email):
                raise EngineError(
                    "User exists with same username or email", retryable=False, status=409
                )
        uid = str(uuid.uuid4())
        r.users[uid] = replace(user, id=uid, created_at=datetime.now(UTC))
        r.credentials[uid] = []
        r.sessions[uid] = []
        return uid

    def update_user(self, realm: str, user: EngineUser) -> None:
        r = self._realm(realm)
        if user.id not in r.users:
            raise EngineError("User not found", retryable=False, status=404)
        r.users[user.id] = replace(user, created_at=r.users[user.id].created_at)

    def get_user(self, realm: str, user_id: str) -> EngineUser | None:
        return self._realm(realm).users.get(user_id)

    def find_user_by_email(self, realm: str, email: str) -> EngineUser | None:
        for u in self._realm(realm).users.values():
            if u.email and u.email.lower() == email.lower():
                return u
        return None

    def list_users(self, realm: str, first: int = 0, max_results: int = 200) -> list[EngineUser]:
        return list(self._realm(realm).users.values())[first : first + max_results]

    def set_enabled(self, realm: str, user_id: str, enabled: bool) -> None:
        r = self._realm(realm)
        if user_id not in r.users:
            raise EngineError("User not found", retryable=False, status=404)
        r.users[user_id] = replace(r.users[user_id], enabled=enabled)
        if not enabled:
            r.sessions[user_id] = []

    def delete_user(self, realm: str, user_id: str) -> None:
        r = self._realm(realm)
        r.users.pop(user_id, None)
        r.sessions.pop(user_id, None)
        for key in [k for k in r.role_mappings if k[0] == user_id]:
            r.role_mappings.pop(key)

    def set_temporary_password(self, realm: str, user_id: str, password: str) -> None:
        r = self._realm(realm)
        creds = [c for c in r.credentials.get(user_id, []) if c.type != "password"]
        creds.append(
            Credential(
                id=secrets.token_hex(6), type="password", label=None, created_at=datetime.now(UTC)
            )
        )
        r.credentials[user_id] = creds

    def set_required_actions(self, realm: str, user_id: str, actions: list[str]) -> None:
        self._realm(realm).required_actions[user_id] = list(actions)

    def send_actions_email(
        self, realm: str, user_id: str, actions: list[str], lifespan_seconds: int
    ) -> None:
        r = self._realm(realm)
        if not r.policy.smtp:
            raise EngineError("Realm has no email server configured", retryable=False, status=500)
        r.emails.append((user_id, list(actions)))

    def is_locked(self, realm: str, user_id: str) -> bool:
        return user_id in self._realm(realm).locked

    def unlock(self, realm: str, user_id: str) -> None:
        self._realm(realm).locked.discard(user_id)

    # Credentials
    def list_credentials(self, realm: str, user_id: str) -> list[Credential]:
        return list(self._realm(realm).credentials.get(user_id, []))

    def remove_credential(self, realm: str, user_id: str, credential_id: str) -> None:
        r = self._realm(realm)
        r.credentials[user_id] = [
            c for c in r.credentials.get(user_id, []) if c.id != credential_id
        ]

    # Sessions
    def list_sessions(self, realm: str, user_id: str) -> list[EngineSession]:
        return list(self._realm(realm).sessions.get(user_id, []))

    def logout_user(self, realm: str, user_id: str) -> None:
        self._realm(realm).sessions[user_id] = []

    def delete_session(self, realm: str, session_id: str) -> None:
        r = self._realm(realm)
        for uid, items in r.sessions.items():
            r.sessions[uid] = [s for s in items if s.id != session_id]

    # Clients
    def create_client(self, realm: str, spec: ClientSpec) -> ClientInfo:
        r = self._realm(realm)
        if any(s.client_id == spec.client_id for s, _ in r.clients.values()):
            raise EngineError("Client already exists", retryable=False, status=409)
        engine_id = str(uuid.uuid4())
        secret = (
            None if spec.public_client or spec.protocol == "saml" else secrets.token_urlsafe(24)
        )
        r.clients[engine_id] = (spec, secret)
        r.client_roles[engine_id] = set()
        return ClientInfo(engine_id=engine_id, client_id=spec.client_id, secret=secret)

    def update_client(self, realm: str, engine_id: str, spec: ClientSpec) -> None:
        r = self._realm(realm)
        if engine_id not in r.clients:
            raise EngineError("Client not found", retryable=False, status=404)
        r.clients[engine_id] = (spec, r.clients[engine_id][1])

    def delete_client(self, realm: str, engine_id: str) -> None:
        r = self._realm(realm)
        r.clients.pop(engine_id, None)
        r.client_roles.pop(engine_id, None)

    def rotate_client_secret(self, realm: str, engine_id: str) -> str:
        r = self._realm(realm)
        spec, _ = r.clients[engine_id]
        secret = secrets.token_urlsafe(24)
        r.clients[engine_id] = (spec, secret)
        return secret

    def client_exists(self, realm: str, engine_id: str) -> bool:
        return engine_id in self._realm(realm).clients

    def ensure_client_role(self, realm: str, engine_id: str, role: str, description: str) -> None:
        r = self._realm(realm)
        if engine_id not in r.clients:
            raise EngineError("Client not found", retryable=False, status=404)
        r.client_roles[engine_id].add(role)

    def grant_client_role(self, realm: str, user_id: str, engine_id: str, role: str) -> None:
        r = self._realm(realm)
        if user_id not in r.users:
            raise EngineError("User not found", retryable=False, status=404)
        if role not in r.client_roles.get(engine_id, set()):
            raise EngineError("Role not found", retryable=False, status=404)
        r.role_mappings.setdefault((user_id, engine_id), set()).add(role)

    def revoke_client_role(self, realm: str, user_id: str, engine_id: str, role: str) -> None:
        r = self._realm(realm)
        r.role_mappings.get((user_id, engine_id), set()).discard(role)

    def user_client_roles(self, realm: str, user_id: str, engine_id: str) -> list[str]:
        return sorted(self._realm(realm).role_mappings.get((user_id, engine_id), set()))

    def saml_metadata_url(self, realm: str) -> str:
        return f"{self.issuer(realm)}/protocol/saml/descriptor"

    # Federation
    def upsert_identity_provider(self, realm: str, idp: ExternalIdP) -> None:
        self._realm(realm).idps[idp.alias] = idp

    def delete_identity_provider(self, realm: str, alias: str) -> None:
        self._realm(realm).idps.pop(alias, None)

    def create_ldap(self, realm: str, config: LdapConfig) -> str:
        cid = str(uuid.uuid4())
        self._realm(realm).ldap[cid] = config
        return cid

    def delete_ldap(self, realm: str, component_id: str) -> None:
        self._realm(realm).ldap.pop(component_id, None)

    def test_ldap(self, realm: str, config: LdapConfig) -> None:
        self._realm(realm)
        if "invalid" in config.connection_url:
            raise EngineError("Could not connect to the directory", retryable=False, status=400)

    def sync_ldap(self, realm: str, component_id: str) -> dict[str, int]:
        if component_id not in self._realm(realm).ldap:
            raise EngineError("Directory not found", retryable=False, status=404)
        return {"added": 0, "updated": 0, "removed": 0, "failed": 0}

    # Keys
    def list_keys(self, realm: str) -> list[SigningKey]:
        return list(self._realm(realm).keys)

    def rotate_signing_key(self, realm: str) -> str:
        r = self._realm(realm)
        priority = max((k.priority for k in r.keys), default=100) + 1
        for k in r.keys:
            k.status = "PASSIVE"
        kid = secrets.token_hex(8)
        r.keys.append(
            SigningKey(
                kid=kid,
                algorithm="RS256",
                status="ACTIVE",
                provider_id="rsa-generated",
                priority=priority,
            )
        )
        return kid

    # Events
    def fetch_events(
        self, realm: str, since: datetime, max_results: int = 500
    ) -> list[EngineEvent]:
        return [e for e in self._realm(realm).events if e.time >= since][:max_results]

    # Test helpers ---------------------------------------------------------------------------
    def add_event(self, realm: str, event: EngineEvent) -> None:
        self._realm(realm).events.append(event)

    def add_session(
        self, realm: str, user_id: str, ip: str = "102.176.0.10", clients: list[str] | None = None
    ) -> str:
        sid = str(uuid.uuid4())
        now = datetime.now(UTC)
        self._realm(realm).sessions.setdefault(user_id, []).append(
            EngineSession(
                id=sid, ip_address=ip, started_at=now, last_access_at=now, clients=clients or []
            )
        )
        return sid

    def add_credential(self, realm: str, user_id: str, ctype: str, label: str | None = None) -> str:
        cid = secrets.token_hex(6)
        self._realm(realm).credentials.setdefault(user_id, []).append(
            Credential(id=cid, type=ctype, label=label, created_at=datetime.now(UTC))
        )
        return cid

    def lock(self, realm: str, user_id: str) -> None:
        self._realm(realm).locked.add(user_id)

    def issue_code(self, realm: str, user_id: str, nonce: str) -> str:
        r = self._realm(realm)
        user = r.users[user_id]
        sid = self.add_session(realm, user_id, clients=["iam-portal"])
        code = secrets.token_urlsafe(16)
        r.codes[code] = TokenClaims(
            subject=user_id,
            email=user.email,
            name=f"{user.first_name or ''} {user.last_name or ''}".strip() or user.username,
            session_id=sid,
            raw={"nonce": nonce},
        )
        return code

    # Portal sign-in
    def authorize_url(
        self, realm, client_id, redirect_uri, state, nonce, code_challenge, action=None
    ) -> str:
        params = {
            "client_id": client_id,
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "scope": "openid email profile",
            "state": state,
            "nonce": nonce,
            "code_challenge": code_challenge,
            "code_challenge_method": "S256",
        }
        if action:
            params["kc_action"] = action
        return f"{self.issuer(realm)}/protocol/openid-connect/auth?{urlencode(params)}"

    def exchange_code(
        self, realm, client_id, client_secret, code, redirect_uri, code_verifier, nonce
    ) -> TokenClaims:
        r = self._realm(realm)
        claims = r.codes.pop(code, None)
        if claims is None:
            raise EngineError("invalid_grant", retryable=False, status=400)
        if claims.raw.get("nonce") != nonce:
            raise EngineError("Nonce mismatch", retryable=False, status=400)
        user = r.users.get(claims.subject)
        if user is None or not user.enabled:
            raise EngineError("Account disabled", retryable=False, status=400)
        return claims

    def end_session_url(self, realm: str, client_id: str, redirect_uri: str) -> str:
        return f"{self.issuer(realm)}/protocol/openid-connect/logout?" + urlencode(
            {"client_id": client_id, "post_logout_redirect_uri": redirect_uri}
        )
