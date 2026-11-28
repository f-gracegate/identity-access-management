"""Console roles and permissions, enforced by the API on every request.

These govern who may administer the organisation in this console. What employees may do
inside business applications is governed separately by access roles and entitlements.

Organisations can also define custom console roles from the same permission catalogue.
Granting the owner or security-administrator roles needs a second administrator's approval.
"""

from enum import StrEnum


class Role(StrEnum):
    OWNER = "owner"
    IDENTITY_ADMIN = "identity_admin"
    SECURITY_ADMIN = "security_admin"
    APP_ADMIN = "app_admin"
    MANAGER = "manager"
    AUDITOR = "auditor"
    VIEWER = "viewer"


ROLE_LABELS = {
    Role.OWNER: "Organisation Owner",
    Role.IDENTITY_ADMIN: "Identity Administrator",
    Role.SECURITY_ADMIN: "Security Administrator",
    Role.APP_ADMIN: "Application Administrator",
    Role.MANAGER: "Department Manager",
    Role.AUDITOR: "Auditor",
    Role.VIEWER: "Read-only Viewer",
}

ROLE_DESCRIPTIONS = {
    Role.OWNER: "Everything, including billing, ownership and deleting the organisation.",
    Role.IDENTITY_ADMIN: "Creates, changes, suspends and offboards identities; assigns access.",
    Role.SECURITY_ADMIN: "Security policy, MFA, sessions, findings, privileged access and keys.",
    Role.APP_ADMIN: "Registers applications, SSO settings, provisioning and directories.",
    Role.MANAGER: "Approves requests and reviews access for the people they manage.",
    Role.AUDITOR: "Reads everything, including the audit trail. Changes nothing.",
    Role.VIEWER: "Reads the directory, applications and dashboards.",
}

# Roles whose grant needs dual approval.
SENSITIVE_ROLES = {Role.OWNER, Role.SECURITY_ADMIN}


class Perm(StrEnum):
    ORG_READ = "org.read"
    ORG_UPDATE = "org.update"
    MEMBERS_READ = "members.read"
    MEMBERS_MANAGE = "members.manage"
    DEPARTMENTS_MANAGE = "departments.manage"
    BILLING_READ = "billing.read"
    BILLING_MANAGE = "billing.manage"
    # Identities
    USERS_READ = "users.read"
    USERS_CREATE = "users.create"
    USERS_UPDATE = "users.update"
    USERS_SUSPEND = "users.suspend"
    USERS_OFFBOARD = "users.offboard"
    USERS_DELETE = "users.delete"
    CREDENTIALS_RESET = "credentials.reset"
    GROUPS_MANAGE = "groups.manage"
    # Roles and access
    ROLES_READ = "roles.read"
    ROLES_MANAGE = "roles.manage"
    ROLES_ASSIGN = "roles.assign"
    # Applications and integrations
    APPLICATIONS_READ = "applications.read"
    APPLICATIONS_MANAGE = "applications.manage"
    PROVISIONING_MANAGE = "provisioning.manage"
    DIRECTORIES_MANAGE = "directories.manage"
    SERVICE_ACCOUNTS_MANAGE = "service_accounts.manage"
    API_KEYS_MANAGE = "api_keys.manage"
    # Security
    POLICIES_READ = "policies.read"
    POLICIES_MANAGE = "policies.manage"
    SESSIONS_READ = "sessions.read"
    SESSIONS_REVOKE = "sessions.revoke"
    FINDINGS_READ = "findings.read"
    FINDINGS_MANAGE = "findings.manage"
    KEYS_MANAGE = "keys.manage"
    CHANGES_APPROVE = "changes.approve"
    # Governance
    ACCESS_REQUESTS_CREATE = "access_requests.create"
    ACCESS_REQUESTS_APPROVE = "access_requests.approve"
    ACCESS_REVIEWS_MANAGE = "access_reviews.manage"
    ACCESS_REVIEWS_APPROVE = "access_reviews.approve"
    PRIVILEGED_ACCESS_REQUEST = "privileged_access.request"
    PRIVILEGED_ACCESS_APPROVE = "privileged_access.approve"
    PRIVILEGED_ACCESS_MANAGE = "privileged_access.manage"
    BREAK_GLASS_USE = "break_glass.use"
    # Visibility
    AUDIT_LOGS_READ = "audit_logs.read"
    ANALYTICS_READ = "analytics.read"
    # Development sandboxes: demo data.
    SANDBOX_MANAGE = "sandbox.manage"


