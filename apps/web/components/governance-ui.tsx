"use client";

// Shared pieces for the governance console pages: access requests, access reviews, privileged
// access and integrations. Types here mirror the plain dicts returned by the FastAPI routers.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Search, X } from "lucide-react";
import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { Dialog } from "@/components/dialog";
import { useToast } from "@/components/providers";
import { useOrgKey, useSession } from "@/components/session";
import { Badge, Button, Callout, cn, Field, Input, Select, Skeleton, Textarea } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import type { Tone } from "@/lib/labels";
import type { Brief, Department, Member, Page } from "@/lib/types";

// --- Types ---------------------------------------------------------------------------------

export type Person = NonNullable<Brief>;

export type ApprovalStep = {
  step: number;
  approver_type: string;
  decision: "pending" | "approved" | "rejected" | "skipped" | string;
  approvers: Person[];
  decided_by: Person | null;
  decided_at: string | null;
  comment: string | null;
};

export type SodConflict = { rule_id: string; rule: string; enforcement: string };

export type AccessRequest = {
  id: string;
  status: string;
  kind: "role" | "entitlement";
  target: {
    type: "role" | "entitlement";
    id: string;
    name: string;
    privileged: boolean;
    application?: string;
  };
  identity: Person | null;
  requested_by: Person | null;
  justification: string;
  duration_days: number | null;
  sod_conflicts: SodConflict[] | null;
  current_step: number | null;
  steps: ApprovalStep[];
  can_decide: boolean;
  created_at: string;
  decided_at: string | null;
  expires_at: string | null;
};

export type ReviewSummary = { total: number; pending: number; kept: number; revoked: number };

export type AccessReview = {
  id: string;
  name: string;
  scope: "all" | "department" | "application" | "privileged" | "identity";
  scope_id: string | null;
  scope_name: string | null;
  reviewer_mode: "manager" | "app_owner" | "specific";
  reviewer: Person | null;
  auto_revoke: boolean;
  recurrence_days: number | null;
  status: string;
  due_at: string;
  started_at: string | null;
  completed_at: string | null;
  completed_by: Person | null;
  overdue: boolean;
  reason: string | null;
  summary: ReviewSummary;
  created_at: string;
  my_pending?: number;
};

export type AccessSource = { type?: string; via?: string; ref?: string; label?: string };

export type ReviewItem = {
  id: string;
  identity: Person & { job_title: string | null; last_login_at: string | null; type: string };
  application: { id: string; name: string } | null;
  entitlement: { id: string; name: string; privileged: boolean } | null;
  sources: AccessSource[];
  flags: string[];
  reviewer: Person | null;
  decision: "pending" | "keep" | "revoke";
  comment: string | null;
  decided_by: Person | null;
  decided_at: string | null;
  outcome: string | null;
};

export type ReviewDetail = AccessReview & { items: ReviewItem[] };

export type PamApproval = { user_id: string; email: string; at: string; comment: string | null };

export type PamRequest = {
  id: string;
  kind: "elevation" | "break_glass" | string;
  status: string;
  identity: Person | null;
  role: { id: string; name: string } | null;
  requested_by: Person | null;
  reason: string;
  ticket_ref: string | null;
  duration_minutes: number;
  approvals_required: number;
  approvals: PamApproval[];
  activated_at: string | null;
  ends_at: string | null;
  ended_at: string | null;
  ended_by: Person | null;
  end_reason: string | null;
  post_review_status: string | null;
  post_reviewed_by: Person | null;
  post_review_notes: string | null;
  created_at: string;
  expires_at: string | null;
  can_approve: boolean;
};

export type PamActivity = { event: string; details: Record<string, unknown>; at: string };
export type PamRequestDetail = PamRequest & { activity: PamActivity[] };

export type IdentityLite = {
  id: string;
  display_name: string;
  email: string;
  identity_type: string;
  status: string;
  job_title: string | null;
  department: { id: string; name: string } | null;
};

