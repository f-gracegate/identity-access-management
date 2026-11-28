"""Applications: SSO registration (OIDC / SAML), entitlements and SCIM provisioning."""

import re
import uuid
from datetime import UTC, datetime
from typing import Any, Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import OrgContext, org_scope
from app.api.v1.common import Paging, identity_brief, identity_out, iso, owned, user_brief
from app.billing.service import ensure_feature
from app.core.config import settings
from app.core.db import get_db
from app.core.errors import APIError
from app.engine import EngineError, get_engine
from app.engine.base import ClientSpec
from app.iam import access, provisioning, realms
from app.iam.scim_client import ScimClient, ScimError
from app.models import (
    AccessGrant,
    Application,
    ApplicationAccount,
    Entitlement,
    Identity,
    ProvisioningJob,
)
from app.security.rbac import Perm
from app.security.tokens import decrypt_secret, encrypt_secret
from app.services import audit

router = APIRouter(prefix="/applications", tags=["Applications"])


def _check_uri(uri: str, *, allow_custom_scheme: bool = True) -> str:
    uri = uri.strip()
    if "*" in uri:
        raise ValueError("Wildcards are not allowed: register each exact redirect address.")
    parts = urlsplit(uri)
    if parts.fragment:
        raise ValueError("Redirect addresses can't contain a fragment (#).")
    if parts.scheme == "https":
        return uri
    if parts.scheme == "http" and parts.hostname in ("localhost", "127.0.0.1"):
        return uri
    if (
        allow_custom_scheme
        and re.fullmatch(r"[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+", parts.scheme or "")
        and parts.path
    ):
        return uri  # mobile app (reverse-DNS scheme), e.g. com.example.app:/callback
    raise ValueError(f"Use https (or http://localhost for development): {uri}")


class AppBody(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    description: str | None = Field(default=None, max_length=400)
    protocol: Literal["oidc", "saml", "bookmark"]
    client_id: str | None = Field(default=None, max_length=200)
    public_client: bool = False
    redirect_uris: list[str] = Field(default_factory=list, max_length=20)
    post_logout_redirect_uris: list[str] = Field(default_factory=list, max_length=20)
    web_origins: list[str] = Field(default_factory=list, max_length=20)
    saml_entity_id: str | None = Field(default=None, max_length=200)
    saml_acs_url: str | None = Field(default=None, max_length=500)
    saml_name_id_format: Literal["email", "username", "persistent"] = "email"
    launch_url: str | None = Field(default=None, max_length=500)
    risk_level: Literal["low", "standard", "high", "critical"] = "standard"
    assignment: Literal["assigned", "open"] = "assigned"
    owner_identity_id: uuid.UUID | None = None

    @field_validator("redirect_uris", "post_logout_redirect_uris")
    @classmethod
    def _uris(cls, v: list[str]) -> list[str]:
        return [_check_uri(u) for u in v]

    @field_validator("saml_acs_url", "launch_url")
    @classmethod
    def _https(cls, v: str | None) -> str | None:
        return _check_uri(v, allow_custom_scheme=False) if v else v


class AppUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=120)
    description: str | None = Field(default=None, max_length=400)
    redirect_uris: list[str] | None = None
    post_logout_redirect_uris: list[str] | None = None
    web_origins: list[str] | None = None
    saml_acs_url: str | None = None
    launch_url: str | None = None
    risk_level: Literal["low", "standard", "high", "critical"] | None = None
    assignment: Literal["assigned", "open"] | None = None
    owner_identity_id: uuid.UUID | None = None
    status: Literal["active", "disabled"] | None = None

    @field_validator("redirect_uris", "post_logout_redirect_uris")
    @classmethod
    def _uris(cls, v: list[str] | None) -> list[str] | None:
        return [_check_uri(u) for u in v] if v is not None else v

    @field_validator("saml_acs_url", "launch_url")
    @classmethod
    def _https(cls, v: str | None) -> str | None:
        return _check_uri(v, allow_custom_scheme=False) if v else v


class EntitlementBody(BaseModel):
    key: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_.:-]+$")
    name: str = Field(min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=300)
    privileged: bool = False


class ProvisioningBody(BaseModel):
    mode: Literal["none", "scim", "manual"]
    scim_base_url: str | None = Field(default=None, max_length=500)
    scim_token: str | None = Field(default=None, max_length=2000)


