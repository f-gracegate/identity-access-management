"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Ban,
  CalendarClock,
  FileCheck2,
  Link2,
  Pencil,
  RotateCcw,
  UserX,
} from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState, type ReactNode } from "react";
import { Dialog } from "@/components/dialog";
import {
  EngineStateCallout,
  IdentityPicker,
  IdentityStatusBadge,
  OffboardingReportView,
  PrivilegedBadge,
  ReasonDialog,
  identityTypeLabel,
  useDepartments,
  type OffboardingReport,
  type PickedIdentity,
} from "@/components/identity-ui";
import { Pager } from "@/components/pager";
import { useToast } from "@/components/providers";
import { useOrgKey, useSession } from "@/components/session";
import {
  Avatar,
  Badge,
  Button,
  Callout,
  Card,
  CardHeader,
  EmptyState,
  Field,
  Input,
  PageHeader,
  Select,
  Skeleton,
  Table,
  Td,
  Th,
  cn,
} from "@/components/ui";
import { api, ApiError, errorMessage } from "@/lib/api";
import { formatDate, formatDateTime, timeAgo } from "@/lib/format";
import { EVENT_CATEGORIES, IDENTITY_SOURCES, IDENTITY_TYPES, RISK_REASONS, type Tone } from "@/lib/labels";
import type { IdentityDetail, Member, Page } from "@/lib/types";
import { useUrlState } from "@/lib/use-url-state";
import { AccessTab } from "./access-tab";
import { SecurityTab } from "./security-tab";

type HistoryEvent = {
  id: string;
  type: string;
  summary: string;
  details: Record<string, unknown> | null;
  actor: string | null;
  created_at: string;
};
type SignInEvent = {
  id: string;
  category: string;
  type: string;
  outcome: string;
  application: { id: string; name: string } | null;
  client_id: string | null;
  ip_address: string | null;
  country: string | null;
  error: string | null;
  risk_score: number | null;
  risk_reasons: string[] | null;
  occurred_at: string;
};

const HISTORY_TYPES: Record<string, { label: string; tone: Tone }> = {
  joiner: { label: "Joined", tone: "success" },
  mover: { label: "Changed job", tone: "info" },
  leaver: { label: "Leaving", tone: "neutral" },
  profile: { label: "Profile", tone: "neutral" },
  access_changed: { label: "Access", tone: "primary" },
  suspended: { label: "Suspended", tone: "warning" },
  restored: { label: "Restored", tone: "success" },
  locked: { label: "Locked", tone: "high" },
  unlocked: { label: "Unlocked", tone: "info" },
  mfa_reset: { label: "MFA reset", tone: "warning" },
  password_reset: { label: "Password reset", tone: "warning" },
  sessions_revoked: { label: "Signed out", tone: "neutral" },
};

const MOVER_FIELDS = ["department_id", "job_title", "location", "manager_id"] as const;

// --- Edit profile ------------------------------------------------------------------------