export type AppLite = { id: string; name: string; protocol: string; status: string; system?: boolean };
export type Entitlement = { id: string; key: string; name: string; privileged: boolean; description: string | null };
export type AppDetailLite = AppLite & { entitlements: Entitlement[] };

export type AccessRoleLite = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  privileged: boolean;
  requires_approval: boolean;
  requestable: boolean;
  max_duration_days: number | null;
};

// --- Labels -------------------------------------------------------------------------------

export const STEP_DECISION: Record<string, { label: string; tone: Tone }> = {
  pending: { label: "Waiting", tone: "warning" },
  approved: { label: "Approved", tone: "success" },
  rejected: { label: "Rejected", tone: "critical" },
  skipped: { label: "Not needed", tone: "neutral" },
};

export const REVIEW_SCOPES: Record<string, string> = {
  all: "Everyone's access",
  department: "One department",
  application: "One application",
  privileged: "Privileged access only",
  identity: "One person (role change)",
};

export const REVIEWER_MODES: Record<string, string> = {
  manager: "Each person's manager",
  app_owner: "The application owner",
  specific: "One specific person",
};

export const REVIEW_DECISION: Record<string, { label: string; tone: Tone }> = {
  pending: { label: "Not decided", tone: "warning" },
  keep: { label: "Keep", tone: "success" },
  revoke: { label: "Remove", tone: "critical" },
};

export const REVIEW_OUTCOME: Record<string, { label: string; tone: Tone; help: string }> = {
  kept: { label: "Kept", tone: "success", help: "The reviewer confirmed this access is still needed." },
  revoked: { label: "Removed", tone: "neutral", help: "The access was taken away." },
  already_removed: { label: "Already gone", tone: "neutral", help: "The access had already been removed." },
  needs_rule_change: {
    label: "Change the rule",
    tone: "warning",
    help: "This access comes from an automatic rule or an app open to everyone. Change that rule (or the app's assignment) to remove it.",
  },
};

export const RECURRENCE = [
  { value: "", label: "Just once" },
  { value: "90", label: "Every quarter (90 days)" },
  { value: "180", label: "Every half-year (180 days)" },
  { value: "365", label: "Every year (365 days)" },
];

export function recurrenceLabel(days: number | null) {
  if (!days) return "Just once";
  return RECURRENCE.find((r) => r.value === String(days))?.label ?? `Every ${days} days`;
}