class ConfirmBody(BaseModel):
    done: bool = True
    note: str | None = Field(default=None, max_length=500)


def _spec(app: Application) -> ClientSpec:
    return ClientSpec(
        client_id=app.client_id,
        name=app.name,
        protocol=app.protocol,
        redirect_uris=app.redirect_uris,
        post_logout_redirect_uris=app.post_logout_redirect_uris,
        web_origins=app.web_origins,
        public_client=app.public_client,
        saml_acs_url=app.saml_acs_url,
        saml_name_id_format=app.saml_name_id_format,
        enabled=app.status == "active",
        base_url=app.launch_url,
    )


def app_out(
    db: Session, ctx: OrgContext, app: Application, *, detail: bool = False
) -> dict[str, Any]:
    org = ctx.organisation
    engine = get_engine()
    out: dict[str, Any] = {
        "id": str(app.id),
        "name": app.name,
        "description": app.description,
        "protocol": app.protocol,
        "client_id": app.client_id,
        "status": app.status,
        "engine_state": app.engine_state,
        "risk_level": app.risk_level,
        "assignment": app.assignment,
        "launch_url": app.launch_url,
        "provisioning": app.provisioning,
        "health": app.health,
        "owner": identity_brief(db.get(Identity, app.owner_identity_id))
        if app.owner_identity_id
        else None,
        "users": db.scalar(
            select(func.count(func.distinct(AccessGrant.identity_id))).where(
                AccessGrant.application_id == app.id, AccessGrant.status == "active"
            )
        )
        or 0,
        "last_tested_at": iso(app.last_tested_at),
        "last_sync_at": iso(app.last_sync_at),
        "created_at": iso(app.created_at),
        "system": app.protocol == "system",
    }
    if detail:
        issuer = engine.issuer(org.realm_name) if org.realm_name else None
        out |= {
            "public_client": app.public_client,
            "redirect_uris": app.redirect_uris,
            "post_logout_redirect_uris": app.post_logout_redirect_uris,
            "web_origins": app.web_origins,
            "saml_acs_url": app.saml_acs_url,
            "saml_name_id_format": app.saml_name_id_format,
            "has_client_secret": bool(app.client_secret_encrypted),
            "secret_rotated_at": iso(app.secret_rotated_at),
            "scim_base_url": app.scim_base_url,
            "has_scim_token": bool(app.scim_token_encrypted),
            "last_test_result": app.last_test_result,
            "entitlements": [
                ent_out(db, e)
                for e in db.scalars(
                    select(Entitlement)
                    .where(Entitlement.application_id == app.id)
                    .order_by(Entitlement.name)
                )
            ],
            "connection": {
                "issuer": issuer,
                "discovery_url": f"{issuer}/.well-known/openid-configuration" if issuer else None,
                "authorization_endpoint": f"{issuer}/protocol/openid-connect/auth"
                if issuer
                else None,
                "token_endpoint": f"{issuer}/protocol/openid-connect/token" if issuer else None,
                "jwks_uri": f"{issuer}/protocol/openid-connect/certs" if issuer else None,
                "end_session_endpoint": f"{issuer}/protocol/openid-connect/logout"
                if issuer
                else None,
                "saml_metadata_url": engine.saml_metadata_url(org.realm_name)
                if org.realm_name
                else None,
                "saml_sso_url": f"{issuer}/protocol/saml" if issuer else None,
                "roles_claim": f"resource_access.{app.client_id}.roles",
                "pkce": "S256 required" if app.public_client else "S256 supported",
            },
        }
    return out


def ent_out(db: Session, e: Entitlement) -> dict[str, Any]:
    return {
        "id": str(e.id),
        "key": e.key,
        "name": e.name,
        "description": e.description,
        "privileged": e.privileged,
        "application_id": str(e.application_id),
        "holders": db.scalar(
            select(func.count())
            .select_from(AccessGrant)
            .where(AccessGrant.entitlement_id == e.id, AccessGrant.status == "active")
        )
        or 0,
    }


def _audit(db, ctx: OrgContext, action: str, app: Application, **details) -> None:
    audit.record(
        db,
        action,
        actor=ctx.user,
        organisation_id=ctx.org_id,
        resource_type="application",
        resource_id=app.id,
        details={"name": app.name, **details},
        request=ctx.request,
    )


