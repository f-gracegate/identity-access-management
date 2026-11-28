"""Background worker: provisioning retries, sign-in event collection, time-limited access,
lifecycle schedules, findings, reviews, webhooks, push, retention and billing.

    python -m app.workers.jobs

Several workers can run side by side: due rows are claimed with SKIP LOCKED.
"""

import logging
import signal
import threading
import time

from app.billing.service import sweep_subscriptions
from app.core.db import SessionLocal
from app.core.observability import configure_logging, worker_heartbeat
from app.iam import access, events, findings, governance, lifecycle, pam, provisioning, realms
from app.privacy.service import prune_activity, purge_expired, run_due_erasures
from app.services.push import dispatch_pending
from app.services.webhooks import deliver_due

log = logging.getLogger("app.workers.jobs")
FAST_SECONDS = 5
MEDIUM_SECONDS = 30
SLOW_SECONDS = 300


def _expire_access(db) -> int:
    return pam.expire_due(db) + access.expire_time_limited(db) + governance.expire_requests(db)


FAST = (
    ("provisioning", provisioning.run_due),
    ("webhooks", deliver_due),
    ("push", dispatch_pending),
)
MEDIUM = (
    ("sign-in events", events.collect_all),
    ("time-limited access", _expire_access),
    ("realm set-up", realms.retry_pending),
)
SLOW = (
    ("lifecycle schedules", lifecycle.process_scheduled),
    ("findings", findings.run_all),
    ("overdue reviews", governance.escalate_overdue),
    ("retention", purge_expired),
    ("event retention", prune_activity),
    ("erasures", run_due_erasures),
    ("billing", sweep_subscriptions),
)


def run(jobs) -> None:
    for name, job in jobs:
        db = SessionLocal()
        db.info["rls"] = {"bypass": True}
        try:
            count = job(db)
            db.commit()
            if count:
                log.info("%s: %d", name, count)
        except Exception:  # noqa: BLE001
            log.exception("job %s failed", name)
            db.rollback()
        finally:
            db.close()


def main() -> None:
    configure_logging()
    logging.getLogger("httpx").setLevel(logging.WARNING)
    stop = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stop.set())
    log.info("job worker started")
    last_medium = last_slow = 0.0
    while not stop.is_set():
        worker_heartbeat()
        run(FAST)
        if time.monotonic() - last_medium > MEDIUM_SECONDS:
            run(MEDIUM)
            last_medium = time.monotonic()
        if time.monotonic() - last_slow > SLOW_SECONDS:
            run(SLOW)
            last_slow = time.monotonic()
        stop.wait(FAST_SECONDS)
    log.info("job worker stopped")


if __name__ == "__main__":
    main()
