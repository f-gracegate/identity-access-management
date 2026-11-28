"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Clock, KeyRound, RotateCw, ShieldAlert, ShieldCheck, Undo2, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Dialog } from "@/components/dialog";
import { useToast } from "@/components/providers";
import { useOrgKey, useSession } from "@/components/session";
import {
  CHANGE_STATUS,
  KeyValues,
  MfaAdoptionTable,
  PasswordDialog,
  humanize,
  type ChangeApproval,
  type Person,
} from "@/components/security-ui";
import {
  Badge,
  Button,
  Callout,
  Card,
  CardHeader,
  EmptyState,
  Field,
  Input,
  PageHeader,
  Skeleton,
  Table,
  Td,
  Textarea,
  Th,
  cn,
} from "@/components/ui";
import { api, ApiError, errorMessage } from "@/lib/api";
import { formatDate, formatDateTime, timeAgo } from "@/lib/format";
import { CHANGE_KINDS } from "@/lib/labels";

// --- Types -----------------------------------------------------------------------------------

type Settings = Record<string, unknown>;
type PolicyResponse = {
  version: number;
  settings: Settings;
  defaults: Settings;
  limits: Record<string, [number, number]>;
  updated_at: string | null;
  updated_by: Person;
  pending_changes: ChangeApproval[];
};
type PolicySaveResult = {
  status: "applied" | "pending" | "approved" | "unchanged";
  version?: number;
  change?: ChangeApproval;
  message?: string;
};
type PolicyVersion = {
  version: number;
  changes: Settings;
  changed_by: Person;
  approved_by: Person;
  created_at: string;
};
type SigningKey = {
  kid: string;
  algorithm: string;
  status: string;
  provider: string;
  priority: number | null;
  valid_to: string | null;
};

// --- Settings catalogue ------------------------------------------------------------------------

type FieldKind = "number" | "bool" | "mfa" | "countries";
type SettingDef = { key: string; label: string; help: string; kind: FieldKind; unit?: string };
type SectionDef = { title: string; description: string; fields: SettingDef[] };

