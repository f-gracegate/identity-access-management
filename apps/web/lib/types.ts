export type User = {
  id: string;
  email: string;
  username: string | null;
  full_name: string;
  is_platform_admin: boolean;
  must_change_password: boolean;
  mfa_enabled: boolean;
  email_verified_at: string | null;
  last_login_at: string | null;
  created_at: string;
};

export type MembershipSummary = {
  organisation_id: string;
  organisation_name: string;
  role: string;
  role_label: string;
  permissions: string[];
  require_mfa: boolean;
};

export type Me = {
  user: User;
  memberships: MembershipSummary[];
};

export type LoginResponse = { status: "ok" | "mfa_required"; mfa_token?: string; me?: Me };

export type Organisation = {
  id: string;
  name: string;
  sector: string;
  slug: string | null;
  engine_state: "pending" | "ready" | "error";
  engine_error: string | null;
  industry: string | null;
  size: string | null;
  country: string;
  timezone: string;
  phone: string | null;
  address: string | null;
  website: string | null;
  status: string;
  require_mfa: boolean;
  content_retention_days: number;
  deletion_scheduled_for: string | null;
  created_at: string;
};

export type Member = {
  id: string;
  user_id: string;
  email: string;
  full_name: string;
  role: string;
  role_label: string;
  status: "active" | "suspended";
  department_id: string | null;
  department_name: string | null;
  mfa_enabled: boolean;
  last_login_at: string | null;
  joined_at: string;
  is_you: boolean;
};

export type Invitation = {
  id: string;
  email: string;
  role: string;
  created_at: string;
  expires_at: string;
  invited_by_email: string | null;
};

export type Department = { id: string; name: string; created_at: string };
export type RoleInfo = { value: string; label: string; description?: string; permissions: string[]; custom?: boolean };

export type Page<T> = { items: T[]; total: number; page: number; page_size: number };

export type AuditEntry = {
  id: string;
  action: string;
  actor_label: string | null;
  resource_type: string | null;
  resource_id: string | null;
  details: Record<string, unknown>;
  ip_address: string | null;
  created_at: string;
};

export type Plan = {
  code: string;
  name: string;
  monthly_price_ghs: number | null;
  annual_price_ghs: number | null;
  member_limit: number | null;
  identity_limit: number | null;
  webhooks: boolean;
  features: string[];
};

export type SubscriptionStatus = "trialing" | "active" | "past_due" | "expired" | "cancelled";

export type Subscription = {
  plan: Plan;
  status: SubscriptionStatus;
  billing_period: "monthly" | "annual";
  current_period_end: string | null;
  grace_until: string | null;
  days_left: number | null;
  members_used: number;
  identities: number;
  available_plans: Plan[];
  payment_provider: string;
  has_paid: boolean;
  annual_months_charged: number;
  contact_email: string;
};

export type PaymentChannel = "mobile_money" | "card";

export type Payment = {
  id: string;
  reference: string;
  plan_code: string;
  plan_name: string;
  billing_period: "monthly" | "annual";
  amount_minor: number;
  currency: string;
  channel: PaymentChannel;
  status: "pending" | "success" | "failed" | "abandoned";
  failure_reason: string | null;
  payment_method: { brand?: string; last4?: string; network?: string; phone?: string };
  receipt: string | null;
  credit_days: number;
  period_start: string | null;
  period_end: string | null;
  paid_at: string | null;
  created_at: string;
};

export type CheckoutResult = {
  reference: string;
  authorization_url: string;
  amount_minor: number;
  currency: string;
};

export type PushDevice = {
  id: string;
  platform: "android" | "ios";
  device_name: string | null;
  app_version: string | null;
  enabled: boolean;
  this_device: boolean;
  created_at: string;
  last_seen_at: string;
  last_error: string | null;
};

export type PlatformOrganisation = {
  id: string;
  name: string;
  industry: string | null;
  status: string;
  plan_code: string | null;
  members: number;
  scans_total: number;
  created_at: string;
};

export type AppNotification = {
  id: string;
  kind: string;
  severity: string;
  title: string;
  body: string;
  link: string | null;
  read: boolean;
  created_at: string;
  organisation_id: string | null;
};

export type NotificationList = { items: AppNotification[]; unread: number };

export type Retention = { content_retention_days: number; max_days: number | null };

export type DataExport = {
  id: string;
  status: "ready" | "failed" | "expired";
  size_bytes: number | null;
  sha256: string | null;
  summary: string | null;
  requested_by_name: string | null;
  created_at: string;
  expires_at: string;
};

// --- Scanning ----------------------------------------------------------------------------

// --- Identity and access ---------------------------------------------------------------------

export type IdentityStatus = "invited" | "active" | "suspended" | "locked" | "deactivated";
export type IdentityType = "employee" | "contractor" | "student" | "temporary" | "service";
export type Brief = { id: string; name: string; email: string | null; status?: string } | null;

export type Identity = {
  id: string;
  username: string;
  email: string;
  first_name: string;
  last_name: string;
  display_name: string;
  employee_id: string | null;
  identity_type: IdentityType;
  status: IdentityStatus;
  department: { id: string; name: string } | null;
  job_title: string | null;
  location: string | null;
  manager: Brief;
  source: string;
  mfa_enrolled: boolean;
  passkey_enrolled: boolean;
  mfa_methods: string[];
  privileged: boolean;
  risk_level: string;
  last_login_at: string | null;
  engine_state: "pending" | "synced" | "error";
  start_date: string | null;
  end_date: string | null;
  offboard_at: string | null;
  created_at: string;
};

export type IdentityDetail = Identity & {
  phone: string | null;
  attributes: Record<string, string>;
  external_id: string | null;
  linked_user: { id: string; name: string; email: string | null } | null;
  last_login_ip: string | null;
  suspended_reason: string | null;
  deactivated_at: string | null;
  deactivation_reason: string | null;
  updated_at: string;
  reports?: number;
  temporary_password?: string;
};
