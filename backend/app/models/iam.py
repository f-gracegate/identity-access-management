"""Workforce identity, access and governance records.

Vocabulary used throughout:

* **Identity** - a person (employee, contractor, student, temporary staff) or machine the
  organisation manages. Its credentials live in the identity engine; its profile, lifecycle and
  access live here.
* **Application** - a system people sign in to through SSO (OIDC or SAML), optionally with
  account provisioning (SCIM).
* **Entitlement** - one permission inside one application (an application role).
* **Access role** - a business role bundling entitlements ("Teller", "Finance clerk").
* **Grant** - an identity's effective entitlement, with every reason it holds it.
"""

import uuid
from datetime import date, datetime

from sqlalchemy import (
    Boolean,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, Timestamps, UUIDPrimaryKey, utcnow


def _org_fk() -> Mapped[uuid.UUID]:
    return mapped_column(
        UUID(as_uuid=True),
        ForeignKey("organisations.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )


def _user_fk(nullable: bool = True):
    return mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"))


def _now_col() -> Mapped[datetime]:
    return mapped_column(
        DateTime(timezone=True), server_default=func.now(), default=utcnow, nullable=False
    )


# --- Policy --------------------------------------------------------------------------------------


class SecurityPolicy(UUIDPrimaryKey, Timestamps, Base):
    """Authentication, session and lifecycle policy for an organisation (one current row)."""

    __tablename__ = "security_policies"

    organisation_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("organisations.id", ondelete="CASCADE"),
        unique=True,
        nullable=False,
    )
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    settings: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    updated_by: Mapped[uuid.UUID | None] = _user_fk()


class PolicyVersion(UUIDPrimaryKey, Base):
    """Every policy change, with who proposed and who approved it. Append-only."""

    __tablename__ = "policy_versions"

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    settings: Mapped[dict] = mapped_column(JSONB, nullable=False)
    changes: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    changed_by: Mapped[uuid.UUID | None] = _user_fk()
    approved_by: Mapped[uuid.UUID | None] = _user_fk()
    created_at: Mapped[datetime] = _now_col()


class ChangeApproval(UUIDPrimaryKey, Timestamps, Base):
    """A critical change waiting for a second administrator (dual control).

    Used for weakening security policy, granting the owner/security-administrator console
    roles, rotating signing keys and other actions listed in the security model.
    """

    __tablename__ = "change_approvals"

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    # policy_change | console_role_grant | signing_key_rotation | application_trust_change |
    # directory_delete
    kind: Mapped[str] = mapped_column(String(40), nullable=False)
    summary: Mapped[str] = mapped_column(String(300), nullable=False)
    payload: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    # pending | approved | rejected | cancelled | expired | failed
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="pending")
    requested_by: Mapped[uuid.UUID | None] = _user_fk()
    decided_by: Mapped[uuid.UUID | None] = _user_fk()
    decided_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    decision_comment: Mapped[str | None] = mapped_column(String(500))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    result: Mapped[str | None] = mapped_column(String(500))


class ConsoleRole(UUIDPrimaryKey, Timestamps, Base):
    """A custom administrator role for the console, with a chosen set of permissions."""

    __tablename__ = "console_roles"
    __table_args__ = (UniqueConstraint("organisation_id", "key"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    key: Mapped[str] = mapped_column(String(32), nullable=False)
    name: Mapped[str] = mapped_column(String(80), nullable=False)
    description: Mapped[str | None] = mapped_column(String(300))
    permissions: Mapped[list[str]] = mapped_column(JSONB, nullable=False, default=list)
    created_by: Mapped[uuid.UUID | None] = _user_fk()


# --- Identities ----------------------------------------------------------------------------------


class Identity(UUIDPrimaryKey, Timestamps, Base):
    __tablename__ = "identities"
    __table_args__ = (
        Index("uq_identities_org_email", "organisation_id", text("lower(email)"), unique=True),
        Index(
            "uq_identities_org_username", "organisation_id", text("lower(username)"), unique=True
        ),
        Index(
            "uq_identities_org_employee_id",
            "organisation_id",
            "employee_id",
            unique=True,
            postgresql_where=text("employee_id IS NOT NULL"),
        ),
        Index("ix_identities_org_status", "organisation_id", "status"),
    )

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    # The identity engine's user id (Keycloak user id in the organisation's realm).
    engine_user_id: Mapped[str | None] = mapped_column(String(64), index=True)
    # pending | synced | error
    engine_state: Mapped[str] = mapped_column(String(12), nullable=False, default="pending")
    username: Mapped[str] = mapped_column(String(120), nullable=False)
    email: Mapped[str] = mapped_column(String(320), nullable=False)
    first_name: Mapped[str] = mapped_column(String(100), nullable=False, default="")
    last_name: Mapped[str] = mapped_column(String(100), nullable=False, default="")
    phone: Mapped[str | None] = mapped_column(String(40))
    employee_id: Mapped[str | None] = mapped_column(String(64))
    # employee | contractor | student | temporary | service
    identity_type: Mapped[str] = mapped_column(String(16), nullable=False, default="employee")
    # invited | active | suspended | locked | deactivated
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="invited")
    department_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("departments.id", ondelete="SET NULL"), index=True
    )
    job_title: Mapped[str | None] = mapped_column(String(120))
    location: Mapped[str | None] = mapped_column(String(120))
    manager_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("identities.id", ondelete="SET NULL"), index=True
    )
    start_date: Mapped[date | None] = mapped_column(Date)
    # Contractors and temporary staff: access ends automatically on this date.
    end_date: Mapped[date | None] = mapped_column(Date)
    # manual | import | api | scim | ldap | entra_id | google_workspace
    source: Mapped[str] = mapped_column(String(20), nullable=False, default="manual")
    external_id: Mapped[str | None] = mapped_column(String(200))
    attributes: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    # Console account linked to this identity (managers, reviewers, administrators).
    user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), index=True
    )
    mfa_enrolled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    passkey_enrolled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    mfa_methods: Mapped[list[str]] = mapped_column(JSONB, nullable=False, default=list)
    privileged: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_login_ip: Mapped[str | None] = mapped_column(String(64))
    risk_level: Mapped[str] = mapped_column(String(12), nullable=False, default="low")
    suspended_reason: Mapped[str | None] = mapped_column(String(300))
    deactivated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    deactivation_reason: Mapped[str | None] = mapped_column(String(300))
    # Scheduled leaver date (processed by the lifecycle job).
    offboard_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_by: Mapped[uuid.UUID | None] = _user_fk()

    @property
    def display_name(self) -> str:
        name = f"{self.first_name} {self.last_name}".strip()
        return name or self.username


