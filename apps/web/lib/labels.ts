// Plain-language labels. People should never have to decode internal identifiers.

export const INDUSTRIES = [
  { value: "fintech", label: "Fintech" },
  { value: "banking", label: "Banking" },
  { value: "financial_services", label: "Financial services" },
  { value: "insurance", label: "Insurance" },
  { value: "education", label: "Education" },
  { value: "healthcare", label: "Healthcare" },
  { value: "technology", label: "Technology" },
  { value: "retail", label: "Retail" },
  { value: "professional_services", label: "Professional services" },
  { value: "manufacturing", label: "Manufacturing" },
  { value: "logistics", label: "Logistics" },
  { value: "ngo", label: "NGO" },
  { value: "other", label: "Other" },
];

export const SECTORS = [
  { value: "sme", label: "Small or medium business" },
  { value: "enterprise", label: "Large enterprise" },
  { value: "bank", label: "Bank" },
  { value: "fintech", label: "Fintech or payment provider" },
  { value: "microfinance", label: "Microfinance or rural bank" },
  { value: "insurance", label: "Insurance" },
  { value: "school", label: "School" },
  { value: "university", label: "University" },
  { value: "hospital", label: "Hospital or clinic" },
  { value: "government", label: "Government institution" },
  { value: "ngo", label: "NGO" },
  { value: "other", label: "Other" },
];

export const SIZES = ["1-10", "11-50", "51-200", "201-500", "500+"];

export type Tone = "neutral" | "info" | "success" | "warning" | "high" | "critical" | "primary";

export const SEVERITY_TONE: Record<string, Tone> = {
  critical: "critical",
  high: "high",
  medium: "warning",
  low: "info",
  info: "neutral",
};
export const SEVERITIES = [
  { value: "critical", label: "Critical" },
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Low" },
];
export const severityLabel = (s: string) => SEVERITIES.find((x) => x.value === s)?.label ?? s;

// --- Identities ------------------------------------------------------------------------------

export const IDENTITY_STATUS: Record<string, { label: string; tone: Tone; help: string }> = {
  invited: { label: "Invited", tone: "info", help: "Account created; the person has not signed in yet." },
  active: { label: "Active", tone: "success", help: "Can sign in." },
  suspended: { label: "Suspended", tone: "warning", help: "Sign-in blocked; access kept for when they return." },
  locked: { label: "Locked", tone: "high", help: "Locked by the sign-in service after repeated failures." },
  deactivated: { label: "Offboarded", tone: "neutral", help: "Account disabled and access removed." },
};

export const IDENTITY_TYPES: Record<string, string> = {
  employee: "Employee",
  contractor: "Contractor",
  student: "Student",
  temporary: "Temporary staff",
  service: "Service / emergency",
};

export const IDENTITY_SOURCES: Record<string, string> = {
  manual: "Added in the console",
  import: "CSV import",
  api: "Enterprise API",
  scim: "SCIM (HR or identity provider)",
  ldap: "Active Directory / LDAP",
  entra_id: "Microsoft Entra ID",
  google_workspace: "Google Workspace",
};

export const MFA_METHODS: Record<string, string> = {
  otp: "Authenticator app",
  webauthn: "Security key",
  "webauthn-passwordless": "Passkey",
  password: "Password",
};

export const CONDITION_ATTRIBUTES = [
  { value: "department", label: "Department" },
  { value: "location", label: "Location" },
  { value: "identity_type", label: "Identity type" },
  { value: "job_title", label: "Job title" },
  { value: "employee_id", label: "Employee ID" },
];
export const CONDITION_OPERATORS = [
  { value: "equals", label: "is" },
  { value: "not_equals", label: "is not" },
  { value: "in", label: "is one of" },
  { value: "contains", label: "contains" },
  { value: "starts_with", label: "starts with" },
];

// --- Applications ----------------------------------------------------------------------------