const SECTIONS: SectionDef[] = [
  {
    title: "Multi-factor authentication (MFA)",
    description: "A second sign-in step, such as an authenticator app or passkey, stops most account takeovers that start with a stolen password.",
    fields: [
      { key: "mfa_requirement", label: "Who must use MFA", help: "", kind: "mfa" },
      {
        key: "passkeys_enabled",
        label: "Allow passkeys",
        help: "People can sign in with their phone or laptop's fingerprint, face or PIN instead of a password. Passkeys cannot be phished.",
        kind: "bool",
      },
    ],
  },
  {
    title: "Passwords",
    description: "Applies the next time each person sets or changes their password.",
    fields: [
      { key: "password_min_length", label: "Minimum length", help: "12 or more characters is recommended. Long passphrases are easier to remember than complex short passwords.", kind: "number", unit: "characters" },
      { key: "password_require_mixed", label: "Require upper case, lower case, numbers and symbols", help: "Adds complexity rules on top of the minimum length.", kind: "bool" },
      { key: "password_history", label: "Remember previous passwords", help: "People cannot reuse this many of their most recent passwords. 0 turns this off.", kind: "number", unit: "passwords" },
    ],
  },
  {
    title: "Lockout after failed sign-ins",
    description: "Slows down anyone trying to guess passwords.",
    fields: [
      { key: "lockout_failures", label: "Lock the account after", help: "Number of wrong passwords in a row before the account is locked.", kind: "number", unit: "failed attempts" },
      { key: "lockout_minutes", label: "Keep it locked for", help: "An administrator can clear a lockout sooner from the person's page.", kind: "number", unit: "minutes" },
    ],
  },
  {
    title: "Session lifetimes",
    description: "How long people stay signed in to connected applications.",
    fields: [
      { key: "session_idle_minutes", label: "Sign out after inactivity", help: "Shorter is safer on shared computers.", kind: "number", unit: "minutes" },
      { key: "session_max_hours", label: "Maximum session length", help: "People must sign in again after this long, even if active.", kind: "number", unit: "hours" },
    ],
  },
  {
    title: "Joiners, movers and leavers",
    description: "Keeps access in step with people's jobs.",
    fields: [
      { key: "dormant_days", label: "Treat an account as dormant after", help: "Accounts with no sign-in for this long are flagged so you can suspend ones no longer needed.", kind: "number", unit: "days" },
      { key: "mover_review", label: "Review access when someone changes job", help: "When a person's department or job title changes, their manager confirms which old access they still need.", kind: "bool" },
      { key: "mover_review_days", label: "Time allowed for a mover review", help: "Access not confirmed in time is flagged.", kind: "number", unit: "days" },
      { key: "leaver_delete_after_days", label: "Delete a leaver's sign-in account after", help: "Counted from offboarding. Their record and history stay in the audit trail. 0 deletes it immediately.", kind: "number", unit: "days" },
      { key: "contractor_max_days", label: "Maximum contractor account length", help: "Contractor accounts must have an end date no later than this.", kind: "number", unit: "days" },
    ],
  },
  {
    title: "Access requests and reviews",
    description: "",
    fields: [
      { key: "request_expiry_days", label: "Access requests expire after", help: "Requests nobody decides on are closed automatically.", kind: "number", unit: "days" },
      { key: "review_reminder_days", label: "Remind reviewers every", help: "For access reviews still in progress.", kind: "number", unit: "days" },
    ],
  },
  {
    title: "Privileged access",
    description: "Administrator-level access to critical systems.",
    fields: [
      { key: "max_privileged_minutes", label: "Longest elevation allowed", help: "Temporary privileged access ends automatically after this long.", kind: "number", unit: "minutes" },
      { key: "dual_approval_critical", label: "Two approvers for critical applications", help: "Privileged access to applications marked critical needs two different approvers.", kind: "bool" },
    ],
  },
  {
    title: "Risk detection",
    description: "When to raise a finding about unusual sign-ins. Findings are risk indicators for your team to check, not proof of compromise.",
    fields: [
      { key: "failed_login_threshold", label: "Flag repeated failed sign-ins after", help: "", kind: "number", unit: "failures" },
      { key: "failed_login_window_minutes", label: "…within", help: "The time window the failures are counted in.", kind: "number", unit: "minutes" },
      { key: "expected_countries", label: "Countries sign-ins are expected from", help: "Two-letter codes separated by commas, for example GH, NG, GB. Sign-ins from anywhere else raise a finding. Leave empty to accept any country.", kind: "countries" },
    ],
  },
];

const ALL_FIELDS = SECTIONS.flatMap((s) => s.fields);
const LABELS: Record<string, string> = Object.fromEntries(ALL_FIELDS.map((f) => [f.key, f.label]));
const settingLabel = (k: string) => LABELS[k] ?? humanize(k);

const MFA_OPTIONS = [
  { value: "everyone", label: "Everyone", help: "Recommended. Every person must set up MFA before they can use connected applications." },
  {
    value: "privileged",
    label: "Privileged people and administrators only",
    help: "People with privileged access and console administrators must use MFA. Everyone else can sign in with a password alone, so a stolen password is enough to get into their account.",
  },
  {
    value: "off",
    label: "Off",
    help: "Not recommended. Nobody is required to use MFA. Accounts are protected only by passwords, which are often reused, guessed or phished.",
  },
];
const MFA_LEVELS = ["off", "privileged", "everyone"];

