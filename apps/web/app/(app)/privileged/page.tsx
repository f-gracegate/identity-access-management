"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Crown, Lock, Plus, Siren, Timer, Unlock } from "lucide-react";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Dialog } from "@/components/dialog";
import {
  ConfirmDialog,
  Countdown,
  ErrorRow,
  formatMinutes,
  ListSkeleton,
  PamActions,
  PersonCell,
  PersonPicker,
  POST_REVIEW,
  PostReviewDialog,
  StatusBadge,
  Tabs,
  type IdentityLite,
  type PamRequest,
} from "@/components/governance-ui";
import { Pager } from "@/components/pager";
import { useToast } from "@/components/providers";
import { useOrgKey, useSession } from "@/components/session";
import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Field,
  Input,
  PageHeader,
  Select,
  Table,
  Td,
  Textarea,
  Th,
} from "@/components/ui";
import { api, ApiError, errorMessage } from "@/lib/api";
import { formatDateTime, timeAgo } from "@/lib/format";
import { PAM_STATUS } from "@/lib/labels";
import type { Page } from "@/lib/types";
import { useUrlState } from "@/lib/use-url-state";

type PamRole = { id: string; name: string; description: string | null; critical: boolean };
type BreakGlass = {
  id: string;
  label: string;
  identity: { id: string; name: string; email: string | null; status?: string } | null;
  role: { id: string; name: string } | null;
  max_minutes: number;
  last_used_at: string | null;
  active_request_id: string | null;
  active_until: string | null;
};

const DURATIONS = [15, 30, 60, 120, 240, 480];
const PAGE_SIZE = 25;

function usePamRoles(enabled = true) {
  const orgKey = useOrgKey();
  return useQuery({
    queryKey: [...orgKey, "pam", "roles"],
    queryFn: () => api<PamRole[]>("/privileged-access/roles"),
    enabled,
  });
}

// --- Elevation request --------------------------------------------------------------------

function ElevationDialog({ onClose }: { onClose: () => void }) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const roles = usePamRoles();
  const [roleId, setRoleId] = useState("");
  const [reason, setReason] = useState("");
  const [ticket, setTicket] = useState("");
  const [minutes, setMinutes] = useState(60);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const role = roles.data?.find((r) => r.id === roleId);
  const valid = roleId && reason.trim().length >= 10;

  const create = useMutation({
    mutationFn: () =>
      api<PamRequest>("/privileged-access/requests", {
        method: "POST",
        body: { role_id: roleId, reason: reason.trim(), ticket_ref: ticket.trim() || null, duration_minutes: minutes },
      }),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "pam"] });
      toast(
        "success",
        r.status === "active" ? "Elevation active now." : "Request sent. Approvers have been notified.",
      );
      onClose();
    },
    onError: (err) => {
      if (err instanceof ApiError) setErrors(err.fieldErrors());
    },
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title="Request elevated access"
      description="Get admin-level access for a short time. It is removed automatically when the time runs out, and everything is recorded."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="elevate" loading={create.isPending} disabled={!valid}>
            Send request
          </Button>
        </>
      }
    >
      <form
        id="elevate"
        className="space-y-4"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          setErrors({});
          if (valid) create.mutate();
        }}
      >
        {create.isError && <Callout tone="critical">{errorMessage(create.error)}</Callout>}
        <Field
          label="Privileged role"
          htmlFor="el-role"
          error={errors.role_id ?? (roles.isError ? errorMessage(roles.error) : undefined)}
          hint={role?.description ?? undefined}
        >
          <Select id="el-role" value={roleId} onChange={(e) => setRoleId(e.target.value)}>
            <option value="">
              {roles.isPending ? "Loading…" : roles.data?.length ? "Choose a role" : "No privileged roles set up"}
            </option>
            {(roles.data ?? []).map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
                {r.critical ? " — critical, needs two approvers" : ""}
              </option>
            ))}
          </Select>
        </Field>
        {role?.critical && (
          <Callout tone="high">This role is critical: two different people must approve before it starts.</Callout>
        )}
        <Field label="Reason" htmlFor="el-reason" error={errors.reason} hint="At least 10 characters. Say what you will do.">
          <Textarea
            id="el-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={1000}
            placeholder="e.g. Apply the month-end patch to the core banking database."
          />
        </Field>
        <Field label="Ticket or change reference" htmlFor="el-ticket" optional error={errors.ticket_ref}>
          <Input
            id="el-ticket"
            value={ticket}
            onChange={(e) => setTicket(e.target.value)}
            maxLength={80}
            placeholder="e.g. CHG-2041"
          />
        </Field>
        <fieldset>
          <legend className="mb-1.5 text-sm font-medium">How long?</legend>
          <div className="flex flex-wrap gap-2">
            {DURATIONS.map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMinutes(m)}
                aria-pressed={minutes === m}
                className={`rounded-full border px-3 py-1.5 text-sm ${
                  minutes === m
                    ? "border-primary bg-primary-soft font-medium text-primary-text"
                    : "border-border-strong text-muted hover:bg-surface-2"
                }`}
              >
                {formatMinutes(m)}
              </button>
            ))}
          </div>
          <p className="mt-1.5 text-[13px] text-subtle">Ask for the shortest time you need. You can end it early.</p>
        </fieldset>
      </form>
    </Dialog>
  );
}

