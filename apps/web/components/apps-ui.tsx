"use client";

// Shared pieces for Applications, Roles & permissions and Provisioning.

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  CircleX,
  RotateCw,
  Search,
  ShieldAlert,
  X,
} from "lucide-react";
import Link from "next/link";
import { useDeferredValue, useId, useState, type ReactNode } from "react";
import { CopyField } from "@/components/copy-field";
import { Dialog } from "@/components/dialog";
import { useToast } from "@/components/providers";
import { useOrgKey, useSession } from "@/components/session";
import {
  Badge,
  Button,
  Callout,
  cn,
  EmptyState,
  Field,
  Input,
  Select,
  Skeleton,
  Table,
  Td,
  Textarea,
  Th,
} from "@/components/ui";
import { api, ApiError, errorMessage } from "@/lib/api";
import { formatDateTime, timeAgo } from "@/lib/format";
import {
  APP_HEALTH,
  APP_RISK,
  CONDITION_ATTRIBUTES,
  CONDITION_OPERATORS,
  JOB_OPERATIONS,
  JOB_STATUS,
  PROTOCOLS,
  PROVISIONING_MODES,
} from "@/lib/labels";

// --- Types --------------------------------------------------------------------------------

export type IdentityRef = { id: string; name: string; email: string | null; status?: string };
export type Protocol = "oidc" | "saml" | "bookmark" | "system";

export type AppSummary = {
  id: string;
  name: string;
  description: string | null;
  protocol: Protocol;
  client_id: string;
  status: "active" | "disabled";
  engine_state: string;
  risk_level: string;
  assignment: "open" | "assigned";
  launch_url: string | null;
  provisioning: "none" | "scim" | "manual";
  health: string;
  owner: IdentityRef | null;
  users: number;
  last_tested_at: string | null;
  last_sync_at: string | null;
  created_at: string;
  system: boolean;
};

export type Entitlement = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  privileged: boolean;
  application_id: string;
  holders: number;
};

export type TestCheck = { check: string; ok: boolean; detail: string | null };
export type TestResult = { ok: boolean; checks?: TestCheck[]; error?: string };

export type Connection = {
  issuer: string | null;
  discovery_url: string | null;
  authorization_endpoint: string | null;
  token_endpoint: string | null;
  jwks_uri: string | null;
  end_session_endpoint: string | null;
  saml_metadata_url: string | null;
  saml_sso_url: string | null;
  roles_claim: string;
  pkce: string;
};

export type AppDetail = AppSummary & {
  public_client: boolean;
  redirect_uris: string[];
  post_logout_redirect_uris: string[];
  web_origins: string[];
  saml_acs_url: string | null;
  saml_name_id_format: string;
  has_client_secret: boolean;
  secret_rotated_at: string | null;
  scim_base_url: string | null;
  has_scim_token: boolean;
  last_test_result: TestResult | null;
  entitlements: Entitlement[];
  connection: Connection;
  client_secret?: string;
};

export type Job = {
  id: string;
  target: "engine" | "scim" | "manual" | string;
  operation: string;
  status: string;
  attempts: number;
  last_error: string | null;
  result: Record<string, unknown> | null;
  instruction: string | null;
  verification: "verified" | "mismatch" | null;
  identity: IdentityRef | null;
  application: { id: string; name: string } | null;
  created_at: string;
  completed_at: string | null;
  next_attempt_at: string | null;
  confirmed_by: { id: string; name: string; email: string | null } | null;
};

export type Condition = { attribute: string; operator: string; value: string | string[] | null };

export type RoleEntitlement = {
  id: string;
  key: string;
  name: string;
  privileged: boolean;
  application: { id: string; name: string };
};

export type AccessRole = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  privileged: boolean;
  requires_approval: boolean;
  requestable: boolean;
  max_duration_days: number | null;
  owner: IdentityRef | null;
  entitlements: RoleEntitlement[];
  holders: number;
  created_at: string;
};

export type RoleRule = {
  id: string;
  role_id: string;
  name: string;
  conditions: Condition[];
  enabled: boolean;
  created_at: string;
  role?: { id: string; name: string };
  matching?: number;
};

export type AccessRoleDetail = AccessRole & {
  rules: RoleRule[];
  groups: { id: string; name: string }[];
  direct_assignments: { identity: IdentityRef | null; source: string; expires_at: string | null }[];
};

// --- Labels -------------------------------------------------------------------------------