function EditDialog({ identity, onClose }: { identity: IdentityDetail; onClose: () => void }) {
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const toast = useToast();
  const departments = useDepartments();
  const initial = {
    first_name: identity.first_name,
    last_name: identity.last_name,
    email: identity.email,
    phone: identity.phone ?? "",
    employee_id: identity.employee_id ?? "",
    identity_type: identity.identity_type as string,
    department_id: identity.department?.id ?? "",
    job_title: identity.job_title ?? "",
    location: identity.location ?? "",
    start_date: identity.start_date ?? "",
    end_date: identity.end_date ?? "",
  };
  const [form, setForm] = useState(initial);
  const [manager, setManager] = useState<PickedIdentity | null>(
    identity.manager ? { id: identity.manager.id, name: identity.manager.name, email: identity.manager.email } : null,
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  const changes: Record<string, unknown> = {};
  for (const k of Object.keys(form) as (keyof typeof form)[]) {
    if (form[k].trim() !== (initial[k] ?? "").trim()) changes[k] = form[k].trim() || null;
  }
  if ((manager?.id ?? null) !== (identity.manager?.id ?? null)) changes.manager_id = manager?.id ?? null;
  const isMove = MOVER_FIELDS.some((f) => f in changes);

  const save = useMutation({
    mutationFn: () => api<IdentityDetail>(`/identities/${identity.id}`, { method: "PATCH", body: changes }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "identity", identity.id] });
      queryClient.invalidateQueries({ queryKey: [...orgKey, "identities"] });
      toast("success", isMove ? "Saved. Access for the new position is being updated." : "Profile saved.");
      onClose();
    },
    onError: (err) => {
      if (err instanceof ApiError) setErrors(err.fieldErrors());
    },
  });

  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={`Edit ${identity.display_name}`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={save.isPending}
            disabled={Object.keys(changes).length === 0 || !form.first_name.trim() || !form.email.trim()}
            onClick={() => {
              setErrors({});
              save.mutate();
            }}
          >
            Save changes
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {save.isError && Object.keys(errors).length === 0 && <Callout tone="critical">{errorMessage(save.error)}</Callout>}
        {isMove && (
          <Callout tone="info" title="This is a job change (a “mover”)">
            Access that comes with the new department, job, location or manager is granted automatically. Access from
            the previous position is kept for now, and their manager is asked to review whether it is still needed.
            Anything not confirmed ends automatically.
          </Callout>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="First name" htmlFor="e-first" error={errors.first_name}>
            <Input id="e-first" value={form.first_name} onChange={set("first_name")} />
          </Field>
          <Field label="Last name" htmlFor="e-last" error={errors.last_name}>
            <Input id="e-last" value={form.last_name} onChange={set("last_name")} />
          </Field>
          <Field label="Work email" htmlFor="e-email" error={errors.email}>
            <Input id="e-email" type="email" value={form.email} onChange={set("email")} />
          </Field>
          <Field label="Phone" htmlFor="e-phone" optional error={errors.phone}>
            <Input id="e-phone" type="tel" value={form.phone} onChange={set("phone")} />
          </Field>
          <Field label="Type" htmlFor="e-type">
            <Select id="e-type" value={form.identity_type} onChange={set("identity_type")}>
              {Object.entries(IDENTITY_TYPES).map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Employee ID" htmlFor="e-emp" optional error={errors.employee_id}>
            <Input id="e-emp" value={form.employee_id} onChange={set("employee_id")} />
          </Field>
          <Field label="Department" htmlFor="e-dept">
            <Select id="e-dept" value={form.department_id} onChange={set("department_id")}>
              <option value="">No department</option>
              {(departments.data ?? []).map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Job title" htmlFor="e-job" optional>
            <Input id="e-job" value={form.job_title} onChange={set("job_title")} />
          </Field>
          <Field label="Location" htmlFor="e-loc" optional>
            <Input id="e-loc" value={form.location} onChange={set("location")} />
          </Field>
          <Field label="Manager" htmlFor="e-mgr" optional>
            <IdentityPicker id="e-mgr" value={manager} onChange={setManager} excludeIds={[identity.id]} />
          </Field>
          <Field label="Start date" htmlFor="e-start" optional>
            <Input id="e-start" type="date" value={form.start_date} onChange={set("start_date")} />
          </Field>
          <Field label="End date" htmlFor="e-end" optional error={errors.end_date} hint="Access is removed automatically on this date.">
            <Input id="e-end" type="date" value={form.end_date} onChange={set("end_date")} />
          </Field>
        </div>
      </div>
    </Dialog>
  );
}

// --- Link console account ----------------------------------------------------------------

function LinkUserDialog({ identity, onClose }: { identity: IdentityDetail; onClose: () => void }) {
  const { orgId } = useSession();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const toast = useToast();
  const [userId, setUserId] = useState(identity.linked_user?.id ?? "");
  const members = useQuery({
    queryKey: [...orgKey, "members"],
    queryFn: () => api<Member[]>(`/organisations/${orgId}/members`),
  });
  const link = useMutation({
    mutationFn: (uid: string | null) =>
      api<IdentityDetail>(`/identities/${identity.id}/link-user`, { method: "POST", body: { user_id: uid } }),
    onSuccess: (_r, uid) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "identity", identity.id] });
      toast("success", uid ? "Console account linked." : "Console account unlinked.");
      onClose();
    },
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title="Link a console account"
      description="Managers and application owners need a linked console account to approve access requests and complete access reviews for their team."
      footer={
        <>
          {identity.linked_user && (
            <Button variant="ghost" className="mr-auto" loading={link.isPending && link.variables === null} onClick={() => link.mutate(null)}>
              Unlink
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={link.isPending && link.variables !== null} disabled={!userId} onClick={() => link.mutate(userId)}>
            Link account
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {link.isError && <Callout tone="critical">{errorMessage(link.error)}</Callout>}
        <Field
          label="Console member"
          htmlFor="lu-member"
          hint="Only people already on the Team page appear here. Invite them first if they are missing."
        >
          <Select id="lu-member" value={userId} onChange={(e) => setUserId(e.target.value)}>
            <option value="">{members.isPending ? "Loading…" : "Choose a team member"}</option>
            {(members.data ?? []).map((m) => (
              <option key={m.user_id} value={m.user_id}>
                {m.full_name || m.email} ({m.email})
              </option>
            ))}
          </Select>
        </Field>
      </div>
    </Dialog>
  );
}

// --- Offboard ----------------------------------------------------------------------------

function OffboardDialog({
  identity,
  onClose,
  onReport,
}: {
  identity: IdentityDetail;
  onClose: () => void;
  onReport: (r: OffboardingReport) => void;
}) {
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const toast = useToast();
  const [reason, setReason] = useState("");
  const [when, setWhen] = useState<"now" | "later">("now");
  const [at, setAt] = useState("");

  const offboard = useMutation({
    mutationFn: () =>
      api<OffboardingReport | { scheduled_for: string }>(`/identities/${identity.id}/offboard`, {
        method: "POST",
        body: { reason: reason.trim(), effective_at: when === "later" && at ? new Date(at).toISOString() : null },
      }),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "identity", identity.id] });
      queryClient.invalidateQueries({ queryKey: [...orgKey, "identities"] });
      if ("scheduled_for" in res) {
        toast("success", `Offboarding scheduled for ${formatDateTime(res.scheduled_for)}.`);
        onClose();
      } else {
        onReport(res);
      }
    },
  });

  const valid = reason.trim().length >= 3 && (when === "now" || !!at);
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Offboard ${identity.display_name}`}
      description="Use this when someone leaves the organisation."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" loading={offboard.isPending} disabled={!valid} onClick={() => offboard.mutate()}>
            {when === "now" ? "Offboard now" : "Schedule offboarding"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {offboard.isError && <Callout tone="critical">{errorMessage(offboard.error)}</Callout>}
        <div className="rounded-[var(--radius-control)] border border-border bg-surface-2/50 p-3 text-sm">
          <p className="font-medium text-fg">What happens</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted">
            <li>Their sign-in account is disabled and every session ends.</li>
            <li>All access is removed from every connected application.</li>
            <li>Pending requests and privileged elevations are cancelled.</li>
            <li>Each removal is checked against the application, and you get a report you can print as proof.</li>
          </ul>
          {(identity.reports ?? 0) > 0 && (
            <p className="mt-2 text-warning-text">
              {identity.reports} {identity.reports === 1 ? "person reports" : "people report"} to them. Give them a new
              manager afterwards.
            </p>
          )}
        </div>
        <fieldset className="space-y-2">
          <legend className="mb-1.5 text-sm font-medium text-fg">When</legend>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" name="ob-when" checked={when === "now"} onChange={() => setWhen("now")} /> Now
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" name="ob-when" checked={when === "later"} onChange={() => setWhen("later")} /> On a
            date and time (for example their last working day)
          </label>
          {when === "later" && (
            <Input type="datetime-local" aria-label="Offboarding date and time" value={at} onChange={(e) => setAt(e.target.value)} />
          )}
        </fieldset>
        <Field label="Reason" htmlFor="ob-reason" hint="For example: resigned, contract ended, dismissed.">
          <Input id="ob-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} />
        </Field>
      </div>
    </Dialog>
  );
}

// --- Tabs --------------------------------------------------------------------------------

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[10rem_1fr] gap-3 py-2 text-sm">
      <dt className="text-muted">{label}</dt>
      <dd className="min-w-0 text-fg">{children ?? "—"}</dd>
    </div>
  );
}

function OverviewTab({ identity }: { identity: IdentityDetail }) {
  const { can } = useSession();
  const [editing, setEditing] = useState(false);
  const [linking, setLinking] = useState(false);
  const deactivated = identity.status === "deactivated";
  const attrs = Object.entries(identity.attributes ?? {});

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <Card className="lg:col-span-2">
        <CardHeader
          title="Profile"
          action={
            can("users.update") &&
            !deactivated && (
              <Button size="sm" variant="secondary" onClick={() => setEditing(true)}>
                <Pencil className="size-4" /> Edit
              </Button>
            )
          }
        />
        <dl className="divide-y divide-border">
          <Row label="Email">{identity.email}</Row>
          <Row label="Username">{identity.username}</Row>
          <Row label="Phone">{identity.phone}</Row>
          <Row label="Employee ID">{identity.employee_id}</Row>
          <Row label="Type">{identityTypeLabel(identity.identity_type)}</Row>
          <Row label="Department">{identity.department?.name}</Row>
          <Row label="Job title">{identity.job_title}</Row>
          <Row label="Location">{identity.location}</Row>
          <Row label="Manager">
            {identity.manager ? (
              <Link href={`/identities/${identity.manager.id}`} className="text-primary-text hover:underline">
                {identity.manager.name}
              </Link>
            ) : (
              "—"
            )}
          </Row>
          <Row label="Direct reports">{identity.reports ?? 0}</Row>
          <Row label="Start date">{formatDate(identity.start_date)}</Row>
          <Row label="End date">
            {identity.end_date ? (
              <>
                {formatDate(identity.end_date)}{" "}
                <span className="text-subtle">(access ends automatically)</span>
              </>
            ) : (
              "—"
            )}
          </Row>
          {attrs.map(([k, v]) => (
            <Row key={k} label={k}>
              {v}
            </Row>
          ))}
        </dl>
      </Card>

      <div className="space-y-6">
        <Card>
          <CardHeader title="Sign-in" />
          <dl className="divide-y divide-border">
            <Row label="Last sign-in">{timeAgo(identity.last_login_at)}</Row>
            <Row label="From IP">{identity.last_login_ip ? <span className="font-mono text-xs">{identity.last_login_ip}</span> : "—"}</Row>
            <Row label="Added by">{IDENTITY_SOURCES[identity.source] ?? identity.source}</Row>
            <Row label="Added on">{formatDate(identity.created_at)}</Row>
            {identity.external_id && <Row label="External ID">{identity.external_id}</Row>}
          </dl>
        </Card>
        <Card>
          <CardHeader
            title="Console account"
            action={
              can("members.manage") && (
                <Button size="sm" variant="secondary" onClick={() => setLinking(true)}>
                  <Link2 className="size-4" /> {identity.linked_user ? "Change" : "Link"}
                </Button>
              )
            }
          />
          {identity.linked_user ? (
            <div className="flex items-center gap-3 text-sm">
              <Avatar name={identity.linked_user.name} />
              <div>
                <p className="font-medium">{identity.linked_user.name}</p>
                <p className="text-xs text-subtle">{identity.linked_user.email}</p>
              </div>
            </div>
          ) : (
            <p className="text-sm text-muted">
              Not linked. {(identity.reports ?? 0) > 0
                ? "This person manages others: link their console account so they can approve requests and complete reviews."
                : "Only needed if they approve access requests or review access."}
            </p>
          )}
        </Card>
      </div>
      {editing && <EditDialog identity={identity} onClose={() => setEditing(false)} />}
      {linking && <LinkUserDialog identity={identity} onClose={() => setLinking(false)} />}
    </div>
  );
}

function SignInsTab({ identity }: { identity: IdentityDetail }) {
  const url = useUrlState();
  const orgKey = useOrgKey();
  const events = useQuery({
    queryKey: [...orgKey, "identity", identity.id, "events", url.page],
    queryFn: () => api<Page<SignInEvent>>(`/identities/${identity.id}/events`, { query: { page: url.page, page_size: 25 } }),
    placeholderData: (p) => p,
  });
  if (events.isPending) return <Skeleton className="h-64" />;
  if (events.isError) return <Callout tone="critical">{errorMessage(events.error)}</Callout>;
  return (
    <Card padded={false}>
      {events.data.items.length === 0 ? (
        <EmptyState title="No sign-in activity yet" />
      ) : (
        <>
          <Table>
            <thead>
              <tr>
                <Th>When</Th>
                <Th>What</Th>
                <Th>Application</Th>
                <Th>From</Th>
                <Th>Risk</Th>
              </tr>
            </thead>
            <tbody>
              {events.data.items.map((e) => (
                <tr key={e.id}>
                  <Td className="text-sm whitespace-nowrap text-muted">{formatDateTime(e.occurred_at)}</Td>
                  <Td>
                    <Badge tone={e.outcome === "failure" || e.category.endsWith("failed") ? "critical" : "neutral"}>
                      {EVENT_CATEGORIES[e.category] ?? e.category}
                    </Badge>
                    {e.error && <p className="mt-1 text-xs text-subtle">{e.error.replaceAll("_", " ")}</p>}
                  </Td>
                  <Td className="text-sm">{e.application?.name ?? e.client_id ?? "—"}</Td>
                  <Td className="text-sm">
                    <span className="font-mono text-xs">{e.ip_address ?? "—"}</span>
                    {e.country && <span className="text-muted"> · {e.country}</span>}
                  </Td>
                  <Td>
                    {(e.risk_reasons ?? []).length > 0 ? (
                      <span className="flex flex-wrap gap-1">
                        {e.risk_reasons!.map((r) => (
                          <Badge key={r} tone="high">
                            {RISK_REASONS[r] ?? r}
                          </Badge>
                        ))}
                      </span>
                    ) : (
                      <span className="text-xs text-subtle">—</span>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
          <Pager
            page={events.data.page}
            total={events.data.total}
            pageSize={events.data.page_size}
            noun={["event", "events"]}
            onPage={(p) => url.set({ page: String(p) }, true)}
          />
        </>
      )}
    </Card>
  );
}

function HistoryTab({ identity }: { identity: IdentityDetail }) {
  const orgKey = useOrgKey();
  const history = useQuery({
    queryKey: [...orgKey, "identity", identity.id, "history"],
    queryFn: () => api<HistoryEvent[]>(`/identities/${identity.id}/history`),
  });
  if (history.isPending) return <Skeleton className="h-64" />;
  if (history.isError) return <Callout tone="critical">{errorMessage(history.error)}</Callout>;
  if (history.data.length === 0) return <Card><EmptyState title="No history yet" /></Card>;
  return (
    <Card>
      <ol className="relative space-y-5 border-l border-border pl-6">
        {history.data.map((e) => {
          const t = HISTORY_TYPES[e.type] ?? { label: e.type.replaceAll("_", " "), tone: "neutral" as Tone };
          return (
            <li key={e.id} className="relative">
              <span className="absolute top-1.5 -left-[1.6rem] size-2.5 rounded-full border-2 border-surface bg-primary" aria-hidden />
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={t.tone}>{t.label}</Badge>
                <span className="text-xs text-subtle">{formatDateTime(e.created_at)}</span>
              </div>
              <p className="mt-1 text-sm text-fg">{e.summary}</p>
              <p className="text-xs text-muted">By {e.actor ?? "the system"}</p>
            </li>
          );
        })}
      </ol>
    </Card>
  );
}

function OffboardingTab({ identity }: { identity: IdentityDetail }) {
  const orgKey = useOrgKey();
  const report = useQuery({
    queryKey: [...orgKey, "identity", identity.id, "offboarding"],
    queryFn: () => api<OffboardingReport>(`/identities/${identity.id}/offboarding`),
    refetchInterval: (q) => (q.state.data && !q.state.data.complete ? 10_000 : false),
  });
  if (report.isPending) return <Skeleton className="h-64" />;
  if (report.isError) return <Callout tone="critical">{errorMessage(report.error)}</Callout>;
  return (
    <Card>
      <OffboardingReportView report={report.data} name={identity.display_name} email={identity.email} />
    </Card>
  );
}

// --- Page --------------------------------------------------------------------------------

export default function IdentityPage() {
  const { id } = useParams<{ id: string }>();
  const { can, me } = useSession();
  const toast = useToast();
  const url = useUrlState();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const key = [...orgKey, "identity", id];
  const [dialog, setDialog] = useState<null | "suspend" | "restore" | "offboard">(null);
  const [report, setReport] = useState<OffboardingReport | null>(null);

  const q = useQuery({ queryKey: key, queryFn: () => api<IdentityDetail>(`/identities/${id}`) });

  const statusAction = useMutation({
    mutationFn: ({ kind, reason }: { kind: "suspend" | "restore"; reason: string }) =>
      api<IdentityDetail>(`/identities/${id}/${kind}`, { method: "POST", body: { reason } }),
    onSuccess: (_r, { kind }) => {
      queryClient.invalidateQueries({ queryKey: key });
      queryClient.invalidateQueries({ queryKey: [...orgKey, "identities"] });
      toast("success", kind === "suspend" ? "Suspended. They can't sign in until restored." : "Restored. They can sign in again.");
      setDialog(null);
    },
  });
  const cancelOffboarding = useMutation({
    mutationFn: () => api(`/identities/${id}/cancel-offboarding`, { method: "POST" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: key });
      toast("success", "Scheduled offboarding cancelled.");
    },
    onError: (e) => toast("error", errorMessage(e)),
  });

  const back = (
    <Link href="/identities" className="mb-3 inline-flex items-center gap-1.5 text-sm text-muted hover:text-fg">
      <ArrowLeft className="size-4" /> Users & identities
    </Link>
  );

  if (q.isPending) {
    return (
      <>
        {back}
        <Skeleton className="mb-6 h-14 w-80" />
        <Skeleton className="h-80" />
      </>
    );
  }
  if (q.isError) {
    return (
      <>
        {back}
        <Callout tone="critical">{errorMessage(q.error)}</Callout>
      </>
    );
  }

  const i = q.data;
  const deactivated = i.status === "deactivated";
  const isSelf = i.linked_user?.id === me.user.id;
  const tabs = [
    ...(deactivated ? [{ key: "offboarding", label: "Offboarding report" }] : []),
    { key: "overview", label: "Overview" },
    { key: "access", label: "Access" },
    { key: "security", label: "Security" },
    ...(can("sessions.read") ? [{ key: "sign-ins", label: "Sign-ins" }] : []),
    { key: "history", label: "History" },
  ];
  const tab = tabs.some((t) => t.key === url.get("tab")) ? url.get("tab") : tabs[0].key;

  return (
    <>
      <PageHeader
        back={back}
        title={
          <span className="flex flex-wrap items-center gap-3">
            <Avatar name={i.display_name} className="size-10 text-sm" />
            {i.display_name}
            <IdentityStatusBadge status={i.status} />
            {i.privileged && <PrivilegedBadge />}
          </span>
        }
        description={[i.job_title, i.department?.name, identityTypeLabel(i.identity_type), i.email].filter(Boolean).join(" · ")}
        actions={
          <>
            {!deactivated && !i.offboard_at && can("users.offboard") && !isSelf && (
              <Button variant="secondary" onClick={() => setDialog("offboard")}>
                <UserX className="size-4" /> Offboard
              </Button>
            )}
            {["active", "invited", "locked"].includes(i.status) && can("users.suspend") && !isSelf && (
              <Button variant="secondary" onClick={() => setDialog("suspend")}>
                <Ban className="size-4" /> Suspend
              </Button>
            )}
            {((i.status === "suspended" && can("users.suspend")) || (deactivated && can("users.offboard"))) && (
              <Button variant="secondary" onClick={() => setDialog("restore")}>
                <RotateCcw className="size-4" /> {deactivated ? "Re-activate" : "Restore"}
              </Button>
            )}
          </>
        }
      />

      <div className="mb-5 space-y-3">
        <EngineStateCallout state={i.engine_state} />
        {i.status === "suspended" && (
          <Callout tone="warning" title="Suspended">
            Sign-in is blocked; their access is kept for when they return.
            {i.suspended_reason && ` Reason: ${i.suspended_reason}`}
          </Callout>
        )}
        {i.offboard_at && !deactivated && (
          <Callout
            tone="warning"
            icon={<CalendarClock className="size-4" />}
            title={`Offboarding scheduled for ${formatDateTime(i.offboard_at)}`}
            action={
              can("users.offboard") && (
                <Button size="sm" variant="secondary" loading={cancelOffboarding.isPending} onClick={() => cancelOffboarding.mutate()}>
                  Cancel offboarding
                </Button>
              )
            }
          >
            {i.deactivation_reason ? `Reason: ${i.deactivation_reason}. ` : ""}All access is removed automatically at that time.
          </Callout>
        )}
        {deactivated && (
          <Callout tone="neutral" icon={<FileCheck2 className="size-4" />} title={`Offboarded ${formatDate(i.deactivated_at)}`}>
            Their account is disabled and access removed. The offboarding report shows each removal and whether it was
            verified.
          </Callout>
        )}
      </div>

      <div role="tablist" aria-label="Identity sections" className="mb-5 flex gap-1 overflow-x-auto border-b border-border">
        {tabs.map((t) => (
          <button
            key={t.key}
            role="tab"
            type="button"
            aria-selected={tab === t.key}
            onClick={() => url.set({ tab: t.key })}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm font-medium whitespace-nowrap transition-colors",
              tab === t.key ? "border-primary text-fg" : "border-transparent text-muted hover:text-fg",
            )}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div role="tabpanel">
        {tab === "overview" && <OverviewTab identity={i} />}
        {tab === "access" && <AccessTab identity={i} />}
        {tab === "security" && <SecurityTab identity={i} />}
        {tab === "sign-ins" && <SignInsTab identity={i} />}
        {tab === "history" && <HistoryTab identity={i} />}
        {tab === "offboarding" && <OffboardingTab identity={i} />}
      </div>

      {(dialog === "suspend" || dialog === "restore") && (
        <ReasonDialog
          open
          onClose={() => {
            statusAction.reset();
            setDialog(null);
          }}
          title={dialog === "suspend" ? `Suspend ${i.display_name}?` : `${deactivated ? "Re-activate" : "Restore"} ${i.display_name}?`}
          description={
            dialog === "suspend"
              ? "They are signed out everywhere and can't sign in. Their access is kept, so restoring them later puts everything back. Use this for leave, investigations or a lost phone."
              : deactivated
                ? "Their sign-in account is enabled again. Access from their department, job and groups is granted again automatically; anything else must be requested again."
                : "They can sign in again with the access they had before."
          }
          confirmLabel={dialog === "suspend" ? "Suspend" : deactivated ? "Re-activate" : "Restore"}
          danger={dialog === "suspend"}
          loading={statusAction.isPending}
          error={statusAction.isError ? errorMessage(statusAction.error) : null}
          onConfirm={(reason) => statusAction.mutate({ kind: dialog, reason })}
        />
      )}
      {dialog === "offboard" && (
        <OffboardDialog
          identity={i}
          onClose={() => setDialog(null)}
          onReport={(r) => {
            setDialog(null);
            setReport(r);
          }}
        />
      )}
      {report && (
        <Dialog
          open
          wide
          onClose={() => setReport(null)}
          title={`${i.display_name} has been offboarded`}
          description="Removals are still finishing in the background. The report on this page updates as each one is confirmed."
          footer={
            <Button
              onClick={() => {
                setReport(null);
                url.set({ tab: "offboarding" });
              }}
            >
              View full report
            </Button>
          }
        >
          <OffboardingReportView report={report} name={i.display_name} email={i.email} />
        </Dialog>
      )}
    </>
  );
}
