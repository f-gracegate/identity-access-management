"""Integrations: directories (AD/LDAP, Entra ID, Google Workspace), service accounts,
enterprise API keys and webhooks."""

import ipaddress
import re
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field, HttpUrl, field_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import API_KEY_PREFIX, OrgContext, org_scope
from app.api.v1.common import identity_brief, iso, owned
from app.billing.service import ensure_feature
from app.core.db import get_db
from app.core.errors import APIError
from app.core.redis import rate_limit
from app.engine import EngineError, get_engine
from app.engine.base import ClientSpec, ExternalIdP, LdapConfig
from app.iam import lifecycle
from app.models import (
    ApiKey,
    DirectoryConnection,
    Identity,
    ServiceAccount,
    WebhookDelivery,
    WebhookEndpoint,
)
from app.security.rbac import API_SCOPES, Perm
from app.security.tokens import encrypt_secret, hash_token
from app.services import audit, webhooks
from app.services.net_safety import UnsafeTarget

router = APIRouter(tags=["Integrations"])


def _audit(db, ctx: OrgContext, action: str, rtype: str, rid, **details) -> None:
    audit.record(
        db,
        action,
        actor=ctx.user,
        organisation_id=ctx.org_id,
        resource_type=rtype,
        resource_id=rid,
        details=details,
        request=ctx.request,
    )


def _realm(ctx: OrgContext) -> str:
    if ctx.organisation.engine_state != "ready":
        raise APIError(409, "engine_not_ready", "The sign-in service is still being set up.")
    return ctx.organisation.realm_name


# --- Directories ---------------------------------------------------------------------------------


class DirectoryBody(BaseModel):
    kind: Literal["active_directory", "ldap", "entra_id", "google_workspace"]
    name: str = Field(min_length=2, max_length=120)
    # LDAP / AD
    connection_url: str | None = Field(default=None, max_length=300)
    bind_dn: str | None = Field(default=None, max_length=300)
    users_dn: str | None = Field(default=None, max_length=300)
    username_attribute: str | None = Field(default=None, max_length=60)
    start_tls: bool = False
    # Entra ID / Google Workspace (sign-in federation)
    tenant: str | None = Field(default=None, max_length=200)
    client_id: str | None = Field(default=None, max_length=300)
    # bind password or client secret
    secret: str = Field(min_length=1, max_length=2000)


def dir_out(d: DirectoryConnection) -> dict[str, Any]:
    return {
        "id": str(d.id),
        "kind": d.kind,
        "name": d.name,
        "config": d.config,
        "status": d.status,
        "last_sync_at": iso(d.last_sync_at),
        "last_result": d.last_result,
        "created_at": iso(d.created_at),
    }


def _ldap_config(d: DirectoryConnection, secret: str) -> LdapConfig:
    c = d.config
    return LdapConfig(
        name=d.name,
        vendor="ad" if d.kind == "active_directory" else "other",
        connection_url=c["connection_url"],
        bind_dn=c["bind_dn"],
        bind_credential=secret,
        users_dn=c["users_dn"],
        username_attribute=c.get("username_attribute")
        or ("sAMAccountName" if d.kind == "active_directory" else "uid"),
        uuid_attribute="objectGUID" if d.kind == "active_directory" else "entryUUID",
        user_object_classes="person, organizationalPerson, user"
        if d.kind == "active_directory"
        else "inetOrgPerson, organizationalPerson",
        start_tls=c.get("start_tls", False),
    )


@router.get("/directories")
def list_directories(
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_READ)), db: Session = Depends(get_db)
):
    return [
        dir_out(d)
        for d in db.scalars(
            select(DirectoryConnection).where(DirectoryConnection.organisation_id == ctx.org_id)
        )
    ]


