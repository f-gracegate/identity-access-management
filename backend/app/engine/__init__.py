from functools import lru_cache

from app.core.config import settings
from app.engine.base import EngineError, IdentityEngine


@lru_cache
def get_engine() -> IdentityEngine:
    if settings.identity_engine == "fake":
        from app.engine.fake import FakeEngine

        return FakeEngine()
    from app.engine.keycloak import KeycloakEngine

    return KeycloakEngine()


__all__ = ["EngineError", "IdentityEngine", "get_engine"]