PERMISSION_GROUPS: dict[str, list[Perm]] = {
    "Organisation": [
        Perm.ORG_READ,
        Perm.ORG_UPDATE,
        Perm.MEMBERS_READ,
        Perm.MEMBERS_MANAGE,
        Perm.DEPARTMENTS_MANAGE,
        Perm.BILLING_READ,
        Perm.BILLING_MANAGE,
    ],
    "Identities": [
        Perm.USERS_READ,
        Perm.USERS_CREATE,
        Perm.USERS_UPDATE,
        Perm.USERS_SUSPEND,
        Perm.USERS_OFFBOARD,
        Perm.USERS_DELETE,
        Perm.CREDENTIALS_RESET,
        Perm.GROUPS_MANAGE,
    ],
    "Roles and access": [Perm.ROLES_READ, Perm.ROLES_MANAGE, Perm.ROLES_ASSIGN],
    "Applications": [
        Perm.APPLICATIONS_READ,
        Perm.APPLICATIONS_MANAGE,
        Perm.PROVISIONING_MANAGE,
        Perm.DIRECTORIES_MANAGE,
        Perm.SERVICE_ACCOUNTS_MANAGE,
        Perm.API_KEYS_MANAGE,
    ],
    "Security": [
        Perm.POLICIES_READ,
        Perm.POLICIES_MANAGE,
        Perm.SESSIONS_READ,
        Perm.SESSIONS_REVOKE,
        Perm.FINDINGS_READ,
        Perm.FINDINGS_MANAGE,
        Perm.KEYS_MANAGE,
        Perm.CHANGES_APPROVE,
    ],
    "Governance": [
        Perm.ACCESS_REQUESTS_CREATE,
        Perm.ACCESS_REQUESTS_APPROVE,
        Perm.ACCESS_REVIEWS_MANAGE,
        Perm.ACCESS_REVIEWS_APPROVE,
        Perm.PRIVILEGED_ACCESS_REQUEST,
        Perm.PRIVILEGED_ACCESS_APPROVE,
        Perm.PRIVILEGED_ACCESS_MANAGE,
        Perm.BREAK_GLASS_USE,
    ],
    "Visibility": [Perm.AUDIT_LOGS_READ, Perm.ANALYTICS_READ, Perm.SANDBOX_MANAGE],
}

_ALL = frozenset(Perm)
_READ = frozenset(
    {
        Perm.ORG_READ,
        Perm.MEMBERS_READ,
        Perm.USERS_READ,
        Perm.ROLES_READ,
        Perm.APPLICATIONS_READ,
        Perm.POLICIES_READ,
        Perm.SESSIONS_READ,
        Perm.FINDINGS_READ,
        Perm.ANALYTICS_READ,
    }
)