// Mirror of backend policy.weakening_changes, so we can warn before saving.
function weakening(current: Settings, proposed: Settings): string[] {
  const out: string[] = [];
  const num = (v: unknown) => Number(v ?? 0);
  for (const k of ["password_min_length", "password_history"]) if (k in proposed && num(proposed[k]) < num(current[k])) out.push(k);
  for (const k of ["lockout_failures", "session_idle_minutes", "session_max_hours", "dormant_days", "max_privileged_minutes", "failed_login_threshold"])
    if (k in proposed && num(proposed[k]) > num(current[k])) out.push(k);
  if ("lockout_minutes" in proposed && num(proposed.lockout_minutes) < num(current.lockout_minutes)) out.push("lockout_minutes");
  if ("mfa_requirement" in proposed && MFA_LEVELS.indexOf(String(proposed.mfa_requirement)) < MFA_LEVELS.indexOf(String(current.mfa_requirement)))
    out.push("mfa_requirement");
  for (const k of ["password_require_mixed", "passkeys_enabled", "mover_review", "dual_approval_critical"])
    if (current[k] === true && proposed[k] === false) out.push(k);
  if ("expected_countries" in proposed && (current.expected_countries as string[] | undefined)?.length && !(proposed.expected_countries as string[]).length)
    out.push("expected_countries");
  return out;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const parseCountries = (text: string) =>
  text
    .split(/[\s,]+/)
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean);

function describeValue(key: string, v: unknown): string {
  if (key === "mfa_requirement") return MFA_OPTIONS.find((o) => o.value === v)?.label ?? String(v);
  if (typeof v === "boolean") return v ? "On" : "Off";
  if (Array.isArray(v)) return v.length ? v.join(", ") : "Any country";
  if (v === null || v === undefined) return "Not set";
  const unit = ALL_FIELDS.find((f) => f.key === key)?.unit;
  return unit ? `${v} ${unit}` : String(v);
}

function ChangeList({ changes }: { changes: Settings }) {
  return (
    <ul className="space-y-0.5 text-sm">
      {Object.entries(changes).map(([k, v]) => (
        <li key={k}>
          <span className="text-muted">{settingLabel(k)}:</span> {describeValue(k, v)}
        </li>
      ))}
    </ul>
  );
}

// --- Reauthentication orchestration ---------------------------------------------------------------

type Pending =
  | { kind: "policy"; changes: Settings; weak: string[] }
  | { kind: "rotate" }
  | { kind: "approve"; change: ChangeApproval; comment: string };

const isReauth = (e: unknown) => e instanceof ApiError && e.code === "reauthentication_required";

// --- Policy form -----------------------------------------------------------------------------------

function Toggle({ id, checked, disabled, onChange }: { id: string; checked: boolean; disabled?: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50",
        checked ? "bg-primary" : "bg-border-strong",
      )}
    >
      <span className={cn("inline-block size-5 rounded-full bg-white shadow transition-transform", checked ? "translate-x-5" : "translate-x-0.5")} />
    </button>
  );
}