def _realm(ctx: OrgContext) -> str:
    if ctx.organisation.engine_state != "ready":
        raise APIError(
            409,
            "engine_not_ready",
            "The sign-in service for this organisation is still being set up.",
        )
    return ctx.organisation.realm_name


@router.get("")
def list_applications(
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_READ)), db: Session = Depends(get_db)
):
    return [
        app_out(db, ctx, a)
        for a in db.scalars(
            select(Application)
            .where(Application.organisation_id == ctx.org_id)
            .order_by(Application.name)
        )
    ]


@router.post("", status_code=201)
def create_application(
    body: AppBody,
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_MANAGE)),
    db: Session = Depends(get_db),
):
    if body.protocol in ("oidc", "saml"):
        ensure_feature(db, ctx.org_id, "sso")
    if body.protocol == "saml":
        if not body.saml_entity_id or not body.saml_acs_url:
            raise APIError(422, "saml_details", "Enter the application's entity ID and ACS URL.")
        client_id = body.saml_entity_id.strip()
    elif body.protocol == "oidc":
        if not body.redirect_uris:
            raise APIError(422, "redirect_required", "Add at least one exact redirect address.")
        client_id = (body.client_id or re.sub(r"[^a-z0-9-]+", "-", body.name.lower()).strip("-"))[
            :200
        ]
    else:
        if not body.launch_url:
            raise APIError(422, "launch_url_required", "Enter the address people open.")
        client_id = f"bookmark-{uuid.uuid4().hex[:8]}"
    if client_id == realms.PORTAL_CLIENT_ID or db.scalar(
        select(Application.id).where(
            Application.organisation_id == ctx.org_id, Application.client_id == client_id
        )
    ):
        raise APIError(409, "client_id_taken", "An application with that client ID exists.")
    if body.owner_identity_id:
        owned(db, Identity, body.owner_identity_id, ctx.org_id, "Owner")
    app = Application(
        organisation_id=ctx.org_id,
        name=body.name.strip(),
        description=body.description,
        protocol=body.protocol,
        client_id=client_id,
        public_client=body.public_client if body.protocol == "oidc" else False,
        redirect_uris=body.redirect_uris,
        post_logout_redirect_uris=body.post_logout_redirect_uris,
        web_origins=[o.rstrip("/") for o in body.web_origins],
        saml_acs_url=body.saml_acs_url,
        saml_name_id_format=body.saml_name_id_format,
        launch_url=body.launch_url,
        risk_level=body.risk_level,
        assignment=body.assignment,
        owner_identity_id=body.owner_identity_id,
        created_by=ctx.user.id,
        engine_state="synced" if body.protocol == "bookmark" else "pending",
    )
    db.add(app)
    db.flush()
    access.ensure_default_entitlement(db, app)
    secret = None
    if body.protocol in ("oidc", "saml"):
        try:
            info = get_engine().create_client(_realm(ctx), _spec(app))
            app.engine_client_id = info.engine_id
            app.engine_state = "synced"
            if info.secret:
                app.client_secret_encrypted = encrypt_secret(info.secret)
                app.secret_rotated_at = datetime.now(UTC)
                secret = info.secret
            get_engine().ensure_client_role(
                ctx.organisation.realm_name,
                info.engine_id,
                access.DEFAULT_ENTITLEMENT,
                "Can sign in",
            )
        except EngineError as exc:
            app.engine_state = "error"
            app.last_test_result = {"ok": False, "error": str(exc)[:300]}
    if app.assignment == "open":
        access.reconcile_many(
            db,
            list(
                db.scalars(
                    select(Identity).where(
                        Identity.organisation_id == ctx.org_id, Identity.status != "deactivated"
                    )
                )
            ),
            actor_id=ctx.user.id,
            reason=f"{app.name} opened to everyone",
        )
    _audit(db, ctx, "application.created", app, protocol=app.protocol, risk_level=app.risk_level)
    db.commit()
    out = app_out(db, ctx, app, detail=True)
    if secret:
        out["client_secret"] = secret
    return out


@router.get("/{app_id}")
def get_application(
    app_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_READ)),
    db: Session = Depends(get_db),
):
    return app_out(db, ctx, owned(db, Application, app_id, ctx.org_id, "Application"), detail=True)