@router.post("/directories", status_code=201)
def create_directory(
    body: DirectoryBody,
    ctx: OrgContext = Depends(org_scope(Perm.DIRECTORIES_MANAGE)),
    db: Session = Depends(get_db),
):
    if body.kind in ("active_directory", "ldap"):
        ensure_feature(db, ctx.org_id, "directories")
        if not (body.connection_url and body.bind_dn and body.users_dn):
            raise APIError(422, "ldap_details", "Enter the server address, bind DN and users DN.")
        if not re.match(r"^ldaps?://", body.connection_url):
            raise APIError(422, "ldap_url", "The address must start with ldap:// or ldaps://.")
        if body.connection_url.startswith("ldap://") and not body.start_tls:
            raise APIError(
                422, "insecure_ldap", "Use ldaps:// or turn on StartTLS so passwords are encrypted."
            )
        config = {
            "connection_url": body.connection_url,
            "bind_dn": body.bind_dn,
            "users_dn": body.users_dn,
            "username_attribute": body.username_attribute,
            "start_tls": body.start_tls,
        }
    else:
        ensure_feature(db, ctx.org_id, "sso")
        if not (body.client_id and body.tenant):
            raise APIError(
                422,
                "federation_details",
                "Enter the tenant ID (Entra) or domain (Google Workspace) and the client ID.",
            )
        config = {
            "tenant": body.tenant,
            "client_id": body.client_id,
            "alias": "entra" if body.kind == "entra_id" else "google",
        }
    d = DirectoryConnection(
        organisation_id=ctx.org_id,
        kind=body.kind,
        name=body.name,
        config=config,
        secret_encrypted=encrypt_secret(body.secret),
        created_by=ctx.user.id,
    )
    db.add(d)
    db.flush()
    realm = _realm(ctx)
    engine = get_engine()
    try:
        if d.kind in ("active_directory", "ldap"):
            cfg = _ldap_config(d, body.secret)
            engine.test_ldap(realm, cfg)
            d.engine_ref = engine.create_ldap(realm, cfg)
        else:
            engine.upsert_identity_provider(
                realm,
                ExternalIdP(
                    alias=config["alias"],
                    kind=d.kind,
                    display_name=d.name,
                    client_id=body.client_id,
                    client_secret=body.secret,
                    tenant=body.tenant,
                ),
            )
            d.engine_ref = config["alias"]
            d.config = config | {
                "redirect_uri": f"{engine.issuer(realm)}/broker/{config['alias']}/endpoint"
            }
        d.status = "connected"
        d.last_result = {"ok": True}
    except EngineError as exc:
        d.status = "error"
        d.last_result = {"ok": False, "error": str(exc)[:300]}
    _audit(
        db, ctx, "directory.created", "directory", d.id, kind=d.kind, name=d.name, status=d.status
    )
    db.commit()
    return dir_out(d)


@router.post("/directories/{dir_id}/sync")
def sync_directory(
    dir_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.DIRECTORIES_MANAGE)),
    db: Session = Depends(get_db),
):
    """Import directory users into the sign-in service, then into the identity directory."""
    d = owned(db, DirectoryConnection, dir_id, ctx.org_id, "Directory")
    if d.kind not in ("active_directory", "ldap") or not d.engine_ref:
        raise APIError(
            409, "not_syncable", "Only connected AD/LDAP directories can be synchronised."
        )
    realm = _realm(ctx)
    try:
        result = get_engine().sync_ldap(realm, d.engine_ref)
        imported = _import_engine_users(db, ctx, d)
    except EngineError as exc:
        d.status = "error"
        d.last_result = {"ok": False, "error": str(exc)[:300]}
        db.commit()
        raise APIError(503, "sync_failed", f"Synchronisation failed: {exc}") from exc
    d.status = "connected"
    d.last_sync_at = datetime.now(UTC)
    d.last_result = {"ok": True, **result, "identities_created": imported}
    _audit(db, ctx, "directory.synced", "directory", d.id, **d.last_result)
    db.commit()
    return dir_out(d)


def _import_engine_users(db: Session, ctx: OrgContext, d: DirectoryConnection) -> int:
    engine = get_engine()
    known = set(
        db.scalars(
            select(Identity.engine_user_id).where(
                Identity.organisation_id == ctx.org_id, Identity.engine_user_id.is_not(None)
            )
        )
    )
    created = 0
    first = 0
    while True:
        batch = engine.list_users(ctx.organisation.realm_name, first=first, max_results=200)
        for u in batch:
            if u.id in known or u.federation_link != d.engine_ref or not u.email:
                continue
            if db.scalar(
                select(Identity.id).where(
                    Identity.organisation_id == ctx.org_id, Identity.email.ilike(u.email)
                )
            ):
                continue
            identity, _ = lifecycle.create_identity(
                db,
                ctx.organisation,
                {
                    "email": u.email,
                    "username": u.username,
                    "first_name": u.first_name or "",
                    "last_name": u.last_name or "",
                },
                actor=ctx.user,
                setup="none",
                source="ldap",
            )
            identity.engine_user_id = u.id
            identity.engine_state = "synced"
            created += 1
        if len(batch) < 200:
            return created
        first += 200


