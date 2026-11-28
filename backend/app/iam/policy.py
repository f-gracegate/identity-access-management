"""Organisation security policy: defaults, validation, and which changes weaken security."""

import uuid
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.engine.base import RealmPolicy
from app.models import Organisation, SecurityPolicy

MFA_LEVELS = ("off", "privileged", "everyone")

DEFAULT_POLICY: dict[str, Any] = {
    # Authentication
    "password_min_length": 12,
    "password_require_mixed": False,
    "password_history": 3,
    "lockout_failures": 5,
    "lockout_minutes": 15,
    # everyone | privileged (privileged identities and console administrators) | off
    "mfa_requirement": "everyone",
    "passkeys_enabled": True,
    # Sessions
    "session_idle_minutes": 60,
    "session_max_hours": 10,
    # Lifecycle
    "dormant_days": 90,
    "mover_review": True,
    "mover_review_days": 7,
    # Leavers: delete the engine account this many days after offboarding (the identity record
    # and its history are kept for the audit period).
    "leaver_delete_after_days": 30,
    "contractor_max_days": 365,
    # Governance
    "request_expiry_days": 14,
    "review_reminder_days": 3,
    # Privileged access
    "max_privileged_minutes": 480,
    "dual_approval_critical": True,
    # Risk
    "failed_login_threshold": 5,
    "failed_login_window_minutes": 15,
    # ISO country codes sign-ins are expected from (empty = any). Others raise a finding.
    "expected_countries": ["GH"],
    # Optional hours (organisation time) privileged sign-ins are expected in.
    "privileged_hours": None,
}

LIMITS: dict[str, tuple[int, int]] = {
    "password_min_length": (8, 128),
    "password_history": (0, 24),
    "lockout_failures": (3, 20),
    "lockout_minutes": (1, 1440),
    "session_idle_minutes": (5, 1440),
    "session_max_hours": (1, 168),
    "dormant_days": (14, 730),
    "mover_review_days": (1, 60),
    "leaver_delete_after_days": (0, 3650),
    "contractor_max_days": (1, 1825),
    "request_expiry_days": (1, 90),
    "review_reminder_days": (1, 30),
    "max_privileged_minutes": (15, 1440),
    "failed_login_threshold": (2, 100),
    "failed_login_window_minutes": (1, 1440),
}


def get_policy(db: Session, org_id: uuid.UUID) -> SecurityPolicy:
    row = db.scalar(select(SecurityPolicy).where(SecurityPolicy.organisation_id == org_id))
    if row is None:
        row = SecurityPolicy(organisation_id=org_id, version=1, settings=dict(DEFAULT_POLICY))
        db.add(row)
        db.flush()
    return row


def effective(db: Session, org_id: uuid.UUID) -> dict[str, Any]:
    return DEFAULT_POLICY | (get_policy(db, org_id).settings or {})


def validate(changes: dict[str, Any]) -> dict[str, Any]:
    from app.core.errors import APIError

    clean: dict[str, Any] = {}
    for key, value in changes.items():
        if key not in DEFAULT_POLICY:
            raise APIError(422, "unknown_setting", f"Unknown policy setting: {key}.")
        if key in LIMITS:
            lo, hi = LIMITS[key]
            if not isinstance(value, int) or isinstance(value, bool) or not lo <= value <= hi:
                raise APIError(422, "invalid_setting", f"{key} must be a whole number {lo}-{hi}.")
        elif key == "mfa_requirement":
            if value not in MFA_LEVELS:
                raise APIError(
                    422, "invalid_setting", "mfa_requirement must be off, privileged or everyone."
                )
        elif key in (
            "password_require_mixed",
            "passkeys_enabled",
            "mover_review",
            "dual_approval_critical",
        ):
            if not isinstance(value, bool):
                raise APIError(422, "invalid_setting", f"{key} must be true or false.")
        elif key == "expected_countries":
            if not isinstance(value, list) or not all(
                isinstance(c, str) and len(c) == 2 and c.isalpha() for c in value
            ):
                raise APIError(422, "invalid_setting", "Use two-letter country codes, e.g. GH.")
            value = [c.upper() for c in value]
        elif key == "privileged_hours":
            if value is not None and not (
                isinstance(value, dict)
                and all(
                    isinstance(value.get(k), int) and 0 <= value[k] <= 23 for k in ("start", "end")
                )
            ):
                raise APIError(
                    422, "invalid_setting", "privileged_hours needs start and end hours 0-23."
                )
        clean[key] = value
    return clean


# Changes that make sign-in or access control weaker need a second administrator.
def weakening_changes(current: dict[str, Any], proposed: dict[str, Any]) -> list[str]:
    out = []
    lower_is_weaker = ["password_min_length", "password_history"]
    for key in lower_is_weaker:
        if key in proposed and proposed[key] < current.get(key, 0):
            out.append(key)
    higher_is_weaker = [
        "lockout_failures",
        "session_idle_minutes",
        "session_max_hours",
        "dormant_days",
        "max_privileged_minutes",
        "failed_login_threshold",
    ]
    for key in higher_is_weaker:
        if key in proposed and proposed[key] > current.get(key, 0):
            out.append(key)
    if "lockout_minutes" in proposed and proposed["lockout_minutes"] < current["lockout_minutes"]:
        out.append("lockout_minutes")
    if "mfa_requirement" in proposed and MFA_LEVELS.index(
        proposed["mfa_requirement"]
    ) < MFA_LEVELS.index(current["mfa_requirement"]):
        out.append("mfa_requirement")
    for key in (
        "password_require_mixed",
        "passkeys_enabled",
        "mover_review",
        "dual_approval_critical",
    ):
        if current.get(key) is True and proposed.get(key) is False:
            out.append(key)
    if (
        "expected_countries" in proposed
        and current.get("expected_countries")
        and not proposed["expected_countries"]
    ):
        out.append("expected_countries")
    return out


def realm_policy(org: Organisation, values: dict[str, Any]) -> RealmPolicy:
    smtp = None
    if settings.keycloak_smtp_host:
        smtp = {
            "host": settings.keycloak_smtp_host,
            "port": str(settings.keycloak_smtp_port),
            "from": settings.keycloak_smtp_from,
            "fromDisplayName": org.name,
        }
    return RealmPolicy(
        display_name=org.name,
        password_min_length=values["password_min_length"],
        password_require_mixed=values["password_require_mixed"],
        password_history=values["password_history"],
        lockout_failures=values["lockout_failures"],
        lockout_minutes=values["lockout_minutes"],
        session_idle_minutes=values["session_idle_minutes"],
        session_max_hours=values["session_max_hours"],
        mfa_everyone=values["mfa_requirement"] == "everyone",
        passkeys_enabled=values["passkeys_enabled"],
        smtp=smtp,
    )
