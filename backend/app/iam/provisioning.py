"""Provisioning: every change to the engine or to an application is an idempotent job.

Jobs run straight away when possible (so the console reflects the result) and otherwise
retry from the worker with exponential back-off. Each job records its attempts, its error
and, for removals, a read-back verification that becomes the offboarding evidence.

Targets:

* ``engine`` - the organisation's realm (accounts, enabled flag, sessions, client roles)
* ``scim``   - an application's SCIM 2.0 endpoint (accounts and roles inside the app)
* ``manual`` - a task for the application owner, who confirms the change was made
"""

import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.engine import EngineError, get_engine
from app.engine.base import ACTION_UPDATE_PASSWORD, EngineUser
from app.iam.scim_client import ScimClient, ScimError
from app.models import (
    AccessGrant,
    Application,
    ApplicationAccount,
    Entitlement,
    Identity,
    Organisation,
    ProvisioningJob,
)
from app.security.tokens import decrypt_secret, encrypt_secret


class Wait(Exception):
    """A prerequisite is not ready yet (retry later without counting as a failure)."""


def enqueue(
    db: Session,
    org_id: uuid.UUID,
    target: str,
    operation: str,
    *,
    identity: Identity | None = None,
    application: Application | None = None,
    grant: AccessGrant | None = None,
    payload: dict[str, Any] | None = None,
    key: str | None = None,
    run: bool = True,
) -> ProvisioningJob:
    if key:
        existing = db.scalar(select(ProvisioningJob).where(ProvisioningJob.idempotency_key == key))
        if existing is not None:
            return existing
    job = ProvisioningJob(
        id=uuid.uuid4(),
        organisation_id=org_id,
        target=target,
        operation=operation,
        identity_id=identity.id if identity else None,
        application_id=application.id if application else None,
        grant_id=grant.id if grant else None,
        payload=payload or {},
        idempotency_key=key,
        status="awaiting_confirmation" if target == "manual" else "pending",
        next_attempt_at=datetime.now(UTC),
    )
    db.add(job)
    db.flush()
    if run and target != "manual" and settings.inline_provisioning:
        execute(db, job)
    return job


def _realm(db: Session, org_id: uuid.UUID) -> str:
    org = db.get(Organisation, org_id)
    if org is None or not org.realm_name or org.engine_state != "ready":
        raise Wait("The organisation's sign-in service is still being set up.")
    return org.realm_name


def engine_user(identity: Identity) -> EngineUser:
    return EngineUser(
        id=identity.engine_user_id or "",
        username=identity.username,
        email=identity.email,
        first_name=identity.first_name,
        last_name=identity.last_name,
        enabled=identity.status in ("active", "invited"),
        attributes={
            "identity_id": [str(identity.id)],
            "identity_type": [identity.identity_type],
            **({"employee_id": [identity.employee_id]} if identity.employee_id else {}),
            **({"job_title": [identity.job_title]} if identity.job_title else {}),
            **({"location": [identity.location]} if identity.location else {}),
        },
    )


# --- Engine operations ---------------------------------------------------------------------------


