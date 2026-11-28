"""The boundary between the control plane and the identity engine.

The identity engine (Keycloak by default) owns credentials and the standard protocols:
password checks, TOTP, passkeys/WebAuthn, OpenID Connect, OAuth 2.0, SAML 2.0, sessions,
signing keys and brute-force lockout. This product owns everything around it: identity
records and lifecycle, roles and policies, approvals, reviews, provisioning and audit.

Everything the control plane needs from the engine goes through :class:`IdentityEngine`,
so the engine can be replaced (or run as a dedicated deployment per customer) without
touching business logic. Each organisation gets its own realm: users, sessions, keys and
clients never cross organisations inside the engine either.
"""

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Protocol


class EngineError(Exception):
    """The engine refused or failed an operation. ``retryable`` marks transient failures."""

    def __init__(self, message: str, *, retryable: bool = True, status: int | None = None):
        super().__init__(message)
        self.retryable = retryable
        self.status = status


@dataclass
class RealmPolicy:
    """Security settings pushed to an organisation's realm."""

    display_name: str
    password_min_length: int = 12
    password_require_mixed: bool = False
    password_history: int = 3
    lockout_failures: int = 5
    lockout_minutes: int = 15
    session_idle_minutes: int = 60
    session_max_hours: int = 10
    access_token_minutes: int = 5
    # off | everyone  (per-identity enforcement for admins/privileged is done with required
    # actions on those users, so a realm-wide setting is only needed for "everyone").
    mfa_everyone: bool = False
    passkeys_enabled: bool = True
    smtp: dict[str, str] | None = None


@dataclass
class EngineUser:
    id: str
    username: str
    email: str | None
    first_name: str | None
    last_name: str | None
    enabled: bool
    attributes: dict[str, list[str]] = field(default_factory=dict)
    federation_link: str | None = None
    created_at: datetime | None = None


@dataclass
class Credential:
    id: str
    # password | otp | webauthn | webauthn-passwordless
    type: str
    label: str | None
    created_at: datetime | None


@dataclass
class EngineSession:
    id: str
    ip_address: str | None
    started_at: datetime | None
    last_access_at: datetime | None
    clients: list[str] = field(default_factory=list)


@dataclass
class ClientSpec:
    """An application registered for SSO."""

    client_id: str
    name: str
    # oidc | saml
    protocol: str
    redirect_uris: list[str] = field(default_factory=list)
    post_logout_redirect_uris: list[str] = field(default_factory=list)
    web_origins: list[str] = field(default_factory=list)
    public_client: bool = False
    # Machine-to-machine (OAuth client credentials) instead of user sign-in.
    service_account: bool = False
    saml_acs_url: str | None = None
    saml_name_id_format: str = "email"
    saml_sign_assertions: bool = True
    enabled: bool = True
    base_url: str | None = None


@dataclass
class ClientInfo:
    engine_id: str
    client_id: str
    secret: str | None = None


@dataclass
class EngineEvent:
    id: str
    time: datetime
    # LOGIN, LOGIN_ERROR, LOGOUT, CODE_TO_TOKEN, UPDATE_TOTP, REMOVE_TOTP, UPDATE_PASSWORD, ...
    type: str
    user_id: str | None
    session_id: str | None
    client_id: str | None
    ip_address: str | None
    error: str | None
    details: dict[str, Any] = field(default_factory=dict)


@dataclass
class SigningKey:
    kid: str
    algorithm: str
    status: str
    provider_id: str
    priority: int
    valid_to: datetime | None = None
    certificate: str | None = None


@dataclass
class ExternalIdP:
    alias: str
    # entra_id | google_workspace | oidc
    kind: str
    display_name: str
    client_id: str
    client_secret: str
    tenant: str | None = None  # Entra tenant id or Google Workspace domain
    issuer: str | None = None


@dataclass
class LdapConfig:
    name: str
    vendor: str  # ad | other
    connection_url: str
    bind_dn: str
    bind_credential: str
    users_dn: str
    username_attribute: str = "sAMAccountName"
    uuid_attribute: str = "objectGUID"
    user_object_classes: str = "person, organizationalPerson, user"
    start_tls: bool = False


@dataclass
class TokenClaims:
    subject: str
    email: str | None
    name: str | None
    session_id: str | None
    raw: dict[str, Any]


