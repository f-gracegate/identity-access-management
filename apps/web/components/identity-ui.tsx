"use client";

// Shared pieces for the identity directory, identity detail and groups pages.

import { useQuery } from "@tanstack/react-query";
import {
  CircleAlert,
  CircleCheck,
  CircleHelp,
  Clock,
  Plus,
  Printer,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { CopyField } from "@/components/copy-field";
import { Dialog } from "@/components/dialog";
import { useOrgKey, useSession } from "@/components/session";
import {
  Avatar,
  Badge,
  Button,
  Callout,
  Field,
  Input,
  Select,
  Spinner,
  Table,
  Td,
  Textarea,
  Th,
} from "@/components/ui";
import { api } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import {
  CONDITION_ATTRIBUTES,
  CONDITION_OPERATORS,
  IDENTITY_STATUS,
  IDENTITY_TYPES,
  JOB_STATUS,
  MFA_METHODS,
  type Tone,
} from "@/lib/labels";
import type { Department, Identity, Page } from "@/lib/types";

// --- Local types ---------------------------------------------------------------------------

export type AccessRoleSummary = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  privileged: boolean;
  requires_approval: boolean;
  requestable: boolean;
  max_duration_days: number | null;
  holders: number;
};

export type Condition = { attribute: string; operator: string; value: string | string[] | null };

export type Group = {
  id: string;
  name: string;
  description: string | null;
  kind: "static" | "dynamic";
  conditions: Condition[];
  owner: { id: string; name: string; email: string | null } | null;
  member_count: number;
  roles: { id: string; name: string; privileged: boolean }[];
  created_at: string;
};

export type GroupDetail = Group & {
  members: (Identity & { membership_source: string })[];
};

export type OffboardingItem = {
  job_id: string;
  target: string;
  application: string | null;
  action: string;
  status: string;
  verification: "verified" | "mismatch" | "not_possible" | null;
  completed_at: string | null;
  error: string | null;
};

export type OffboardingReport = {
  identity_id: string;
  status: string;
  deactivated_at: string | null;
  reason: string | null;
  items: OffboardingItem[];
  complete: boolean;
  verified: boolean;
  outstanding: number;
};

// --- Data hooks ----------------------------------------------------------------------------

export function useDepartments() {
  const { orgId } = useSession();
  const key = useOrgKey("departments");
  return useQuery({
    queryKey: key,
    queryFn: () => api<Department[]>(`/organisations/${orgId}/departments`),
  });
}

export function useAccessRoles(enabled = true) {
  const key = useOrgKey("access-roles");
  return useQuery({
    queryKey: key,
    queryFn: () => api<AccessRoleSummary[]>("/access-roles"),
    enabled,
  });
}

// --- Small display pieces ------------------------------------------------------------------

export function IdentityStatusBadge({ status }: { status: string }) {
  const s = IDENTITY_STATUS[status] ?? { label: status, tone: "neutral" as Tone, help: "" };
  return (
    <span title={s.help}>
      <Badge tone={s.tone} dot>
        {s.label}
      </Badge>
    </span>
  );
}

export function identityTypeLabel(t: string) {
  return IDENTITY_TYPES[t] ?? t;
}

export function mfaLabel(method: string) {
  return MFA_METHODS[method] ?? method.replaceAll("_", " ").replaceAll("-", " ");
}

export function MfaSummary({ identity }: { identity: Pick<Identity, "mfa_methods" | "mfa_enrolled" | "privileged"> }) {
  const methods = (identity.mfa_methods ?? []).filter((m) => m !== "password");
  if (!identity.mfa_enrolled && methods.length === 0) {
    return (
      <Badge tone={identity.privileged ? "critical" : "warning"}>
        <ShieldOff className="size-3" /> Not set up
      </Badge>
    );
  }
  return (
    <span className="flex flex-wrap gap-1">
      {methods.map((m) => (
        <Badge key={m} tone="success">
          <ShieldCheck className="size-3" /> {mfaLabel(m)}
        </Badge>
      ))}
    </span>
  );
}

export function PrivilegedBadge() {
  return (
    <Badge tone="high" className="gap-1">
      <ShieldAlert className="size-3" /> Privileged
    </Badge>
  );
}

export function PersonCell({ name, email, sub }: { name: string; email?: string | null; sub?: ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <Avatar name={name || email || "?"} />
      <div className="min-w-0">
        <p className="truncate font-medium text-fg">{name || email}</p>
        {email && <p className="truncate text-xs text-subtle">{email}</p>}
        {sub}
      </div>
    </div>
  );
}