// --- Tabs ---------------------------------------------------------------------------------

function RequestsTab() {
  const orgKey = useOrgKey();
  const url = useUrlState();
  const status = url.get("status");
  const list = useQuery({
    queryKey: [...orgKey, "pam", "requests", status, url.page],
    queryFn: () =>
      api<Page<PamRequest>>("/privileged-access/requests", {
        query: { status, page: url.page, page_size: PAGE_SIZE },
      }),
  });
  const rows = list.data?.items ?? [];

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <label htmlFor="pam-status" className="text-sm text-muted">
          Status
        </label>
        <Select
          id="pam-status"
          className="w-56"
          value={status}
          onChange={(e) => url.set({ status: e.target.value || null })}
        >
          <option value="">Any status</option>
          {Object.entries(PAM_STATUS).map(([v, s]) => (
            <option key={v} value={v}>
              {s.label}
            </option>
          ))}
        </Select>
      </div>
      <Card padded={false}>
        {list.isPending ? (
          <ListSkeleton />
        ) : list.isError ? (
          <ErrorRow error={list.error} onRetry={() => list.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState
            icon={<Crown className="size-5" />}
            title="No elevation requests"
            description="Admins ask here for temporary privileged access instead of holding it all the time."
          />
        ) : (
          <>
            <Table>
              <thead>
                <tr>
                  <Th>Role</Th>
                  <Th>Person</Th>
                  <Th>Status</Th>
                  <Th>Length</Th>
                  <Th>Approvals</Th>
                  <Th>Requested</Th>
                  <Th>
                    <span className="sr-only">Actions</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="hover:bg-surface-2/50">
                    <Td>
                      <Link href={`/privileged/${r.id}`} className="font-medium text-primary-text hover:underline">
                        {r.role?.name ?? "Role"}
                      </Link>
                      <p className="max-w-64 truncate text-xs text-subtle" title={r.reason}>
                        {r.kind === "break_glass" ? "Emergency access · " : ""}
                        {r.ticket_ref ? `${r.ticket_ref} · ` : ""}
                        {r.reason}
                      </p>
                    </Td>
                    <Td>
                      <PersonCell person={r.identity} />
                    </Td>
                    <Td>
                      <StatusBadge map={PAM_STATUS} value={r.status} />
                      {r.status === "active" && (
                        <p className="mt-1 text-xs text-subtle">
                          <Countdown until={r.ends_at} /> left
                        </p>
                      )}
                    </Td>
                    <Td className="text-sm whitespace-nowrap">{formatMinutes(r.duration_minutes)}</Td>
                    <Td className="text-sm">
                      {r.kind === "break_glass" ? (
                        <span className="text-subtle">Not needed</span>
                      ) : (
                        `${r.approvals.length} of ${r.approvals_required}`
                      )}
                    </Td>
                    <Td className="text-sm whitespace-nowrap text-muted">
                      <span title={formatDateTime(r.created_at)}>{timeAgo(r.created_at)}</span>
                    </Td>
                    <Td className="text-right">
                      <PamActions request={r} />
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
            <Pager
              page={url.page}
              total={list.data?.total ?? 0}
              pageSize={PAGE_SIZE}
              noun={["request", "requests"]}
              onPage={(p) => url.set({ page: String(p) }, true)}
            />
          </>
        )}
      </Card>
    </>
  );
}

