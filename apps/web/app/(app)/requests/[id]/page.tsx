"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, CircleDot, Info, ShieldAlert, X } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import {
  ConfirmDialog,
  DetailRow,
  ErrorRow,
  ListSkeleton,
  ReasonDialog,
  STEP_DECISION,
  StatusBadge,
  type AccessRequest,
} from "@/components/governance-ui";
import { useToast } from "@/components/providers";
import { useOrgKey, useSession } from "@/components/session";
import { Badge, Button, Callout, Card, CardHeader, cn, PageHeader } from "@/components/ui";
import { api } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { APPROVER_TYPES, REQUEST_STATUS } from "@/lib/labels";

export default function RequestDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { can, me } = useSession();
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [dialog, setDialog] = useState<"approve" | "reject" | "cancel" | null>(null);

  const req = useQuery({
    queryKey: [...orgKey, "access-requests", "detail", id],
    queryFn: () => api<AccessRequest>(`/access-requests/${id}`),
  });

  const act = useMutation({
    mutationFn: ({ action, comment }: { action: "approve" | "reject" | "cancel"; comment?: string }) =>
      api<AccessRequest>(`/access-requests/${id}/${action}`, {
        method: "POST",
        body: action === "cancel" ? undefined : { approve: action === "approve", comment: comment || null },
      }),
    onSuccess: (r, { action }) => {
      queryClient.setQueryData([...orgKey, "access-requests", "detail", id], r);
      queryClient.invalidateQueries({ queryKey: [...orgKey, "access-requests"] });
      toast(
        "success",
        action === "approve"
          ? r.status === "pending"
            ? "Approved. It now moves to the next approver."
            : "Approved. The access is being granted."
          : action === "reject"
            ? "Request rejected. The requester has been told."
            : "Request cancelled.",
      );
      setDialog(null);
    },
  });

  function closeDialog() {
    setDialog(null);
    act.reset();
  }

  const back = (
    <Link href="/requests" className="mb-3 inline-flex items-center gap-1.5 text-sm text-muted hover:text-fg">
      <ArrowLeft className="size-4" /> Access requests
    </Link>
  );

  if (req.isPending) return <ListSkeleton rows={4} />;
  if (req.isError)
    return (
      <>
        {back}
        <ErrorRow error={req.error} onRetry={() => req.refetch()} />
      </>
    );

  const r = req.data;
  const isRequester = r.requested_by?.id === me.user.id;
  const conflicts = r.sod_conflicts ?? [];

  return (
    <>
      <PageHeader
        back={back}
        title={r.target.name}
        description={`${r.kind === "role" ? "Role" : "App permission"} requested for ${r.identity?.name ?? "someone"}`}
        actions={
          <>
            {r.status === "pending" && isRequester && can("access_requests.create") && (
              <Button variant="secondary" onClick={() => setDialog("cancel")}>
                Cancel request
              </Button>
            )}
            {r.can_decide && can("access_requests.approve") && (
              <>
                <Button variant="secondary" onClick={() => setDialog("reject")}>
                  <X className="size-4" /> Reject
                </Button>
                <Button onClick={() => setDialog("approve")}>
                  <Check className="size-4" /> Approve
                </Button>
              </>
            )}
          </>
        }
      />

      <div className="space-y-5">
        {conflicts.length > 0 && (
          <Callout tone="critical" icon={<ShieldAlert className="size-4" />} title="Separation-of-duties conflict">
            Giving this access would break {conflicts.length === 1 ? "this rule" : "these rules"}:{" "}
            {conflicts.map((c) => c.rule).join(", ")}. One person holding both kinds of access could
            commit and hide fraud. Approve only if there is a documented exception.
          </Callout>
        )}
        {r.status === "pending" && !r.can_decide && (
          <Callout tone="info" icon={<Info className="size-4" />}>
            You can&apos;t decide this request right now. Either it&apos;s waiting for someone else, or you
            raised it or it&apos;s for you: nobody can approve a request they raised, or one that gives
            access to themselves.
          </Callout>
        )}

        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <Card>
            <CardHeader title="Request" />
            <dl className="divide-y divide-border">
              <DetailRow label="Status">
                <StatusBadge map={REQUEST_STATUS} value={r.status} />
              </DetailRow>
              <DetailRow label="Access">
                <span className="font-medium">{r.target.name}</span>
                {r.target.privileged && (
                  <Badge tone="high" className="ml-2">
                    Privileged
                  </Badge>
                )}
              </DetailRow>
              <DetailRow label="For">
                {r.identity ? (
                  <Link href={`/identities/${r.identity.id}`} className="text-primary-text hover:underline">
                    {r.identity.name}
                  </Link>
                ) : (
                  "—"
                )}
                {r.identity?.email && <span className="block text-xs text-subtle">{r.identity.email}</span>}
              </DetailRow>
              <DetailRow label="Raised by">
                {r.requested_by?.name ?? "—"}
                {isRequester && <span className="text-subtle"> (you)</span>}
              </DetailRow>
              <DetailRow label="Why">
                <p className="whitespace-pre-wrap">{r.justification}</p>
              </DetailRow>
              <DetailRow label="How long">
                {r.duration_days ? `${r.duration_days} day${r.duration_days === 1 ? "" : "s"}` : "Until removed"}
              </DetailRow>
              <DetailRow label="Raised">{formatDateTime(r.created_at)}</DetailRow>
              {r.decided_at && <DetailRow label="Decided">{formatDateTime(r.decided_at)}</DetailRow>}
              {r.status === "pending" && r.expires_at && (
                <DetailRow label="Closes if not decided">{formatDateTime(r.expires_at)}</DetailRow>
              )}
            </dl>
          </Card>

          <Card>
            <CardHeader
              title="Approval chain"
              description="Each step must approve, in order. A single rejection closes the request."
            />
            {r.steps.length === 0 ? (
              <p className="text-sm text-muted">No approval was needed for this access.</p>
            ) : (
              <ol className="space-y-4">
                {r.steps.map((s) => {
                  const isCurrent = r.status === "pending" && s.step === r.current_step;
                  return (
                    <li key={s.step} className="flex gap-3">
                      <span
                        className={cn(
                          "mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold",
                          s.decision === "approved"
                            ? "bg-success-soft text-success-text"
                            : s.decision === "rejected"
                              ? "bg-critical-soft text-critical-text"
                              : isCurrent
                                ? "bg-warning-soft text-warning-text"
                                : "bg-surface-2 text-muted",
                        )}
                        aria-hidden
                      >
                        {s.decision === "approved" ? (
                          <Check className="size-3.5" />
                        ) : s.decision === "rejected" ? (
                          <X className="size-3.5" />
                        ) : isCurrent ? (
                          <CircleDot className="size-3.5" />
                        ) : (
                          s.step
                        )}
                      </span>
                      <div className="min-w-0 flex-1 text-sm">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">
                            {APPROVER_TYPES[s.approver_type] ?? s.approver_type}
                          </span>
                          <StatusBadge map={STEP_DECISION} value={s.decision} />
                          {isCurrent && <span className="text-xs text-subtle">Current step</span>}
                        </div>
                        {s.decided_by ? (
                          <p className="mt-0.5 text-muted">
                            {s.decision === "rejected" ? "Rejected" : "Approved"} by {s.decided_by.name}
                            {s.decided_at && ` · ${formatDateTime(s.decided_at)}`}
                          </p>
                        ) : (
                          s.approvers.length > 0 && (
                            <p className="mt-0.5 text-muted">
                              Can approve: {s.approvers.map((a) => a?.name).filter(Boolean).join(", ")}
                            </p>
                          )
                        )}
                        {s.comment && (
                          <p className="mt-1 rounded-md bg-surface-2 px-2.5 py-1.5 text-[13px] text-fg">
                            “{s.comment}”
                          </p>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </Card>
        </div>
      </div>

      {dialog === "approve" && (
      <ReasonDialog
        open
        onClose={closeDialog}
        title="Approve this request?"
        description={`${r.identity?.name ?? "This person"} will get ${r.target.name}${
          r.duration_days ? ` for ${r.duration_days} days` : ""
        } once every step has approved.`}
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
        onClose={closeDialog}
        title="Reject this request?"
        description="The requester sees your reason, so explain what they should do instead."
        confirmLabel="Reject request"
        danger
        loading={act.isPending}
        error={act.isError ? act.error : undefined}
        onSubmit={(comment) => act.mutate({ action: "reject", comment })}
      />
      )}
      <ConfirmDialog
        open={dialog === "cancel"}
        onClose={closeDialog}
        title="Cancel this request?"
        description="The approvers will no longer be asked. You can raise a new request later."
        cancelLabel="Keep it"
        confirmLabel="Cancel request"
        danger
        loading={act.isPending}
        error={act.isError ? act.error : undefined}
        onConfirm={() => act.mutate({ action: "cancel" })}
      >
        <p>Nothing has been granted yet.</p>
      </ConfirmDialog>
    </>
  );
}