@router.patch("/{app_id}")
def update_application(
    app_id: uuid.UUID,
    body: AppUpdate,
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_MANAGE)),
    db: Session = Depends(get_db),
):
    app = owned(db, Application, app_id, ctx.org_id, "Application")
    if app.protocol == "system":
        raise APIError(409, "system_application", "The employee portal is managed for you.")
    data = body.model_dump(exclude_unset=True)
    if "owner_identity_id" in data and data["owner_identity_id"]:
        owned(db, Identity, data["owner_identity_id"], ctx.org_id, "Owner")
    trust_change = any(
        k in data and data[k] != getattr(app, k)
        for k in ("redirect_uris", "saml_acs_url", "web_origins")
    )
    was_open = app.assignment == "open"
    for k, v in data.items():
        setattr(app, k, v)
    if app.engine_client_id:
        try:
            get_engine().update_client(_realm(ctx), app.engine_client_id, _spec(app))
            app.engine_state = "synced"
        except EngineError as exc:
            app.engine_state = "error"
            raise APIError(
                503, "engine_unavailable", f"Saved, but the sign-in service was not updated: {exc}"
            ) from exc
    if (app.assignment == "open") != was_open or "status" in data:
        access.reconcile_many(
            db,
            list(
                db.scalars(
                    select(Identity).where(
                        Identity.organisation_id == ctx.org_id, Identity.status != "deactivated"
                    )
                )
            ),
            actor_id=ctx.user.id,
            reason=f"{app.name} assignment changed",
        )
    _audit(
        db,
        ctx,
        "application.trust_changed" if trust_change else "application.updated",
        app,
        fields=sorted(data),
    )
    db.commit()
    return app_out(db, ctx, app, detail=True)


@router.delete("/{app_id}", status_code=204)
def delete_application(
    app_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_MANAGE)),
    db: Session = Depends(get_db),
):
    app = owned(db, Application, app_id, ctx.org_id, "Application")
    if app.protocol == "system":
        raise APIError(409, "system_application", "The employee portal can't be deleted.")
    holders = list(
        db.scalars(
            select(Identity)
            .join(AccessGrant, AccessGrant.identity_id == Identity.id)
            .where(AccessGrant.application_id == app.id, AccessGrant.status == "active")
            .distinct()
        )
    )
    if app.engine_client_id:
        try:
            get_engine().delete_client(_realm(ctx), app.engine_client_id)
        except EngineError as exc:
            raise APIError(
                503, "engine_unavailable", f"The sign-in service did not respond: {exc}"
            ) from exc
    _audit(db, ctx, "application.deleted", app, users=len(holders))
    db.delete(app)
    db.flush()
    for i in holders:
        access.reconcile(db, i, actor_id=ctx.user.id, reason="Application deleted", provision=False)
    db.commit()


@router.post("/{app_id}/rotate-secret")
def rotate_secret(
    app_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_MANAGE)),
    db: Session = Depends(get_db),
):
    app = owned(db, Application, app_id, ctx.org_id, "Application")
    if app.protocol != "oidc" or app.public_client or not app.engine_client_id:
        raise APIError(
            409, "no_secret", "Only confidential OIDC applications have a client secret."
        )
    try:
        secret = get_engine().rotate_client_secret(_realm(ctx), app.engine_client_id)
    except EngineError as exc:
        raise APIError(
            503, "engine_unavailable", f"The sign-in service did not respond: {exc}"
        ) from exc
    app.client_secret_encrypted = encrypt_secret(secret)
    app.secret_rotated_at = datetime.now(UTC)
    _audit(db, ctx, "application.secret_rotated", app)
    db.commit()
    return {"client_secret": secret, "rotated_at": iso(app.secret_rotated_at)}