function ActiveTab() {
  const orgKey = useOrgKey();
  const sessions = useQuery({
    queryKey: [...orgKey, "pam", "sessions"],
    queryFn: () => api<PamRequest[]>("/privileged-access/sessions"),
    refetchInterval: 30_000,
  });
  const rows = sessions.data ?? [];
  return (
    <Card padded={false}>
      {sessions.isPending ? (
        <ListSkeleton />
      ) : sessions.isError ? (
        <ErrorRow error={sessions.error} onRetry={() => sessions.refetch()} />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={<Timer className="size-5" />}
          title="Nobody is elevated right now"
          description="Active elevations show here with the time left until the access is removed."
        />
      ) : (
        <ul className="divide-y divide-border">
          {rows.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-4 px-5 py-4">
              <div
                className={`flex size-10 shrink-0 items-center justify-center rounded-full ${
                  r.kind === "break_glass" ? "bg-critical-soft text-critical-text" : "bg-high-soft text-high-text"
                }`}
              >
                {r.kind === "break_glass" ? <Siren className="size-5" /> : <Crown className="size-5" />}
              </div>
              <div className="min-w-0 flex-1">
                <Link href={`/privileged/${r.id}`} className="font-medium text-primary-text hover:underline">
                  {r.identity?.name} · {r.role?.name}
                </Link>
                <p className="truncate text-sm text-muted">
                  {r.kind === "break_glass" ? "Emergency access · " : ""}
                  {r.reason}
                </p>
              </div>
              <div className="text-right">
                <p className="text-xl font-semibold text-fg">
                  <Countdown until={r.ends_at} />
                </p>
                <p className="text-xs text-subtle">left · ends {formatDateTime(r.ends_at)}</p>
              </div>
              <PamActions request={r} />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function CreateBreakGlassDialog({ onClose }: { onClose: () => void }) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const roles = usePamRoles();
  const [identity, setIdentity] = useState<IdentityLite | null>(null);
  const [roleId, setRoleId] = useState("");
  const [label, setLabel] = useState("");
  const [max, setMax] = useState("240");
  const create = useMutation({
    mutationFn: () =>
      api<BreakGlass>("/privileged-access/break-glass", {
        method: "POST",
        body: { identity_id: identity!.id, role_id: roleId, label: label.trim(), max_minutes: Number(max) || 240 },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "pam"] });
      toast("success", "Emergency account created and sealed.");
      onClose();
    },
  });
  const valid = identity && roleId && label.trim().length >= 3;
  return (
    <Dialog
      open
      onClose={onClose}
      title="Set up an emergency account"
      description="A sealed account kept for emergencies, for example when the normal sign-in or admins are unavailable. It stays disabled until someone activates it."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => create.mutate()} loading={create.isPending} disabled={!valid}>
            Create and seal
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {create.isError && <Callout tone="critical">{errorMessage(create.error)}</Callout>}
        <Field label="Name" htmlFor="bg-label" hint="e.g. Core banking emergency admin">
          <Input id="bg-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={120} />
        </Field>
        <Field
          label="Emergency identity"
          htmlFor="bg-identity"
          hint="Use a dedicated service identity, never a person's own account. Create it under Users & identities with the type “Service / emergency”."
        >
          <PersonPicker id="bg-identity" value={identity} onChange={setIdentity} type="service" placeholder="Search service identities" />
        </Field>
        <Field label="Privileged role it gets" htmlFor="bg-role">
          <Select id="bg-role" value={roleId} onChange={(e) => setRoleId(e.target.value)}>
            <option value="">{roles.isPending ? "Loading…" : "Choose a role"}</option>
            {(roles.data ?? []).map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Longest it may stay open (minutes)" htmlFor="bg-max" hint="Between 15 and 720 minutes.">
          <Input
            id="bg-max"
            type="number"
            inputMode="numeric"
            min={15}
            max={720}
            value={max}
            onChange={(e) => setMax(e.target.value)}
            className="sm:w-40"
          />
        </Field>
      </div>
    </Dialog>
  );
}

function ActivateDialog({ account, onClose }: { account: BreakGlass; onClose: () => void }) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [reason, setReason] = useState("");
  const [minutes, setMinutes] = useState(String(account.max_minutes));
  const [confirming, setConfirming] = useState(false);
  const activate = useMutation({
    mutationFn: () =>
      api<PamRequest>(`/privileged-access/break-glass/${account.id}/activate`, {
        method: "POST",
        body: { reason: reason.trim(), minutes: Number(minutes) || null },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "pam"] });
      toast("success", "Emergency access is active. Everyone responsible has been alerted.");
      onClose();
    },
  });
  const mins = Math.min(account.max_minutes, Math.max(15, Number(minutes) || account.max_minutes));

  if (confirming) {
    return (
      <ConfirmDialog
        open
        onClose={() => setConfirming(false)}
        title="Activate emergency access now?"
        confirmLabel="Yes, activate"
        cancelLabel="Go back"
        danger
        loading={activate.isPending}
        error={activate.isError ? activate.error : undefined}
        onConfirm={() => activate.mutate()}
      >
        <p>
          <strong className="text-fg">Everyone responsible for security is alerted straight away</strong>, and a
          finding is raised.
        </p>
        <p>
          {account.identity?.name ?? "The emergency account"} is unsealed with {account.role?.name ?? "its role"}.
          It closes and seals itself automatically after {formatMinutes(mins)}.
        </p>
        <p>Someone else must review this use afterwards.</p>
      </ConfirmDialog>
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Activate ${account.label}`}
      description="Only for real emergencies. No approval is needed, so the use is checked afterwards."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" disabled={reason.trim().length < 10} onClick={() => setConfirming(true)}>
            <Siren className="size-4" /> Continue
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="What is the emergency?" htmlFor="act-reason" hint="At least 10 characters.">
          <Textarea id="act-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} />
        </Field>
        <Field
          label="Keep open for (minutes)"
          htmlFor="act-mins"
          hint={`Up to ${account.max_minutes} minutes (${formatMinutes(account.max_minutes)}).`}
        >
          <Input
            id="act-mins"
            type="number"
            inputMode="numeric"
            min={15}
            max={account.max_minutes}
            value={minutes}
            onChange={(e) => setMinutes(e.target.value)}
            className="sm:w-40"
          />
        </Field>
      </div>
    </Dialog>
  );
}

function BreakGlassTab() {
  const { can, me } = useSession();
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const canManage = can("privileged_access.manage");
  const canUse = can("break_glass.use");
  const [creating, setCreating] = useState(false);
  const [activating, setActivating] = useState<BreakGlass | null>(null);
  const [sealing, setSealing] = useState<BreakGlass | null>(null);
  const [reviewing, setReviewing] = useState<PamRequest | null>(null);

  const accounts = useQuery({
    queryKey: [...orgKey, "pam", "break-glass"],
    queryFn: () => api<BreakGlass[]>("/privileged-access/break-glass"),
    enabled: canManage,
  });
  const uses = useQuery({
    queryKey: [...orgKey, "pam", "requests", "break_glass"],
    queryFn: () =>
      api<Page<PamRequest>>("/privileged-access/requests", { query: { kind: "break_glass", page_size: 50 } }),
  });
  const seal = useMutation({
    mutationFn: (a: BreakGlass) => api<BreakGlass>(`/privileged-access/break-glass/${a.id}/seal`, { method: "POST" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "pam"] });
      toast("success", "Emergency account sealed again.");
      setSealing(null);
    },
  });

  const toReview = (uses.data?.items ?? []).filter((u) => u.post_review_status === "pending" && u.status !== "active");
  const history = uses.data?.items ?? [];

  return (
    <div className="space-y-5">
      <Callout tone="critical" icon={<Siren className="size-4" />} title="Emergency (break-glass) access">
        Sealed accounts for when normal access is not possible. Activating one alerts everyone responsible for
        security, opens it for a limited time, then seals it again automatically. Every use is reviewed by
        someone else afterwards.
      </Callout>

      {canManage && (
        <Card padded={false}>
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-5 py-4">
            <div>
              <h2 className="text-[15px] font-semibold">Emergency accounts</h2>
              <p className="text-[13px] text-muted">Keep at least one, and test it every year.</p>
            </div>
            <Button size="sm" variant="secondary" onClick={() => setCreating(true)}>
              <Plus className="size-4" /> Add emergency account
            </Button>
          </div>
          {accounts.isPending ? (
            <ListSkeleton rows={2} />
          ) : accounts.isError ? (
            <ErrorRow error={accounts.error} onRetry={() => accounts.refetch()} />
          ) : (accounts.data ?? []).length === 0 ? (
            <EmptyState
              icon={<Lock className="size-5" />}
              title="No emergency accounts"
              description="Set one up so you can still get in if the usual admins or sign-in fail."
            />
          ) : (
            <ul className="divide-y divide-border">
              {accounts.data!.map((a) => {
                const active = Boolean(a.active_request_id);
                return (
                  <li key={a.id} className="flex flex-wrap items-center gap-4 px-5 py-4">
                    <div
                      className={`flex size-10 shrink-0 items-center justify-center rounded-full ${
                        active ? "bg-critical-soft text-critical-text" : "bg-surface-2 text-muted"
                      }`}
                    >
                      {active ? <Unlock className="size-5" /> : <Lock className="size-5" />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">
                        {a.label}{" "}
                        {active ? <Badge tone="critical">In use</Badge> : <Badge tone="neutral">Sealed</Badge>}
                      </p>
                      <p className="text-sm text-muted">
                        {a.identity?.name} · {a.role?.name} · up to {formatMinutes(a.max_minutes)}
                      </p>
                      <p className="text-xs text-subtle">
                        {active ? (
                          <>
                            Closes automatically in <Countdown until={a.active_until} />
                          </>
                        ) : (
                          `Last used: ${timeAgo(a.last_used_at)}`
                        )}
                      </p>
                    </div>
                    {canUse &&
                      (active ? (
                        <Button variant="secondary" onClick={() => setSealing(a)}>
                          <Lock className="size-4" /> Seal now
                        </Button>
                      ) : (
                        <Button variant="danger" className="h-11 px-5" onClick={() => setActivating(a)}>
                          <Siren className="size-4" /> Activate
                        </Button>
                      ))}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      )}

      <Card padded={false}>
        <div className="border-b border-border px-5 py-4">
          <h2 className="text-[15px] font-semibold">Uses of emergency access</h2>
          <p className="text-[13px] text-muted">
            Each use must be reviewed by someone other than the person who activated it.
          </p>
        </div>
        {uses.isPending ? (
          <ListSkeleton rows={2} />
        ) : uses.isError ? (
          <ErrorRow error={uses.error} onRetry={() => uses.refetch()} />
        ) : history.length === 0 ? (
          <EmptyState icon={<Siren className="size-5" />} title="Emergency access has never been used" />
        ) : (
          <>
            {toReview.length > 0 && (
              <div className="px-5 pt-4">
                <Callout tone="warning">
                  {toReview.length} use{toReview.length === 1 ? " needs" : "s need"} a review.
                </Callout>
              </div>
            )}
            <Table>
              <thead>
                <tr>
                  <Th>Account</Th>
                  <Th>Activated by</Th>
                  <Th>When</Th>
                  <Th>Status</Th>
                  <Th>Review</Th>
                  <Th>
                    <span className="sr-only">Actions</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {history.map((u) => (
                  <tr key={u.id}>
                    <Td>
                      <Link href={`/privileged/${u.id}`} className="font-medium text-primary-text hover:underline">
                        {u.identity?.name ?? "Emergency account"}
                      </Link>
                      <p className="max-w-64 truncate text-xs text-subtle" title={u.reason}>
                        {u.reason}
                      </p>
                    </Td>
                    <Td className="text-sm">{u.requested_by?.name ?? "—"}</Td>
                    <Td className="text-sm whitespace-nowrap text-muted">{formatDateTime(u.activated_at ?? u.created_at)}</Td>
                    <Td>
                      <StatusBadge map={PAM_STATUS} value={u.status} />
                    </Td>
                    <Td>
                      {u.post_review_status ? <StatusBadge map={POST_REVIEW} value={u.post_review_status} /> : "—"}
                      {u.post_reviewed_by && <p className="mt-1 text-xs text-subtle">by {u.post_reviewed_by.name}</p>}
                    </Td>
                    <Td className="text-right">
                      {canManage &&
                        u.post_review_status === "pending" &&
                        u.status !== "active" &&
                        (u.requested_by?.id === me.user.id ? (
                          <span className="text-xs text-subtle">Someone else must review</span>
                        ) : (
                          <Button size="sm" onClick={() => setReviewing(u)}>
                            Review
                          </Button>
                        ))}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </>
        )}
      </Card>

      {creating && <CreateBreakGlassDialog onClose={() => setCreating(false)} />}
      {activating && <ActivateDialog account={activating} onClose={() => setActivating(null)} />}
      {reviewing && <PostReviewDialog request={reviewing} onClose={() => setReviewing(null)} />}
      <ConfirmDialog
        open={sealing !== null}
        onClose={() => {
          setSealing(null);
          seal.reset();
        }}
        title="Seal the emergency account now?"
        confirmLabel="Seal now"
        loading={seal.isPending}
        error={seal.isError ? seal.error : undefined}
        onConfirm={() => sealing && seal.mutate(sealing)}
      >
        <p>The account is disabled again and its sessions end. Do this as soon as the emergency is over.</p>
      </ConfirmDialog>
    </div>
  );
}

export default function PrivilegedPage() {
  const { can } = useSession();
  const orgKey = useOrgKey();
  const url = useUrlState();
  const [requesting, setRequesting] = useState(false);
  const tab = url.get("tab") || "requests";
  const showBreakGlass = can("privileged_access.manage") || can("break_glass.use");

  const sessions = useQuery({
    queryKey: [...orgKey, "pam", "sessions"],
    queryFn: () => api<PamRequest[]>("/privileged-access/sessions"),
    refetchInterval: 30_000,
  });

  return (
    <>
      <PageHeader
        title="Privileged access"
        description="Admin-level access is given only when needed, for a short time, with approval. It ends automatically and every step is recorded."
        actions={
          can("privileged_access.request") && (
            <Button onClick={() => setRequesting(true)}>
              <Crown className="size-4" /> Request elevation
            </Button>
          )
        }
      />
      <Tabs
        label="Privileged access sections"
        value={tab}
        onChange={(v) => url.set({ tab: v === "requests" ? null : v, status: null })}
        tabs={[
          { value: "requests", label: "Requests" },
          { value: "active", label: "Active now", count: sessions.data?.length },
          { value: "break-glass", label: "Break glass", hidden: !showBreakGlass },
        ]}
      />
      {tab === "active" ? <ActiveTab /> : tab === "break-glass" && showBreakGlass ? <BreakGlassTab /> : <RequestsTab />}
      {requesting && <ElevationDialog onClose={() => setRequesting(false)} />}
    </>
  );
}