export const PROTOCOLS: Record<string, string> = {
  oidc: "OpenID Connect",
  saml: "SAML 2.0",
  bookmark: "Link only",
  system: "Built in",
};
export const APP_RISK: Record<string, { label: string; tone: Tone; help: string }> = {
  low: { label: "Low", tone: "success", help: "Little sensitive data." },
  standard: { label: "Standard", tone: "neutral", help: "Ordinary business data." },
  high: { label: "High", tone: "high", help: "Sensitive data or money movement: security approves access." },
  critical: { label: "Critical", tone: "critical", help: "Core systems: privileged access needs two approvers." },
};
export const APP_HEALTH: Record<string, { label: string; tone: Tone }> = {
  unknown: { label: "Not tested", tone: "neutral" },
  healthy: { label: "Healthy", tone: "success" },
  degraded: { label: "Retrying", tone: "warning" },
  failing: { label: "Failing", tone: "critical" },
};
export const PROVISIONING_MODES: Record<string, string> = {
  none: "Sign-in only",
  scim: "Automatic (SCIM)",
  manual: "Manual tasks for the owner",
};
export const JOB_STATUS: Record<string, { label: string; tone: Tone }> = {
  pending: { label: "Queued", tone: "info" },
  running: { label: "Running", tone: "info" },
  succeeded: { label: "Done", tone: "success" },
  failed: { label: "Retrying", tone: "warning" },
  dead: { label: "Failed", tone: "critical" },
  awaiting_confirmation: { label: "Waiting for owner", tone: "warning" },
  cancelled: { label: "Superseded", tone: "neutral" },
};
export const JOB_OPERATIONS: Record<string, string> = {
  "user.upsert": "Create or update sign-in account",
  "user.disable": "Disable account and end sessions",
  "user.enable": "Re-enable account",
  "user.logout": "End sessions",
  "user.delete": "Delete sign-in account",
  "user.actions": "Require set-up steps",
  grant: "Grant access",
  revoke: "Remove access",
  "account.upsert": "Create or update app account",
  "account.update": "Update app account",
  "account.disable": "Disable app account",
  "account.delete": "Delete app account",
};

// --- Governance ------------------------------------------------------------------------------

