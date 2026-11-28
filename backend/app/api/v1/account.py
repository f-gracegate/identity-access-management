"""Personal account features: notifications."""

from datetime import UTC, datetime

from fastapi import APIRouter, Depends
from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.api.deps import AuthContext, get_auth
from app.core.db import get_db
from app.models import Notification

router = APIRouter(tags=["Account"])


# --- Notifications -------------------------------------------------------------------------------


@router.get("/notifications")
def list_notifications(
    auth: AuthContext = Depends(get_auth), db: Session = Depends(get_db)
) -> dict:
    rows = db.scalars(
        select(Notification)
        .where(Notification.user_id == auth.user.id)
        .order_by(Notification.created_at.desc())
        .limit(50)
    ).all()
    unread = (
        db.scalar(
            select(func.count()).where(
                Notification.user_id == auth.user.id, Notification.read_at.is_(None)
            )
        )
        or 0
    )
    return {
        "unread": unread,
        "items": [
            {
                "id": n.id,
                "kind": n.kind,
                "severity": n.severity,
                "title": n.title,
                "body": n.body,
                "link": n.link,
                "read": n.read_at is not None,
                "created_at": n.created_at,
                "organisation_id": n.organisation_id,
            }
            for n in rows
        ],
    }


@router.post("/notifications/read")
def mark_read(auth: AuthContext = Depends(get_auth), db: Session = Depends(get_db)) -> dict:
    db.execute(
        update(Notification)
        .where(Notification.user_id == auth.user.id, Notification.read_at.is_(None))
        .values(read_at=datetime.now(UTC))
    )
    db.commit()
    return {"unread": 0}