class LifecycleEvent(UUIDPrimaryKey, Base):
    """Joiner, mover and leaver history of an identity. Append-only."""

    __tablename__ = "identity_lifecycle_events"
    __table_args__ = (Index("ix_lifecycle_identity_created", "identity_id", "created_at"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    identity_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("identities.id", ondelete="CASCADE"), nullable=False
    )
    # joiner | mover | leaver | suspended | restored | locked | unlocked | status | profile |
    # mfa_reset | password_reset | sessions_revoked | access_changed
    event_type: Mapped[str] = mapped_column(String(24), nullable=False)
    summary: Mapped[str] = mapped_column(String(300), nullable=False)
    details: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    actor_id: Mapped[uuid.UUID | None] = _user_fk()
    actor_label: Mapped[str | None] = mapped_column(String(320))
    created_at: Mapped[datetime] = _now_col()


class Group(UUIDPrimaryKey, Timestamps, Base):
    __tablename__ = "groups"
    __table_args__ = (
        Index("uq_groups_org_name", "organisation_id", text("lower(name)"), unique=True),
    )

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    description: Mapped[str | None] = mapped_column(String(300))
    # static (members added by hand) | dynamic (members follow attribute conditions)
    kind: Mapped[str] = mapped_column(String(10), nullable=False, default="static")
    conditions: Mapped[list[dict]] = mapped_column(JSONB, nullable=False, default=list)
    owner_identity_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("identities.id", ondelete="SET NULL")
    )


