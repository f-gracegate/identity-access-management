"""Keycloak implementation of the identity engine (admin REST API, Keycloak 26).

Protocol endpoints (OIDC, OAuth 2.0, SAML), credential checks, MFA and passkeys are served by
Keycloak itself; this module only configures it and reads state back.
"""

import hashlib
import threading
import time
from datetime import UTC, datetime
from typing import Any
from urllib.parse import quote, urlencode

import httpx
import jwt

from app.core.config import settings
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

# Event types recorded per realm. Failures and credential changes matter most for risk.
EVENT_TYPES = [
    "LOGIN",
    "LOGIN_ERROR",
    "LOGOUT",
    "CODE_TO_TOKEN",
    "CODE_TO_TOKEN_ERROR",
    "REFRESH_TOKEN_ERROR",
    "UPDATE_PASSWORD",
    "UPDATE_CREDENTIAL",
    "UPDATE_TOTP",
    "REMOVE_TOTP",
    "REMOVE_CREDENTIAL",
    "RESET_PASSWORD",
    "RESET_PASSWORD_ERROR",
    "SEND_RESET_PASSWORD",
    "IDENTITY_PROVIDER_LOGIN",
    "IDENTITY_PROVIDER_LOGIN_ERROR",
    "CLIENT_LOGIN",
    "CLIENT_LOGIN_ERROR",
    "USER_DISABLED_BY_PERMANENT_LOCKOUT",
    "USER_DISABLED_BY_TEMPORARY_LOCKOUT",
]


def _ms(value: Any) -> datetime | None:
    if not value:
        return None
    return datetime.fromtimestamp(int(value) / 1000, UTC)


def _password_policy(p: RealmPolicy) -> str:
    parts = [f"length({p.password_min_length})", "notUsername", "notEmail", "maxLength(128)"]
    if p.password_history:
        parts.append(f"passwordHistory({p.password_history})")
    if p.password_require_mixed:
        parts += ["upperCase(1)", "lowerCase(1)", "digits(1)"]
    return " and ".join(parts)


