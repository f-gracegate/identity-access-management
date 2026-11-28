"use client";

// Shared pieces for the security area: dashboard, findings, sign-in activity, audit and
// authentication policy. Types mirror the plain dicts returned by the FastAPI routers.

import { useQuery } from "@tanstack/react-query";
import { CircleAlert, LoaderCircle } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { Dialog } from "@/components/dialog";
import { useOrgKey } from "@/components/session";
import { Badge, Button, Callout, EmptyState, Field, Input, Skeleton, Table, Td, Th, cn } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { FINDING_STATUS, RISK_REASONS, SEVERITY_TONE, severityLabel } from "@/lib/labels";

// --- Types -----------------------------------------------------------------------------------

export type Person = { id: string; name: string; email: string | null } | null;
export type IdentityRef = { id: string; name: string; email: string | null; status?: string } | null;
export type AppRef = { id: string; name: string; protocol: string; risk_level: string } | null;

export type Finding = {
  id: string;
  kind: string;
  kind_label: string;
  severity: string;
  title: string;
  description: string | null;
  recommendation: string | null;
  status: string;
  occurrences: number;
  identity: IdentityRef;
  application: AppRef;
  evidence: Record<string, unknown> | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
  resolved_at: string | null;
  resolved_by: Person;
  resolution_note: string | null;
  is_incident: boolean;
};

export type SignInEvent = {
  id: string;
  category: string;
  type: string | null;
  outcome: string | null;
  identity: IdentityRef;
  application: AppRef;
  client_id: string | null;
  ip_address: string | null;
  country: string | null;
  username: string | null;
  error: string | null;
  risk_score: number | null;
  risk_reasons: string[] | null;
  details: Record<string, unknown> | null;
  occurred_at: string;
};

export type ChangeApproval = {
  id: string;
  kind: string;
  summary: string;
  payload: Record<string, unknown>;
  status: string;
  requested_by: Person;
  decided_by: Person;
  decided_at: string | null;
  decision_comment: string | null;
  result: unknown;
  created_at: string;
  expires_at: string | null;
  can_decide: boolean;
};

export type MfaAdoptionRow = {
  department: string;
  people: number;
  enrolled: number;
  passkeys: number;
  adoption: number;
};

export type TrendPoint = { date: string; sign_ins: number; failed: number; risky: number };

// --- Labels (local to this area) ---------------------------------------------------------------

export const FINDING_KINDS: Record<string, string> = {
  dormant_identity: "Dormant identity",
  orphaned_account: "Orphaned account",
  mfa_not_enrolled: "MFA not set up",
  privileged_without_mfa: "Privileged access without MFA",
  excessive_access: "Excessive access",
  unused_access: "Unused access",
  sod_violation: "Separation-of-duties conflict",
  failed_login_burst: "Repeated failed sign-ins",
  new_location: "Sign-in from a new network",
  unexpected_country: "Sign-in from an unexpected country",
  impossible_travel: "Impossible travel",
  login_while_deactivated: "Sign-in by an offboarded identity",
  privileged_off_hours: "Privileged sign-in outside expected hours",
  provisioning_failure: "Provisioning failure",
  stale_service_secret: "Service account secret overdue for rotation",
  break_glass_used: "Emergency access used",
  no_manager: "No active manager",
  account_locked: "Account locked after failed sign-ins",
  review_overdue: "Access review overdue",
};