export const REQUEST_STATUS: Record<string, { label: string; tone: Tone }> = {
  pending: { label: "Waiting for approval", tone: "warning" },
  approved: { label: "Approved", tone: "info" },
  fulfilled: { label: "Granted", tone: "success" },
  rejected: { label: "Rejected", tone: "critical" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  expired: { label: "Expired", tone: "neutral" },
};
export const APPROVER_TYPES: Record<string, string> = {
  manager: "Manager",
  app_owner: "Application owner",
  role_owner: "Role owner",
  security: "Security team",
};
export const REVIEW_STATUS: Record<string, { label: string; tone: Tone }> = {
  draft: { label: "Draft", tone: "neutral" },
  active: { label: "In progress", tone: "info" },
  completed: { label: "Completed", tone: "success" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};
export const REVIEW_FLAGS: Record<string, string> = {
  privileged: "Privileged",
  dormant: "Dormant",
  no_manager: "No manager",
  exception: "Exception",
  unused: "Unused",
  ending_soon: "Ending soon",
};
export const PAM_STATUS: Record<string, { label: string; tone: Tone }> = {
  pending: { label: "Waiting for approval", tone: "warning" },
  active: { label: "Active", tone: "high" },
  expired: { label: "Ended (time limit)", tone: "neutral" },
  revoked: { label: "Ended early", tone: "neutral" },
  rejected: { label: "Rejected", tone: "critical" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

// --- Security --------------------------------------------------------------------------------

export const FINDING_STATUS: Record<string, { label: string; tone: Tone }> = {
  open: { label: "Open", tone: "warning" },
  acknowledged: { label: "Acknowledged", tone: "info" },
  resolved: { label: "Resolved", tone: "success" },
  dismissed: { label: "Dismissed", tone: "neutral" },
  incident: { label: "Confirmed incident", tone: "critical" },
};
export const EVENT_CATEGORIES: Record<string, string> = {
  login: "Signed in",
  login_failed: "Failed sign-in",
  logout: "Signed out",
  token: "Token issued",
  token_error: "Token refused",
  mfa_change: "MFA changed",
  password_change: "Password changed",
  password_reset: "Password reset",
  federated_login: "Signed in with external provider",
  service_login: "Service account authenticated",
  service_login_failed: "Service account refused",
  lockout: "Locked out",
  other: "Other",
};
export const RISK_REASONS: Record<string, string> = {
  new_network: "New network",
  unexpected_country: "Unexpected country",
  impossible_travel: "Impossible travel",
  deactivated_identity: "Offboarded identity",
  dormant_reactivated: "Dormant account active again",
  privileged_off_hours: "Privileged, outside hours",
};
export const CHANGE_KINDS: Record<string, string> = {
  policy_change: "Security policy change",
  console_role_grant: "Sensitive console role",
  signing_key_rotation: "Signing key rotation",
};

export const WEBHOOK_EVENTS: { value: string; label: string }[] = [
  { value: "identity.created", label: "Identity created (joiner)" },
  { value: "identity.updated", label: "Identity changed (mover)" },
  { value: "identity.suspended", label: "Identity suspended" },
  { value: "identity.offboarded", label: "Identity offboarded (leaver)" },
  { value: "access.granted", label: "Access granted" },
  { value: "access.revoked", label: "Access revoked" },
  { value: "access_request.decided", label: "Access request decided" },
  { value: "access_review.completed", label: "Access review completed" },
  { value: "privileged_access.activated", label: "Privileged elevation started" },
  { value: "break_glass.activated", label: "Emergency access used" },
  { value: "finding.created", label: "High or critical finding" },
];

// --- Audit -----------------------------------------------------------------------------------

export const AUDIT_ACTIONS: Record<string, string> = {
  "auth.login": "Signed in to the console",
  "auth.login_failed": "Failed console sign-in",
  "auth.mfa_failed": "Failed MFA code",
  "auth.logout": "Signed out",
  "auth.refresh_reuse_detected": "Session ended: token reuse detected",
  "user.registered": "Console account created",
  "user.seeded": "Administrator account created",
  "user.password_changed": "Password changed",
  "user.mfa_enabled": "MFA turned on",
  "user.mfa_disabled": "MFA turned off",
  "organisation.created": "Organisation created",
  "organisation.updated": "Organisation settings changed",
  "member.invited": "Console member invited",
  "member.joined": "Console member joined",
  "member.updated": "Console member changed",
  "member.removed": "Console member removed",
  "identity.created": "Identity created",
  "identity.imported": "Identities imported",
  "identity.updated": "Identity changed",
  "identity.suspended": "Identity suspended",
  "identity.restored": "Identity restored",
  "identity.offboarded": "Identity offboarded",
  "identity.offboard_scheduled": "Offboarding scheduled",
  "identity.unlocked": "Lockout cleared",
  "identity.mfa_reset": "MFA reset",
  "identity.password_reset": "Password reset",
  "identity.sessions_revoked": "All sessions ended",
  "identity.session_revoked": "Session ended",
  "identity.role_assigned": "Role assigned",
  "identity.role_removed": "Role removed",
  "identity.entitlement_granted": "Access exception granted",
  "identity.entitlement_removed": "Access exception removed",
  "application.created": "Application registered",
  "application.updated": "Application changed",
  "application.trust_changed": "Application trust settings changed",
  "application.deleted": "Application deleted",
  "application.secret_rotated": "Client secret rotated",
  "access_role.created": "Role created",
  "access_role.updated": "Role changed",
  "access_role.deleted": "Role deleted",
  "access_request.created": "Access requested",
  "access_request.approved": "Access request approved",
  "access_request.rejected": "Access request rejected",
  "access_review.created": "Access review created",
  "access_review.completed": "Access review completed",
  "privileged_access.requested": "Elevation requested",
  "privileged_access.approved": "Elevation approved",
  "privileged_access.revoked": "Elevation ended",
  "break_glass.activated": "Emergency access activated",
  "policy.updated": "Security policy changed",
  "change.requested": "Critical change requested",
  "change.approved": "Critical change approved",
  "change.rejected": "Critical change rejected",
  "change.self_approved": "Critical change self-approved",
  "api_key.created": "API key created",
  "api_key.revoked": "API key revoked",
  "webhook.created": "Webhook added",
  "webhook.deleted": "Webhook removed",
  "directory.created": "Directory connected",
  "directory.synced": "Directory synchronised",
  "service_account.created": "Service account created",
  "service_account.rotated": "Service account secret rotated",
  "billing.payment_succeeded": "Payment received",
};

export const auditLabel = (a: string) => AUDIT_ACTIONS[a] ?? a.replaceAll("_", " ").replaceAll(".", ": ");
