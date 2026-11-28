"""Collect sign-in events from the engine and score them for risk.

Signals are indicators, not verdicts: a new network or an unexpected country raises the
event's risk score and, past a threshold or for privileged identities, a finding for a
person to look at.
"""

import ipaddress
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.engine import EngineError, get_engine
from app.engine.base import EngineEvent
from app.iam import findings, lifecycle, pam, policy
from app.models import (
    AccessGrant,
    Application,
    EventCursor,
    Identity,
    KnownLocation,
    Organisation,
    PrivilegedRequest,
    SecurityEvent,
    ServiceAccount,
)

CATEGORIES = {
    "LOGIN": ("login", "success"),
    "LOGIN_ERROR": ("login_failed", "failure"),
    "LOGOUT": ("logout", "success"),
    "CODE_TO_TOKEN": ("token", "success"),
    "CODE_TO_TOKEN_ERROR": ("token_error", "failure"),
    "REFRESH_TOKEN_ERROR": ("token_error", "failure"),
    "UPDATE_PASSWORD": ("password_change", "success"),
    "UPDATE_CREDENTIAL": ("mfa_change", "success"),
    "UPDATE_TOTP": ("mfa_change", "success"),
    "REMOVE_TOTP": ("mfa_change", "success"),
    "REMOVE_CREDENTIAL": ("mfa_change", "success"),
    "RESET_PASSWORD": ("password_reset", "success"),
    "RESET_PASSWORD_ERROR": ("password_reset", "failure"),
    "SEND_RESET_PASSWORD": ("password_reset", "success"),
    "IDENTITY_PROVIDER_LOGIN": ("federated_login", "success"),
    "IDENTITY_PROVIDER_LOGIN_ERROR": ("federated_login", "failure"),
    "CLIENT_LOGIN": ("service_login", "success"),
    "CLIENT_LOGIN_ERROR": ("service_login_failed", "failure"),
    "USER_DISABLED_BY_PERMANENT_LOCKOUT": ("lockout", "failure"),
    "USER_DISABLED_BY_TEMPORARY_LOCKOUT": ("lockout", "failure"),
}
# Engine-internal clients that are not customer applications.
INTERNAL_CLIENTS = {"account", "account-console", "security-admin-console", "admin-cli", "broker"}


def network_of(ip: str | None) -> str | None:
    if not ip:
        return None
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return None
    prefix = 24 if addr.version == 4 else 48
    return str(ipaddress.ip_network(f"{ip}/{prefix}", strict=False))


def _is_private(ip: str | None) -> bool:
    try:
        return bool(ip) and not ipaddress.ip_address(ip).is_global
    except ValueError:
        return False


def ingest(db: Session, org: Organisation, events: list[EngineEvent]) -> int:
    values = policy.effective(db, org.id)
    by_engine_id = {
        i.engine_user_id: i
        for i in db.scalars(
            select(Identity).where(
                Identity.organisation_id == org.id, Identity.engine_user_id.is_not(None)
            )
        )
    }
    apps = {
        a.client_id: a
        for a in db.scalars(select(Application).where(Application.organisation_id == org.id))
    }
    services = {
        s.client_id: s
        for s in db.scalars(select(ServiceAccount).where(ServiceAccount.organisation_id == org.id))
    }
    stored = 0
    for e in sorted(events, key=lambda x: x.time):
        category, outcome = CATEGORIES.get(e.type, ("other", "failure" if e.error else "success"))
        identity = by_engine_id.get(e.user_id or "")
        app = apps.get(e.client_id or "")
        row = {
            "organisation_id": org.id,
            "engine_event_id": e.id,
            "identity_id": identity.id if identity else None,
            "category": category,
            "engine_type": e.type[:48],
            "outcome": outcome,
            "application_id": app.id if app else None,
            "client_id": e.client_id,
            "ip_address": e.ip_address,
            "country": (e.details.get("country") or None),
            "username": e.details.get("username"),
            "session_id": e.session_id,
            "error": (e.error or None) and e.error[:120],
            "details": {
                k: v
                for k, v in e.details.items()
                if k
                in (
                    "auth_method",
                    "redirect_uri",
                    "identity_provider",
                    "credential_type",
                    "reason",
                    "country",
                )
            },
            "occurred_at": e.time,
        }
        reasons, score = _assess(db, org, values, identity, row)
        row["risk_score"] = score
        row["risk_reasons"] = reasons
        result = db.execute(
            insert(SecurityEvent)
            .values(**row)
            .on_conflict_do_nothing(index_elements=["organisation_id", "engine_event_id"])
            .returning(SecurityEvent.id)
        ).first()
        if result is None:
            continue
        stored += 1
        _react(db, org, values, identity, app, services.get(e.client_id or ""), row)
    return stored