@router.delete("/directories/{dir_id}", status_code=204)
def delete_directory(
    dir_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.DIRECTORIES_MANAGE)),
    db: Session = Depends(get_db),
):
    d = owned(db, DirectoryConnection, dir_id, ctx.org_id, "Directory")
    try:
        if d.engine_ref and d.kind in ("active_directory", "ldap"):
            get_engine().delete_ldap(_realm(ctx), d.engine_ref)
        elif d.engine_ref:
            get_engine().delete_identity_provider(_realm(ctx), d.engine_ref)
    except EngineError as exc:
        raise APIError(
            503, "engine_unavailable", f"The sign-in service did not respond: {exc}"
        ) from exc
    _audit(db, ctx, "directory.deleted", "directory", d.id, kind=d.kind, name=d.name)
    db.delete(d)
    db.commit()


# --- Service accounts ----------------------------------------------------------------------------


class ServiceAccountBody(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    description: str | None = Field(default=None, max_length=400)
    owner_identity_id: uuid.UUID
    rotation_days: int = Field(default=90, ge=7, le=730)
    expires_in_days: int | None = Field(default=None, ge=1, le=1825)


def sa_out(db: Session, s: ServiceAccount) -> dict[str, Any]:
    rotated = s.secret_rotated_at or s.created_at
    return {
        "id": str(s.id),
        "name": s.name,
        "description": s.description,
        "client_id": s.client_id,
        "owner": identity_brief(db.get(Identity, s.owner_identity_id))
        if s.owner_identity_id
        else None,
        "status": s.status,
        "rotation_days": s.rotation_days,
        "secret_rotated_at": iso(s.secret_rotated_at),
        "rotation_due": rotated < datetime.now(UTC) - timedelta(days=s.rotation_days),
        "expires_at": iso(s.expires_at),
        "last_used_at": iso(s.last_used_at),
        "created_at": iso(s.created_at),
        "token_endpoint": f"{get_engine().issuer(_org_realm(db, s))}/protocol/openid-connect/token",
    }


def _org_realm(db: Session, s: ServiceAccount) -> str:
    from app.models import Organisation

    org = db.get(Organisation, s.organisation_id)
    return org.realm_name or ""


@router.get("/service-accounts")
def list_service_accounts(
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_READ)), db: Session = Depends(get_db)
):
    return [
        sa_out(db, s)
        for s in db.scalars(
            select(ServiceAccount)
            .where(ServiceAccount.organisation_id == ctx.org_id)
            .order_by(ServiceAccount.name)
        )
    ]


@router.post("/service-accounts", status_code=201)
def create_service_account(
    body: ServiceAccountBody,
    ctx: OrgContext = Depends(org_scope(Perm.SERVICE_ACCOUNTS_MANAGE)),
    db: Session = Depends(get_db),
):
    owner = owned(db, Identity, body.owner_identity_id, ctx.org_id, "Owner")
    if owner.status == "deactivated":
        raise APIError(422, "inactive_owner", "Choose an active owner.")
    client_id = (
        "svc-"
        + re.sub(r"[^a-z0-9-]+", "-", body.name.lower()).strip("-")[:40]
        + "-"
        + secrets.token_hex(3)
    )
    try:
        info = get_engine().create_client(
            _realm(ctx),
            ClientSpec(client_id=client_id, name=body.name, protocol="oidc", service_account=True),
        )
    except EngineError as exc:
        raise APIError(
            503, "engine_unavailable", f"The sign-in service did not respond: {exc}"
        ) from exc
    now = datetime.now(UTC)
    s = ServiceAccount(
        organisation_id=ctx.org_id,
        name=body.name,
        description=body.description,
        client_id=client_id,
        engine_client_id=info.engine_id,
        owner_identity_id=owner.id,
        rotation_days=body.rotation_days,
        secret_rotated_at=now,
        created_by=ctx.user.id,
        expires_at=now + timedelta(days=body.expires_in_days) if body.expires_in_days else None,
    )
    db.add(s)
    db.flush()
    _audit(
        db, ctx, "service_account.created", "service_account", s.id, name=s.name, owner=owner.email
    )
    db.commit()
    return sa_out(db, s) | {"client_secret": info.secret}


@router.post("/service-accounts/{sa_id}/rotate")
def rotate_service_secret(
    sa_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.SERVICE_ACCOUNTS_MANAGE)),
    db: Session = Depends(get_db),
):
    s = owned(db, ServiceAccount, sa_id, ctx.org_id, "Service account")
    try:
        secret = get_engine().rotate_client_secret(_realm(ctx), s.engine_client_id)
    except EngineError as exc:
        raise APIError(
            503, "engine_unavailable", f"The sign-in service did not respond: {exc}"
        ) from exc
    s.secret_rotated_at = datetime.now(UTC)
    _audit(db, ctx, "service_account.rotated", "service_account", s.id, name=s.name)
    db.commit()
    return sa_out(db, s) | {"client_secret": secret}