function SettingRow({
  def,
  value,
  countriesText,
  limits,
  changed,
  weak,
  editable,
  error,
  onChange,
  onCountries,
}: {
  def: SettingDef;
  value: unknown;
  countriesText: string;
  limits?: [number, number];
  changed: boolean;
  weak: boolean;
  editable: boolean;
  error?: string;
  onChange: (v: unknown) => void;
  onCountries: (text: string) => void;
}) {
  const id = `policy-${def.key}`;
  const marker = (
    <>
      {changed && <Badge tone="info">Changed</Badge>}
      {weak && <Badge tone="warning">Needs second approval</Badge>}
    </>
  );

  if (def.kind === "mfa") {
    return (
      <fieldset className="space-y-2">
        <legend className="mb-2 flex items-center gap-2 text-sm font-medium">
          {def.label} {marker}
        </legend>
        {MFA_OPTIONS.map((o) => (
          <label
            key={o.value}
            className={cn(
              "flex cursor-pointer gap-3 rounded-[var(--radius-control)] border p-3 text-sm",
              value === o.value ? "border-primary bg-primary-soft/40" : "border-border",
              !editable && "cursor-default",
            )}
          >
            <input
              type="radio"
              name="mfa_requirement"
              value={o.value}
              checked={value === o.value}
              disabled={!editable}
              onChange={() => onChange(o.value)}
              className="mt-0.5 accent-[var(--primary)]"
            />
            <span>
              <span className="font-medium">{o.label}</span>
              <span className={cn("block text-[13px]", o.value === "everyone" ? "text-muted" : "text-warning-text")}>{o.help}</span>
            </span>
          </label>
        ))}
      </fieldset>
    );
  }

  if (def.kind === "bool") {
    return (
      <div className="flex items-start justify-between gap-4">
        <div>
          <label htmlFor={id} className="flex flex-wrap items-center gap-2 text-sm font-medium">
            {def.label} {marker}
          </label>
          {def.help && <p className="mt-0.5 text-[13px] text-subtle">{def.help}</p>}
        </div>
        <Toggle id={id} checked={value === true} disabled={!editable} onChange={onChange} />
      </div>
    );
  }

  if (def.kind === "countries") {
    return (
      <Field label={def.label} htmlFor={id} hint={def.help} error={error}>
        <div className="flex items-center gap-2">
          <Input id={id} value={countriesText} disabled={!editable} onChange={(e) => onCountries(e.target.value)} placeholder="Any country" invalid={!!error} />
          {marker}
        </div>
      </Field>
    );
  }

  const range = limits ? `Between ${limits[0]} and ${limits[1]}.` : "";
  return (
    <Field label={def.label} htmlFor={id} hint={[def.help, range].filter(Boolean).join(" ")} error={error}>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={id}
          type="number"
          inputMode="numeric"
          className="w-28"
          min={limits?.[0]}
          max={limits?.[1]}
          value={value === "" || value === undefined || value === null ? "" : String(value)}
          disabled={!editable}
          invalid={!!error}
          onChange={(e) => onChange(e.target.value === "" ? "" : Number(e.target.value))}
        />
        {def.unit && <span className="text-sm text-muted">{def.unit}</span>}
        {marker}
      </div>
    </Field>
  );
}

// --- Page -----------------------------------------------------------------------------------------