@router.post("/{app_id}/test-connection")
def test_connection(
    app_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_MANAGE)),
    db: Session = Depends(get_db),
):
    app = owned(db, Application, app_id, ctx.org_id, "Application")
    checks = []
    if app.protocol in ("oidc", "saml", "system"):
        try:
            ok = bool(app.engine_client_id) and get_engine().client_exists(
                _realm(ctx), app.engine_client_id
            )
            checks.append(
                {
                    "check": "Registered with the sign-in service",
                    "ok": ok,
                    "detail": None
                    if ok
                    else "The SSO client is missing; save the application again.",
                }
            )
        except EngineError as exc:
            checks.append(
                {
                    "check": "Registered with the sign-in service",
                    "ok": False,
                    "detail": str(exc)[:200],
                }
            )
        if app.protocol == "oidc":
            checks.append(
                {
                    "check": "Exact redirect addresses",
                    "ok": bool(app.redirect_uris) and all("*" not in u for u in app.redirect_uris),
                    "detail": None,
                }
            )
            checks.append(
                {"check": "Uses PKCE (S256)", "ok": True, "detail": "Required for public clients"}
            )
    if app.provisioning == "scim":
        try:
            ScimClient(
                app.scim_base_url or "", decrypt_secret(app.scim_token_encrypted or "") or ""
            ).service_provider_config()
            checks.append(
                {"check": "SCIM endpoint reachable and authorised", "ok": True, "detail": None}
            )
        except ScimError as exc:
            checks.append(
                {
                    "check": "SCIM endpoint reachable and authorised",
                    "ok": False,
                    "detail": str(exc)[:200],
                }
            )
    ok = all(c["ok"] for c in checks) if checks else True
    app.last_tested_at = datetime.now(UTC)
    app.last_test_result = {"ok": ok, "checks": checks}
    app.health = "healthy" if ok else "failing"
    _audit(db, ctx, "application.tested", app, ok=ok)
    db.commit()
    return app.last_test_result


@router.put("/{app_id}/provisioning")
def configure_provisioning(
    app_id: uuid.UUID,
    body: ProvisioningBody,
    ctx: OrgContext = Depends(org_scope(Perm.PROVISIONING_MANAGE)),
    db: Session = Depends(get_db),
):
    app = owned(db, Application, app_id, ctx.org_id, "Application")
    if app.protocol == "system":
        raise APIError(409, "system_application", "The employee portal has no provisioning.")
    if body.mode == "scim":
        ensure_feature(db, ctx.org_id, "provisioning")
        if not body.scim_base_url:
            raise APIError(422, "scim_url_required", "Enter the application's SCIM base URL.")
        if not settings.is_development:
            _check_uri(body.scim_base_url, allow_custom_scheme=False)
        app.scim_base_url = body.scim_base_url.rstrip("/")
        if body.scim_token:
            app.scim_token_encrypted = encrypt_secret(body.scim_token)
        if not app.scim_token_encrypted:
            raise APIError(
                422, "scim_token_required", "Enter the bearer token the application issued."
            )
    app.provisioning = body.mode
    if body.mode == "none":
        app.health = "unknown"
    _audit(db, ctx, "application.provisioning_configured", app, mode=body.mode)
    db.commit()
    return app_out(db, ctx, app, detail=True)


@router.post("/{app_id}/provisioning/sync")
def sync_provisioning(
    app_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.PROVISIONING_MANAGE)),
    db: Session = Depends(get_db),
):
    """Push every current holder's account to the application (and disable the rest)."""
    app = owned(db, Application, app_id, ctx.org_id, "Application")
    if app.provisioning == "none":
        raise APIError(409, "provisioning_off", "Turn on provisioning for this application first.")
    ids = set(
        db.scalars(select(AccessGrant.identity_id).where(AccessGrant.application_id == app.id))
    )
    ids |= {
        a.identity_id
        for a in db.scalars(
            select(ApplicationAccount).where(ApplicationAccount.application_id == app.id)
        )
        if a.identity_id
    }
    for identity in db.scalars(select(Identity).where(Identity.id.in_(ids))):
        access.sync_application_account(db, identity, app)
    app.last_sync_at = datetime.now(UTC)
    _audit(db, ctx, "application.provisioning_synced", app, identities=len(ids))
    db.commit()
    return {"queued": len(ids)}


