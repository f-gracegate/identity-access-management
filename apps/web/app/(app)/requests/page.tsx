"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { GitPullRequestArrow, Info, Plus, ShieldAlert } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Dialog } from "@/components/dialog";
import {
  ErrorRow,
  ListSkeleton,
  PersonCell,
  PersonPicker,
  StatusBadge,
  Tabs,
  useApplications,
  type AccessRequest,
  type AccessRoleLite,
  type AppDetailLite,
  type IdentityLite,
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
import { formatDate, timeAgo } from "@/lib/format";
import { APPROVER_TYPES, REQUEST_STATUS } from "@/lib/labels";
import type { Page } from "@/lib/types";
import { useUrlState } from "@/lib/use-url-state";

const PAGE_SIZE = 25;

function NewRequestDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const router = useRouter();
  const [person, setPerson] = useState<IdentityLite | null>(null);
  const [kind, setKind] = useState<"role" | "entitlement">("role");
  const [roleId, setRoleId] = useState("");
  const [appId, setAppId] = useState("");
  const [entId, setEntId] = useState("");
  const [justification, setJustification] = useState("");
  const [days, setDays] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});

  const roles = useQuery({
    queryKey: [...orgKey, "access-roles"],
    queryFn: () => api<AccessRoleLite[]>("/access-roles"),
    enabled: open,
  });
  const apps = useApplications(open && kind === "entitlement");
  const app = useQuery({
    queryKey: [...orgKey, "application", appId],
    queryFn: () => api<AppDetailLite>(`/applications/${appId}`),
    enabled: Boolean(appId),
  });

  const role = roles.data?.find((r) => r.id === roleId);
  const ent = app.data?.entitlements.find((e) => e.id === entId);
  const targetId = kind === "role" ? roleId : entId;
  const valid = person && targetId && justification.trim().length >= 10;

  const create = useMutation({
    mutationFn: () =>
      api<AccessRequest>("/access-requests", {
        method: "POST",
        body: {
          identity_id: person!.id,
          kind,
          target_id: targetId,
          justification: justification.trim(),
          duration_days: days ? Number(days) : null,
        },
      }),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "access-requests"] });
      toast(
        "success",
        r.status === "fulfilled" ? "Access granted straight away: no approval was needed." : "Request sent for approval.",
      );
      close();
      router.push(`/requests/${r.id}`);
    },
    onError: (err) => {
      if (err instanceof ApiError) setErrors(err.fieldErrors());
    },
  });

  function close() {
    setPerson(null);
    setKind("role");
    setRoleId("");
    setAppId("");
    setEntId("");
    setJustification("");
    setDays("");
    setErrors({});
    create.reset();
    onClose();
  }

  const privileged = kind === "role" ? role?.privileged : ent?.privileged;

  return (
    <Dialog
      open={open}
      onClose={close}
      wide
      title="Request access"
      description="Ask for a role or a single permission in an application for someone. The right people will be asked to approve it."
      footer={
        <>
          <Button variant="secondary" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" form="new-request" loading={create.isPending} disabled={!valid}>
            Send request
          </Button>
        </>
      }
    >
      <form
        id="new-request"
        className="space-y-4"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          setErrors({});
          if (valid) create.mutate();
        }}
      >
        {create.isError && <Callout tone="critical">{errorMessage(create.error)}</Callout>}
        <Field label="Who needs the access?" htmlFor="req-person" error={errors.identity_id}>
          <PersonPicker id="req-person" value={person} onChange={setPerson} />
        </Field>

        <fieldset>
          <legend className="mb-1.5 text-sm font-medium">What do they need?</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {(
              [
                ["role", "A role", "A bundle of access for a job, e.g. “Teller”."],
                ["entitlement", "One permission in an app", "A single permission, e.g. “Approve payments”."],
              ] as const
            ).map(([value, label, help]) => (
              <label
                key={value}
                className={`flex cursor-pointer gap-2.5 rounded-[var(--radius-control)] border p-3 text-sm ${
                  kind === value ? "border-primary bg-primary-soft/40" : "border-border"
                }`}
              >
                <input
                  type="radio"
                  name="kind"
                  className="mt-0.5 accent-primary"
                  checked={kind === value}
                  onChange={() => setKind(value)}
                />
                <span>
                  <span className="block font-medium">{label}</span>
                  <span className="block text-xs text-muted">{help}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        {kind === "role" ? (
          <Field
            label="Role"
            htmlFor="req-role"
            error={errors.target_id ?? (roles.isError ? errorMessage(roles.error) : undefined)}
            hint={role?.description ?? undefined}
          >
            <Select id="req-role" value={roleId} onChange={(e) => setRoleId(e.target.value)}>
              <option value="">{roles.isPending ? "Loading…" : "Choose a role"}</option>
              {(roles.data ?? []).map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                  {r.privileged ? " (privileged)" : ""}
                </option>
              ))}
            </Select>
          </Field>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Application" htmlFor="req-app">
              <Select
                id="req-app"
                value={appId}
                onChange={(e) => {
                  setAppId(e.target.value);
                  setEntId("");
                }}
              >
                <option value="">{apps.isPending ? "Loading…" : "Choose an application"}</option>
                {(apps.data ?? [])
                  .filter((a) => !a.system)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
              </Select>
            </Field>
            <Field label="Permission" htmlFor="req-ent" error={errors.target_id}>
              <Select id="req-ent" value={entId} onChange={(e) => setEntId(e.target.value)} disabled={!appId}>
                <option value="">
                  {appId && app.isPending ? "Loading…" : app.data?.entitlements.length === 0 ? "This app has no permissions yet" : "Choose a permission"}
                </option>
                {(app.data?.entitlements ?? []).map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                    {e.privileged ? " (privileged)" : ""}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        )}

        {privileged && (
          <Callout tone="high" icon={<ShieldAlert className="size-4" />}>
            This is privileged access. It always needs approval, and the security team may be asked too.
          </Callout>
        )}

        <Field
          label="Why is it needed?"
          htmlFor="req-why"
          error={errors.justification}
          hint="At least 10 characters. Approvers read this, so be specific."
        >
          <Textarea
            id="req-why"
            value={justification}
            onChange={(e) => setJustification(e.target.value)}
            maxLength={1000}
            placeholder="e.g. Covering for Ama at the Osu branch while she is on leave."
          />
        </Field>
        <Field
          label="For how many days?"
          htmlFor="req-days"
          optional
          error={errors.duration_days}
          hint={
            role?.max_duration_days
              ? `Leave empty for the role's limit of ${role.max_duration_days} days.`
              : "Leave empty to keep the access until it is removed."
          }
        >
          <Input
            id="req-days"
            type="number"
            min={1}
            max={3650}
            inputMode="numeric"
            value={days}
            onChange={(e) => setDays(e.target.value)}
            className="sm:w-40"
          />
        </Field>
      </form>
    </Dialog>
  );
}

export default function RequestsPage() {
  const { can } = useSession();
  const orgKey = useOrgKey();
  const url = useUrlState();
  const [creating, setCreating] = useState(false);
  const canApprove = can("access_requests.approve");
  const tab = url.get("tab") || (canApprove ? "waiting" : "mine");
  const status = url.get("status");

  const waiting = useQuery({
    queryKey: [...orgKey, "access-requests", "to-approve"],
    queryFn: () => api<Page<AccessRequest>>("/access-requests", { query: { to_approve: true, page_size: 200 } }),
    enabled: canApprove,
  });
  const list = useQuery({
    queryKey: [...orgKey, "access-requests", tab, status, url.page],
    queryFn: () =>
      api<Page<AccessRequest>>("/access-requests", {
        query: {
          mine: tab === "mine" || undefined,
          status: tab === "all" ? status : undefined,
          page: url.page,
          page_size: PAGE_SIZE,
        },
      }),
    enabled: tab !== "waiting",
  });
  const current = tab === "waiting" ? waiting : list;
  const rows = current.data?.items ?? [];

  return (
    <>
      <PageHeader
        title="Access requests"
        description="Requests for roles and app permissions, and who still needs to approve them."
        actions={
          can("access_requests.create") && (
            <Button onClick={() => setCreating(true)}>
              <Plus className="size-4" /> Request access
            </Button>
          )
        }
      />

      <Tabs
        label="Request lists"
        value={tab}
        onChange={(v) => url.set({ tab: v, status: null })}
        tabs={[
          { value: "waiting", label: "Waiting for me", count: waiting.data?.total, hidden: !canApprove },
          { value: "all", label: "All requests" },
          { value: "mine", label: "Raised by me" },
        ]}
      />

      {tab === "waiting" && (
        <div className="mb-4">
          <Callout tone="info" icon={<Info className="size-4" />}>
            These requests are at a step you can approve. Nobody can approve a request they raised, or one
            that gives access to themselves.
          </Callout>
        </div>
      )}

      {tab === "all" && (
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <label htmlFor="req-status" className="text-sm text-muted">
            Status
          </label>
          <Select
            id="req-status"
            value={status}
            onChange={(e) => url.set({ status: e.target.value || null })}
            className="w-56"
          >
            <option value="">Any status</option>
            {Object.entries(REQUEST_STATUS).map(([v, s]) => (
              <option key={v} value={v}>
                {s.label}
              </option>
            ))}
          </Select>
        </div>
      )}

      <Card padded={false}>
        {current.isPending ? (
          <ListSkeleton />
        ) : current.isError ? (
          <ErrorRow error={current.error} onRetry={() => current.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState
            icon={<GitPullRequestArrow className="size-5" />}
            title={tab === "waiting" ? "Nothing waiting for you" : "No requests yet"}
            description={
              tab === "waiting"
                ? "When someone needs your approval, their request appears here and you get a notification."
                : "Requests raised in the console or the employee portal appear here."
            }
          />
        ) : (
          <>
            <Table>
              <thead>
                <tr>
                  <Th>Access</Th>
                  <Th>For</Th>
                  <Th>Status</Th>
                  <Th>Raised by</Th>
                  <Th>Raised</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const step = r.steps.find((s) => s.step === r.current_step);
                  return (
                    <tr key={r.id} className="hover:bg-surface-2/50">
                      <Td>
                        <Link href={`/requests/${r.id}`} className="font-medium text-primary-text hover:underline">
                          {r.target.name}
                        </Link>
                        <div className="mt-0.5 flex flex-wrap gap-1.5 text-xs text-subtle">
                          {r.kind === "role" ? "Role" : "App permission"}
                          {r.target.privileged && <Badge tone="high">Privileged</Badge>}
                          {(r.sod_conflicts?.length ?? 0) > 0 && <Badge tone="critical">Duty conflict</Badge>}
                        </div>
                      </Td>
                      <Td>
                        <PersonCell person={r.identity} />
                      </Td>
                      <Td>
                        <StatusBadge map={REQUEST_STATUS} value={r.status} />
                        {r.status === "pending" && step && (
                          <p className="mt-1 text-xs text-subtle">
                            Step {step.step}: {APPROVER_TYPES[step.approver_type] ?? step.approver_type}
                          </p>
                        )}
                      </Td>
                      <Td>
                        <PersonCell person={r.requested_by} />
                      </Td>
                      <Td className="text-sm whitespace-nowrap text-muted">
                        <span title={formatDate(r.created_at)}>{timeAgo(r.created_at)}</span>
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
            {tab !== "waiting" && (
              <Pager
                page={url.page}
                total={current.data?.total ?? 0}
                pageSize={PAGE_SIZE}
                noun={["request", "requests"]}
                onPage={(p) => url.set({ page: String(p) }, true)}
              />
            )}
          </>
        )}
      </Card>

      {creating && <NewRequestDialog open onClose={() => setCreating(false)} />}
    </>
  );
}