export const CHANGE_STATUS: Record<string, { label: string; tone: "warning" | "success" | "critical" | "neutral" | "info" }> = {
  pending: { label: "Waiting for approval", tone: "warning" },
  approved: { label: "Approved and applied", tone: "success" },
  applied: { label: "Applied", tone: "success" },
  rejected: { label: "Rejected", tone: "critical" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  expired: { label: "Expired", tone: "neutral" },
  failed: { label: "Failed", tone: "critical" },
};

/** "password_min_length" → "Password min length" for anything we have no label for. */
export function humanize(key: string): string {
  const s = key.replaceAll("_", " ").replaceAll(".", " ").trim();
  return s ? s[0].toUpperCase() + s.slice(1) : key;
}

// --- Small display pieces ----------------------------------------------------------------------

export function SeverityBadge({ severity }: { severity: string }) {
  return (
    <Badge tone={SEVERITY_TONE[severity] ?? "neutral"} dot>
      {severityLabel(severity)}
    </Badge>
  );
}

export function FindingStatusBadge({ status }: { status: string }) {
  const s = FINDING_STATUS[status] ?? { label: humanize(status), tone: "neutral" as const };
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

export function RiskScore({ score, reasons }: { score: number | null; reasons: string[] | null }) {
  const value = score ?? 0;
  const tone = value >= 75 ? "critical" : value >= 50 ? "high" : value >= 25 ? "warning" : "neutral";
  return (
    <div className="flex flex-col gap-1">
      <Badge tone={tone} className="w-fit">
        {value}
      </Badge>
      {reasons && reasons.length > 0 && (
        <span className="text-xs text-muted">{reasons.map((r) => RISK_REASONS[r] ?? humanize(r)).join(", ")}</span>
      )}
    </div>
  );
}

function formatValue(value: unknown): ReactNode {
  if (value === null || value === undefined || value === "") return <span className="text-subtle">—</span>;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return value.toLocaleString("en-GB");
  if (typeof value === "string") {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return formatDateTime(value);
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-subtle">None</span>;
    if (value.every((v) => typeof v !== "object" || v === null)) return value.map(String).join(", ");
    return (
      <ul className="space-y-1">
        {value.map((v, i) => (
          <li key={i} className="rounded-md bg-surface-2 px-2 py-1">
            {formatValue(v)}
          </li>
        ))}
      </ul>
    );
  }
  if (typeof value === "object") return <KeyValues data={value as Record<string, unknown>} nested />;
  return String(value);
}

/** Render a JSON object as readable label/value pairs (evidence, audit details, payloads). */
export function KeyValues({ data, nested }: { data: Record<string, unknown> | null | undefined; nested?: boolean }) {
  const entries = Object.entries(data ?? {});
  if (!entries.length) return <p className="text-sm text-subtle">No details recorded.</p>;
  return (
    <dl className={cn("grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[minmax(8rem,auto)_1fr]", nested && "text-[13px]")}>
      {entries.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-subtle">{humanize(k)}</dt>
          <dd className="min-w-0 break-words text-fg">{formatValue(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

// --- Engine status -----------------------------------------------------------------------------

export function EngineStatus({ state, error }: { state: string; error: string | null }) {
  if (state === "ready") return null;
  if (state === "error") {
    return (
      <Callout tone="critical" icon={<CircleAlert className="size-4" />} title="The sign-in service could not be set up">
        {error || "Something went wrong while preparing your sign-in service."} We retry automatically. If this
        continues, contact support.
      </Callout>
    );
  }
  return (
    <Callout tone="info" icon={<LoaderCircle className="size-4 animate-spin" />} title="Your sign-in service is being set up">
      This usually takes a minute or two. Sign-in activity, MFA settings and signing keys appear once it is ready.
    </Callout>
  );
}

// --- Sign-in trend (inline SVG, no chart library) -------------------------------------------

export function SignInTrend({ points, days }: { points: TrendPoint[]; days: number }) {
  // Fill missing days with zeros so the bars line up with the calendar.
  const byDate = new Map(points.map((p) => [p.date, p]));
  const series: TrendPoint[] = [];
  const today = new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i));
    const key = d.toISOString().slice(0, 10);
    series.push(byDate.get(key) ?? { date: key, sign_ins: 0, failed: 0, risky: 0 });
  }
  const max = Math.max(1, ...series.map((p) => p.sign_ins + p.failed));
  const W = 720;
  const H = 160;
  const gap = days > 60 ? 1 : 2;
  const bw = W / series.length - gap;
  const total = series.reduce((a, p) => a + p.sign_ins + p.failed, 0);

  if (total === 0) {
    return <EmptyState title="No sign-ins in this period" description="Sign-in activity appears here once people start signing in." />;
  }

  const label = (iso: string) =>
    new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(iso));

  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H + 18}`} className="h-auto w-full" role="img" aria-label="Successful and failed sign-ins per day">
        {[0.5, 1].map((f) => (
          <line key={f} x1={0} x2={W} y1={H - H * f} y2={H - H * f} className="stroke-border" strokeDasharray="3 3" />
        ))}
        {series.map((p, i) => {
          const x = i * (bw + gap);
          const okH = (p.sign_ins / max) * H;
          const failH = (p.failed / max) * H;
          return (
            <g key={p.date}>
              <title>{`${label(p.date)}: ${p.sign_ins} successful, ${p.failed} failed`}</title>
              <rect x={x} y={H - okH} width={Math.max(bw, 1)} height={okH} className="fill-primary" rx={1} />
              <rect x={x} y={H - okH - failH} width={Math.max(bw, 1)} height={failH} className="fill-critical" rx={1} />
            </g>
          );
        })}
        <text x={0} y={H + 14} className="fill-subtle text-[11px]">
          {label(series[0].date)}
        </text>
        <text x={W} y={H + 14} textAnchor="end" className="fill-subtle text-[11px]">
          {label(series[series.length - 1].date)}
        </text>
      </svg>
      <div className="mt-2 flex flex-wrap gap-4 text-xs text-muted">
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-primary" aria-hidden /> Successful
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-critical" aria-hidden /> Failed
        </span>
        <span>Busiest day: {max.toLocaleString("en-GB")} sign-ins</span>
      </div>
    </div>
  );
}

// --- MFA adoption by department ------------------------------------------------------------------

export function MfaAdoptionTable() {
  const { data, isPending, error } = useQuery({
    queryKey: useOrgKey("analytics", "mfa-adoption"),
    queryFn: () => api<MfaAdoptionRow[]>("/analytics/mfa-adoption"),
  });
  if (isPending) return <Skeleton className="m-5 h-32" />;
  if (error) return <div className="p-5"><Callout tone="critical">{errorMessage(error)}</Callout></div>;
  if (!data?.length) return <EmptyState title="No people yet" description="Add people to see how many have set up MFA." />;
  return (
    <Table>
      <thead>
        <tr>
          <Th>Department</Th>
          <Th className="text-right">People</Th>
          <Th className="text-right">MFA set up</Th>
          <Th className="text-right">Passkeys</Th>
          <Th className="w-1/3">Adoption</Th>
        </tr>
      </thead>
      <tbody>
        {data.map((r) => (
          <tr key={r.department}>
            <Td className="font-medium">{r.department}</Td>
            <Td className="text-right tabular-nums">{r.people}</Td>
            <Td className="text-right tabular-nums">{r.enrolled}</Td>
            <Td className="text-right tabular-nums">{r.passkeys}</Td>
            <Td>
              <div className="flex items-center gap-2">
                <div className="h-2 flex-1 overflow-hidden rounded-full bg-surface-2">
                  <div
                    className={cn("h-full rounded-full", r.adoption >= 90 ? "bg-success" : r.adoption >= 60 ? "bg-warning" : "bg-critical")}
                    style={{ width: `${Math.min(100, r.adoption)}%` }}
                  />
                </div>
                <span className="w-12 text-right text-xs tabular-nums text-muted">{r.adoption}%</span>
              </div>
            </Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

// --- Confirm-your-password dialog ----------------------------------------------------------------

export function PasswordDialog({
  open,
  title,
  description,
  confirmLabel = "Confirm",
  loading,
  error,
  onClose,
  onConfirm,
  children,
}: {
  open: boolean;
  title: string;
  description?: ReactNode;
  confirmLabel?: string;
  loading?: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirm: (password: string) => void;
  children?: ReactNode;
}) {
  const [password, setPassword] = useState("");
  const close = () => {
    setPassword("");
    onClose();
  };
  return (
    <Dialog
      open={open}
      onClose={close}
      title={title}
      description={description ?? "For your protection, confirm your password to make this change."}
      footer={
        <>
          <Button variant="secondary" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" form="reauth-form" loading={loading} disabled={!password}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <form
        id="reauth-form"
        className="space-y-4"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (password) onConfirm(password);
        }}
      >
        {children}
        {error && <Callout tone="critical">{error}</Callout>}
        <Field label="Your console password" htmlFor="reauth-password">
          <Input
            id="reauth-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
      </form>
    </Dialog>
  );
}

/** Wrap a filter list in a consistent toolbar row. */
export function FilterBar({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-3 border-b border-border p-4 sm:flex-row sm:flex-wrap sm:items-end">{children}</div>;
}