ROLE_PERMISSIONS: dict[Role, frozenset[Perm]] = {
    Role.OWNER: _ALL,
    Role.IDENTITY_ADMIN: _READ
    | {
        Perm.DEPARTMENTS_MANAGE,
        Perm.USERS_CREATE,
        Perm.USERS_UPDATE,
        Perm.USERS_SUSPEND,
        Perm.USERS_OFFBOARD,
        Perm.CREDENTIALS_RESET,
        Perm.GROUPS_MANAGE,
        Perm.ROLES_MANAGE,
        Perm.ROLES_ASSIGN,
        Perm.SESSIONS_REVOKE,
        Perm.ACCESS_REQUESTS_CREATE,
        Perm.ACCESS_REQUESTS_APPROVE,
        Perm.ACCESS_REVIEWS_MANAGE,
        Perm.ACCESS_REVIEWS_APPROVE,
        Perm.PRIVILEGED_ACCESS_REQUEST,
        Perm.SANDBOX_MANAGE,
    },
    Role.SECURITY_ADMIN: _READ
    | {
        Perm.USERS_SUSPEND,
        Perm.CREDENTIALS_RESET,
        Perm.SESSIONS_REVOKE,
        Perm.POLICIES_MANAGE,
        Perm.FINDINGS_MANAGE,
        Perm.KEYS_MANAGE,
        Perm.CHANGES_APPROVE,
        Perm.ACCESS_REQUESTS_APPROVE,
        Perm.ACCESS_REVIEWS_MANAGE,
        Perm.ACCESS_REVIEWS_APPROVE,
        Perm.PRIVILEGED_ACCESS_REQUEST,
        Perm.PRIVILEGED_ACCESS_APPROVE,
        Perm.PRIVILEGED_ACCESS_MANAGE,
        Perm.BREAK_GLASS_USE,
        Perm.AUDIT_LOGS_READ,
        Perm.SERVICE_ACCOUNTS_MANAGE,
    },
    Role.APP_ADMIN: _READ
    | {
        Perm.APPLICATIONS_MANAGE,
        Perm.PROVISIONING_MANAGE,
        Perm.DIRECTORIES_MANAGE,
        Perm.SERVICE_ACCOUNTS_MANAGE,
        Perm.API_KEYS_MANAGE,
        Perm.ACCESS_REQUESTS_CREATE,
        Perm.ACCESS_REVIEWS_APPROVE,
        Perm.PRIVILEGED_ACCESS_REQUEST,
        Perm.SANDBOX_MANAGE,
    },
    Role.MANAGER: frozenset(
        {
            Perm.ORG_READ,
            Perm.USERS_READ,
            Perm.ROLES_READ,
            Perm.APPLICATIONS_READ,
            Perm.ACCESS_REQUESTS_CREATE,
            Perm.ACCESS_REQUESTS_APPROVE,
            Perm.ACCESS_REVIEWS_APPROVE,
            Perm.PRIVILEGED_ACCESS_REQUEST,
            Perm.PRIVILEGED_ACCESS_APPROVE,
        }
    ),
    Role.AUDITOR: _READ | {Perm.AUDIT_LOGS_READ, Perm.BILLING_READ},
    Role.VIEWER: frozenset(
        {
            Perm.ORG_READ,
            Perm.USERS_READ,
            Perm.ROLES_READ,
            Perm.APPLICATIONS_READ,
            Perm.ANALYTICS_READ,
        }
    ),
}

# Enterprise API key scopes and the permissions each grants.
API_SCOPES: dict[str, frozenset[Perm]] = {
    "identities:read": frozenset({Perm.USERS_READ, Perm.ROLES_READ, Perm.APPLICATIONS_READ}),
    "identities:write": frozenset(
        {
            Perm.USERS_READ,
            Perm.USERS_CREATE,
            Perm.USERS_UPDATE,
            Perm.USERS_SUSPEND,
            Perm.USERS_OFFBOARD,
        }
    ),
    "access:read": frozenset({Perm.ROLES_READ, Perm.APPLICATIONS_READ, Perm.USERS_READ}),
    "access:write": frozenset({Perm.ROLES_READ, Perm.ROLES_ASSIGN, Perm.USERS_READ}),
    "audit:read": frozenset({Perm.AUDIT_LOGS_READ, Perm.FINDINGS_READ}),
    "scim": frozenset(
        {
            Perm.USERS_READ,
            Perm.USERS_CREATE,
            Perm.USERS_UPDATE,
            Perm.USERS_SUSPEND,
            Perm.USERS_OFFBOARD,
            Perm.GROUPS_MANAGE,
        }
    ),
}


def is_system_role(role: str) -> bool:
    return role in Role._value2member_map_


def permissions_for(role: str, custom: dict[str, list[str]] | None = None) -> frozenset[Perm]:
    """Permissions of a system role, or of a custom role (``custom`` maps key -> perms)."""
    try:
        return ROLE_PERMISSIONS[Role(role)]
    except ValueError:
        pass
    if custom and role in custom:
        return frozenset(Perm(p) for p in custom[role] if p in Perm._value2member_map_)
    return frozenset()


def can_assign_role(actor_role: str, target_role: str) -> bool:
    """Only owners grant or remove the owner role; identity admins manage the others."""
    if actor_role == Role.OWNER:
        return True
    if actor_role == Role.IDENTITY_ADMIN:
        return target_role not in (Role.OWNER, Role.SECURITY_ADMIN)
    return False


def role_label(role: str, custom_names: dict[str, str] | None = None) -> str:
    try:
        return ROLE_LABELS[Role(role)]
    except ValueError:
        return (custom_names or {}).get(role, role.replace("_", " ").title())