@router.post("/service-accounts/{sa_id}/disable")
def disable_service_account(
    sa_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.SERVICE_ACCOUNTS_MANAGE)),
    db: Session = Depends(get_db),
):
    s = owned(db, ServiceAccount, sa_id, ctx.org_id, "Service account")
    try:
        get_engine().update_client(
            _realm(ctx),
            s.engine_client_id,
            ClientSpec(
                client_id=s.client_id,
                name=s.name,
                protocol="oidc",
                service_account=True,
                enabled=False,
            ),
        )
    except EngineError as exc:
        raise APIError(
            503, "engine_unavailable", f"The sign-in service did not respond: {exc}"
        ) from exc
    s.status = "disabled"
    _audit(db, ctx, "service_account.disabled", "service_account", s.id, name=s.name)
    db.commit()
    return sa_out(db, s)


class OwnerBody(BaseModel):
    owner_identity_id: uuid.UUID


@router.put("/service-accounts/{sa_id}/owner")
def change_owner(
    sa_id: uuid.UUID,
    body: OwnerBody,
    ctx: OrgContext = Depends(org_scope(Perm.SERVICE_ACCOUNTS_MANAGE)),
    db: Session = Depends(get_db),
):
    s = owned(db, ServiceAccount, sa_id, ctx.org_id, "Service account")
    owner = owned(db, Identity, body.owner_identity_id, ctx.org_id, "Owner")
    s.owner_identity_id = owner.id
    _audit(db, ctx, "service_account.owner_changed", "service_account", s.id, owner=owner.email)
    db.commit()
    return sa_out(db, s)


# --- Enterprise API keys -------------------------------------------------------------------------


def _cidrs(v: list[str]) -> list[str]:
    out = []
    for item in v:
        try:
            out.append(str(ipaddress.ip_network(item.strip(), strict=False)))
        except ValueError as exc:
            raise ValueError(f"'{item}' is not an IP address or CIDR range.") from exc
    return out


class KeyBody(BaseModel):
    name: str = Field(min_length=2, max_length=100)
    scopes: list[str] = Field(min_length=1)
    expires_in_days: int | None = Field(default=365, ge=1, le=730)
    allowed_ips: list[str] = Field(default_factory=list, max_length=50)

    @field_validator("allowed_ips")
    @classmethod
    def _ips(cls, v: list[str]) -> list[str]:
        return _cidrs(v)

    @field_validator("scopes")
    @classmethod
    def _scopes(cls, v: list[str]) -> list[str]:
        bad = [s for s in v if s not in API_SCOPES]
        if bad:
            raise ValueError(f"Unknown scope: {bad[0]}")
        return sorted(set(v))


def key_out(k: ApiKey) -> dict[str, Any]:
    return {
        "id": str(k.id),
        "name": k.name,
        "prefix": k.prefix,
        "scopes": k.scopes,
        "status": k.status,
        "allowed_ips": k.allowed_ips,
        "created_at": iso(k.created_at),
        "last_used_at": iso(k.last_used_at),
        "expires_at": iso(k.expires_at),
        "revoked_at": iso(k.revoked_at),
    }


@router.get("/api-keys")
def list_keys(
    ctx: OrgContext = Depends(org_scope(Perm.API_KEYS_MANAGE)), db: Session = Depends(get_db)
):
    return {
        "scopes": sorted(API_SCOPES),
        "keys": [
            key_out(k)
            for k in db.scalars(
                select(ApiKey)
                .where(ApiKey.organisation_id == ctx.org_id)
                .order_by(ApiKey.created_at.desc())
            )
        ],
    }


@router.post("/api-keys", status_code=201)
def create_key(
    body: KeyBody,
    ctx: OrgContext = Depends(org_scope(Perm.API_KEYS_MANAGE)),
    db: Session = Depends(get_db),
):
    ensure_feature(db, ctx.org_id, "api_access")
    rate_limit(f"apikey-create:{ctx.org_id}", limit=20, window_seconds=3600)
    secret = API_KEY_PREFIX + secrets.token_urlsafe(32)
    k = ApiKey(
        organisation_id=ctx.org_id,
        kind="enterprise",
        name=body.name,
        prefix=secret[:12],
        key_hash=hash_token(secret),
        allowed_ips=body.allowed_ips,
        scopes=body.scopes,
        created_by=ctx.user.id,
        expires_at=datetime.now(UTC) + timedelta(days=body.expires_in_days)
        if body.expires_in_days
        else None,
    )
    db.add(k)
    db.flush()
    _audit(
        db,
        ctx,
        "api_key.created",
        "api_key",
        k.id,
        name=k.name,
        scopes=k.scopes,
        allowed_ips=k.allowed_ips,
    )
    db.commit()
    return key_out(k) | {"secret": secret}