class IdentityEngine(Protocol):
    # Realms -------------------------------------------------------------------------------
    def ensure_realm(self, realm: str, policy: RealmPolicy) -> None: ...
    def update_realm(self, realm: str, policy: RealmPolicy) -> None: ...
    def delete_realm(self, realm: str) -> None: ...
    def issuer(self, realm: str) -> str: ...

    # Users --------------------------------------------------------------------------------
    def create_user(self, realm: str, user: EngineUser) -> str: ...
    def update_user(self, realm: str, user: EngineUser) -> None: ...
    def get_user(self, realm: str, user_id: str) -> EngineUser | None: ...
    def find_user_by_email(self, realm: str, email: str) -> EngineUser | None: ...
    def list_users(
        self, realm: str, first: int = 0, max_results: int = 200
    ) -> list[EngineUser]: ...
    def set_enabled(self, realm: str, user_id: str, enabled: bool) -> None: ...
    def delete_user(self, realm: str, user_id: str) -> None: ...
    def set_temporary_password(self, realm: str, user_id: str, password: str) -> None: ...
    def set_required_actions(self, realm: str, user_id: str, actions: list[str]) -> None: ...
    def send_actions_email(
        self, realm: str, user_id: str, actions: list[str], lifespan_seconds: int
    ) -> None: ...
    def is_locked(self, realm: str, user_id: str) -> bool: ...
    def unlock(self, realm: str, user_id: str) -> None: ...

    # Credentials (MFA, passkeys) ----------------------------------------------------------
    def list_credentials(self, realm: str, user_id: str) -> list[Credential]: ...
    def remove_credential(self, realm: str, user_id: str, credential_id: str) -> None: ...

    # Sessions -----------------------------------------------------------------------------
    def list_sessions(self, realm: str, user_id: str) -> list[EngineSession]: ...
    def logout_user(self, realm: str, user_id: str) -> None: ...
    def delete_session(self, realm: str, session_id: str) -> None: ...

    # Applications (SSO clients) and their roles ------------------------------------------
    def create_client(self, realm: str, spec: ClientSpec) -> ClientInfo: ...
    def update_client(self, realm: str, engine_id: str, spec: ClientSpec) -> None: ...
    def delete_client(self, realm: str, engine_id: str) -> None: ...
    def rotate_client_secret(self, realm: str, engine_id: str) -> str: ...
    def client_exists(self, realm: str, engine_id: str) -> bool: ...
    def ensure_client_role(
        self, realm: str, engine_id: str, role: str, description: str
    ) -> None: ...
    def grant_client_role(self, realm: str, user_id: str, engine_id: str, role: str) -> None: ...
    def revoke_client_role(self, realm: str, user_id: str, engine_id: str, role: str) -> None: ...
    def user_client_roles(self, realm: str, user_id: str, engine_id: str) -> list[str]: ...
    def saml_metadata_url(self, realm: str) -> str: ...

    # Federation and directories ----------------------------------------------------------
    def upsert_identity_provider(self, realm: str, idp: ExternalIdP) -> None: ...
    def delete_identity_provider(self, realm: str, alias: str) -> None: ...
    def create_ldap(self, realm: str, config: LdapConfig) -> str: ...
    def delete_ldap(self, realm: str, component_id: str) -> None: ...
    def test_ldap(self, realm: str, config: LdapConfig) -> None: ...
    def sync_ldap(self, realm: str, component_id: str) -> dict[str, int]: ...

    # Signing keys -------------------------------------------------------------------------
    def list_keys(self, realm: str) -> list[SigningKey]: ...
    def rotate_signing_key(self, realm: str) -> str: ...

    # Events -------------------------------------------------------------------------------
    def fetch_events(
        self, realm: str, since: datetime, max_results: int = 500
    ) -> list[EngineEvent]: ...

    # Employee portal sign-in (authorization code + PKCE) -----------------------------------
    def authorize_url(
        self,
        realm: str,
        client_id: str,
        redirect_uri: str,
        state: str,
        nonce: str,
        code_challenge: str,
        action: str | None = None,
    ) -> str: ...
    def exchange_code(
        self,
        realm: str,
        client_id: str,
        client_secret: str,
        code: str,
        redirect_uri: str,
        code_verifier: str,
        nonce: str,
    ) -> TokenClaims: ...
    def end_session_url(self, realm: str, client_id: str, redirect_uri: str) -> str: ...


# Required actions understood by the engine.
ACTION_UPDATE_PASSWORD = "UPDATE_PASSWORD"  # noqa: S105 - an action name, not a secret
ACTION_CONFIGURE_TOTP = "CONFIGURE_TOTP"
ACTION_VERIFY_EMAIL = "VERIFY_EMAIL"
ACTION_REGISTER_PASSKEY = "webauthn-register-passwordless"

MFA_CREDENTIAL_TYPES = {"otp", "webauthn", "webauthn-passwordless"}
PASSKEY_CREDENTIAL_TYPES = {"webauthn-passwordless", "webauthn"}