/** The identity has been saved, but its sign-in account is not ready in the sign-in service. */
export function EngineStateCallout({ state }: { state: string }) {
  if (state === "pending") {
    return (
      <Callout tone="info" icon={<Clock className="size-4" />} title="Sign-in account not created yet">
        The person is saved in the directory, but their sign-in account is still being created. The
        system keeps retrying automatically; you don&apos;t need to do anything.
      </Callout>
    );
  }
  if (state === "error") {
    return (
      <Callout tone="warning" icon={<TriangleAlert className="size-4" />} title="Sign-in account could not be created yet">
        The sign-in service did not accept the last change. The system retries automatically. If this
        stays for more than an hour, check the sign-in service status in Settings.
      </Callout>
    );
  }
  return null;
}

/** Shows a one-time temporary password with a clear warning. */
export function TemporaryPasswordNotice({ password, name }: { password: string; name?: string }) {
  return (
    <div className="space-y-3">
      <Callout tone="warning" icon={<TriangleAlert className="size-4" />} title="Copy this password now">
        This is the only time it will be shown. Give it to {name ?? "the person"} privately (in person or
        by phone, not by email). They will be asked to choose their own password the first time they sign in.
      </Callout>
      <CopyField label="Temporary password" value={password} />
    </div>
  );
}

// --- Reason dialog ---------------------------------------------------------------------------

export function ReasonDialog({
  open,
  onClose,
  title,
  description,
  confirmLabel,
  danger,
  loading,
  error,
  onConfirm,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  loading?: boolean;
  error?: string | null;
  onConfirm: (reason: string) => void;
  children?: ReactNode;
}) {
  const id = useId();
  const [reason, setReason] = useState("");
  const short = reason.trim().length < 3;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      description={description}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant={danger ? "danger" : "primary"}
            loading={loading}
            disabled={short}
            onClick={() => onConfirm(reason.trim())}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {error && <Callout tone="critical">{error}</Callout>}
        {children}
        <Field label="Reason" htmlFor={id} hint="Recorded in the history and the audit trail.">
          <Textarea id={id} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} />
        </Field>
      </div>
    </Dialog>
  );
}

// --- Identity picker -------------------------------------------------------------------------

export type PickedIdentity = { id: string; name: string; email: string | null };

