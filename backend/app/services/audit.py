"""Audit trail: append-only and hash-chained per organisation (tamper-evident).

Each entry stores ``entry_hash = SHA-256(prev_hash || canonical JSON of the entry)``. Entries
are numbered per organisation under a transaction-scoped advisory lock, so concurrent writers
cannot fork the chain. :func:`verify_chain` recomputes the chain and reports the first break.
"""

import hashlib
import json
import uuid
from datetime import UTC, datetime
from typing import Any

from fastapi import Request
from sqlalchemy import event, select, text
from sqlalchemy.orm import Session

from app.models import AuditLog, User

GENESIS = "0" * 64


def client_ip(request: Request | None) -> str | None:
    if request is None or request.client is None:
        return None
    return request.client.host


def record(
    db: Session,
    action: str,
    *,
    actor: User | None = None,
    organisation_id: uuid.UUID | None = None,
    resource_type: str | None = None,
    resource_id: Any = None,
    details: dict[str, Any] | None = None,
    request: Request | None = None,
    actor_label: str | None = None,
) -> None:
    """Add an audit entry to the current transaction. Commits with the change it describes."""
    db.add(
        AuditLog(
            organisation_id=organisation_id,
            actor_id=actor.id if actor else None,
            actor_label=actor_label or (actor.email if actor else None),
            action=action,
            resource_type=resource_type,
            resource_id=str(resource_id) if resource_id is not None else None,
            details=details or {},
            ip_address=client_ip(request),
            user_agent=(request.headers.get("user-agent", "")[:400] or None) if request else None,
            request_id=getattr(request.state, "request_id", None) if request else None,
            created_at=datetime.now(UTC),
        )
    )


def _canonical(entry: AuditLog) -> bytes:
    body = {
        "sequence": entry.sequence,
        "organisation_id": str(entry.organisation_id) if entry.organisation_id else None,
        "actor_id": str(entry.actor_id) if entry.actor_id else None,
        "actor_label": entry.actor_label,
        "action": entry.action,
        "resource_type": entry.resource_type,
        "resource_id": entry.resource_id,
        "details": entry.details or {},
        "ip_address": entry.ip_address,
        "created_at": entry.created_at.astimezone(UTC).isoformat(timespec="microseconds"),
    }
    return json.dumps(body, sort_keys=True, separators=(",", ":"), default=str).encode()


def compute_hash(prev_hash: str, entry: AuditLog) -> str:
    return hashlib.sha256(prev_hash.encode() + _canonical(entry)).hexdigest()


def _lock_key(org_id: uuid.UUID | None) -> int:
    digest = hashlib.sha256(f"audit:{org_id}".encode()).digest()
    return int.from_bytes(digest[:8], "big", signed=True)


@event.listens_for(Session, "before_flush")
def _chain_new_entries(session: Session, flush_context: Any, instances: Any) -> None:
    new = [obj for obj in session.new if isinstance(obj, AuditLog) and obj.entry_hash is None]
    if not new:
        return
    by_org: dict[uuid.UUID | None, list[AuditLog]] = {}
    for entry in new:
        if entry.created_at is None:
            entry.created_at = datetime.now(UTC)
        if entry.details is None:
            entry.details = {}
        by_org.setdefault(entry.organisation_id, []).append(entry)
    conn = session.connection()
    # The chain head must be read regardless of the caller's tenant context.
    conn.execute(text("SELECT set_config('app.rls_bypass', 'on', true)"))
    try:
        for org_id, entries in by_org.items():
            conn.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": _lock_key(org_id)})
            cond = (
                AuditLog.organisation_id.is_(None)
                if org_id is None
                else AuditLog.organisation_id == org_id
            )
            head = conn.execute(
                select(AuditLog.sequence, AuditLog.entry_hash)
                .where(cond, AuditLog.sequence.is_not(None))
                .order_by(AuditLog.sequence.desc())
                .limit(1)
            ).first()
            seq = head[0] if head else 0
            prev = head[1] if head else GENESIS
            for entry in entries:
                seq += 1
                entry.sequence = seq
                entry.prev_hash = prev
                entry.entry_hash = compute_hash(prev, entry)
                prev = entry.entry_hash
    finally:
        ctx = session.info.get("rls", {})
        conn.execute(
            text("SELECT set_config('app.rls_bypass', :b, true)"),
            {"b": "on" if ctx.get("bypass") else "off"},
        )


def verify_chain(db: Session, org_id: uuid.UUID, limit: int = 100_000) -> dict[str, Any]:
    """Recompute the organisation's chain. Returns the count checked and the first break."""
    prev = GENESIS
    expected_seq = 0
    checked = 0
    rows = db.scalars(
        select(AuditLog)
        .where(AuditLog.organisation_id == org_id, AuditLog.sequence.is_not(None))
        .order_by(AuditLog.sequence)
        .limit(limit)
    )
    for entry in rows:
        expected_seq += 1
        checked += 1
        if entry.sequence != expected_seq:
            return {
                "valid": False,
                "checked": checked,
                "break_at": expected_seq,
                "reason": "An entry is missing from the sequence.",
            }
        if entry.prev_hash != prev or compute_hash(prev, entry) != entry.entry_hash:
            return {
                "valid": False,
                "checked": checked,
                "break_at": entry.sequence,
                "reason": "An entry's content does not match its hash.",
            }
        prev = entry.entry_hash
    return {"valid": True, "checked": checked, "break_at": None, "head": prev}