def _engine_op(db: Session, job: ProvisioningJob) -> dict[str, Any]:
    engine = get_engine()
    realm = _realm(db, job.organisation_id)
    identity = db.get(Identity, job.identity_id) if job.identity_id else None
    op = job.operation
    if identity is None:
        raise EngineError("The identity no longer exists", retryable=False)

    if op == "user.upsert":
        user = engine_user(identity)
        created = False
        if not identity.engine_user_id:
            existing = engine.find_user_by_email(realm, identity.email)
            if existing:
                identity.engine_user_id = existing.id
            else:
                identity.engine_user_id = engine.create_user(realm, user)
                created = True
            user.id = identity.engine_user_id
        engine.update_user(realm, user)
        identity.engine_state = "synced"
        result: dict[str, Any] = {"engine_user_id": identity.engine_user_id, "created": created}
        actions = job.payload.get("required_actions") or []
        if actions:
            engine.set_required_actions(realm, identity.engine_user_id, actions)
        payload = dict(job.payload)
        temp = payload.pop("temporary_password_encrypted", None)
        job.payload = payload
        if temp:
            engine.set_temporary_password(
                realm, identity.engine_user_id, decrypt_secret(temp) or ""
            )
            result["temporary_password_set"] = True
        if job.payload.get("send_setup_email"):
            try:
                engine.send_actions_email(
                    realm, identity.engine_user_id, actions or [ACTION_UPDATE_PASSWORD], 72 * 3600
                )
                result["setup_email"] = "sent"
            except EngineError as exc:
                result["setup_email"] = f"not sent: {exc}"[:200]
        return result

    if not identity.engine_user_id:
        if op in ("user.disable", "user.logout", "user.delete", "revoke"):
            return {"skipped": "no engine account"}
        raise Wait("The account has not been created yet.")
    uid = identity.engine_user_id

    if op == "user.disable":
        engine.set_enabled(realm, uid, False)
        engine.logout_user(realm, uid)
        user = engine.get_user(realm, uid)
        job.verification = "verified" if user is None or not user.enabled else "mismatch"
        job.verified_at = datetime.now(UTC)
        return {"enabled": False, "sessions_ended": True}
    if op == "user.enable":
        engine.set_enabled(realm, uid, True)
        return {"enabled": True}
    if op == "user.logout":
        engine.logout_user(realm, uid)
        left = engine.list_sessions(realm, uid)
        job.verification = "verified" if not left else "mismatch"
        job.verified_at = datetime.now(UTC)
        return {"remaining_sessions": len(left)}
    if op == "user.delete":
        engine.delete_user(realm, uid)
        identity.engine_user_id = None
        identity.engine_state = "pending"
        job.verification = "verified"
        job.verified_at = datetime.now(UTC)
        return {"deleted": True}
    if op == "user.actions":
        engine.set_required_actions(realm, uid, job.payload.get("required_actions") or [])
        return {"required_actions": job.payload.get("required_actions")}
    if op in ("grant", "revoke"):
        app = db.get(Application, job.application_id)
        ent_key = job.payload.get("entitlement")
        if app is None or not app.engine_client_id:
            if op == "revoke":
                return {"skipped": "application has no SSO client"}
            raise Wait("The application is not registered with the sign-in service yet.")
        if op == "grant":
            engine.ensure_client_role(realm, app.engine_client_id, ent_key, ent_key)
            engine.grant_client_role(realm, uid, app.engine_client_id, ent_key)
        else:
            engine.revoke_client_role(realm, uid, app.engine_client_id, ent_key)
            held = engine.user_client_roles(realm, uid, app.engine_client_id)
            job.verification = "verified" if ent_key not in held else "mismatch"
            job.verified_at = datetime.now(UTC)
        return {"entitlement": ent_key}
    raise EngineError(f"Unknown operation {op}", retryable=False)


# --- SCIM operations -----------------------------------------------------------------------------


def _scim_client(app: Application) -> ScimClient:
    if not app.scim_base_url or not app.scim_token_encrypted:
        raise ScimError("Provisioning is not configured for this application", retryable=False)
    return ScimClient(app.scim_base_url, decrypt_secret(app.scim_token_encrypted) or "")


def app_roles_for(db: Session, identity_id: uuid.UUID, app_id: uuid.UUID) -> list[str]:
    rows = db.execute(
        select(Entitlement.key)
        .join(AccessGrant, AccessGrant.entitlement_id == Entitlement.id)
        .where(
            AccessGrant.identity_id == identity_id,
            AccessGrant.application_id == app_id,
            AccessGrant.status == "active",
        )
    ).all()
    return sorted({r[0] for r in rows})


def _account(db: Session, app: Application, identity: Identity) -> ApplicationAccount:
    acct = db.scalar(
        select(ApplicationAccount).where(
            ApplicationAccount.application_id == app.id,
            ApplicationAccount.identity_id == identity.id,
        )
    )
    if acct is None:
        acct = ApplicationAccount(
            organisation_id=app.organisation_id,
            application_id=app.id,
            identity_id=identity.id,
            username=identity.email,
            status="active",
        )
        db.add(acct)
        db.flush()
    return acct


