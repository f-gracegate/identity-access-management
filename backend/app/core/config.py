import base64
import hashlib
from functools import lru_cache

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_INSECURE_DEFAULT_SECRET = "dev-only-insecure-secret-key-change-me"  # noqa: S105


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # Fails closed: anything other than an explicit "development" or "test" gets the strict
    # production checks, and development-only routes (dev mailbox, sandbox payments) stay off.
    environment: str = "production"

    database_url: str = "postgresql+psycopg://iam_app:iam_app_dev@localhost:5832/iam"
    migration_database_url: str = "postgresql+psycopg://iam_owner:iam_owner_dev@localhost:5832/iam"
    redis_url: str = "redis://localhost:6779/0"

    secret_key: str = _INSECURE_DEFAULT_SECRET
    data_encryption_key: str = ""

    access_token_ttl_minutes: int = 15
    refresh_token_ttl_days: int = 14
    mfa_token_ttl_minutes: int = 5
    password_reset_ttl_minutes: int = 30
    invitation_ttl_days: int = 7

    cookie_secure: bool = False
    web_base_url: str = "http://localhost:3840"

    login_max_failures: int = 5
    login_lockout_minutes: int = 15

    seed_admin_username: str = "Admin"
    seed_admin_email: str = "admin@example.com"
    seed_admin_password: str | None = None

    brand_product_name: str = "Identity and Access Management"

    # Encrypted object storage for evidence and reports. Use a mounted volume or network disk;
    # replace with an S3-compatible backend for multi-server deployments.
    storage_dir: str = "/data/objects"
    max_evidence_bytes: int = 10 * 1024 * 1024
    # Total evidence each organisation may store.
    evidence_quota_bytes: int = 2 * 1024 * 1024 * 1024

    # Mobile app sessions hold tokens in the phone's secure storage and last longer than web ones.
    mobile_refresh_token_ttl_days: int = 30

    # Push notifications. "log" keeps them in a development outbox; "fcm" sends through Firebase
    # Cloud Messaging (Android and, via APNs, iOS) using a service-account JSON key.
    push_provider: str = "log"
    fcm_project_id: str = ""
    fcm_service_account_file: str = ""
    # Push text appears on lock screens and passes through Google/Apple, so by default it only
    # names the severity and alert title; details are fetched in the app after sign-in.
    push_include_details: bool = False

    # Payments. "sandbox" simulates checkout for development and tests; "paystack" takes Mobile
    # Money (MTN, Telecel, AirtelTigo) and cards in Ghana cedis.
    payment_provider: str = "sandbox"
    paystack_secret_key: str = ""
    paystack_base_url: str = "https://api.paystack.co"
    # Days of service kept after a paid period ends, while reminders go out.
    billing_grace_days: int = 7
    # Annual billing charges this many months for twelve.
    annual_months_charged: int = 10
    billing_contact_email: str = "sales@gracegate.example"
    brand_company_name: str = "GraceGate Technologies"

    # Outgoing email (SMTP with STARTTLS). Required outside development.
    smtp_host: str = ""
    smtp_port: int = 587
    smtp_username: str = ""
    smtp_password: str = ""
    smtp_from: str = "Identity and Access Management <no-reply@example.com>"
    smtp_starttls: bool = True

    # Logs: "text" for people, "json" for log collectors. Access lines are off by default.
    log_format: str = "text"
    log_access: bool = False
    # Bearer token for GET /api/metrics (Prometheus). Unset = metrics endpoint disabled.
    metrics_token: str = ""

    # --- Identity engine -------------------------------------------------------------------------
    # "keycloak" drives a Keycloak server through its admin API (one realm per organisation).
    # "fake" is an in-memory engine for tests and offline development.
    identity_engine: str = "keycloak"
    keycloak_url: str = "http://localhost:8480"
    # Public address browsers use; token issuers are built from it.
    keycloak_public_url: str = "http://localhost:8480"
    keycloak_admin_realm: str = "master"
    # Either a service-account client (production) or an admin user (development).
    keycloak_admin_client_id: str = "admin-cli"
    keycloak_admin_client_secret: str = ""
    keycloak_admin_username: str = ""
    keycloak_admin_password: str = ""
    # SMTP Keycloak uses for set-up and recovery emails sent from each organisation's realm.
    keycloak_smtp_host: str = ""
    keycloak_smtp_port: int = 25
    keycloak_smtp_from: str = "no-reply@example.com"
    # Run provisioning jobs straight away (in the request) as well as from the worker.
    inline_provisioning: bool = True
    provisioning_max_attempts: int = 8
    # Public base URL of this API (OIDC redirect for the employee portal).
    api_public_url: str = "http://localhost:3840"
    # How the backend reaches itself (demo SCIM target in development).
    api_internal_url: str = "http://localhost:8000"
    # Enterprise API keys: requests per minute per key.
    api_key_rate_per_minute: int = 600
    # Development only: demo identities, applications and login activity.
    allow_synthetic_data: bool = False
    # Development only: an in-app SCIM "application" for trying provisioning end to end.
    enable_demo_scim_target: bool = False

    # Webhook deliveries.
    webhook_timeout_seconds: float = 5.0

    @property
    def is_development(self) -> bool:
        return self.environment in {"development", "test"}

    @property
    def fernet_key(self) -> bytes:
        if self.data_encryption_key:
            return self.data_encryption_key.encode()
        # Development fallback derived from the signing key. Production requires an explicit key.
        digest = hashlib.sha256(("fernet:" + self.secret_key).encode()).digest()
        return base64.urlsafe_b64encode(digest)

    @model_validator(mode="after")
    def _check_production_secrets(self) -> "Settings":
        if not self.is_development:
            if self.secret_key == _INSECURE_DEFAULT_SECRET or len(self.secret_key) < 32:
                raise ValueError("SECRET_KEY must be a random value of at least 32 characters")
            if not self.data_encryption_key:
                raise ValueError("DATA_ENCRYPTION_KEY is required outside development")
            if not self.cookie_secure:
                raise ValueError("COOKIE_SECURE must be true outside development")
            if not self.smtp_host:
                raise ValueError("SMTP_HOST is required outside development")
            if self.payment_provider == "sandbox":
                raise ValueError("PAYMENT_PROVIDER=sandbox is for development only")
            if self.allow_synthetic_data:
                raise ValueError("ALLOW_SYNTHETIC_DATA is for development and tests only")
            if self.identity_engine == "fake":
                raise ValueError("IDENTITY_ENGINE=fake is for development and tests only")
            if self.enable_demo_scim_target:
                raise ValueError("ENABLE_DEMO_SCIM_TARGET is for development only")
            if self.keycloak_public_url.startswith("http://"):
                raise ValueError("KEYCLOAK_PUBLIC_URL must use https outside development")
            if self.payment_provider == "paystack" and not self.paystack_secret_key:
                raise ValueError("PAYSTACK_SECRET_KEY is required when PAYMENT_PROVIDER=paystack")
        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