@router.delete("/api-keys/{key_id}")
def revoke_key(
    key_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.API_KEYS_MANAGE)),
    db: Session = Depends(get_db),
):
    k = owned(db, ApiKey, key_id, ctx.org_id, "API key")
    k.status = "revoked"
    k.revoked_at = datetime.now(UTC)
    _audit(db, ctx, "api_key.revoked", "api_key", k.id, name=k.name)
    db.commit()
    return key_out(k)


# --- Webhooks ------------------------------------------------------------------------------------


class WebhookBody(BaseModel):
    url: HttpUrl
    description: str | None = Field(default=None, max_length=200)
    events: list[str] = Field(min_length=1)

    @field_validator("events")
    @classmethod
    def _events(cls, v: list[str]) -> list[str]:
        bad = [e for e in v if e not in webhooks.EVENTS]
        if bad:
            raise ValueError(f"Unknown event: {bad[0]}")
        return v


def hook_out(db: Session, w: WebhookEndpoint) -> dict[str, Any]:
    last = db.scalar(
        select(WebhookDelivery)
        .where(WebhookDelivery.endpoint_id == w.id)
        .order_by(WebhookDelivery.created_at.desc())
        .limit(1)
    )
    return {
        "id": str(w.id),
        "url": w.url,
        "description": w.description,
        "events": w.events,
        "active": w.active,
        "consecutive_failures": w.consecutive_failures,
        "created_at": iso(w.created_at),
        "last_delivery": {
            "event": last.event,
            "status": last.status,
            "response_status": last.response_status,
            "at": iso(last.created_at),
        }
        if last
        else None,
    }


@router.get("/webhooks")
def list_webhooks(
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_READ)), db: Session = Depends(get_db)
):
    return {
        "events": list(webhooks.EVENTS),
        "webhooks": [
            hook_out(db, w)
            for w in db.scalars(
                select(WebhookEndpoint).where(WebhookEndpoint.organisation_id == ctx.org_id)
            )
        ],
    }


@router.post("/webhooks", status_code=201)
def create_webhook(
    body: WebhookBody,
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_MANAGE)),
    db: Session = Depends(get_db),
):
    ensure_feature(db, ctx.org_id, "webhooks")
    url = str(body.url)
    try:
        webhooks.check_target(url)
    except (UnsafeTarget, LookupError) as exc:
        raise APIError(422, "invalid_webhook_url", str(exc)) from exc
    secret = "whsec_" + secrets.token_urlsafe(32)
    w = WebhookEndpoint(
        organisation_id=ctx.org_id,
        url=url,
        description=body.description,
        events=sorted(set(body.events)),
        secret_encrypted=encrypt_secret(secret),
        created_by=ctx.user.id,
    )
    db.add(w)
    db.flush()
    _audit(db, ctx, "webhook.created", "webhook", w.id, url=url, events=w.events)
    db.commit()
    return hook_out(db, w) | {"secret": secret}


@router.post("/webhooks/{hook_id}/test")
def test_webhook(
    hook_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_MANAGE)),
    db: Session = Depends(get_db),
):
    w = owned(db, WebhookEndpoint, hook_id, ctx.org_id, "Webhook")
    rate_limit(f"webhook-test:{w.id}", limit=10, window_seconds=600)
    d = WebhookDelivery(
        endpoint_id=w.id,
        organisation_id=ctx.org_id,
        event="ping",
        payload={
            "id": uuid.uuid4().hex,
            "event": "ping",
            "created_at": datetime.now(UTC).isoformat(),
            "data": {"message": "Test delivery"},
        },
    )
    db.add(d)
    db.flush()
    ok = webhooks.deliver(db, d)
    db.commit()
    return {"delivered": ok, "response_status": d.response_status, "error": d.last_error}


@router.delete("/webhooks/{hook_id}", status_code=204)
def delete_webhook(
    hook_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_MANAGE)),
    db: Session = Depends(get_db),
):
    w = owned(db, WebhookEndpoint, hook_id, ctx.org_id, "Webhook")
    _audit(db, ctx, "webhook.deleted", "webhook", w.id, url=w.url)
    db.delete(w)
    db.commit()