export const JOB_TARGETS: Record<string, string> = {
  engine: "Sign-in service",
  scim: "Application (automatic)",
  manual: "Manual task",
};

export const ACCOUNT_STATUS: Record<string, { label: string; tone: "success" | "warning" | "neutral" }> = {
  active: { label: "Active", tone: "success" },
  disabled: { label: "Disabled", tone: "warning" },
  deleted: { label: "Deleted", tone: "neutral" },
};

export const ASSIGNMENT_SOURCES: Record<string, string> = {
  direct: "Assigned directly",
  request: "Approved request",
  privileged: "Time-limited elevation",
  mover_hold: "Kept during a job change",
};

const PERMISSION_LABELS: Record<string, string> = {
  "org.read": "See organisation details",
  "org.update": "Change organisation settings",
  "members.read": "See console members",
  "members.manage": "Invite and manage console members",
  "departments.manage": "Manage departments",
  "billing.read": "See billing",
  "billing.manage": "Manage billing and plan",
  "users.read": "See identities",
  "users.create": "Create identities",
  "users.update": "Edit identities",
  "users.suspend": "Suspend and restore identities",
  "users.offboard": "Offboard identities",
  "users.delete": "Delete identities",
  "credentials.reset": "Reset passwords and MFA",
  "groups.manage": "Manage groups",
  "roles.read": "See roles",
  "roles.manage": "Create and change roles and rules",
  "roles.assign": "Assign roles to people",
  "applications.read": "See applications",
  "applications.manage": "Register and change applications",
  "provisioning.manage": "Manage provisioning",
  "directories.manage": "Connect directories",
  "service_accounts.manage": "Manage service accounts",
  "api_keys.manage": "Manage API keys",
  "policies.read": "See security policy",
  "policies.manage": "Change security policy",
  "sessions.read": "See sign-in sessions",
  "sessions.revoke": "End sign-in sessions",
  "findings.read": "See security findings",
  "findings.manage": "Work security findings",
  "keys.manage": "Rotate signing keys",
  "changes.approve": "Approve critical changes",
  "access_requests.create": "Request access",
  "access_requests.approve": "Approve access requests",
  "access_reviews.manage": "Run access reviews",
  "access_reviews.approve": "Decide in access reviews",
  "privileged_access.request": "Request privileged elevation",
  "privileged_access.approve": "Approve privileged elevation",
  "privileged_access.manage": "Manage privileged access",
  "break_glass.use": "Use emergency access",
  "audit_logs.read": "See the audit trail",
  "analytics.read": "See analytics",
  "sandbox.manage": "Manage demo data",
};
export const permissionLabel = (p: string) => PERMISSION_LABELS[p] ?? p;

/** Permissions custom console roles can never hold (the API refuses them). */
export const RESERVED_PERMISSIONS = new Set(["billing.manage", "changes.approve", "break_glass.use"]);

export const attributeLabel = (a: string) =>
  CONDITION_ATTRIBUTES.find((x) => x.value === a)?.label ??
  (a.startsWith("attributes.") ? a.slice(11) : a);
export const operatorLabel = (o: string) => CONDITION_OPERATORS.find((x) => x.value === o)?.label ?? o;

export function describeCondition(c: Condition) {
  const v = Array.isArray(c.value) ? c.value.join(", ") : String(c.value ?? "");
  return `${attributeLabel(c.attribute)} ${operatorLabel(c.operator)} "${v}"`;
}

// --- Validation and errors ----------------------------------------------------------------