class KeycloakEngine:
    def __init__(self) -> None:
        self.base = settings.keycloak_url.rstrip("/")
        self.public = settings.keycloak_public_url.rstrip("/")
        self._token: str | None = None
        self._token_expiry = 0.0
        self._lock = threading.Lock()
        self._jwks: dict[str, jwt.PyJWKClient] = {}
        self._client = httpx.Client(timeout=10.0)

    # --- HTTP plumbing ---------------------------------------------------------------------------
    def _admin_token(self) -> str:
        with self._lock:
            if self._token and time.time() < self._token_expiry - 30:
                return self._token
            data = {"client_id": settings.keycloak_admin_client_id}
            if settings.keycloak_admin_client_secret:
                data |= {
                    "grant_type": "client_credentials",
                    "client_secret": settings.keycloak_admin_client_secret,
                }
            else:
                data |= {
                    "grant_type": "password",
                    "username": settings.keycloak_admin_username,
                    "password": settings.keycloak_admin_password,
                }
            url = (
                f"{self.base}/realms/{settings.keycloak_admin_realm}/protocol/openid-connect/token"
            )
            try:
                resp = self._client.post(url, data=data)
            except httpx.HTTPError as exc:
                raise EngineError(f"Identity engine unreachable: {exc}") from exc
            if resp.status_code != 200:
                raise EngineError(
                    "Identity engine refused admin credentials", status=resp.status_code
                )
            body = resp.json()
            self._token = body["access_token"]
            self._token_expiry = time.time() + int(body.get("expires_in", 60))
            return self._token

    def _req(self, method: str, path: str, *, ok=(200, 201, 204), **kw) -> httpx.Response:
        url = f"{self.base}/admin/realms{path}"
        headers = {"Authorization": f"Bearer {self._admin_token()}"}
        try:
            resp = self._client.request(method, url, headers=headers, **kw)
        except httpx.HTTPError as exc:
            raise EngineError(f"Identity engine unreachable: {exc}") from exc
        if resp.status_code == 401:
            self._token = None
        if resp.status_code not in ok:
            detail = resp.text[:300]
            raise EngineError(
                f"{method} {path} failed ({resp.status_code}): {detail}",
                retryable=resp.status_code >= 500 or resp.status_code in (401, 429),
                status=resp.status_code,
            )
        return resp

    @staticmethod
    def _id_from_location(resp: httpx.Response) -> str:
        return resp.headers["Location"].rstrip("/").rsplit("/", 1)[-1]

    # --- Realms ----------------------------------------------------------------------------------
    def _realm_rep(self, realm: str, p: RealmPolicy) -> dict:
        rep: dict[str, Any] = {
            "realm": realm,
            "enabled": True,
            "displayName": p.display_name,
            "registrationAllowed": False,
            "resetPasswordAllowed": True,
            "rememberMe": False,
            "loginWithEmailAllowed": True,
            "duplicateEmailsAllowed": False,
            "sslRequired": "external",
            "bruteForceProtected": True,
            "permanentLockout": False,
            "failureFactor": p.lockout_failures,
            "maxFailureWaitSeconds": p.lockout_minutes * 60,
            "waitIncrementSeconds": 60,
            "passwordPolicy": _password_policy(p),
            "ssoSessionIdleTimeout": p.session_idle_minutes * 60,
            "ssoSessionMaxLifespan": p.session_max_hours * 3600,
            "accessTokenLifespan": p.access_token_minutes * 60,
            # Refresh tokens rotate on every use and a reused one is refused (RFC 9700).
            "revokeRefreshToken": True,
            "refreshTokenMaxReuse": 0,
            "eventsEnabled": True,
            "eventsExpiration": 30 * 24 * 3600,
            "enabledEventTypes": EVENT_TYPES,
            "adminEventsEnabled": True,
            "adminEventsDetailsEnabled": False,
            "otpPolicyType": "totp",
            "otpPolicyAlgorithm": "HmacSHA1",
            "otpPolicyDigits": 6,
            "otpPolicyPeriod": 30,
            "webAuthnPolicyPasswordlessRpEntityName": p.display_name,
            "webAuthnPolicyPasswordlessUserVerificationRequirement": "required",
            "webAuthnPolicyPasswordlessRequireResidentKey": "Yes",
            "webAuthnPolicyRpEntityName": p.display_name,
            "browserSecurityHeaders": {
                "xFrameOptions": "DENY",
                "contentSecurityPolicy": (
                    "frame-src 'self'; frame-ancestors 'self'; object-src 'none';"
                ),
                "strictTransportSecurity": "max-age=31536000; includeSubDomains",
                "xContentTypeOptions": "nosniff",
                "referrerPolicy": "no-referrer",
            },
        }
        if p.smtp:
            rep["smtpServer"] = p.smtp
        return {k: v for k, v in rep.items() if v is not None}

    def ensure_realm(self, realm: str, policy: RealmPolicy) -> None:
        resp = self._req("GET", f"/{realm}", ok=(200, 404))
        if resp.status_code == 404:
            self._req("POST", "", json=self._realm_rep(realm, policy), ok=(201,))
        else:
            self.update_realm(realm, policy)
        self._enable_required_action(realm, "CONFIGURE_TOTP")
        self._enable_required_action(realm, "webauthn-register-passwordless")
        self._set_mfa_flow(realm, policy.mfa_everyone)

    def update_realm(self, realm: str, policy: RealmPolicy) -> None:
        self._req("PUT", f"/{realm}", json=self._realm_rep(realm, policy))
        self._set_mfa_flow(realm, policy.mfa_everyone)

    def _enable_required_action(self, realm: str, alias: str) -> None:
        resp = self._req("GET", f"/{realm}/authentication/required-actions/{alias}", ok=(200, 404))
        if resp.status_code == 200:
            rep = resp.json()
            if not rep.get("enabled"):
                rep["enabled"] = True
                self._req("PUT", f"/{realm}/authentication/required-actions/{alias}", json=rep)

    def _set_mfa_flow(self, realm: str, required: bool) -> None:
        """Make the OTP step of the browser flow required (everyone) or conditional."""
        resp = self._req("GET", f"/{realm}/authentication/flows/browser/executions", ok=(200, 404))
        if resp.status_code != 200:
            return
        for ex in resp.json():
            if ex.get("displayName") == "Browser - Conditional OTP" or (
                ex.get("providerId") is None and "Conditional OTP" in (ex.get("displayName") or "")
            ):
                want = "REQUIRED" if required else "CONDITIONAL"
                if ex.get("requirement") != want:
                    ex["requirement"] = want
                    self._req("PUT", f"/{realm}/authentication/flows/browser/executions", json=ex)

    def delete_realm(self, realm: str) -> None:
        self._req("DELETE", f"/{realm}", ok=(204, 404))

    def issuer(self, realm: str) -> str:
        return f"{self.public}/realms/{realm}"

    # --- Users -----------------------------------------------------------------------------------
    @staticmethod
    def _user_rep(u: EngineUser) -> dict:
        return {
            "username": u.username,
            "email": u.email,
            "emailVerified": bool(u.email),
            "firstName": u.first_name,
            "lastName": u.last_name,
            "enabled": u.enabled,
            "attributes": u.attributes,
        }

    @staticmethod
    def _user_from(rep: dict) -> EngineUser:
        return EngineUser(
            id=rep["id"],
            username=rep.get("username", ""),
            email=rep.get("email"),
            first_name=rep.get("firstName"),
            last_name=rep.get("lastName"),
            enabled=bool(rep.get("enabled")),
            attributes=rep.get("attributes") or {},
            federation_link=rep.get("federationLink"),
            created_at=_ms(rep.get("createdTimestamp")),
        )

    def create_user(self, realm: str, user: EngineUser) -> str:
        resp = self._req("POST", f"/{realm}/users", json=self._user_rep(user), ok=(201,))
        return self._id_from_location(resp)

    def update_user(self, realm: str, user: EngineUser) -> None:
        self._req("PUT", f"/{realm}/users/{user.id}", json=self._user_rep(user))

    def get_user(self, realm: str, user_id: str) -> EngineUser | None:
        resp = self._req("GET", f"/{realm}/users/{user_id}", ok=(200, 404))
        return self._user_from(resp.json()) if resp.status_code == 200 else None

    def find_user_by_email(self, realm: str, email: str) -> EngineUser | None:
        resp = self._req("GET", f"/{realm}/users", params={"email": email, "exact": "true"})
        items = resp.json()
        return self._user_from(items[0]) if items else None

    def list_users(self, realm: str, first: int = 0, max_results: int = 200) -> list[EngineUser]:
        resp = self._req(
            "GET",
            f"/{realm}/users",
            params={"first": first, "max": max_results, "briefRepresentation": "false"},
        )
        return [self._user_from(r) for r in resp.json()]

    def set_enabled(self, realm: str, user_id: str, enabled: bool) -> None:
        self._req("PUT", f"/{realm}/users/{user_id}", json={"enabled": enabled})
        if not enabled:
            self.logout_user(realm, user_id)

    def delete_user(self, realm: str, user_id: str) -> None:
        self._req("DELETE", f"/{realm}/users/{user_id}", ok=(204, 404))

    def set_temporary_password(self, realm: str, user_id: str, password: str) -> None:
        self._req(
            "PUT",
            f"/{realm}/users/{user_id}/reset-password",
            json={"type": "password", "value": password, "temporary": True},
        )

    def set_required_actions(self, realm: str, user_id: str, actions: list[str]) -> None:
        self._req("PUT", f"/{realm}/users/{user_id}", json={"requiredActions": actions})

    def send_actions_email(
        self, realm: str, user_id: str, actions: list[str], lifespan_seconds: int
    ) -> None:
        self._req(
            "PUT",
            f"/{realm}/users/{user_id}/execute-actions-email",
            params={"lifespan": lifespan_seconds},
            json=actions,
        )

    def is_locked(self, realm: str, user_id: str) -> bool:
        resp = self._req("GET", f"/{realm}/attack-detection/brute-force/users/{user_id}")
        return bool(resp.json().get("disabled"))

    def unlock(self, realm: str, user_id: str) -> None:
        self._req("DELETE", f"/{realm}/attack-detection/brute-force/users/{user_id}", ok=(204, 404))

    # --- Credentials -----------------------------------------------------------------------------
    def list_credentials(self, realm: str, user_id: str) -> list[Credential]:
        resp = self._req("GET", f"/{realm}/users/{user_id}/credentials")
        return [
            Credential(
                id=c["id"],
                type=c.get("type", ""),
                label=c.get("userLabel"),
                created_at=_ms(c.get("createdDate")),
            )
            for c in resp.json()
        ]

    def remove_credential(self, realm: str, user_id: str, credential_id: str) -> None:
        self._req("DELETE", f"/{realm}/users/{user_id}/credentials/{credential_id}", ok=(204, 404))

    # --- Sessions --------------------------------------------------------------------------------
    def list_sessions(self, realm: str, user_id: str) -> list[EngineSession]:
        resp = self._req("GET", f"/{realm}/users/{user_id}/sessions")
        return [
            EngineSession(
                id=s["id"],
                ip_address=s.get("ipAddress"),
                started_at=_ms(s.get("start")),
                last_access_at=_ms(s.get("lastAccess")),
                clients=list((s.get("clients") or {}).values()),
            )
            for s in resp.json()
        ]

    def logout_user(self, realm: str, user_id: str) -> None:
        self._req("POST", f"/{realm}/users/{user_id}/logout", ok=(204, 404))

    def delete_session(self, realm: str, session_id: str) -> None:
        self._req("DELETE", f"/{realm}/sessions/{session_id}", ok=(204, 404))

    # --- Clients ---------------------------------------------------------------------------------
    @staticmethod
    def _client_rep(spec: ClientSpec) -> dict:
        rep: dict[str, Any] = {
            "clientId": spec.client_id,
            "name": spec.name,
            "enabled": spec.enabled,
            "baseUrl": spec.base_url,
            "frontchannelLogout": True,
        }
        if spec.protocol == "saml":
            rep |= {
                "protocol": "saml",
                "redirectUris": [spec.saml_acs_url] if spec.saml_acs_url else [],
                "attributes": {
                    "saml_assertion_consumer_url_post": spec.saml_acs_url or "",
                    "saml_name_id_format": spec.saml_name_id_format,
                    "saml.force.name.id.format": "true",
                    "saml.assertion.signature": "true" if spec.saml_sign_assertions else "false",
                    "saml.server.signature": "true",
                    "saml.client.signature": "false",
                    "saml.signature.algorithm": "RSA_SHA256",
                },
            }
        else:
            rep |= {
                "protocol": "openid-connect",
                "publicClient": spec.public_client,
                "standardFlowEnabled": not spec.service_account,
                "implicitFlowEnabled": False,
                "directAccessGrantsEnabled": False,
                "serviceAccountsEnabled": spec.service_account,
                # Exact redirect matching: no wildcards are ever sent.
                "redirectUris": spec.redirect_uris,
                "webOrigins": spec.web_origins,
                "attributes": {
                    "pkce.code.challenge.method": "S256",
                    "post.logout.redirect.uris": "##".join(spec.post_logout_redirect_uris),
                    "use.refresh.tokens": "true",
                    "oauth2.device.authorization.grant.enabled": "false",
                },
            }
        return {k: v for k, v in rep.items() if v is not None}

    def create_client(self, realm: str, spec: ClientSpec) -> ClientInfo:
        resp = self._req("POST", f"/{realm}/clients", json=self._client_rep(spec), ok=(201,))
        engine_id = self._id_from_location(resp)
        secret = None
        if spec.protocol == "oidc" and not spec.public_client:
            secret = (
                self._req("GET", f"/{realm}/clients/{engine_id}/client-secret").json().get("value")
            )
        return ClientInfo(engine_id=engine_id, client_id=spec.client_id, secret=secret)

    def update_client(self, realm: str, engine_id: str, spec: ClientSpec) -> None:
        current = self._req("GET", f"/{realm}/clients/{engine_id}").json()
        rep = self._client_rep(spec)
        current_attrs = current.get("attributes") or {}
        current.update({k: v for k, v in rep.items() if k != "attributes"})
        current["attributes"] = current_attrs | rep.get("attributes", {})
        self._req("PUT", f"/{realm}/clients/{engine_id}", json=current)

    def delete_client(self, realm: str, engine_id: str) -> None:
        self._req("DELETE", f"/{realm}/clients/{engine_id}", ok=(204, 404))

    def rotate_client_secret(self, realm: str, engine_id: str) -> str:
        return self._req("POST", f"/{realm}/clients/{engine_id}/client-secret").json()["value"]

    def client_exists(self, realm: str, engine_id: str) -> bool:
        return self._req("GET", f"/{realm}/clients/{engine_id}", ok=(200, 404)).status_code == 200

    def ensure_client_role(self, realm: str, engine_id: str, role: str, description: str) -> None:
        resp = self._req("GET", f"/{realm}/clients/{engine_id}/roles/{quote(role)}", ok=(200, 404))
        if resp.status_code == 404:
            self._req(
                "POST",
                f"/{realm}/clients/{engine_id}/roles",
                json={"name": role, "description": description},
                ok=(201, 409),
            )

    def _role_rep(self, realm: str, engine_id: str, role: str) -> dict:
        return self._req("GET", f"/{realm}/clients/{engine_id}/roles/{quote(role)}").json()

    def grant_client_role(self, realm: str, user_id: str, engine_id: str, role: str) -> None:
        rep = self._role_rep(realm, engine_id, role)
        self._req(
            "POST",
            f"/{realm}/users/{user_id}/role-mappings/clients/{engine_id}",
            json=[{"id": rep["id"], "name": rep["name"]}],
        )

    def revoke_client_role(self, realm: str, user_id: str, engine_id: str, role: str) -> None:
        resp = self._req("GET", f"/{realm}/clients/{engine_id}/roles/{quote(role)}", ok=(200, 404))
        if resp.status_code == 404:
            return
        rep = resp.json()
        self._req(
            "DELETE",
            f"/{realm}/users/{user_id}/role-mappings/clients/{engine_id}",
            json=[{"id": rep["id"], "name": rep["name"]}],
            ok=(204, 404),
        )

    def user_client_roles(self, realm: str, user_id: str, engine_id: str) -> list[str]:
        resp = self._req(
            "GET", f"/{realm}/users/{user_id}/role-mappings/clients/{engine_id}", ok=(200, 404)
        )
        return sorted(r["name"] for r in resp.json()) if resp.status_code == 200 else []

    def saml_metadata_url(self, realm: str) -> str:
        return f"{self.issuer(realm)}/protocol/saml/descriptor"

    # --- Federation and directories --------------------------------------------------------------
    def upsert_identity_provider(self, realm: str, idp: ExternalIdP) -> None:
        if idp.kind == "google_workspace":
            rep = {
                "alias": idp.alias,
                "providerId": "google",
                "displayName": idp.display_name,
                "enabled": True,
                "trustEmail": True,
                "config": {
                    "clientId": idp.client_id,
                    "clientSecret": idp.client_secret,
                    "hostedDomain": idp.tenant or "",
                    "syncMode": "IMPORT",
                    "defaultScope": "openid email profile",
                },
            }
        else:
            issuer = idp.issuer or f"https://login.microsoftonline.com/{idp.tenant}/v2.0"
            base = issuer.removesuffix("/v2.0") if idp.kind == "entra_id" else issuer
            rep = {
                "alias": idp.alias,
                "providerId": "oidc",
                "displayName": idp.display_name,
                "enabled": True,
                "trustEmail": True,
                "config": {
                    "clientId": idp.client_id,
                    "clientSecret": idp.client_secret,
                    "clientAuthMethod": "client_secret_post",
                    "issuer": issuer,
                    "authorizationUrl": f"{base}/oauth2/v2.0/authorize"
                    if idp.kind == "entra_id"
                    else f"{issuer}/authorize",
                    "tokenUrl": f"{base}/oauth2/v2.0/token"
                    if idp.kind == "entra_id"
                    else f"{issuer}/token",
                    "jwksUrl": f"{base}/discovery/v2.0/keys"
                    if idp.kind == "entra_id"
                    else f"{issuer}/jwks",
                    "useJwksUrl": "true",
                    "validateSignature": "true",
                    "pkceEnabled": "true",
                    "pkceMethod": "S256",
                    "defaultScope": "openid email profile",
                    "syncMode": "IMPORT",
                },
            }
        resp = self._req("GET", f"/{realm}/identity-provider/instances/{idp.alias}", ok=(200, 404))
        if resp.status_code == 404:
            self._req("POST", f"/{realm}/identity-provider/instances", json=rep, ok=(201,))
        else:
            self._req("PUT", f"/{realm}/identity-provider/instances/{idp.alias}", json=rep)

    def delete_identity_provider(self, realm: str, alias: str) -> None:
        self._req("DELETE", f"/{realm}/identity-provider/instances/{alias}", ok=(204, 404))

    def _realm_id(self, realm: str) -> str:
        return self._req("GET", f"/{realm}").json()["id"]

    @staticmethod
    def _ldap_config(c: LdapConfig) -> dict[str, list[str]]:
        return {
            "enabled": ["true"],
            "vendor": [c.vendor],
            "connectionUrl": [c.connection_url],
            "startTls": ["true" if c.start_tls else "false"],
            "bindDn": [c.bind_dn],
            "bindCredential": [c.bind_credential],
            "authType": ["simple"],
            "usersDn": [c.users_dn],
            "usernameLDAPAttribute": [c.username_attribute],
            "rdnLDAPAttribute": ["cn"],
            "uuidLDAPAttribute": [c.uuid_attribute],
            "userObjectClasses": [c.user_object_classes],
            "searchScope": ["2"],
            "editMode": ["READ_ONLY"],
            "importEnabled": ["true"],
            "syncRegistrations": ["false"],
            "pagination": ["true"],
            "trustEmail": ["true"],
            "useTruststoreSpi": ["always"],
        }

    def create_ldap(self, realm: str, config: LdapConfig) -> str:
        rep = {
            "name": config.name,
            "providerId": "ldap",
            "providerType": "org.keycloak.storage.UserStorageProvider",
            "parentId": self._realm_id(realm),
            "config": self._ldap_config(config),
        }
        resp = self._req("POST", f"/{realm}/components", json=rep, ok=(201,))
        return self._id_from_location(resp)

    def delete_ldap(self, realm: str, component_id: str) -> None:
        self._req("DELETE", f"/{realm}/components/{component_id}", ok=(204, 404))

    def test_ldap(self, realm: str, config: LdapConfig) -> None:
        self._req(
            "POST",
            f"/{realm}/testLDAPConnection",
            json={
                "action": "testAuthentication",
                "connectionUrl": config.connection_url,
                "bindDn": config.bind_dn,
                "bindCredential": config.bind_credential,
                "useTruststoreSpi": "always",
                "startTls": "true" if config.start_tls else "false",
                "authType": "simple",
            },
        )

    def sync_ldap(self, realm: str, component_id: str) -> dict[str, int]:
        resp = self._req(
            "POST",
            f"/{realm}/user-storage/{component_id}/sync",
            params={"action": "triggerFullSync"},
        )
        body = resp.json()
        return {k: int(body.get(k, 0)) for k in ("added", "updated", "removed", "failed")}

    # --- Keys ------------------------------------------------------------------------------------
    def list_keys(self, realm: str) -> list[SigningKey]:
        resp = self._req("GET", f"/{realm}/keys")
        out = []
        for k in resp.json().get("keys", []):
            if k.get("use") not in (None, "SIG") or k.get("type") != "RSA":
                continue
            out.append(
                SigningKey(
                    kid=k.get("kid", ""),
                    algorithm=k.get("algorithm", ""),
                    status=k.get("status", ""),
                    provider_id=k.get("providerId", ""),
                    priority=int(k.get("providerPriority", 0)),
                    valid_to=_ms(k.get("validTo")),
                    certificate=k.get("certificate"),
                )
            )
        return out

    def rotate_signing_key(self, realm: str) -> str:
        """Add a new RS256 key with the highest priority. Older keys keep validating tokens
        already issued until they are disabled after the grace period."""
        priority = str(int(time.time()))
        rep = {
            "name": f"rsa-rotated-{priority}",
            "providerId": "rsa-generated",
            "providerType": "org.keycloak.keys.KeyProvider",
            "parentId": self._realm_id(realm),
            "config": {"priority": [priority], "keySize": ["2048"], "algorithm": ["RS256"]},
        }
        self._req("POST", f"/{realm}/components", json=rep, ok=(201,))
        keys = sorted(self.list_keys(realm), key=lambda k: k.priority, reverse=True)
        return keys[0].kid if keys else ""

    # --- Events ----------------------------------------------------------------------------------
    def fetch_events(
        self, realm: str, since: datetime, max_results: int = 500
    ) -> list[EngineEvent]:
        resp = self._req(
            "GET",
            f"/{realm}/events",
            params={"dateFrom": since.date().isoformat(), "max": max_results, "first": 0},
        )
        out = []
        for e in resp.json():
            when = _ms(e.get("time")) or datetime.now(UTC)
            if when < since:
                continue
            eid = (
                e.get("id")
                or hashlib.sha256(
                    f"{e.get('time')}|{e.get('type')}|{e.get('userId')}|{e.get('sessionId')}".encode()
                ).hexdigest()[:32]
            )
            out.append(
                EngineEvent(
                    id=eid,
                    time=when,
                    type=e.get("type", ""),
                    user_id=e.get("userId"),
                    session_id=e.get("sessionId"),
                    client_id=e.get("clientId"),
                    ip_address=e.get("ipAddress"),
                    error=e.get("error"),
                    details=e.get("details") or {},
                )
            )
        return out

    # --- Portal sign-in --------------------------------------------------------------------------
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
        token_url = f"{self.base}/realms/{realm}/protocol/openid-connect/token"
        try:
            resp = self._client.post(
                token_url,
                data={
                    "grant_type": "authorization_code",
                    "code": code,
                    "redirect_uri": redirect_uri,
                    "client_id": client_id,
                    "client_secret": client_secret,
                    "code_verifier": code_verifier,
                },
            )
        except httpx.HTTPError as exc:
            raise EngineError(f"Identity engine unreachable: {exc}") from exc
        if resp.status_code != 200:
            raise EngineError(
                "Sign-in could not be completed", retryable=False, status=resp.status_code
            )
        id_token = resp.json().get("id_token")
        if not id_token:
            raise EngineError("No ID token returned", retryable=False)
        jwks = self._jwks.get(realm)
        if jwks is None:
            jwks = jwt.PyJWKClient(f"{self.base}/realms/{realm}/protocol/openid-connect/certs")
            self._jwks[realm] = jwks
        key = jwks.get_signing_key_from_jwt(id_token)
        # Signature, issuer, audience and expiry are all checked; unsigned tokens are refused
        # because only RS256 is accepted.
        claims = jwt.decode(
            id_token,
            key.key,
            algorithms=["RS256"],
            audience=client_id,
            issuer=self.issuer(realm),
            options={"require": ["exp", "iat", "iss", "aud", "sub"]},
            leeway=30,
        )
        if claims.get("nonce") != nonce:
            raise EngineError("Nonce mismatch", retryable=False)
        return TokenClaims(
            subject=claims["sub"],
            email=claims.get("email"),
            name=claims.get("name"),
            session_id=claims.get("sid"),
            raw=claims,
        )

    def end_session_url(self, realm: str, client_id: str, redirect_uri: str) -> str:
        return f"{self.issuer(realm)}/protocol/openid-connect/logout?" + urlencode(
            {"client_id": client_id, "post_logout_redirect_uri": redirect_uri}
        )