def _assess(
    db: Session, org: Organisation, values: dict, identity: Identity | None, row: dict[str, Any]
) -> tuple[list[str], int]:
    reasons: list[str] = []
    score = 0
    if identity is None:
        return reasons, score
    if row["category"] == "login":
        net = network_of(row["ip_address"])
        known = db.scalar(
            select(func.count())
            .select_from(KnownLocation)
            .where(KnownLocation.identity_id == identity.id)
        )
        if (
            net
            and not _is_private(row["ip_address"])
            and known
            and not db.scalar(
                select(KnownLocation.id).where(
                    KnownLocation.identity_id == identity.id, KnownLocation.network == net
                )
            )
        ):
            reasons.append("new_network")
            score += 25
        country = row.get("country")
        if country and values["expected_countries"] and country not in values["expected_countries"]:
            reasons.append("unexpected_country")
            score += 35
        if country:
            prev = db.scalar(
                select(SecurityEvent)
                .where(
                    SecurityEvent.identity_id == identity.id,
                    SecurityEvent.category == "login",
                    SecurityEvent.country.is_not(None),
                    SecurityEvent.occurred_at >= row["occurred_at"] - timedelta(hours=2),
                    SecurityEvent.occurred_at < row["occurred_at"],
                )
                .order_by(SecurityEvent.occurred_at.desc())
                .limit(1)
            )
            if prev is not None and prev.country != country:
                reasons.append("impossible_travel")
                score += 50
        if identity.status == "deactivated":
            reasons.append("deactivated_identity")
            score = 100
        if identity.last_login_at and identity.last_login_at < row["occurred_at"] - timedelta(
            days=values["dormant_days"]
        ):
            reasons.append("dormant_reactivated")
            score += 20
        hours = values.get("privileged_hours")
        if identity.privileged and hours:
            h = row["occurred_at"].astimezone(UTC).hour
            inside = (
                hours["start"] <= h < hours["end"]
                if hours["start"] <= hours["end"]
                else (h >= hours["start"] or h < hours["end"])
            )
            if not inside:
                reasons.append("privileged_off_hours")
                score += 20
        if identity.privileged:
            score = int(score * 1.5)
    return reasons, min(score, 100)