@router.get("/{app_id}/users")
def app_users(
    app_id: uuid.UUID,
    paging: Paging = Depends(),
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_READ)),
    db: Session = Depends(get_db),
):
    app = owned(db, Application, app_id, ctx.org_id, "Application")
    stmt = (
        select(Identity)
        .join(AccessGrant, AccessGrant.identity_id == Identity.id)
        .where(AccessGrant.application_id == app.id, AccessGrant.status == "active")
        .distinct()
        .order_by(Identity.last_name, Identity.first_name, Identity.id)
    )
    rows, total = paging.apply(db, stmt)
    items = []
    for (i,) in rows:
        ents = db.scalars(
            select(Entitlement.name)
            .join(AccessGrant, AccessGrant.entitlement_id == Entitlement.id)
            .where(
                AccessGrant.identity_id == i.id,
                AccessGrant.application_id == app.id,
                AccessGrant.status == "active",
            )
        ).all()
        acct = db.scalar(
            select(ApplicationAccount).where(
                ApplicationAccount.application_id == app.id, ApplicationAccount.identity_id == i.id
            )
        )
        items.append(
            identity_out(db, i)
            | {"entitlements": list(ents), "account_status": acct.status if acct else None}
        )
    return paging.out(items, total)


@router.get("/{app_id}/accounts")
def app_accounts(
    app_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_READ)),
    db: Session = Depends(get_db),
):
    app = owned(db, Application, app_id, ctx.org_id, "Application")
    return [
        {
            "id": str(a.id),
            "username": a.username,
            "external_id": a.external_id,
            "status": a.status,
            "identity": identity_brief(db.get(Identity, a.identity_id)) if a.identity_id else None,
            "entitlements": a.entitlements,
            "last_synced_at": iso(a.last_synced_at),
        }
        for a in db.scalars(
            select(ApplicationAccount)
            .where(ApplicationAccount.application_id == app.id)
            .order_by(ApplicationAccount.username)
        )
    ]


# --- Entitlements --------------------------------------------------------------------------------


@router.post("/{app_id}/entitlements", status_code=201)
def create_entitlement(
    app_id: uuid.UUID,
    body: EntitlementBody,
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_MANAGE)),
    db: Session = Depends(get_db),
):
    app = owned(db, Application, app_id, ctx.org_id, "Application")
    if db.scalar(
        select(Entitlement.id).where(
            Entitlement.application_id == app.id, Entitlement.key == body.key
        )
    ):
        raise APIError(409, "key_taken", "That entitlement key exists in this application.")
    ent = Entitlement(organisation_id=ctx.org_id, application_id=app.id, **body.model_dump())
    db.add(ent)
    db.flush()
    if app.engine_client_id:
        try:
            get_engine().ensure_client_role(_realm(ctx), app.engine_client_id, ent.key, ent.name)
        except EngineError:
            pass  # created on first grant
    _audit(db, ctx, "entitlement.created", app, entitlement=ent.key, privileged=ent.privileged)
    db.commit()
    return ent_out(db, ent)


@router.patch("/{app_id}/entitlements/{ent_id}")
def update_entitlement(
    app_id: uuid.UUID,
    ent_id: uuid.UUID,
    body: EntitlementBody,
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_MANAGE)),
    db: Session = Depends(get_db),
):
    app = owned(db, Application, app_id, ctx.org_id, "Application")
    ent = owned(db, Entitlement, ent_id, ctx.org_id, "Entitlement")
    if ent.application_id != app.id:
        raise APIError(404, "not_found", "Entitlement not found.")
    if body.key != ent.key:
        raise APIError(
            422, "key_immutable", "The key can't change; create a new entitlement instead."
        )
    ent.name, ent.description, ent.privileged = body.name, body.description, body.privileged
    _audit(db, ctx, "entitlement.updated", app, entitlement=ent.key, privileged=ent.privileged)
    db.commit()
    return ent_out(db, ent)


@router.delete("/{app_id}/entitlements/{ent_id}", status_code=204)
def delete_entitlement(
    app_id: uuid.UUID,
    ent_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_MANAGE)),
    db: Session = Depends(get_db),
):
    app = owned(db, Application, app_id, ctx.org_id, "Application")
    ent = owned(db, Entitlement, ent_id, ctx.org_id, "Entitlement")
    if ent.application_id != app.id or ent.key == access.DEFAULT_ENTITLEMENT:
        raise APIError(409, "cannot_delete", "The default sign-in entitlement can't be deleted.")
    holders = list(
        db.scalars(
            select(Identity)
            .join(AccessGrant, AccessGrant.identity_id == Identity.id)
            .where(AccessGrant.entitlement_id == ent.id, AccessGrant.status == "active")
        )
    )
    for i in holders:
        provisioning.enqueue(
            db,
            ctx.org_id,
            "engine",
            "revoke",
            identity=i,
            application=app,
            payload={"entitlement": ent.key},
        )
    _audit(db, ctx, "entitlement.deleted", app, entitlement=ent.key, holders=len(holders))
    db.delete(ent)
    db.commit()