export default function AuthenticationPage() {
  const { can, me } = useSession();
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const policyKey = useOrgKey("security", "policy");
  const changesKey = useOrgKey("security", "changes");
  const historyKey = useOrgKey("security", "policy-history");
  const keysKey = useOrgKey("security", "signing-keys");

  const policy = useQuery({ queryKey: policyKey, queryFn: () => api<PolicyResponse>("/security/policy") });
  const changeList = useQuery({ queryKey: changesKey, queryFn: () => api<ChangeApproval[]>("/security/changes") });
  const history = useQuery({ queryKey: historyKey, queryFn: () => api<PolicyVersion[]>("/security/policy/history") });
  const keys = useQuery({ queryKey: keysKey, queryFn: () => api<SigningKey[]>("/security/signing-keys") });

  // Draft edits keyed by setting name; anything not in here shows the saved value.
  const [edits, setEdits] = useState<Settings>({});
  const [countriesText, setCountriesText] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [reauthError, setReauthError] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<ChangeApproval | null>(null);
  const [approving, setApproving] = useState<ChangeApproval | null>(null);
  const [comment, setComment] = useState("");

  const editable = can("policies.manage");
  const saved = policy.data?.settings ?? {};
  const value = (k: string) => (k in edits ? edits[k] : saved[k]);
  const countriesShown = countriesText ?? ((saved.expected_countries as string[] | undefined) ?? []).join(", ");

  const proposed: Settings = {};
  for (const [k, v] of Object.entries(edits)) if (!same(v, saved[k])) proposed[k] = v;
  const weak = weakening(saved, proposed);

  const errors: Record<string, string> = {};
  for (const [k, v] of Object.entries(proposed)) {
    const lim = policy.data?.limits[k];
    if (lim && (typeof v !== "number" || !Number.isInteger(v) || v < lim[0] || v > lim[1])) errors[k] = `Enter a whole number from ${lim[0]} to ${lim[1]}.`;
    if (k === "expected_countries" && !(v as string[]).every((c) => /^[A-Z]{2}$/.test(c))) errors[k] = "Use two-letter country codes, for example GH.";
  }
  const dirty = Object.keys(proposed).length > 0;

  function refreshAll() {
    queryClient.invalidateQueries({ queryKey: [...orgKey, "security"] });
    queryClient.invalidateQueries({ queryKey: [...orgKey, "analytics"] });
  }

  function reset() {
    setEdits({});
    setCountriesText(null);
  }

  const savePolicy = useMutation({
    mutationFn: (vars: { changes: Settings; password?: string }) =>
      api<PolicySaveResult>("/security/policy", { method: "PUT", body: vars }),
    onSuccess: (res) => {
      setPending(null);
      setReauthError(null);
      reset();
      refreshAll();
      if (res.status === "pending") toast("success", "Saved for approval. A second administrator must approve these changes before they take effect.");
      else if (res.status === "approved") toast("success", res.message ?? "Applied. No second administrator is available to approve.");
      else if (res.status === "unchanged") toast("success", "Nothing to change.");
      else toast("success", "Security policy updated.");
    },
    onError: (e, vars) => {
      if (isReauth(e)) {
        setReauthError(vars.password ? errorMessage(e) : null);
        setPending({ kind: "policy", changes: vars.changes, weak: weakening(saved, vars.changes) });
      } else if (pending) setReauthError(errorMessage(e));
      else toast("error", errorMessage(e));
    },
  });

  const rotate = useMutation({
    mutationFn: (password: string) => api<ChangeApproval>("/security/signing-keys/rotate", { method: "POST", body: { password } }),
    onSuccess: (c) => {
      setPending(null);
      setReauthError(null);
      refreshAll();
      toast(
        "success",
        c.status === "pending"
          ? "Key rotation requested. A second administrator must approve it."
          : "Signing keys rotated. Connected applications pick up the new key automatically.",
      );
    },
    onError: (e) => setReauthError(errorMessage(e)),
  });

  const decide = useMutation({
    mutationFn: (vars: { id: string; approve: boolean; comment?: string; password?: string }) =>
      api<ChangeApproval>(`/security/changes/${vars.id}/decide`, {
        method: "POST",
        body: { approve: vars.approve, comment: vars.comment || null, password: vars.password },
      }),
    onSuccess: (c) => {
      setPending(null);
      setApproving(null);
      setRejecting(null);
      setReauthError(null);
      setComment("");
      refreshAll();
      toast(
        c.status === "failed" ? "error" : "success",
        c.status === "approved" ? "Change approved and applied." : c.status === "rejected" ? "Change rejected." : `Change ${CHANGE_STATUS[c.status]?.label.toLowerCase() ?? c.status}.`,
      );
    },
    onError: (e) => {
      if (pending || approving) setReauthError(errorMessage(e));
      else toast("error", errorMessage(e));
    },
  });

  const cancel = useMutation({
    mutationFn: (id: string) => api<ChangeApproval>(`/security/changes/${id}/cancel`, { method: "POST" }),
    onSuccess: () => {
      refreshAll();
      toast("success", "Change request cancelled.");
    },
    onError: (e) => toast("error", errorMessage(e)),
  });

  const pendingChanges = (changeList.data ?? []).filter((c) => c.status === "pending");
  const pastChanges = (changeList.data ?? []).filter((c) => c.status !== "pending").slice(0, 10);

  function confirmPassword(password: string) {
    if (!pending) return;
    setReauthError(null);
    if (pending.kind === "policy") savePolicy.mutate({ changes: pending.changes, password });
    else if (pending.kind === "rotate") rotate.mutate(password);
    else decide.mutate({ id: pending.change.id, approve: true, comment: pending.comment, password });
  }

  return (
    <>
      <PageHeader
        title="Authentication & MFA"
        description="How people in your organisation sign in to connected applications, and the rules that protect their accounts."
      />

      {policy.isError && (
        <div className="mb-5">
          <Callout tone="critical">{errorMessage(policy.error)}</Callout>
        </div>
      )}

      <div className="mb-5">
        <Callout tone="info" icon={<ShieldCheck className="size-4" />} title="Weakening changes need a second administrator">
          Making a rule stricter takes effect straight away. Making it weaker, for example turning MFA off or allowing
          longer sessions, needs your password and then approval by another administrator. This stops one compromised
          or mistaken account from lowering your defences alone.
        </Callout>
      </div>

      {pendingChanges.length > 0 && (
        <Card className="mb-6" padded={false}>
          <div className="p-5 pb-3">
            <CardHeader title="Waiting for approval" description="Changes another administrator has asked for. They take effect only when approved." />
          </div>
          <ul className="divide-y divide-border border-t border-border">
            {pendingChanges.map((c) => (
              <li key={c.id} className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-start">
                <Clock className="mt-0.5 hidden size-4 shrink-0 text-warning sm:block" />
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    {c.summary} <Badge tone="neutral">{CHANGE_KINDS[c.kind] ?? humanize(c.kind)}</Badge>
                  </p>
                  {c.kind === "policy_change" && typeof c.payload.changes === "object" && c.payload.changes && (
                    <ChangeList changes={c.payload.changes as Settings} />
                  )}
                  <p className="text-xs text-subtle">
                    Requested by {c.requested_by?.name ?? "someone"} {timeAgo(c.created_at).toLowerCase()}
                    {c.expires_at && ` · expires ${formatDate(c.expires_at)}`}
                  </p>
                </div>
                <div className="flex shrink-0 gap-2">
                  {c.can_decide && (
                    <>
                      <Button size="sm" onClick={() => { setComment(""); setReauthError(null); setApproving(c); }}>
                        <Check className="size-4" /> Approve
                      </Button>
                      <Button size="sm" variant="secondary" onClick={() => { setComment(""); setRejecting(c); }}>
                        <X className="size-4" /> Reject
                      </Button>
                    </>
                  )}
                  {c.requested_by?.id === me.user.id && (
                    <Button size="sm" variant="ghost" loading={cancel.isPending && cancel.variables === c.id} onClick={() => cancel.mutate(c.id)}>
                      Cancel request
                    </Button>
                  )}
                  {!c.can_decide && c.requested_by?.id !== me.user.id && <span className="text-xs text-subtle">Waiting for an approver</span>}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="grid gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="space-y-6">
          {!policy.data ? (
            <Skeleton className="h-96" />
          ) : (
            SECTIONS.map((section) => (
              <Card key={section.title}>
                <CardHeader title={section.title} description={section.description || undefined} />
                <div className="space-y-5">
                  {section.fields.map((def) => (
                    <SettingRow
                      key={def.key}
                      def={def}
                      value={value(def.key)}
                      countriesText={countriesShown}
                      limits={policy.data.limits[def.key]}
                      changed={def.key in proposed}
                      weak={weak.includes(def.key)}
                      editable={editable}
                      error={errors[def.key]}
                      onChange={(v) => setEdits((e) => ({ ...e, [def.key]: v }))}
                      onCountries={(text) => {
                        setCountriesText(text);
                        setEdits((e) => ({ ...e, expected_countries: parseCountries(text) }));
                      }}
                    />
                  ))}
                </div>
              </Card>
            ))
          )}

          {!editable && policy.data && (
            <p className="text-sm text-muted">You can view these settings. Only security administrators and owners can change them.</p>
          )}
        </div>

        <div className="space-y-6">
          <Card padded={false}>
            <div className="p-5 pb-0">
              <CardHeader
                title="Token signing keys"
                description="Connected applications use these keys to check that sign-in tokens really come from your sign-in service. Rotate them if you suspect a key has leaked, or as routine hygiene."
                action={
                  can("keys.manage") && (
                    <Button size="sm" variant="secondary" onClick={() => { setReauthError(null); setPending({ kind: "rotate" }); }}>
                      <RotateCw className="size-4" /> Rotate
                    </Button>
                  )
                }
              />
            </div>
            {keys.isPending ? (
              <Skeleton className="m-5 h-20" />
            ) : keys.isError ? (
              <div className="p-5">
                <Callout tone="critical">{errorMessage(keys.error)}</Callout>
              </div>
            ) : !keys.data?.length ? (
              <EmptyState icon={<KeyRound className="size-5" />} title="No keys yet" description="Keys appear once your sign-in service is ready." />
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>Key</Th>
                    <Th>Type</Th>
                    <Th>Status</Th>
                    <Th>Valid until</Th>
                  </tr>
                </thead>
                <tbody>
                  {keys.data.map((k) => (
                    <tr key={k.kid}>
                      <Td className="max-w-[10rem] truncate font-mono text-xs" >
                        <span title={k.kid}>{k.kid}</span>
                      </Td>
                      <Td className="text-sm">{k.algorithm}</Td>
                      <Td>
                        <Badge tone={k.status === "ACTIVE" ? "success" : k.status === "PASSIVE" ? "info" : "neutral"}>
                          {k.status === "ACTIVE" ? "In use" : k.status === "PASSIVE" ? "Still accepted" : humanize(k.status.toLowerCase())}
                        </Badge>
                      </Td>
                      <Td className="text-sm text-muted">{formatDate(k.valid_to)}</Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>

          <Card>
            <CardHeader
              title="Policy history"
              description={
                policy.data
                  ? `Version ${policy.data.version}${policy.data.updated_at ? `, last changed ${formatDateTime(policy.data.updated_at)}` : ""}${policy.data.updated_by ? ` by ${policy.data.updated_by.name}` : ""}.`
                  : undefined
              }
            />
            {history.isPending ? (
              <Skeleton className="h-24" />
            ) : !history.data?.length ? (
              <p className="text-sm text-muted">No changes yet. Your organisation is using the recommended defaults.</p>
            ) : (
              <ol className="space-y-4">
                {history.data.slice(0, 20).map((v) => (
                  <li key={v.version} className="border-l-2 border-border pl-3">
                    <p className="text-sm font-medium">
                      Version {v.version} <span className="font-normal text-subtle">· {formatDateTime(v.created_at)}</span>
                    </p>
                    <p className="mb-1 text-xs text-subtle">
                      {v.changed_by ? `Changed by ${v.changed_by.name}` : "System"}
                      {v.approved_by && ` · approved by ${v.approved_by.name}`}
                    </p>
                    <ChangeList changes={v.changes ?? {}} />
                  </li>
                ))}
              </ol>
            )}
          </Card>

          {pastChanges.length > 0 && (
            <Card>
              <CardHeader title="Recent approval decisions" />
              <ul className="space-y-3 text-sm">
                {pastChanges.map((c) => {
                  const s = CHANGE_STATUS[c.status] ?? { label: humanize(c.status), tone: "neutral" as const };
                  return (
                    <li key={c.id}>
                      <p className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{c.summary}</span> <Badge tone={s.tone}>{s.label}</Badge>
                      </p>
                      <p className="text-xs text-subtle">
                        Requested by {c.requested_by?.name ?? "someone"}
                        {c.decided_by && ` · decided by ${c.decided_by.name}`} · {formatDateTime(c.decided_at ?? c.created_at)}
                      </p>
                      {c.decision_comment && <p className="text-xs text-muted">&ldquo;{c.decision_comment}&rdquo;</p>}
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}
        </div>
      </div>

      {can("analytics.read") && (
        <Card padded={false} className="mt-6">
          <div className="p-5 pb-0">
            <CardHeader title="MFA adoption by department" description="People with live accounts who have set up a second sign-in step." />
          </div>
          <MfaAdoptionTable />
        </Card>
      )}

      {editable && dirty && (
        <div className="sticky bottom-4 z-10 mt-6">
          <div className="flex flex-wrap items-center gap-3 rounded-[var(--radius-card)] border border-border bg-surface p-3 shadow-lg">
            <p className="min-w-0 flex-1 text-sm">
              {Object.keys(proposed).length} unsaved change{Object.keys(proposed).length === 1 ? "" : "s"}
              {weak.length > 0 && (
                <span className="flex items-center gap-1 text-[13px] text-warning-text">
                  <ShieldAlert className="size-3.5" /> {weak.length} weaken{weak.length === 1 ? "s" : ""} security and will need a second administrator&apos;s approval.
                </span>
              )}
            </p>
            <Button variant="ghost" onClick={reset}>
              <Undo2 className="size-4" /> Discard
            </Button>
            <Button loading={savePolicy.isPending && !pending} disabled={Object.keys(errors).length > 0} onClick={() => savePolicy.mutate({ changes: proposed })}>
              Save changes
            </Button>
          </div>
        </div>
      )}

      {/* Password confirmation for weakening changes, key rotation and approvals. */}
      <PasswordDialog
        open={!!pending}
        title={pending?.kind === "rotate" ? "Rotate signing keys" : pending?.kind === "approve" ? "Approve this change" : "Confirm weakening changes"}
        description={
          pending?.kind === "rotate"
            ? "A new key is created and used for new sign-in tokens. The old key stays valid for a while so nobody is signed out. A second administrator must approve the rotation."
            : pending?.kind === "approve"
              ? "Approving applies the change immediately. Confirm your password."
              : "These changes make sign-in less strict. After you confirm your password, another administrator must approve them before they take effect."
        }
        confirmLabel={pending?.kind === "rotate" ? "Request rotation" : pending?.kind === "approve" ? "Approve" : "Send for approval"}
        loading={savePolicy.isPending || rotate.isPending || decide.isPending}
        error={reauthError}
        onClose={() => {
          setPending(null);
          setReauthError(null);
        }}
        onConfirm={confirmPassword}
      >
        {pending?.kind === "policy" && pending.weak.length > 0 && (
          <Callout tone="warning" title="These settings become weaker">
            <ul className="list-disc pl-4">
              {pending.weak.map((k) => (
                <li key={k}>
                  {settingLabel(k)}: {describeValue(k, saved[k])} → {describeValue(k, pending.changes[k])}
                </li>
              ))}
            </ul>
          </Callout>
        )}
      </PasswordDialog>

      {/* Approve: comment first, then password. */}
      <Dialog
        open={!!approving}
        onClose={() => setApproving(null)}
        title="Approve this change?"
        description={approving?.summary}
        footer={
          <>
            <Button variant="secondary" onClick={() => setApproving(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (!approving) return;
                setReauthError(null);
                setPending({ kind: "approve", change: approving, comment });
                setApproving(null);
              }}
            >
              Continue
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {approving && <ApprovalDetails change={approving} />}
          <Field label="Comment" htmlFor="approve-comment" optional>
            <Textarea id="approve-comment" value={comment} onChange={(e) => setComment(e.target.value)} maxLength={500} />
          </Field>
        </div>
      </Dialog>

      <Dialog
        open={!!rejecting}
        onClose={() => setRejecting(null)}
        title="Reject this change?"
        description={rejecting?.summary}
        footer={
          <>
            <Button variant="secondary" onClick={() => setRejecting(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={decide.isPending}
              onClick={() => rejecting && decide.mutate({ id: rejecting.id, approve: false, comment })}
            >
              Reject change
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {decide.isError && rejecting && <Callout tone="critical">{errorMessage(decide.error)}</Callout>}
          <Field label="Reason" htmlFor="reject-comment" optional hint="Shared with the person who asked for the change.">
            <Textarea id="reject-comment" value={comment} onChange={(e) => setComment(e.target.value)} maxLength={500} />
          </Field>
        </div>
      </Dialog>
    </>
  );
}

function ApprovalDetails({ change }: { change: ChangeApproval }): ReactNode {
  const payload = change.payload ?? {};
  if (change.kind === "policy_change" && payload.changes && typeof payload.changes === "object") {
    return (
      <div className="rounded-[var(--radius-control)] border border-border p-3">
        <p className="mb-1 text-xs font-medium text-subtle uppercase">Proposed settings</p>
        <ChangeList changes={payload.changes as Settings} />
      </div>
    );
  }
  if (Object.keys(payload).length === 0) return null;
  return <KeyValues data={payload} />;
}