def _react(
    db: Session,
    org: Organisation,
    values: dict,
    identity: Identity | None,
    app: Application | None,
    service: ServiceAccount | None,
    row: dict[str, Any],
) -> None:
    when: datetime = row["occurred_at"]
    if service is not None and row["category"] == "service_login":
        service.last_used_at = max(service.last_used_at or when, when)
    if identity is None:
        return
    cat = row["category"]
    if cat == "login":
        if identity.last_login_at is None or when > identity.last_login_at:
            identity.last_login_at = when
            identity.last_login_ip = row["ip_address"]
        if identity.status == "invited":
            identity.status = "active"
        net = network_of(row["ip_address"])
        if net:
            loc = db.scalar(
                select(KnownLocation).where(
                    KnownLocation.identity_id == identity.id, KnownLocation.network == net
                )
            )
            if loc is None:
                db.add(
                    KnownLocation(
                        organisation_id=org.id,
                        identity_id=identity.id,
                        network=net,
                        country=row.get("country"),
                        first_seen_at=when,
                        last_seen_at=when,
                    )
                )
            else:
                loc.last_seen_at = max(loc.last_seen_at, when)
                loc.sign_ins += 1
        if app is not None:
            for g in db.scalars(
                select(AccessGrant).where(
                    AccessGrant.identity_id == identity.id,
                    AccessGrant.application_id == app.id,
                    AccessGrant.status == "active",
                )
            ):
                g.last_used_at = max(g.last_used_at or when, when)
        reasons = row["risk_reasons"]
        if "deactivated_identity" in reasons:
            findings.raise_finding(
                db,
                org.id,
                "login_while_deactivated",
                "critical",
                f"{identity.display_name} signed in after being offboarded",
                "The sign-in account should be disabled. Check the provisioning history "
                "and disable it now.",
                key=f"deact-login:{identity.id}",
                identity=identity,
                evidence={"ip": row["ip_address"], "at": when.isoformat()},
            )
        if "impossible_travel" in reasons:
            findings.raise_finding(
                db,
                org.id,
                "impossible_travel",
                "high",
                f"{identity.display_name} signed in from two countries within two hours",
                f"Latest sign-in from {row.get('country')} ({row['ip_address']}).",
                recommendation=(
                    "Confirm with the person; revoke sessions and reset credentials if not them."
                ),
                key=f"travel:{identity.id}:{when:%Y%m%d}",
                identity=identity,
            )
        if "unexpected_country" in reasons:
            findings.raise_finding(
                db,
                org.id,
                "unexpected_country",
                "high" if identity.privileged else "medium",
                f"{identity.display_name} signed in from {row.get('country')}",
                "This country is not in the organisation's expected sign-in countries.",
                key=f"country:{identity.id}:{row.get('country')}",
                identity=identity,
                notify=identity.privileged,
            )
        if "new_network" in reasons and identity.privileged:
            findings.raise_finding(
                db,
                org.id,
                "new_location",
                "low",
                f"Privileged identity {identity.display_name} signed in from a new network",
                f"Network {network_of(row['ip_address'])}.",
                key=f"newnet:{identity.id}:{network_of(row['ip_address'])}",
                identity=identity,
                notify=False,
            )
        if "privileged_off_hours" in reasons:
            findings.raise_finding(
                db,
                org.id,
                "privileged_off_hours",
                "medium",
                f"{identity.display_name} signed in outside expected hours",
                f"At {when:%H:%M} UTC.",
                key=f"offhours:{identity.id}:{when:%Y%m%d}",
                identity=identity,
                notify=False,
            )
        active_pam = db.scalar(
            select(PrivilegedRequest).where(
                PrivilegedRequest.identity_id == identity.id, PrivilegedRequest.status == "active"
            )
        )
        if active_pam is not None:
            pam.activity(
                db,
                active_pam,
                "sign_in",
                ip=row["ip_address"],
                client=row["client_id"],
                at=when.isoformat(),
            )
    elif cat == "login_failed":
        window = when - timedelta(minutes=values["failed_login_window_minutes"])
        n = db.scalar(
            select(func.count())
            .select_from(SecurityEvent)
            .where(
                SecurityEvent.identity_id == identity.id,
                SecurityEvent.category == "login_failed",
                SecurityEvent.occurred_at >= window,
            )
        )
        if (n or 0) + 1 >= values["failed_login_threshold"]:
            findings.raise_finding(
                db,
                org.id,
                "failed_login_burst",
                "high" if identity.privileged else "medium",
                f"{(n or 0) + 1} failed sign-ins for {identity.display_name}",
                f"Within {values['failed_login_window_minutes']} minutes, latest from "
                f"{row['ip_address']}. This may be a forgotten password or a guessing attack.",
                recommendation="Check with the person; reset the password if needed.",
                key=f"fail-burst:{identity.id}:{when:%Y%m%d}",
                identity=identity,
                notify=identity.privileged,
            )
    elif cat == "lockout":
        if identity.status in ("active", "invited"):
            identity.status = "locked"
            lifecycle.log(
                db, identity, "locked", "Locked by the sign-in service after repeated failures"
            )
        findings.raise_finding(
            db,
            org.id,
            "account_locked",
            "medium",
            f"{identity.display_name} was locked out",
            "Too many failed sign-ins.",
            key=f"locked:{identity.id}:{when:%Y%m%d}",
            identity=identity,
            notify=False,
        )
    elif cat == "mfa_change":
        try:
            lifecycle.refresh_credentials(db, identity)
        except EngineError:
            pass
    elif cat == "password_change" and identity.status == "locked":
        identity.status = "active"


def collect(db: Session, org: Organisation) -> int:
    cursor = db.scalar(select(EventCursor).where(EventCursor.organisation_id == org.id))
    if cursor is None:
        cursor = EventCursor(organisation_id=org.id)
        db.add(cursor)
        db.flush()
    since = (cursor.last_event_at or datetime.now(UTC) - timedelta(days=1)) - timedelta(minutes=2)
    now = datetime.now(UTC)
    try:
        events = get_engine().fetch_events(org.realm_name, since)
    except EngineError as exc:
        cursor.last_error = str(exc)[:500]
        cursor.last_run_at = now
        return 0
    events = [
        e
        for e in events
        if (e.client_id or "") not in INTERNAL_CLIENTS or e.type.startswith("LOGIN")
    ]
    n = ingest(db, org, events)
    if events:
        cursor.last_event_at = max(e.time for e in events)
    cursor.last_run_at = now
    cursor.last_error = None
    return n


def collect_all(db: Session) -> int:
    from app.core.db import system_context

    total = 0
    with system_context(db):
        for org in db.scalars(
            select(Organisation).where(
                Organisation.engine_state == "ready", Organisation.deleted_at.is_(None)
            )
        ):
            total += collect(db, org)
    return total