class GroupMember(UUIDPrimaryKey, Base):
    __tablename__ = "group_members"
    __table_args__ = (UniqueConstraint("group_id", "identity_id"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    group_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("groups.id", ondelete="CASCADE"), index=True, nullable=False
    )
    identity_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("identities.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    # manual | rule
    source: Mapped[str] = mapped_column(String(8), nullable=False, default="manual")
    added_by: Mapped[uuid.UUID | None] = _user_fk()
    created_at: Mapped[datetime] = _now_col()


# --- Applications and entitlements ---------------------------------------------------------------


class Application(UUIDPrimaryKey, Timestamps, Base):
    __tablename__ = "applications"
    __table_args__ = (UniqueConstraint("organisation_id", "client_id"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    description: Mapped[str | None] = mapped_column(String(400))
    # oidc | saml | bookmark (link only, access tracked here) | system (the portal itself)
    protocol: Mapped[str] = mapped_column(String(10), nullable=False)
    client_id: Mapped[str] = mapped_column(String(200), nullable=False)
    engine_client_id: Mapped[str | None] = mapped_column(String(64))
    public_client: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    client_secret_encrypted: Mapped[str | None] = mapped_column(Text)
    secret_rotated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    redirect_uris: Mapped[list[str]] = mapped_column(JSONB, nullable=False, default=list)
    post_logout_redirect_uris: Mapped[list[str]] = mapped_column(
        JSONB, nullable=False, default=list
    )
    web_origins: Mapped[list[str]] = mapped_column(JSONB, nullable=False, default=list)
    saml_acs_url: Mapped[str | None] = mapped_column(String(500))
    saml_name_id_format: Mapped[str] = mapped_column(String(20), nullable=False, default="email")
    launch_url: Mapped[str | None] = mapped_column(String(500))
    # low | standard | high | critical: high and critical access needs security approval.
    risk_level: Mapped[str] = mapped_column(String(10), nullable=False, default="standard")
    # Everyone gets access to "open" applications; others need a grant.
    assignment: Mapped[str] = mapped_column(String(10), nullable=False, default="assigned")
    owner_identity_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("identities.id", ondelete="SET NULL")
    )
    # draft | active | disabled
    status: Mapped[str] = mapped_column(String(10), nullable=False, default="active")
    # pending | synced | error
    engine_state: Mapped[str] = mapped_column(String(12), nullable=False, default="pending")
    # Account provisioning: none | scim | manual (the app owner confirms each change).
    provisioning: Mapped[str] = mapped_column(String(8), nullable=False, default="none")
    scim_base_url: Mapped[str | None] = mapped_column(String(500))
    scim_token_encrypted: Mapped[str | None] = mapped_column(Text)
    # unknown | healthy | degraded | failing
    health: Mapped[str] = mapped_column(String(10), nullable=False, default="unknown")
    last_tested_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_test_result: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    last_sync_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_by: Mapped[uuid.UUID | None] = _user_fk()


class Entitlement(UUIDPrimaryKey, Base):
    """A role inside an application, pushed to the engine as a client role."""

    __tablename__ = "entitlements"
    __table_args__ = (UniqueConstraint("application_id", "key"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    application_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("applications.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    key: Mapped[str] = mapped_column(String(64), nullable=False)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    description: Mapped[str | None] = mapped_column(String(300))
    privileged: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = _now_col()


class AccessRole(UUIDPrimaryKey, Timestamps, Base):
    """A business role: a named bundle of entitlements."""

    __tablename__ = "access_roles"
    __table_args__ = (UniqueConstraint("organisation_id", "key"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    key: Mapped[str] = mapped_column(String(64), nullable=False)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    description: Mapped[str | None] = mapped_column(String(400))
    privileged: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    # Requests for this role need approval (always true for privileged roles).
    requires_approval: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    # Requestable by employees from the portal.
    requestable: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    max_duration_days: Mapped[int | None] = mapped_column(Integer)
    owner_identity_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("identities.id", ondelete="SET NULL")
    )
    created_by: Mapped[uuid.UUID | None] = _user_fk()


class AccessRoleEntitlement(UUIDPrimaryKey, Base):
    __tablename__ = "access_role_entitlements"
    __table_args__ = (UniqueConstraint("access_role_id", "entitlement_id"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    access_role_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("access_roles.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    entitlement_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("entitlements.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )


class GroupRole(UUIDPrimaryKey, Base):
    """Every member of the group holds the access role."""

    __tablename__ = "group_roles"
    __table_args__ = (UniqueConstraint("group_id", "access_role_id"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    group_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("groups.id", ondelete="CASCADE"), index=True, nullable=False
    )
    access_role_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("access_roles.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )


class RoleRule(UUIDPrimaryKey, Timestamps, Base):
    """Attribute-based assignment: identities matching every condition hold the role."""

    __tablename__ = "role_rules"

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    access_role_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("access_roles.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    # [{"attribute": "department", "operator": "equals", "value": "Finance"}, ...]
    conditions: Mapped[list[dict]] = mapped_column(JSONB, nullable=False, default=list)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_by: Mapped[uuid.UUID | None] = _user_fk()


class RoleAssignment(UUIDPrimaryKey, Base):
    """A direct assignment of an access role (by an administrator or an approved request)."""

    __tablename__ = "role_assignments"
    __table_args__ = (UniqueConstraint("identity_id", "access_role_id"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    identity_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("identities.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    access_role_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("access_roles.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    # direct | request | privileged (time-boxed elevation)
    source: Mapped[str] = mapped_column(String(12), nullable=False, default="direct")
    source_ref: Mapped[str | None] = mapped_column(String(64))
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    granted_by: Mapped[uuid.UUID | None] = _user_fk()
    created_at: Mapped[datetime] = _now_col()


class DirectEntitlement(UUIDPrimaryKey, Base):
    """A single entitlement granted outside any role (exception access)."""

    __tablename__ = "direct_entitlements"
    __table_args__ = (UniqueConstraint("identity_id", "entitlement_id"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    identity_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("identities.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    entitlement_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("entitlements.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    source: Mapped[str] = mapped_column(String(12), nullable=False, default="direct")
    source_ref: Mapped[str | None] = mapped_column(String(64))
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    granted_by: Mapped[uuid.UUID | None] = _user_fk()
    created_at: Mapped[datetime] = _now_col()


class AccessGrant(UUIDPrimaryKey, Base):
    """An identity's effective entitlement (materialised), and its state in the application."""

    __tablename__ = "access_grants"
    __table_args__ = (
        Index(
            "uq_access_grants_active",
            "identity_id",
            "entitlement_id",
            unique=True,
            postgresql_where=text("status = 'active'"),
        ),
        Index("ix_access_grants_org_status", "organisation_id", "status"),
    )

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    identity_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("identities.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    entitlement_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("entitlements.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    application_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("applications.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    # Why the identity holds it: [{"type": "role", "id": ..., "name": ..., "via": "group:..."}]
    sources: Mapped[list[dict]] = mapped_column(JSONB, nullable=False, default=list)
    # active | revoked
    status: Mapped[str] = mapped_column(String(10), nullable=False, default="active")
    # pending | provisioned | failed | not_required | removed | awaiting_confirmation
    provisioning_state: Mapped[str] = mapped_column(String(24), nullable=False, default="pending")
    granted_at: Mapped[datetime] = _now_col()
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoke_reason: Mapped[str | None] = mapped_column(String(200))
    revoked_by: Mapped[uuid.UUID | None] = _user_fk()
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class SodRule(UUIDPrimaryKey, Timestamps, Base):
    """Separation of duties: no one should hold both roles (or entitlements)."""

    __tablename__ = "separation_of_duties_rules"

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    description: Mapped[str | None] = mapped_column(String(300))
    role_a_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("access_roles.id", ondelete="CASCADE"), nullable=False
    )
    role_b_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("access_roles.id", ondelete="CASCADE"), nullable=False
    )
    # block (requests are refused) | warn (allowed with a recorded exception)
    enforcement: Mapped[str] = mapped_column(String(8), nullable=False, default="block")
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_by: Mapped[uuid.UUID | None] = _user_fk()


# --- Requests, approvals and reviews -------------------------------------------------------------


class AccessRequest(UUIDPrimaryKey, Timestamps, Base):
    __tablename__ = "access_requests"
    __table_args__ = (Index("ix_access_requests_org_status", "organisation_id", "status"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    identity_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("identities.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    # Who asked: an identity (portal) or a console user on their behalf.
    requested_by_identity_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("identities.id", ondelete="SET NULL")
    )
    requested_by_user_id: Mapped[uuid.UUID | None] = _user_fk()
    # role | entitlement
    kind: Mapped[str] = mapped_column(String(12), nullable=False)
    access_role_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("access_roles.id", ondelete="CASCADE")
    )
    entitlement_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("entitlements.id", ondelete="CASCADE")
    )
    justification: Mapped[str] = mapped_column(String(1000), nullable=False)
    duration_days: Mapped[int | None] = mapped_column(Integer)
    # pending | approved | rejected | cancelled | expired | fulfilled
    status: Mapped[str] = mapped_column(String(12), nullable=False, default="pending")
    sod_conflicts: Mapped[list[dict]] = mapped_column(JSONB, nullable=False, default=list)
    current_step: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    decided_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class ApprovalStep(UUIDPrimaryKey, Base):
    """One approval stage of an access or privileged-access request."""

    __tablename__ = "approval_steps"
    __table_args__ = (UniqueConstraint("request_type", "request_id", "step"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    # access | privileged
    request_type: Mapped[str] = mapped_column(String(12), nullable=False)
    request_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), index=True, nullable=False)
    step: Mapped[int] = mapped_column(Integer, nullable=False)
    # manager | app_owner | role_owner | security
    approver_type: Mapped[str] = mapped_column(String(12), nullable=False)
    # Console users who may decide this step (resolved when the step opens).
    approver_user_ids: Mapped[list[str]] = mapped_column(JSONB, nullable=False, default=list)
    # pending | approved | rejected | skipped
    decision: Mapped[str] = mapped_column(String(10), nullable=False, default="pending")
    decided_by: Mapped[uuid.UUID | None] = _user_fk()
    decided_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    comment: Mapped[str | None] = mapped_column(String(500))


class AccessReview(UUIDPrimaryKey, Timestamps, Base):
    """An access certification campaign."""

    __tablename__ = "access_reviews"

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    name: Mapped[str] = mapped_column(String(160), nullable=False)
    # all | department | application | privileged | identity (mover reviews)
    scope: Mapped[str] = mapped_column(String(12), nullable=False)
    scope_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    # manager | app_owner | specific
    reviewer_mode: Mapped[str] = mapped_column(String(10), nullable=False, default="manager")
    reviewer_user_id: Mapped[uuid.UUID | None] = _user_fk()
    # Revoke access the reviewer rejected when the campaign completes.
    auto_revoke: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    # Recurrence in days (90 = quarterly). Null = one-off.
    recurrence_days: Mapped[int | None] = mapped_column(Integer)
    # draft | active | completed | cancelled
    status: Mapped[str] = mapped_column(String(10), nullable=False, default="draft")
    due_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    completed_by: Mapped[uuid.UUID | None] = _user_fk()
    escalated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    reason: Mapped[str | None] = mapped_column(String(300))
    created_by: Mapped[uuid.UUID | None] = _user_fk()


class AccessReviewItem(UUIDPrimaryKey, Base):
    __tablename__ = "access_review_items"
    __table_args__ = (Index("ix_review_items_review_decision", "review_id", "decision"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    review_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("access_reviews.id", ondelete="CASCADE"), nullable=False
    )
    identity_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("identities.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    grant_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("access_grants.id", ondelete="SET NULL")
    )
    entitlement_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("entitlements.id", ondelete="CASCADE"), nullable=False
    )
    # Snapshot of the grant's sources at the start of the campaign.
    sources: Mapped[list[dict]] = mapped_column(JSONB, nullable=False, default=list)
    # Risk hints shown to the reviewer: dormant, privileged, sod_conflict, no_manager, ...
    flags: Mapped[list[str]] = mapped_column(JSONB, nullable=False, default=list)
    reviewer_user_id: Mapped[uuid.UUID | None] = _user_fk()
    # pending | keep | revoke
    decision: Mapped[str] = mapped_column(String(8), nullable=False, default="pending")
    comment: Mapped[str | None] = mapped_column(String(500))
    decided_by: Mapped[uuid.UUID | None] = _user_fk()
    decided_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # What completion did: revoked | kept | needs_rule_change | already_removed
    outcome: Mapped[str | None] = mapped_column(String(20))


# --- Privileged access ---------------------------------------------------------------------------


class PrivilegedRequest(UUIDPrimaryKey, Timestamps, Base):
    """Just-in-time elevation to a privileged role for a limited time."""

    __tablename__ = "privileged_access_requests"
    __table_args__ = (Index("ix_pam_org_status", "organisation_id", "status"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    identity_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("identities.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    access_role_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("access_roles.id", ondelete="CASCADE"), nullable=False
    )
    requested_by_user_id: Mapped[uuid.UUID | None] = _user_fk()
    reason: Mapped[str] = mapped_column(String(1000), nullable=False)
    ticket_ref: Mapped[str | None] = mapped_column(String(80))
    duration_minutes: Mapped[int] = mapped_column(Integer, nullable=False)
    # Two different approvers are needed for critical roles.
    approvals_required: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    approvals: Mapped[list[dict]] = mapped_column(JSONB, nullable=False, default=list)
    # pending | active | expired | revoked | rejected | cancelled
    status: Mapped[str] = mapped_column(String(10), nullable=False, default="pending")
    # standard | break_glass
    kind: Mapped[str] = mapped_column(String(12), nullable=False, default="standard")
    activated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    ends_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    ended_by: Mapped[uuid.UUID | None] = _user_fk()
    end_reason: Mapped[str | None] = mapped_column(String(300))
    # Break-glass use must be reviewed afterwards by someone else.
    post_review_status: Mapped[str | None] = mapped_column(String(12))
    post_reviewed_by: Mapped[uuid.UUID | None] = _user_fk()
    post_review_notes: Mapped[str | None] = mapped_column(String(1000))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class PrivilegedActivity(UUIDPrimaryKey, Base):
    """What happened during an elevation window (sign-ins, actions). Append-only."""

    __tablename__ = "privileged_activity"

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    request_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("privileged_access_requests.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    event: Mapped[str] = mapped_column(String(40), nullable=False)
    details: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    created_at: Mapped[datetime] = _now_col()


class BreakGlassAccount(UUIDPrimaryKey, Timestamps, Base):
    """An emergency identity kept disabled until someone declares an emergency."""

    __tablename__ = "break_glass_accounts"

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    identity_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("identities.id", ondelete="CASCADE"),
        unique=True,
        nullable=False,
    )
    access_role_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("access_roles.id", ondelete="CASCADE"), nullable=False
    )
    label: Mapped[str] = mapped_column(String(120), nullable=False)
    max_minutes: Mapped[int] = mapped_column(Integer, nullable=False, default=240)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_by: Mapped[uuid.UUID | None] = _user_fk()


class ServiceAccount(UUIDPrimaryKey, Timestamps, Base):
    """A machine identity: an OAuth client-credentials client in the engine."""

    __tablename__ = "service_accounts"

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    description: Mapped[str | None] = mapped_column(String(400))
    client_id: Mapped[str] = mapped_column(String(200), nullable=False)
    engine_client_id: Mapped[str | None] = mapped_column(String(64))
    owner_identity_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("identities.id", ondelete="SET NULL")
    )
    scopes: Mapped[list[str]] = mapped_column(JSONB, nullable=False, default=list)
    # active | disabled
    status: Mapped[str] = mapped_column(String(10), nullable=False, default="active")
    secret_rotated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # Rotation is due after this many days.
    rotation_days: Mapped[int] = mapped_column(Integer, nullable=False, default=90)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_by: Mapped[uuid.UUID | None] = _user_fk()


# --- Provisioning and directories ----------------------------------------------------------------


class ProvisioningJob(UUIDPrimaryKey, Timestamps, Base):
    """One idempotent change to push to the engine or an application, with retries."""

    __tablename__ = "provisioning_jobs"
    __table_args__ = (
        Index("ix_prov_jobs_due", "status", "next_attempt_at"),
        Index("ix_prov_jobs_org_created", "organisation_id", "created_at"),
    )

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    identity_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("identities.id", ondelete="CASCADE"), index=True
    )
    application_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("applications.id", ondelete="CASCADE"), index=True
    )
    grant_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("access_grants.id", ondelete="SET NULL")
    )
    # engine | scim | manual
    target: Mapped[str] = mapped_column(String(8), nullable=False)
    # user.create | user.update | user.disable | user.enable | user.delete | user.logout |
    # grant | revoke | account.create | account.update | account.disable | account.delete
    operation: Mapped[str] = mapped_column(String(20), nullable=False)
    payload: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    idempotency_key: Mapped[str | None] = mapped_column(String(120), unique=True)
    # pending | running | succeeded | failed (will retry) | dead (gave up) | awaiting_confirmation
    # | cancelled
    status: Mapped[str] = mapped_column(String(24), nullable=False, default="pending")
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    next_attempt_at: Mapped[datetime] = _now_col()
    last_error: Mapped[str | None] = mapped_column(String(1000))
    result: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # Manual tasks: the application owner confirms the change was made.
    confirmed_by: Mapped[uuid.UUID | None] = _user_fk()
    # Verification read-back (offboarding proof): verified | mismatch | not_possible
    verification: Mapped[str | None] = mapped_column(String(14))
    verified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class ApplicationAccount(UUIDPrimaryKey, Base):
    """The account an identity has inside a provisioned application."""

    __tablename__ = "application_accounts"
    __table_args__ = (UniqueConstraint("application_id", "identity_id"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    application_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("applications.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    identity_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("identities.id", ondelete="SET NULL"), index=True
    )
    external_id: Mapped[str | None] = mapped_column(String(200))
    username: Mapped[str] = mapped_column(String(320), nullable=False)
    # active | disabled | deleted | orphaned (no matching identity)
    status: Mapped[str] = mapped_column(String(10), nullable=False, default="active")
    entitlements: Mapped[list[str]] = mapped_column(JSONB, nullable=False, default=list)
    last_synced_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = _now_col()


class DirectoryConnection(UUIDPrimaryKey, Timestamps, Base):
    __tablename__ = "directory_connections"

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    # active_directory | ldap | entra_id | google_workspace
    kind: Mapped[str] = mapped_column(String(20), nullable=False)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    config: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    secret_encrypted: Mapped[str | None] = mapped_column(Text)
    engine_ref: Mapped[str | None] = mapped_column(String(120))
    # pending | connected | error | disabled
    status: Mapped[str] = mapped_column(String(10), nullable=False, default="pending")
    last_sync_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_result: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    created_by: Mapped[uuid.UUID | None] = _user_fk()


# --- Security events and findings ----------------------------------------------------------------


class SecurityEvent(UUIDPrimaryKey, Base):
    """Authentication and access events collected from the engine."""

    __tablename__ = "security_events"
    __table_args__ = (
        UniqueConstraint("organisation_id", "engine_event_id"),
        Index("ix_security_events_org_time", "organisation_id", "occurred_at"),
        Index("ix_security_events_identity_time", "identity_id", "occurred_at"),
    )

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    engine_event_id: Mapped[str] = mapped_column(String(64), nullable=False)
    identity_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("identities.id", ondelete="SET NULL")
    )
    # login | login_failed | logout | mfa_change | password_change | password_reset |
    # federated_login | service_login | service_login_failed | lockout | token_error
    category: Mapped[str] = mapped_column(String(24), nullable=False)
    engine_type: Mapped[str] = mapped_column(String(48), nullable=False)
    outcome: Mapped[str] = mapped_column(String(8), nullable=False, default="success")
    application_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("applications.id", ondelete="SET NULL")
    )
    client_id: Mapped[str | None] = mapped_column(String(200))
    ip_address: Mapped[str | None] = mapped_column(String(64))
    country: Mapped[str | None] = mapped_column(String(2))
    username: Mapped[str | None] = mapped_column(String(320))
    session_id: Mapped[str | None] = mapped_column(String(64))
    error: Mapped[str | None] = mapped_column(String(120))
    risk_score: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    risk_reasons: Mapped[list[str]] = mapped_column(JSONB, nullable=False, default=list)
    details: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    created_at: Mapped[datetime] = _now_col()


class Finding(UUIDPrimaryKey, Timestamps, Base):
    """An access risk or suspicious activity. A finding is a risk indicator, not proof of
    compromise; only a person escalates it to a confirmed incident."""

    __tablename__ = "findings"
    __table_args__ = (
        Index(
            "uq_findings_open_key",
            "organisation_id",
            "dedupe_key",
            unique=True,
            postgresql_where=text("status IN ('open', 'acknowledged')"),
        ),
        Index("ix_findings_org_status", "organisation_id", "status"),
    )

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    # dormant_identity | orphaned_account | mfa_not_enrolled | privileged_without_mfa |
    # excessive_access | sod_violation | failed_login_burst | new_location | impossible_travel |
    # login_while_deactivated | contractor_expired | provisioning_failure | stale_service_secret |
    # break_glass_used | unreviewed_privileged
    kind: Mapped[str] = mapped_column(String(32), nullable=False)
    severity: Mapped[str] = mapped_column(String(10), nullable=False)
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    description: Mapped[str] = mapped_column(String(1000), nullable=False)
    recommendation: Mapped[str | None] = mapped_column(String(500))
    identity_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("identities.id", ondelete="CASCADE"), index=True
    )
    application_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("applications.id", ondelete="CASCADE")
    )
    dedupe_key: Mapped[str] = mapped_column(String(160), nullable=False)
    evidence: Mapped[dict] = mapped_column(JSONB, nullable=False, default=dict)
    # open | acknowledged | resolved | dismissed | incident
    status: Mapped[str] = mapped_column(String(12), nullable=False, default="open")
    occurrences: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    first_seen_at: Mapped[datetime] = _now_col()
    last_seen_at: Mapped[datetime] = _now_col()
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    resolved_by: Mapped[uuid.UUID | None] = _user_fk()
    resolution_note: Mapped[str | None] = mapped_column(String(1000))


class KnownLocation(UUIDPrimaryKey, Base):
    """Where (network and country) an identity has signed in from before."""

    __tablename__ = "known_locations"
    __table_args__ = (UniqueConstraint("identity_id", "network"),)

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    identity_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("identities.id", ondelete="CASCADE"), nullable=False
    )
    # /24 (IPv4) or /48 (IPv6) network of the address.
    network: Mapped[str] = mapped_column(String(64), nullable=False)
    country: Mapped[str | None] = mapped_column(String(2))
    first_seen_at: Mapped[datetime] = _now_col()
    last_seen_at: Mapped[datetime] = _now_col()
    sign_ins: Mapped[int] = mapped_column(Integer, nullable=False, default=1)


class TrustedDevice(UUIDPrimaryKey, Base):
    """A device registered to an identity (the authenticator app on a phone)."""

    __tablename__ = "trusted_devices"

    organisation_id: Mapped[uuid.UUID] = _org_fk()
    identity_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("identities.id", ondelete="CASCADE"),
        index=True,
        nullable=False,
    )
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    platform: Mapped[str] = mapped_column(String(16), nullable=False)
    # trusted | revoked
    status: Mapped[str] = mapped_column(String(10), nullable=False, default="trusted")
    registered_at: Mapped[datetime] = _now_col()
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class EventCursor(UUIDPrimaryKey, Base):
    """How far the event collector has read each organisation's engine events."""

    __tablename__ = "event_cursors"

    organisation_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("organisations.id", ondelete="CASCADE"),
        unique=True,
        nullable=False,
    )
    last_event_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_run_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_error: Mapped[str | None] = mapped_column(String(500))