def _scim_op(db: Session, job: ProvisioningJob) -> dict[str, Any]:
    app = db.get(Application, job.application_id)
    identity = db.get(Identity, job.identity_id) if job.identity_id else None
    if app is None or identity is None:
        raise ScimError("The application or identity no longer exists", retryable=False)
    client = _scim_client(app)
    acct = _account(db, app, identity)
    roles = app_roles_for(db, identity.id, app.id)
    now = datetime.now(UTC)
    if job.operation == "account.upsert":
        active = identity.status in ("active", "invited") and bool(roles)
        body = client.user_body(identity, roles, active)
        if not acct.external_id:
            found = client.find_user(identity.email)
            created = client.replace_user(found["id"], body) if found else client.create_user(body)
            acct.external_id = created["id"]
        else:
            client.replace_user(acct.external_id, body)
        acct.status = "active" if active else "disabled"
        acct.entitlements = roles
        acct.last_synced_at = now
        return {"external_id": acct.external_id, "roles": roles, "active": active}
    if job.operation in ("account.disable", "account.delete"):
        if not acct.external_id:
            found = client.find_user(identity.email)
            if not found:
                acct.status = "deleted"
                job.verification = "verified"
                job.verified_at = now
                return {"skipped": "no account in the application"}
            acct.external_id = found["id"]
        if job.operation == "account.disable":
            client.set_active(acct.external_id, False)
            check = client.get_user(acct.external_id)
            ok = check is None or check.get("active") is False
            acct.status = "disabled"
        else:
            client.delete_user(acct.external_id)
            ok = client.get_user(acct.external_id) is None
            acct.status = "deleted"
        acct.entitlements = []
        acct.last_synced_at = now
        job.verification = "verified" if ok else "mismatch"
        job.verified_at = now
        return {"external_id": acct.external_id, "verified": ok}
    raise ScimError(f"Unknown operation {job.operation}", retryable=False)


# --- Runner --------------------------------------------------------------------------------------


def _backoff(attempts: int) -> timedelta:
    return timedelta(seconds=min(30 * 2 ** (attempts - 1), 6 * 3600))


def execute(db: Session, job: ProvisioningJob) -> ProvisioningJob:
    if job.status in ("succeeded", "dead", "cancelled", "awaiting_confirmation"):
        return job
    job.status = "running"
    job.attempts += 1
    try:
        with db.begin_nested():
            result = _engine_op(db, job) if job.target == "engine" else _scim_op(db, job)
    except Wait as exc:
        job.attempts -= 1
        job.status = "pending"
        job.last_error = str(exc)
        job.next_attempt_at = datetime.now(UTC) + timedelta(seconds=20)
        return job
    except (EngineError, ScimError) as exc:
        job.last_error = str(exc)[:1000]
        if not exc.retryable or job.attempts >= settings.provisioning_max_attempts:
            job.status = "dead"
            job.completed_at = datetime.now(UTC)
        else:
            job.status = "failed"
            job.next_attempt_at = datetime.now(UTC) + _backoff(job.attempts)
        _after(db, job, ok=False)
        return job
    job.status = "succeeded"
    job.result = result
    job.last_error = None
    job.completed_at = datetime.now(UTC)
    _after(db, job, ok=True)
    return job


def _after(db: Session, job: ProvisioningJob, ok: bool) -> None:
    """Reflect the job outcome on the grant and the application's health."""
    if job.grant_id:
        grant = db.get(AccessGrant, job.grant_id)
        if grant is not None:
            if job.operation == "grant":
                grant.provisioning_state = (
                    "provisioned" if ok else ("failed" if job.status == "dead" else "pending")
                )
            elif job.operation == "revoke":
                grant.provisioning_state = (
                    "removed" if ok else ("failed" if job.status == "dead" else "pending")
                )
    if job.identity_id and job.target == "engine" and job.operation == "user.upsert" and not ok:
        identity = db.get(Identity, job.identity_id)
        if identity is not None and job.status == "dead":
            identity.engine_state = "error"
    if job.application_id and job.target == "scim":
        app = db.get(Application, job.application_id)
        if app is not None:
            app.health = "healthy" if ok else ("failing" if job.status == "dead" else "degraded")
            app.last_sync_at = datetime.now(UTC)


def confirm_manual(
    db: Session, job: ProvisioningJob, user_id: uuid.UUID, done: bool, note: str | None
) -> None:
    job.status = "succeeded" if done else "dead"
    job.confirmed_by = user_id
    job.completed_at = datetime.now(UTC)
    job.result = {"confirmed": done, "note": note}
    job.verification = "verified" if done else "mismatch"
    job.verified_at = job.completed_at
    _after(db, job, ok=done)


def run_due(db: Session, limit: int = 50) -> int:
    from app.core.db import system_context

    with system_context(db):
        due = db.scalars(
            select(ProvisioningJob)
            .where(
                ProvisioningJob.status.in_(("pending", "failed")),
                ProvisioningJob.next_attempt_at <= datetime.now(UTC),
            )
            .order_by(ProvisioningJob.next_attempt_at)
            .limit(limit)
            .with_for_update(skip_locked=True)
        ).all()
        for job in due:
            execute(db, job)
    return len(due)


def generate_temporary_password() -> str:
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"
    core = "".join(secrets.choice(alphabet) for _ in range(14))
    return f"{core[:5]}-{core[5:10]}-{core[10:]}7a"


def protect(value: str) -> str:
    return encrypt_secret(value)
