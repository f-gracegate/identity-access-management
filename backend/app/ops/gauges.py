"""Gauges for /api/metrics, read from the database."""

from datetime import UTC, datetime, timedelta

from sqlalchemy import func, select

from app.core.db import SessionLocal
from app.models import (
    Finding,
    Notification,
    Organisation,
    ProvisioningJob,
    SecurityEvent,
    WebhookDelivery,
)


def collect_gauges() -> dict[str, float]:
    db = SessionLocal()
    db.info["rls"] = {"bypass": True}
    hour = datetime.now(UTC) - timedelta(hours=1)

    def n(stmt) -> float:
        return float(db.scalar(stmt) or 0)

    try:
        return {
            "iam_sign_ins_last_hour": n(
                select(func.count()).where(
                    SecurityEvent.category == "login", SecurityEvent.occurred_at > hour
                )
            ),
            "iam_failed_sign_ins_last_hour": n(
                select(func.count()).where(
                    SecurityEvent.category == "login_failed", SecurityEvent.occurred_at > hour
                )
            ),
            "iam_provisioning_backlog": n(
                select(func.count()).where(ProvisioningJob.status.in_(("pending", "failed")))
            ),
            "iam_provisioning_dead": n(
                select(func.count()).where(ProvisioningJob.status == "dead")
            ),
            "iam_findings_open_critical": n(
                select(func.count()).where(Finding.status == "open", Finding.severity == "critical")
            ),
            "iam_realms_not_ready": n(
                select(func.count()).where(
                    Organisation.engine_state != "ready", Organisation.deleted_at.is_(None)
                )
            ),
            "iam_webhooks_pending": n(
                select(func.count()).where(WebhookDelivery.status == "pending")
            ),
            "iam_push_backlog": n(select(func.count()).where(Notification.pushed_at.is_(None))),
        }
    finally:
        db.close()