# --- Provisioning jobs ---------------------------------------------------------------------------


def job_out(db: Session, j: ProvisioningJob) -> dict[str, Any]:
    return {
        "id": str(j.id),
        "target": j.target,
        "operation": j.operation,
        "status": j.status,
        "attempts": j.attempts,
        "last_error": j.last_error,
        "result": j.result,
        "instruction": j.payload.get("instruction"),
        "verification": j.verification,
        "identity": identity_brief(db.get(Identity, j.identity_id)) if j.identity_id else None,
        "application": {"id": str(j.application_id), "name": a.name}
        if j.application_id and (a := db.get(Application, j.application_id))
        else None,
        "created_at": iso(j.created_at),
        "completed_at": iso(j.completed_at),
        "next_attempt_at": iso(j.next_attempt_at),
        "confirmed_by": user_brief(db, j.confirmed_by),
    }


jobs_router = APIRouter(prefix="/provisioning", tags=["Provisioning"])


@jobs_router.get("/jobs")
def list_jobs(
    status: str | None = None,
    target: str | None = None,
    application_id: uuid.UUID | None = None,
    identity_id: uuid.UUID | None = None,
    paging: Paging = Depends(),
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_READ)),
    db: Session = Depends(get_db),
):
    stmt = select(ProvisioningJob).where(ProvisioningJob.organisation_id == ctx.org_id)
    if status:
        stmt = stmt.where(ProvisioningJob.status.in_(status.split(",")))
    if target:
        stmt = stmt.where(ProvisioningJob.target == target)
    if application_id:
        stmt = stmt.where(ProvisioningJob.application_id == application_id)
    if identity_id:
        stmt = stmt.where(ProvisioningJob.identity_id == identity_id)
    rows, total = paging.apply(db, stmt.order_by(ProvisioningJob.created_at.desc()))
    return paging.out([job_out(db, r[0]) for r in rows], total)


@jobs_router.post("/jobs/{job_id}/retry")
def retry_job(
    job_id: uuid.UUID,
    ctx: OrgContext = Depends(org_scope(Perm.PROVISIONING_MANAGE)),
    db: Session = Depends(get_db),
):
    job = owned(db, ProvisioningJob, job_id, ctx.org_id, "Job")
    if job.status not in ("failed", "dead", "pending"):
        raise APIError(409, "not_retryable", "Only failed or waiting jobs can be retried.")
    job.status = "pending"
    job.attempts = 0
    job.next_attempt_at = datetime.now(UTC)
    provisioning.execute(db, job)
    audit.record(
        db,
        "provisioning.retried",
        actor=ctx.user,
        organisation_id=ctx.org_id,
        resource_type="job",
        resource_id=job.id,
        details={"operation": job.operation, "status": job.status},
        request=ctx.request,
    )
    db.commit()
    return job_out(db, job)


@jobs_router.post("/jobs/{job_id}/confirm")
def confirm_job(
    job_id: uuid.UUID,
    body: ConfirmBody,
    ctx: OrgContext = Depends(org_scope(Perm.APPLICATIONS_READ)),
    db: Session = Depends(get_db),
):
    """The application owner (or a provisioning admin) confirms a manual change was made."""
    job = owned(db, ProvisioningJob, job_id, ctx.org_id, "Job")
    if job.status != "awaiting_confirmation":
        raise APIError(409, "not_manual", "This job is not waiting for confirmation.")
    app = db.get(Application, job.application_id) if job.application_id else None
    owner = db.get(Identity, app.owner_identity_id) if app and app.owner_identity_id else None
    if not ctx.has(Perm.PROVISIONING_MANAGE) and not (owner and owner.user_id == ctx.user.id):
        raise APIError(
            403,
            "forbidden",
            "Only the application owner or a provisioning administrator can confirm.",
        )
    provisioning.confirm_manual(db, job, ctx.user.id, body.done, body.note)
    audit.record(
        db,
        "provisioning.confirmed",
        actor=ctx.user,
        organisation_id=ctx.org_id,
        resource_type="job",
        resource_id=job.id,
        details={"done": body.done, "note": body.note},
        request=ctx.request,
    )
    db.commit()
    return job_out(db, job)