export function formatMinutes(min: number) {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} hour${h === 1 ? "" : "s"}`;
}

// --- Small components ---------------------------------------------------------------------

export function StatusBadge({
  map,
  value,
}: {
  map: Record<string, { label: string; tone: Tone }>;
  value: string;
}) {
  const s = map[value] ?? { label: value.replaceAll("_", " "), tone: "neutral" as Tone };
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

export function PersonCell({ person, sub }: { person: Person | null | undefined; sub?: ReactNode }) {
  if (!person) return <span className="text-subtle">—</span>;
  return (
    <div className="min-w-0">
      <p className="truncate font-medium text-fg">{person.name}</p>
      {(sub ?? person.email) && <p className="truncate text-xs text-subtle">{sub ?? person.email}</p>}
    </div>
  );
}

export type TabDef = { value: string; label: string; count?: number; hidden?: boolean };

export function Tabs({
  tabs,
  value,
  onChange,
  label,
}: {
  tabs: TabDef[];
  value: string;
  onChange: (value: string) => void;
  label: string;
}) {
  return (
    <div className="mb-5 overflow-x-auto border-b border-border" role="tablist" aria-label={label}>
      <div className="flex min-w-max gap-1">
        {tabs
          .filter((t) => !t.hidden)
          .map((t) => {
            const active = t.value === value;
            return (
              <button
                key={t.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onChange(t.value)}
                className={cn(
                  "-mb-px flex items-center gap-2 border-b-2 px-3 py-2.5 text-sm font-medium transition-colors",
                  active
                    ? "border-primary text-primary-text"
                    : "border-transparent text-muted hover:text-fg",
                )}
              >
                {t.label}
                {t.count !== undefined && t.count > 0 && (
                  <span className="rounded-full bg-primary-soft px-1.5 text-xs text-primary-text">
                    {t.count}
                  </span>
                )}
              </button>
            );
          })}
      </div>
    </div>
  );
}

export function ReviewProgress({ summary }: { summary: ReviewSummary }) {
  const decided = summary.total - summary.pending;
  const pct = summary.total ? Math.round((decided / summary.total) * 100) : 0;
  return (
    <div className="min-w-32">
      <div
        className="h-2 overflow-hidden rounded-full bg-surface-2"
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label="Decisions made"
      >
        <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
      </div>
      <p className="mt-1 text-xs text-subtle">
        {decided} of {summary.total} decided ({pct}%)
      </p>
    </div>
  );
}

export function ListSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="space-y-2 p-4">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-12" />
      ))}
    </div>
  );
}

export function ErrorRow({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="p-4">
      <Callout
        tone="critical"
        action={
          onRetry && (
            <Button variant="secondary" size="sm" onClick={onRetry}>
              Try again
            </Button>
          )
        }
      >
        {errorMessage(error)}
      </Callout>
    </div>
  );
}

export function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 py-2.5 sm:grid-cols-[11rem_minmax(0,1fr)] sm:gap-4">
      <dt className="text-[13px] font-medium text-muted">{label}</dt>
      <dd className="min-w-0 text-sm text-fg">{children}</dd>
    </div>
  );
}

/** A grid of checkboxes with an optional explanation under each option. */
export function Checklist({
  options,
  value,
  onChange,
  name,
}: {
  options: { value: string; label: string; help?: string }[];
  value: string[];
  onChange: (value: string[]) => void;
  name: string;
}) {
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {options.map((o) => {
        const checked = value.includes(o.value);
        return (
          <label
            key={o.value}
            className={cn(
              "flex cursor-pointer gap-2.5 rounded-[var(--radius-control)] border p-2.5 text-sm",
              checked ? "border-primary bg-primary-soft/40" : "border-border hover:bg-surface-2",
            )}
          >
            <input
              type="checkbox"
              name={name}
              className="mt-0.5 size-4 shrink-0 accent-primary"
              checked={checked}
              onChange={(e) =>
                onChange(e.target.checked ? [...value, o.value] : value.filter((v) => v !== o.value))
              }
            />
            <span className="min-w-0">
              <span className="block font-medium text-fg">{o.label}</span>
              {o.help && <span className="block text-xs text-muted">{o.help}</span>}
            </span>
          </label>
        );
      })}
    </div>
  );
}

// --- Time ---------------------------------------------------------------------------------

/** Current time, refreshed every `intervalMs`. Use for live countdowns. */
export function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function remaining(until: string | null | undefined, now: number) {
  if (!until) return "—";
  const s = Math.max(0, Math.floor((new Date(until).getTime() - now) / 1000));
  if (s === 0) return "Ending now";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

export function Countdown({ until, className }: { until: string | null; className?: string }) {
  const now = useNow();
  return (
    <span className={cn("font-mono tabular-nums", className)} title={until ?? undefined}>
      {remaining(until, now)}
    </span>
  );
}

// --- Dialogs ------------------------------------------------------------------------------

/** Ask for a written reason (or optional comment), then run `onSubmit`. */
export function ReasonDialog({
  open,
  onClose,
  title,
  description,
  label = "Reason",
  hint,
  minLength = 3,
  required = true,
  confirmLabel,
  danger,
  loading,
  error,
  onSubmit,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  label?: string;
  hint?: ReactNode;
  minLength?: number;
  required?: boolean;
  confirmLabel: string;
  danger?: boolean;
  loading?: boolean;
  error?: unknown;
  onSubmit: (text: string) => void;
  children?: ReactNode;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const tooShort = required ? text.trim().length < minLength : text.trim().length > 0 && text.trim().length < minLength;
  function close() {
    setText("");
    onClose();
  }
  return (
    <Dialog
      open={open}
      onClose={close}
      title={title}
      description={description}
      footer={
        <>
          <Button variant="secondary" onClick={close}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={`${id}-form`}
            variant={danger ? "danger" : "primary"}
            loading={loading}
            disabled={tooShort}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <form
        id={`${id}-form`}
        className="space-y-4"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (!tooShort) onSubmit(text.trim());
        }}
      >
        {children}
        {error ? <Callout tone="critical">{errorMessage(error)}</Callout> : null}
        <Field
          label={label}
          htmlFor={`${id}-text`}
          optional={!required}
          hint={hint ?? (required ? `At least ${minLength} characters.` : undefined)}
        >
          <Textarea id={`${id}-text`} value={text} onChange={(e) => setText(e.target.value)} maxLength={1000} />
        </Field>
      </form>
    </Dialog>
  );
}

/** A yes/no confirmation for actions that can't be undone or that alert people. */
export function ConfirmDialog({
  open,
  onClose,
  title,
  description,
  confirmLabel,
  cancelLabel = "Cancel",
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
  cancelLabel?: string;
  danger?: boolean;
  loading?: boolean;
  error?: unknown;
  onConfirm: () => void;
  children?: ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      description={description}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {cancelLabel}
          </Button>
          <Button variant={danger ? "danger" : "primary"} loading={loading} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm text-muted">
        {error ? <Callout tone="critical">{errorMessage(error)}</Callout> : null}
        {children ?? <p>Please confirm to continue.</p>}
      </div>
    </Dialog>
  );
}

// --- Pickers ------------------------------------------------------------------------------

/** Search the identity directory and pick one person. */
export function PersonPicker({
  id,
  value,
  onChange,
  type,
  placeholder = "Search by name, email or staff ID",
}: {
  id: string;
  value: IdentityLite | null;
  onChange: (identity: IdentityLite | null) => void;
  /** Limit to an identity type, e.g. "service". */
  type?: string;
  placeholder?: string;
}) {
  const orgKey = useOrgKey();
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);

  const results = useQuery({
    queryKey: [...orgKey, "identity-search", debounced, type ?? ""],
    queryFn: () =>
      api<Page<IdentityLite>>("/identities", {
        query: { q: debounced, type, status: "active,invited,suspended", page_size: 8 },
      }),
    enabled: !value && (debounced.length >= 2 || Boolean(type)),
  });

  if (value) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-[var(--radius-control)] border border-border-strong bg-surface-2 px-3 py-2">
        <div className="min-w-0 text-sm">
          <p className="truncate font-medium">{value.display_name}</p>
          <p className="truncate text-xs text-subtle">
            {value.email}
            {value.department ? ` · ${value.department.name}` : ""}
          </p>
        </div>
        <Button variant="ghost" size="sm" onClick={() => onChange(null)} aria-label="Choose someone else">
          <X className="size-4" /> Change
        </Button>
      </div>
    );
  }

  const items = results.data?.items ?? [];
  return (
    <div>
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
      </div>
      {(debounced.length >= 2 || type) && (
        <div className="mt-1.5 max-h-56 overflow-y-auto rounded-[var(--radius-control)] border border-border">
          {results.isPending ? (
            <p className="px-3 py-2 text-sm text-subtle">Searching…</p>
          ) : results.isError ? (
            <p className="px-3 py-2 text-sm text-critical-text">{errorMessage(results.error)}</p>
          ) : items.length === 0 ? (
            <p className="px-3 py-2 text-sm text-subtle">No one matches that search.</p>
          ) : (
            <ul className="divide-y divide-border">
              {items.map((i) => (
                <li key={i.id}>
                  <button
                    type="button"
                    onClick={() => onChange(i)}
                    className="flex w-full flex-col items-start px-3 py-2 text-left text-sm hover:bg-surface-2"
                  >
                    <span className="font-medium">{i.display_name}</span>
                    <span className="text-xs text-subtle">
                      {i.email}
                      {i.job_title ? ` · ${i.job_title}` : ""}
                      {i.status !== "active" ? ` · ${i.status}` : ""}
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

export function useMembers() {
  const { orgId } = useSession();
  const orgKey = useOrgKey();
  return useQuery({
    queryKey: [...orgKey, "members"],
    queryFn: () => api<Member[]>(`/organisations/${orgId}/members`),
  });
}

export function useDepartments() {
  const { orgId } = useSession();
  const orgKey = useOrgKey();
  return useQuery({
    queryKey: [...orgKey, "departments"],
    queryFn: () => api<Department[]>(`/organisations/${orgId}/departments`),
  });
}

export function useApplications(enabled = true) {
  const orgKey = useOrgKey();
  return useQuery({
    queryKey: [...orgKey, "applications"],
    queryFn: () => api<AppLite[]>("/applications"),
    enabled,
  });
}

/** A console member (by user id), e.g. a reviewer. */
export function MemberSelect({
  id,
  value,
  onChange,
  exclude,
  placeholder = "Choose a person",
}: {
  id: string;
  value: string;
  onChange: (userId: string) => void;
  exclude?: string[];
  placeholder?: string;
}) {
  const members = useMembers();
  const list = (members.data ?? []).filter(
    (m) => m.status === "active" && !(exclude ?? []).includes(m.user_id),
  );
  return (
    <Select id={id} value={value} onChange={(e) => onChange(e.target.value)} disabled={members.isPending}>
      <option value="">{members.isPending ? "Loading…" : placeholder}</option>
      {list.map((m) => (
        <option key={m.user_id} value={m.user_id}>
          {m.full_name || m.email} — {m.role_label}
        </option>
      ))}
    </Select>
  );
}

// --- Privileged access --------------------------------------------------------------------

export const ACTIVITY_LABELS: Record<string, string> = {
  requested: "Requested",
  approved: "Approved",
  rejected: "Rejected",
  activated: "Elevation started",
  sign_in: "Signed in with the elevated access",
  ended: "Ended",
  break_glass_activated: "Emergency access activated",
  post_review: "Reviewed after use",
};

export const POST_REVIEW: Record<string, { label: string; tone: Tone }> = {
  pending: { label: "Review needed", tone: "warning" },
  justified: { label: "Justified", tone: "success" },
  unjustified: { label: "Not justified", tone: "critical" },
};

/** Approve / Reject / End early buttons for one privileged request, with their dialogs. */
export function PamActions({
  request,
  size = "sm",
  onChanged,
}: {
  request: PamRequest;
  size?: "sm" | "md";
  onChanged?: (r: PamRequest) => void;
}) {
  const { can, me } = useSession();
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [dialog, setDialog] = useState<"approve" | "reject" | "revoke" | null>(null);
  const r = request;

  const act = useMutation({
    mutationFn: ({ action, comment }: { action: "approve" | "reject" | "revoke"; comment: string }) =>
      api<PamRequest>(`/privileged-access/requests/${r.id}/${action}`, {
        method: "POST",
        body: { comment: comment || null },
      }),
    onSuccess: (res, { action }) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "pam"] });
      onChanged?.(res);
      setDialog(null);
      toast(
        "success",
        action === "approve"
          ? res.status === "active"
            ? "Approved. The elevation is now active."
            : `Approved. ${res.approvals_required - res.approvals.length} more approval needed.`
          : action === "reject"
            ? "Request rejected."
            : res.status === "cancelled"
              ? "Request cancelled."
              : "Elevation ended. The extra access has been removed.",
      );
    },
  });

  const canApprove = r.can_approve && can("privileged_access.approve");
  const canEnd =
    (r.status === "active" || r.status === "pending") &&
    (r.requested_by?.id === me.user.id || can("privileged_access.manage"));
  if (!canApprove && !canEnd) return null;

  function close() {
    setDialog(null);
    act.reset();
  }

  return (
    <div className="flex flex-wrap justify-end gap-1.5">
      {canApprove && (
        <>
          <Button size={size} onClick={() => setDialog("approve")}>
            Approve
          </Button>
          <Button size={size} variant="secondary" onClick={() => setDialog("reject")}>
            Reject
          </Button>
        </>
      )}
      {canEnd && (
        <Button size={size} variant="secondary" onClick={() => setDialog("revoke")}>
          {r.status === "pending" ? "Cancel" : "End early"}
        </Button>
      )}
      {dialog === "approve" && (
        <ReasonDialog
          open
          onClose={close}
          title={`Approve ${r.role?.name ?? "elevation"}?`}
          description={`${r.identity?.name ?? "This person"} gets this access for ${formatMinutes(r.duration_minutes)}${
            r.approvals_required > 1 ? ` once ${r.approvals_required} people have approved` : ""
          }. It is removed automatically when the time runs out.`}
          label="Comment"
          required={false}
          minLength={1}
          hint="Optional. Saved in the audit trail."
          confirmLabel="Approve"
          loading={act.isPending}
          error={act.isError ? act.error : undefined}
          onSubmit={(comment) => act.mutate({ action: "approve", comment })}
        />
      )}
      {dialog === "reject" && (
        <ReasonDialog
          open
          onClose={close}
          title="Reject this elevation?"
          description="The requester sees your reason."
          confirmLabel="Reject"
          danger
          loading={act.isPending}
          error={act.isError ? act.error : undefined}
          onSubmit={(comment) => act.mutate({ action: "reject", comment })}
        />
      )}
      {dialog === "revoke" && (
        <ReasonDialog
          open
          onClose={close}
          title={r.status === "pending" ? "Cancel this request?" : "End this elevation now?"}
          description={
            r.status === "pending"
              ? "Approvers will no longer be asked."
              : "The extra access is removed straight away and the person's sessions in that role end."
          }
          confirmLabel={r.status === "pending" ? "Cancel request" : "End now"}
          danger
          loading={act.isPending}
          error={act.isError ? act.error : undefined}
          onSubmit={(comment) => act.mutate({ action: "revoke", comment })}
        />
      )}
    </div>
  );
}

/** Someone other than the person who used break-glass records whether it was justified. */
export function PostReviewDialog({
  request,
  onClose,
}: {
  request: PamRequest;
  onClose: () => void;
}) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [outcome, setOutcome] = useState<"justified" | "unjustified" | "">("");
  const [notes, setNotes] = useState("");
  const review = useMutation({
    mutationFn: () =>
      api<PamRequest>(`/privileged-access/requests/${request.id}/post-review`, {
        method: "POST",
        body: { outcome, notes: notes.trim() },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "pam"] });
      toast("success", "Review saved.");
      onClose();
    },
  });
  const valid = outcome && notes.trim().length >= 10;
  return (
    <Dialog
      open
      onClose={onClose}
      title="Review emergency access use"
      description={`Activated by ${request.requested_by?.name ?? "someone"} on ${formatDateTime(
        request.activated_at ?? request.created_at,
      )}. Check what was done and record whether it was justified.`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => review.mutate()} loading={review.isPending} disabled={!valid}>
            Save review
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {review.isError && <Callout tone="critical">{errorMessage(review.error)}</Callout>}
        <div className="rounded-[var(--radius-control)] bg-surface-2 p-3 text-sm">
          <p className="text-xs font-medium tracking-wide text-subtle uppercase">Reason given</p>
          <p className="mt-1 whitespace-pre-wrap">{request.reason}</p>
        </div>
        <fieldset>
          <legend className="mb-1.5 text-sm font-medium">Was it justified?</legend>
          <div className="flex flex-wrap gap-4 text-sm">
            {(
              [
                ["justified", "Yes, it was a real emergency"],
                ["unjustified", "No, it should not have been used"],
              ] as const
            ).map(([v, l]) => (
              <label key={v} className="flex items-center gap-2">
                <input
                  type="radio"
                  name="pr-outcome"
                  className="accent-primary"
                  checked={outcome === v}
                  onChange={() => setOutcome(v)}
                />
                {l}
              </label>
            ))}
          </div>
        </fieldset>
        <Field label="Notes" htmlFor="pr-notes" hint="At least 10 characters. Kept as audit evidence.">
          <Textarea id="pr-notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} />
        </Field>
        <p className="text-xs text-subtle">
          The person who activated emergency access can&apos;t review their own use.
        </p>
      </div>
    </Dialog>
  );
}