function useDebounced<T>(value: T, ms = 250) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** Search the directory and pick one person. */
export function IdentityPicker({
  id,
  value,
  onChange,
  excludeIds = [],
  placeholder = "Search by name, email or employee ID",
  activeOnly = true,
}: {
  id: string;
  value: PickedIdentity | null;
  onChange: (v: PickedIdentity | null) => void;
  excludeIds?: string[];
  placeholder?: string;
  activeOnly?: boolean;
}) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const term = useDebounced(q.trim());
  const key = useOrgKey("identity-search", term, activeOnly);
  const wrap = useRef<HTMLDivElement>(null);

  const results = useQuery({
    queryKey: key,
    queryFn: () =>
      api<Page<Identity>>("/identities", {
        query: {
          q: term,
          page_size: 8,
          status: activeOnly ? "invited,active,suspended,locked" : undefined,
        },
      }),
    enabled: open,
  });

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  if (value) {
    return (
      <div className="flex h-10 items-center justify-between gap-2 rounded-[var(--radius-control)] border border-border-strong bg-surface-2 px-3 text-sm">
        <span className="min-w-0 truncate">
          <span className="font-medium">{value.name}</span>
          {value.email && <span className="text-subtle"> · {value.email}</span>}
        </span>
        <button
          type="button"
          onClick={() => onChange(null)}
          className="rounded p-0.5 text-subtle hover:text-fg"
          aria-label="Clear selection"
        >
          <X className="size-4" />
        </button>
      </div>
    );
  }

  const items = (results.data?.items ?? []).filter((i) => !excludeIds.includes(i.id));
  return (
    <div ref={wrap} className="relative">
      <Input
        id={id}
        value={q}
        placeholder={placeholder}
        autoComplete="off"
        onFocus={() => setOpen(true)}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            setOpen(false);
          }
        }}
      />
      {open && (
        <div className="absolute z-20 mt-1 max-h-64 w-full overflow-y-auto rounded-[var(--radius-control)] border border-border bg-surface shadow-lg">
          {results.isPending ? (
            <div className="flex justify-center p-3">
              <Spinner className="size-4" />
            </div>
          ) : items.length === 0 ? (
            <p className="p-3 text-sm text-muted">No matching people.</p>
          ) : (
            <ul>
              {items.map((i) => (
                <li key={i.id}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-surface-2"
                    onClick={() => {
                      onChange({ id: i.id, name: i.display_name, email: i.email });
                      setQ("");
                      setOpen(false);
                    }}
                  >
                    <Avatar name={i.display_name} className="size-7" />
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{i.display_name}</span>
                      <span className="block truncate text-xs text-subtle">
                        {i.email}
                        {i.job_title ? ` · ${i.job_title}` : ""}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

// --- Dynamic group conditions ----------------------------------------------------------------

/** Editable condition row: `value` is always a string here (comma-separated for "is one of"). */
export type ConditionDraft = { attribute: string; operator: string; value: string };

export const emptyCondition = (): ConditionDraft => ({ attribute: "department", operator: "equals", value: "" });

export function toDrafts(conditions: Condition[] | null | undefined): ConditionDraft[] {
  return (conditions ?? []).map((c) => ({
    attribute: c.attribute,
    operator: c.operator,
    value: Array.isArray(c.value) ? c.value.join(", ") : (c.value ?? ""),
  }));
}

export function fromDrafts(drafts: ConditionDraft[]): Condition[] {
  return drafts
    .filter((d) => d.value.trim())
    .map((d) => ({
      attribute: d.attribute,
      operator: d.operator,
      value:
        d.operator === "in"
          ? d.value
              .split(",")
              .map((v) => v.trim())
              .filter(Boolean)
          : d.value.trim(),
    }));
}

const attrLabel = (a: string) =>
  CONDITION_ATTRIBUTES.find((x) => x.value === a)?.label ??
  (a.startsWith("attributes.") ? a.slice(11) : a);
const opLabel = (o: string) => CONDITION_OPERATORS.find((x) => x.value === o)?.label ?? o;

export function conditionText(c: Condition) {
  let value = Array.isArray(c.value) ? c.value.join(", ") : (c.value ?? "");
  if (c.attribute === "identity_type") {
    value = Array.isArray(c.value)
      ? c.value.map((v) => IDENTITY_TYPES[v] ?? v).join(", ")
      : (IDENTITY_TYPES[value] ?? value);
  }
  return `${attrLabel(c.attribute)} ${opLabel(c.operator)} “${value}”`;
}

export function ConditionsSummary({ conditions }: { conditions: Condition[] }) {
  if (!conditions.length) return <span className="text-subtle">No conditions</span>;
  return (
    <span className="text-sm text-muted">
      {conditions.map((c, i) => (
        <span key={i}>
          {i > 0 && <span className="font-medium text-fg"> and </span>}
          {conditionText(c)}
        </span>
      ))}
    </span>
  );
}

export function ConditionsEditor({
  value,
  onChange,
  departments = [],
}: {
  value: ConditionDraft[];
  onChange: (v: ConditionDraft[]) => void;
  departments?: Department[];
}) {
  const baseId = useId();
  const update = (i: number, patch: Partial<ConditionDraft>) =>
    onChange(value.map((c, n) => (n === i ? { ...c, ...patch } : c)));

  return (
    <div className="space-y-2">
      {value.map((c, i) => {
        const listId = `${baseId}-list-${i}`;
        const suggestions =
          c.attribute === "department"
            ? departments.map((d) => d.name)
            : c.attribute === "identity_type"
              ? Object.keys(IDENTITY_TYPES)
              : [];
        return (
          <div key={i} className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
            {i > 0 && <span className="w-full text-xs font-medium text-muted sm:w-8">and</span>}
            {i === 0 && value.length > 1 && <span className="hidden w-8 text-xs font-medium text-muted sm:block">If</span>}
            <Select
              aria-label="Attribute"
              value={c.attribute}
              onChange={(e) => update(i, { attribute: e.target.value })}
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
              onChange={(e) => update(i, { operator: e.target.value })}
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
              list={suggestions.length ? listId : undefined}
              onChange={(e) => update(i, { value: e.target.value })}
              placeholder={c.operator === "in" ? "Accra, Kumasi, Tamale" : c.attribute === "identity_type" ? "employee" : "Value"}
            />
            {suggestions.length > 0 && (
              <datalist id={listId}>
                {suggestions.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            )}
            <Button
              variant="ghost"
              size="sm"
              aria-label="Remove condition"
              onClick={() => onChange(value.filter((_, n) => n !== i))}
              disabled={value.length === 1}
            >
              <Trash2 className="size-4" />
            </Button>
          </div>
        );
      })}
      <Button variant="secondary" size="sm" onClick={() => onChange([...value, emptyCondition()])}>
        <Plus className="size-4" /> Add condition
      </Button>
      <p className="text-[13px] text-subtle">
        People must match every condition. For “is one of”, separate values with commas. Matching
        ignores capital letters. Identity type values are: {Object.keys(IDENTITY_TYPES).join(", ")}.
      </p>
    </div>
  );
}

// --- Offboarding report (verifiable revocation) --------------------------------------------

const VERIFICATION: Record<string, { label: string; tone: Tone; icon: ReactNode; help: string }> = {
  verified: {
    label: "Verified",
    tone: "success",
    icon: <CircleCheck className="size-3" />,
    help: "We read the target system back and confirmed the access is gone.",
  },
  mismatch: {
    label: "Mismatch",
    tone: "critical",
    icon: <CircleAlert className="size-3" />,
    help: "The target system still shows the access. Check it by hand.",
  },
  not_possible: {
    label: "Not possible to check",
    tone: "warning",
    icon: <CircleHelp className="size-3" />,
    help: "This system can't be read back automatically. The owner's confirmation is the evidence.",
  },
};

export function VerificationBadge({ value, done }: { value: string | null; done?: boolean }) {
  if (!value) return <span className="text-xs text-subtle">{done ? "No read-back needed" : "Waiting"}</span>;
  const v = VERIFICATION[value] ?? { label: value, tone: "neutral" as Tone, icon: null, help: "" };
  return (
    <span title={v.help}>
      <Badge tone={v.tone}>
        {v.icon} {v.label}
      </Badge>
    </span>
  );
}

export function OffboardingReportView({
  report,
  name,
  email,
}: {
  report: OffboardingReport;
  name: string;
  email: string;
}) {
  const overall = report.verified
    ? { tone: "success" as Tone, title: "Offboarding complete and verified", text: "Every removal finished and was confirmed by reading the target system back." }
    : report.complete
      ? { tone: "info" as Tone, title: "Offboarding complete", text: "Every removal finished. Some systems could not be read back automatically; their owner's confirmation is the evidence." }
      : { tone: "warning" as Tone, title: `${report.outstanding} step${report.outstanding === 1 ? "" : "s"} still in progress`, text: "The system keeps retrying failed steps. Manual steps wait for the application owner to confirm." };

  return (
    <div className="space-y-4 print:text-black">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
        <div>
          <p className="text-xs font-medium tracking-wide text-subtle uppercase">Offboarding report</p>
          <p className="mt-1 text-lg font-semibold text-fg">{name}</p>
          <p className="text-sm text-muted">{email}</p>
        </div>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-subtle">Offboarded</dt>
          <dd className="text-fg">{formatDateTime(report.deactivated_at)}</dd>
          <dt className="text-subtle">Reason</dt>
          <dd className="max-w-xs text-fg">{report.reason ?? "—"}</dd>
          <dt className="text-subtle">Steps</dt>
          <dd className="text-fg">
            {report.items.length - report.outstanding} of {report.items.length} done
          </dd>
        </dl>
      </div>

      <Callout
        tone={overall.tone}
        icon={report.verified ? <ShieldCheck className="size-4" /> : <Clock className="size-4" />}
        title={overall.title}
        action={
          <Button variant="secondary" size="sm" className="print:hidden" onClick={() => window.print()}>
            <Printer className="size-4" /> Print
          </Button>
        }
      >
        {overall.text}
      </Callout>

      {report.items.length === 0 ? (
        <p className="text-sm text-muted">No removal steps were needed: this person held no access.</p>
      ) : (
        <div className="overflow-hidden rounded-[var(--radius-control)] border border-border">
          <Table>
            <thead>
              <tr>
                <Th>#</Th>
                <Th>What was removed</Th>
                <Th>Status</Th>
                <Th>Verification</Th>
                <Th>Completed</Th>
              </tr>
            </thead>
            <tbody>
              {report.items.map((item, n) => {
                const s = JOB_STATUS[item.status] ?? { label: item.status, tone: "neutral" as Tone };
                return (
                  <tr key={item.job_id}>
                    <Td className="text-subtle tabular-nums">{n + 1}</Td>
                    <Td>
                      <p className="font-medium text-fg">{item.action}</p>
                      {item.error && item.status !== "succeeded" && (
                        <p className="mt-0.5 text-xs text-critical-text">{item.error}</p>
                      )}
                    </Td>
                    <Td>
                      <Badge tone={s.tone}>{s.label}</Badge>
                    </Td>
                    <Td>
                      <VerificationBadge value={item.verification} done={item.status === "succeeded"} />
                    </Td>
                    <Td className="text-sm whitespace-nowrap text-muted">{formatDateTime(item.completed_at)}</Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </div>
      )}
      <p className="text-xs text-subtle">
        “Verified” means the system read the target back after the change and confirmed the access is
        gone. Every step is also recorded in the audit trail.
      </p>
    </div>
  );
}