/** Mirrors the API's redirect-address rules so mistakes show before saving. */
export function checkUri(raw: string, allowCustomScheme = true): string | null {
  const uri = raw.trim();
  if (!uri) return null;
  if (uri.includes("*")) return "Wildcards are not allowed: add each exact address.";
  if (uri.includes("#")) return "Addresses can't contain a fragment (#).";
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/.exec(uri);
  if (!m) return `Not a full address: ${uri}`;
  const scheme = m[1].toLowerCase();
  if (scheme === "https") return null;
  if (scheme === "http") {
    try {
      const host = new URL(uri).hostname;
      if (host === "localhost" || host === "127.0.0.1") return null;
    } catch {
      /* fall through */
    }
    return `Use https (http is only allowed for localhost): ${uri}`;
  }
  if (allowCustomScheme && /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+$/.test(scheme) && m[2].replace(/^\/\//, "").length > 0) {
    return null; // mobile app scheme, e.g. com.example.app:/callback
  }
  return allowCustomScheme
    ? `Use https, http://localhost, or an app scheme like com.example.app:/callback: ${uri}`
    : `Use https (or http://localhost for testing): ${uri}`;
}

export function checkUris(list: string[], allowCustomScheme = true): string | undefined {
  for (const u of list) {
    const e = checkUri(u, allowCustomScheme);
    if (e) return e;
  }
  return undefined;
}

export const splitLines = (text: string) =>
  text
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/** Field errors from the API, keyed by top-level field name ("redirect_uris.0" → "redirect_uris"). */
export function apiFieldErrors(err: unknown): Record<string, string> {
  if (!(err instanceof ApiError)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(err.fieldErrors())) {
    const key = k.split(".")[0];
    if (!out[key]) out[key] = v;
  }
  return out;
}

// --- Small building blocks ----------------------------------------------------------------

export function Tabs({
  tabs,
  value,
  onChange,
}: {
  tabs: { value: string; label: string; count?: number }[];
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div className="mb-5 overflow-x-auto border-b border-border" role="tablist">
      <div className="flex min-w-max gap-1">
        {tabs.map((t) => (
          <button
            key={t.value}
            type="button"
            role="tab"
            aria-selected={value === t.value}
            onClick={() => onChange(t.value)}
            className={cn(
              "-mb-px border-b-2 px-3 py-2.5 text-sm font-medium transition-colors",
              value === t.value
                ? "border-primary text-fg"
                : "border-transparent text-muted hover:text-fg",
            )}
          >
            {t.label}
            {t.count !== undefined && (
              <span className="ml-1.5 rounded-full bg-surface-2 px-1.5 py-0.5 text-xs text-muted">
                {t.count}
              </span>
            )}
          </button>
        ))}
      </div>
    </div>
  );
}

export function Toggle({
  label,
  help,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  help?: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="flex items-start gap-3">
      <input
        id={id}
        type="checkbox"
        className="mt-0.5 size-4 shrink-0 accent-primary"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <label htmlFor={id} className={cn("text-sm", disabled && "opacity-60")}>
        <span className="font-medium text-fg">{label}</span>
        {help && <span className="mt-0.5 block text-[13px] text-muted">{help}</span>}
      </label>
    </div>
  );
}

export function ProtocolBadge({ protocol, publicClient }: { protocol: string; publicClient?: boolean }) {
  return (
    <Badge tone={protocol === "system" ? "primary" : "neutral"}>
      {PROTOCOLS[protocol] ?? protocol}
      {publicClient ? " · PKCE" : ""}
    </Badge>
  );
}

export function RiskBadge({ risk }: { risk: string }) {
  const r = APP_RISK[risk];
  return <Badge tone={r?.tone ?? "neutral"}>{r ? `${r.label} risk` : risk}</Badge>;
}

export function HealthBadge({ health }: { health: string }) {
  const h = APP_HEALTH[health] ?? APP_HEALTH.unknown;
  return (
    <Badge tone={h.tone} dot>
      {h.label}
    </Badge>
  );
}

export function AppStatusBadge({ app }: { app: Pick<AppSummary, "status" | "engine_state"> }) {
  if (app.status === "disabled") return <Badge tone="neutral">Disabled</Badge>;
  if (app.engine_state === "error") return <Badge tone="critical">Not registered</Badge>;
  if (app.engine_state === "pending") return <Badge tone="info">Setting up</Badge>;
  return <Badge tone="success">Active</Badge>;
}

export const provisioningLabel = (m: string) => PROVISIONING_MODES[m] ?? m;

/** A one-time secret, with the warning that it won't be shown again. */
export function SecretOnce({ label = "Client secret", value }: { label?: string; value: string }) {
  return (
    <div className="space-y-3">
      <Callout tone="warning" icon={<AlertTriangle className="size-4" />} title="Copy this secret now">
        This is the only time it will be shown. Store it in the application&apos;s secure configuration (never
        in code or chat). If it is lost, rotate it to get a new one.
      </Callout>
      <CopyField label={label} value={value} />
    </div>
  );
}

/** Endpoints the application team needs to connect. */
export function ConnectionDetails({ app }: { app: AppDetail }) {
  const c = app.connection;
  const rows: [string, string | null][] =
    app.protocol === "saml"
      ? [
          ["Identity provider metadata URL", c.saml_metadata_url],
          ["Single sign-on URL", c.saml_sso_url],
          ["Entity ID of this application", app.client_id],
          ["Issuer", c.issuer],
        ]
      : app.protocol === "bookmark"
        ? [["Launch address", app.launch_url]]
        : [
            ["Client ID", app.client_id],
            ["Issuer", c.issuer],
            ["Discovery URL", c.discovery_url],
            ["Authorization endpoint", c.authorization_endpoint],
            ["Token endpoint", c.token_endpoint],
            ["Signing keys (JWKS)", c.jwks_uri],
            ["Sign-out endpoint", c.end_session_endpoint],
            ["Roles claim name", c.roles_claim],
          ];
  const shown = rows.filter((r): r is [string, string] => Boolean(r[1]));
  return (
    <div className="space-y-3">
      {app.protocol === "bookmark" && (
        <p className="text-sm text-muted">
          Link-only applications don&apos;t use single sign-on. People open the address from their portal and
          access is tracked here.
        </p>
      )}
      {app.protocol === "oidc" && (
        <p className="text-sm text-muted">
          PKCE: {c.pkce}.{" "}
          {app.public_client
            ? "This is a public client, so it has no secret."
            : "This is a confidential client: it signs in with the client ID and secret."}{" "}
          Entitlement keys arrive in the roles claim.
        </p>
      )}
      {shown.length === 0 ? (
        <Callout tone="info">The sign-in service for this organisation is still being set up.</Callout>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {shown.map(([label, value]) => (
            <CopyField key={label} label={label} value={value} />
          ))}
        </div>
      )}
    </div>
  );
}

export function TestChecks({ result }: { result: TestResult }) {
  if (result.error) {
    return <Callout tone="critical">{result.error}</Callout>;
  }
  const checks = result.checks ?? [];
  if (checks.length === 0) {
    return <p className="text-sm text-muted">Nothing to check for this application.</p>;
  }
  return (
    <ul className="space-y-2">
      {checks.map((c) => (
        <li key={c.check} className="flex items-start gap-2 text-sm">
          {c.ok ? (
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-label="Passed" />
          ) : (
            <CircleX className="mt-0.5 size-4 shrink-0 text-critical" aria-label="Failed" />
          )}
          <span>
            <span className="font-medium">{c.check}</span>
            {c.detail && <span className="block text-[13px] text-muted">{c.detail}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

// --- Identity picker ----------------------------------------------------------------------

type IdentityHit = { id: string; display_name: string; email: string; status: string; job_title: string | null };

export function IdentityPicker({
  id,
  value,
  onChange,
  placeholder = "Search by name or email",
}: {
  id: string;
  value: IdentityRef | null;
  onChange: (v: IdentityRef | null) => void;
  placeholder?: string;
}) {
  const [q, setQ] = useState("");
  const deferred = useDeferredValue(q.trim());
  const results = useQuery({
    queryKey: useOrgKey("identity-search", deferred),
    queryFn: () =>
      api<{ items: IdentityHit[] }>("/identities", {
        query: { q: deferred, page_size: 8, status: "invited,active,suspended,locked" },
      }),
    enabled: deferred.length >= 2,
    placeholderData: keepPreviousData,
  });

  if (value) {
    return (
      <div className="flex h-10 items-center justify-between gap-2 rounded-[var(--radius-control)] border border-border-strong bg-surface px-3 text-sm">
        <span className="min-w-0 truncate">
          <span className="font-medium">{value.name}</span>
          {value.email && <span className="text-muted"> · {value.email}</span>}
        </span>
        <button
          type="button"
          className="rounded p-0.5 text-subtle hover:bg-surface-2 hover:text-fg"
          onClick={() => onChange(null)}
          aria-label="Clear"
        >
          <X className="size-4" />
        </button>
      </div>
    );
  }
  const items = deferred.length >= 2 ? (results.data?.items ?? []) : [];
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-subtle" />
      <Input
        id={id}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={placeholder}
        className="pl-9"
        autoComplete="off"
      />
      {deferred.length >= 2 && (
        <div className="absolute z-10 mt-1 max-h-64 w-full overflow-y-auto rounded-[var(--radius-control)] border border-border bg-surface shadow-lg">
          {results.isError ? (
            <p className="px-3 py-2 text-sm text-critical-text">{errorMessage(results.error)}</p>
          ) : results.isPending ? (
            <p className="px-3 py-2 text-sm text-muted">Searching…</p>
          ) : items.length === 0 ? (
            <p className="px-3 py-2 text-sm text-muted">No one matches &ldquo;{deferred}&rdquo;.</p>
          ) : (
            items.map((i) => (
              <button
                key={i.id}
                type="button"
                className="block w-full px-3 py-2 text-left text-sm hover:bg-surface-2"
                onClick={() => {
                  onChange({ id: i.id, name: i.display_name, email: i.email, status: i.status });
                  setQ("");
                }}
              >
                <span className="font-medium">{i.display_name}</span>
                <span className="block text-xs text-muted">
                  {i.email}
                  {i.job_title ? ` · ${i.job_title}` : ""}
                </span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

export function IdentityLink({ identity }: { identity: IdentityRef | null }) {
  if (!identity) return <span className="text-subtle">—</span>;
  return (
    <Link href={`/identities/${identity.id}`} className="font-medium text-fg hover:text-primary hover:underline">
      {identity.name}
    </Link>
  );
}

// --- Condition builder --------------------------------------------------------------------

/** Editable conditions: the value is a plain string, or a comma list for "is one of". */
export type DraftCondition = { attribute: string; operator: string; value: string };

export const toDraft = (c: Condition): DraftCondition => ({
  attribute: c.attribute,
  operator: c.operator,
  value: Array.isArray(c.value) ? c.value.join(", ") : String(c.value ?? ""),
});

export const fromDraft = (c: DraftCondition): Condition => ({
  attribute: c.attribute,
  operator: c.operator,
  value:
    c.operator === "in"
      ? c.value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : c.value.trim(),
});

export function ConditionBuilder({
  value,
  onChange,
}: {
  value: DraftCondition[];
  onChange: (v: DraftCondition[]) => void;
}) {
  const set = (i: number, patch: Partial<DraftCondition>) =>
    onChange(value.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  return (
    <div className="space-y-2">
      {value.map((c, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
          <span className="w-10 shrink-0 text-xs font-medium text-subtle uppercase">{i === 0 ? "If" : "and"}</span>
          <Select
            aria-label="Attribute"
            value={c.attribute}
            onChange={(e) => set(i, { attribute: e.target.value })}
            className="sm:w-40"
          >
            {CONDITION_ATTRIBUTES.map((a) => (
              <option key={a.value} value={a.value}>
                {a.label}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Operator"
            value={c.operator}
            onChange={(e) => set(i, { operator: e.target.value })}
            className="sm:w-36"
          >
            {CONDITION_OPERATORS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
          <Input
            aria-label="Value"
            value={c.value}
            onChange={(e) => set(i, { value: e.target.value })}
            placeholder={c.operator === "in" ? "Accra, Kumasi, Takoradi" : c.attribute === "identity_type" ? "employee" : "Finance"}
          />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onChange(value.filter((_, j) => j !== i))}
            disabled={value.length === 1}
            aria-label="Remove condition"
          >
            <X className="size-4" />
          </Button>
        </div>
      ))}
      {value.length < 10 && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => onChange([...value, { attribute: "department", operator: "equals", value: "" }])}
        >
          Add condition
        </Button>
      )}
      <p className="text-[13px] text-subtle">
        Everyone must match all conditions. For &ldquo;is one of&rdquo;, separate values with commas. Identity types are
        employee, contractor, student, temporary or service.
      </p>
    </div>
  );
}

// --- Entitlement picker -------------------------------------------------------------------

/** Pick entitlements across every application (loads each application's entitlements). */
export function EntitlementPicker({
  value,
  onChange,
  privilegedRole,
}: {
  value: string[];
  onChange: (ids: string[]) => void;
  privilegedRole: boolean;
}) {
  const orgKey = useOrgKey();
  const [filter, setFilter] = useState("");
  const all = useQuery({
    queryKey: [...orgKey, "entitlement-catalogue"],
    queryFn: async () => {
      const apps = await api<AppSummary[]>("/applications");
      const details = await Promise.all(apps.map((a) => api<AppDetail>(`/applications/${a.id}`)));
      return details.map((d) => ({ id: d.id, name: d.name, entitlements: d.entitlements }));
    },
  });
  if (all.isPending) return <Skeleton className="h-32" />;
  if (all.isError) return <Callout tone="critical">{errorMessage(all.error)}</Callout>;
  const chosen = new Set(value);
  const f = filter.trim().toLowerCase();
  const apps = all.data
    .map((a) => ({
      ...a,
      entitlements: a.entitlements.filter(
        (e) => !f || a.name.toLowerCase().includes(f) || e.name.toLowerCase().includes(f) || e.key.toLowerCase().includes(f),
      ),
    }))
    .filter((a) => a.entitlements.length > 0);
  return (
    <div className="space-y-2">
      <Input
        aria-label="Filter entitlements"
        placeholder="Filter by application or entitlement"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <div className="max-h-72 space-y-3 overflow-y-auto rounded-[var(--radius-control)] border border-border p-3">
        {apps.length === 0 && <p className="text-sm text-muted">No entitlements match.</p>}
        {apps.map((a) => (
          <fieldset key={a.id}>
            <legend className="mb-1 text-xs font-semibold tracking-wide text-muted uppercase">{a.name}</legend>
            <div className="space-y-1.5">
              {a.entitlements.map((e) => {
                const blocked = e.privileged && !privilegedRole;
                return (
                  <label key={e.id} className={cn("flex items-start gap-2 text-sm", blocked && "opacity-60")}>
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 accent-primary"
                      checked={chosen.has(e.id)}
                      disabled={blocked && !chosen.has(e.id)}
                      onChange={(ev) =>
                        onChange(ev.target.checked ? [...value, e.id] : value.filter((x) => x !== e.id))
                      }
                    />
                    <span>
                      {e.name} <code className="text-xs text-subtle">{e.key}</code>
                      {e.privileged && (
                        <Badge tone="high" className="ml-1.5">
                          Privileged
                        </Badge>
                      )}
                      {blocked && (
                        <span className="block text-xs text-subtle">Mark the role privileged to include this.</span>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        ))}
      </div>
      <p className="text-[13px] text-subtle">{value.length} selected</p>
    </div>
  );
}

// --- Access role form ---------------------------------------------------------------------

export function AccessRoleDialog({
  open,
  onClose,
  role,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  role?: AccessRole;
  onSaved?: (r: AccessRoleDetail) => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const [name, setName] = useState(role?.name ?? "");
  const [description, setDescription] = useState(role?.description ?? "");
  const [privileged, setPrivileged] = useState(role?.privileged ?? false);
  const [requiresApproval, setRequiresApproval] = useState(role?.requires_approval ?? true);
  const [requestable, setRequestable] = useState(role?.requestable ?? true);
  const [maxDays, setMaxDays] = useState(role?.max_duration_days ? String(role.max_duration_days) : "");
  const [owner, setOwner] = useState<IdentityRef | null>(role?.owner ?? null);
  const [entIds, setEntIds] = useState<string[]>(role?.entitlements.map((e) => e.id) ?? []);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: name.trim(),
        description: description.trim() || null,
        privileged,
        requires_approval: privileged || requiresApproval,
        requestable,
        max_duration_days: maxDays ? Number(maxDays) : null,
        owner_identity_id: owner?.id ?? null,
        entitlement_ids: entIds,
      };
      return role
        ? api<AccessRoleDetail>(`/access-roles/${role.id}`, { method: "PATCH", body })
        : api<AccessRoleDetail>("/access-roles", { method: "POST", body });
    },
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "access-roles"] });
      queryClient.invalidateQueries({ queryKey: [...orgKey, "access-role", r.id] });
      toast("success", role ? "Role saved. Access is being updated for everyone who holds it." : "Role created.");
      onSaved?.(r);
      onClose();
    },
    onError: (err) => setErrors(apiFieldErrors(err)),
  });

  const days = maxDays ? Number(maxDays) : null;
  const daysInvalid = days !== null && (!Number.isInteger(days) || days < 1 || days > 3650);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      wide
      title={role ? `Edit ${role.name}` : "Create an access role"}
      description="A role is a bundle of application access for a job, such as “Teller” or “HR officer”."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="access-role-form"
            loading={save.isPending}
            disabled={name.trim().length < 2 || daysInvalid}
          >
            {role ? "Save role" : "Create role"}
          </Button>
        </>
      }
    >
      <form
        id="access-role-form"
        className="space-y-4"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          setErrors({});
          save.mutate();
        }}
      >
        {save.isError && <Callout tone="critical">{errorMessage(save.error)}</Callout>}
        <Field label="Name" htmlFor="role-name" error={errors.name}>
          <Input id="role-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Teller" />
        </Field>
        <Field label="Description" htmlFor="role-desc" optional error={errors.description}>
          <Textarea
            id="role-desc"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What this role is for and who should have it."
          />
        </Field>
        <div className="space-y-3 rounded-[var(--radius-control)] border border-border p-3">
          <Toggle
            label="Privileged role"
            help="For admin-level or high-impact access. Always needs approval, can't be given by assignment rules, and is the only way to include privileged entitlements."
            checked={privileged}
            onChange={setPrivileged}
          />
          <Toggle
            label="Requires approval"
            help={privileged ? "Always on for privileged roles." : "Requests go to the approvers before access is given."}
            checked={privileged || requiresApproval}
            disabled={privileged}
            onChange={setRequiresApproval}
          />
          <Toggle
            label="People can request it from the portal"
            help="Shows this role in the employee portal's request catalogue."
            checked={requestable}
            onChange={setRequestable}
          />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Longest time it can be held"
            htmlFor="role-days"
            optional
            error={daysInvalid ? "Enter a whole number of days between 1 and 3650." : errors.max_duration_days}
            hint="In days. Leave empty for no limit. Access ends automatically when the time is up."
          >
            <Input
              id="role-days"
              type="number"
              min={1}
              max={3650}
              value={maxDays}
              onChange={(e) => setMaxDays(e.target.value)}
              invalid={daysInvalid}
            />
          </Field>
          <Field label="Role owner" htmlFor="role-owner" optional hint="Approves requests and reviews who holds it.">
            <IdentityPicker id="role-owner" value={owner} onChange={setOwner} />
          </Field>
        </div>
        <div>
          <p className="mb-1.5 text-sm font-medium">Access included</p>
          <EntitlementPicker value={entIds} onChange={setEntIds} privilegedRole={privileged} />
          {errors.entitlement_ids && <p className="mt-1 text-[13px] text-critical-text">{errors.entitlement_ids}</p>}
        </div>
      </form>
    </Dialog>
  );
}

// --- Provisioning jobs --------------------------------------------------------------------

function JobConfirmDialog({ job, done, onClose }: { job: Job; done: boolean; onClose: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const [note, setNote] = useState("");
  const confirm = useMutation({
    mutationFn: () =>
      api<Job>(`/provisioning/jobs/${job.id}/confirm`, { method: "POST", body: { done, note: note.trim() || null } }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "jobs"] });
      queryClient.invalidateQueries({ queryKey: [...orgKey, "applications"] });
      toast("success", done ? "Marked as done." : "Marked as not done. It will show as failed.");
      onClose();
    },
    onError: (err) => toast("error", errorMessage(err)),
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={done ? "Confirm the change was made" : "Report that it could not be done"}
      description={
        done
          ? "Only confirm once you have made this change in the application yourself. Your name is recorded."
          : "The task will be marked failed so someone can follow up."
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant={done ? "primary" : "danger"}
            loading={confirm.isPending}
            disabled={!done && !note.trim()}
            onClick={() => confirm.mutate()}
          >
            {done ? "Confirm done" : "Could not do it"}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="rounded-[var(--radius-control)] bg-surface-2 p-3 text-sm">
          <p className="font-medium">{JOB_OPERATIONS[job.operation] ?? job.operation}</p>
          <p className="text-muted">
            {job.identity?.name ?? "Unknown person"}
            {job.application ? ` · ${job.application.name}` : ""}
          </p>
          {job.instruction && <p className="mt-1.5">{job.instruction}</p>}
        </div>
        <Field
          label={done ? "Note" : "What went wrong?"}
          htmlFor="job-note"
          optional={done}
          hint={done ? "For example, the account name you used." : undefined}
        >
          <Textarea id="job-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
        </Field>
      </div>
    </Dialog>
  );
}

function JobActions({ job, canConfirm }: { job: Job; canConfirm: boolean }) {
  const { can } = useSession();
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const [confirming, setConfirming] = useState<boolean | null>(null);
  const retry = useMutation({
    mutationFn: () => api<Job>(`/provisioning/jobs/${job.id}/retry`, { method: "POST" }),
    onSuccess: (j) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "jobs"] });
      toast(
        j.status === "succeeded" ? "success" : "error",
        j.status === "succeeded" ? "Done on retry." : `Still not done: ${j.last_error ?? "it will retry again."}`,
      );
    },
    onError: (err) => toast("error", errorMessage(err)),
  });
  const retryable = ["failed", "dead", "pending"].includes(job.status) && can("provisioning.manage");
  const confirmable = job.status === "awaiting_confirmation" && canConfirm;
  if (!retryable && !confirmable) return null;
  return (
    <div className="flex justify-end gap-1">
      {retryable && (
        <Button variant="secondary" size="sm" loading={retry.isPending} onClick={() => retry.mutate()}>
          <RotateCw className="size-3.5" /> Retry
        </Button>
      )}
      {confirmable && (
        <>
          <Button size="sm" onClick={() => setConfirming(true)}>
            Confirm done
          </Button>
          <Button variant="secondary" size="sm" onClick={() => setConfirming(false)}>
            Could not do it
          </Button>
        </>
      )}
      {confirming !== null && <JobConfirmDialog job={job} done={confirming} onClose={() => setConfirming(null)} />}
    </div>
  );
}

export function JobsTable({
  jobs,
  loading,
  showApplication = true,
  canConfirm,
  empty,
}: {
  jobs: Job[];
  loading: boolean;
  showApplication?: boolean;
  /** Whether the viewer may confirm this manual task (provisioning admins or the app owner). */
  canConfirm: (job: Job) => boolean;
  empty?: ReactNode;
}) {
  if (loading) {
    return (
      <div className="space-y-2 p-4">
        <Skeleton className="h-12" />
        <Skeleton className="h-12" />
        <Skeleton className="h-12" />
      </div>
    );
  }
  if (jobs.length === 0) {
    return <>{empty ?? <EmptyState title="No changes to show" />}</>;
  }
  return (
    <Table>
      <thead>
        <tr>
          <Th>Change</Th>
          <Th>Person</Th>
          {showApplication && <Th>Application</Th>}
          <Th>Status</Th>
          <Th>When</Th>
          <Th>
            <span className="sr-only">Actions</span>
          </Th>
        </tr>
      </thead>
      <tbody>
        {jobs.map((j) => {
          const s = JOB_STATUS[j.status] ?? { label: j.status, tone: "neutral" as const };
          return (
            <tr key={j.id}>
              <Td>
                <p className="font-medium">{JOB_OPERATIONS[j.operation] ?? j.operation}</p>
                <p className="text-xs text-subtle">{JOB_TARGETS[j.target] ?? j.target}</p>
                {j.instruction && <p className="mt-1 max-w-sm text-[13px] text-muted">{j.instruction}</p>}
                {j.last_error && j.status !== "succeeded" && (
                  <p className="mt-1 max-w-sm text-[13px] break-words text-critical-text">{j.last_error}</p>
                )}
              </Td>
              <Td>
                <IdentityLink identity={j.identity} />
                {j.identity?.email && <p className="text-xs text-subtle">{j.identity.email}</p>}
              </Td>
              {showApplication && (
                <Td>
                  {j.application ? (
                    <Link href={`/applications/${j.application.id}`} className="hover:text-primary hover:underline">
                      {j.application.name}
                    </Link>
                  ) : (
                    <span className="text-subtle">—</span>
                  )}
                </Td>
              )}
              <Td>
                <div className="flex flex-col items-start gap-1">
                  <Badge tone={s.tone}>{s.label}</Badge>
                  {j.verification === "verified" && (
                    <Badge tone="success">
                      <CheckCircle2 className="size-3" /> Checked afterwards
                    </Badge>
                  )}
                  {j.verification === "mismatch" && (
                    <Badge tone="critical">
                      <ShieldAlert className="size-3" /> Check failed
                    </Badge>
                  )}
                  {j.attempts > 1 && <span className="text-xs text-subtle">{j.attempts} attempts</span>}
                  {j.status === "failed" && j.next_attempt_at && (
                    <span className="text-xs text-subtle">Next try {formatDateTime(j.next_attempt_at)}</span>
                  )}
                  {j.confirmed_by && <span className="text-xs text-subtle">By {j.confirmed_by.name}</span>}
                </div>
              </Td>
              <Td className="text-sm whitespace-nowrap text-muted">
                <span title={formatDateTime(j.created_at)}>{timeAgo(j.created_at)}</span>
              </Td>
              <Td className="text-right">
                <JobActions job={j} canConfirm={canConfirm(j)} />
              </Td>
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}

export function JobsExplainer() {
  return (
    <Callout tone="info" title="How changes reach applications">
      Every change to someone&apos;s account (create, update, disable, remove access) is a job. If an application
      doesn&apos;t answer, the job retries automatically. Removals are read back from the application afterwards to
      prove they really happened, which is your evidence for audits. Applications without automatic provisioning
      get a manual task for their owner to confirm.
    </Callout>
  );
}
