"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Siren } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import {
  ACTIVITY_LABELS,
  Countdown,
  DetailRow,
  ErrorRow,
  formatMinutes,
  ListSkeleton,
  PamActions,
  POST_REVIEW,
  PostReviewDialog,
  StatusBadge,
  type PamRequestDetail,
} from "@/components/governance-ui";
import { useOrgKey, useSession } from "@/components/session";
import { Badge, Button, Callout, Card, CardHeader, PageHeader } from "@/components/ui";
import { api } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { PAM_STATUS } from "@/lib/labels";

function detailText(details: Record<string, unknown>) {
  const parts: string[] = [];
  const d = details ?? {};
  if (typeof d.by === "string") parts.push(`by ${d.by}`);
  if (typeof d.minutes === "number") parts.push(`for ${formatMinutes(d.minutes)}`);
  if (typeof d.until === "string") parts.push(`until ${formatDateTime(d.until)}`);
  if (typeof d.application === "string") parts.push(`to ${d.application}`);
  if (typeof d.ip === "string") parts.push(`from ${d.ip}`);
  if (typeof d.outcome === "string") parts.push(`: ${POST_REVIEW[d.outcome]?.label ?? d.outcome}`);
  if (typeof d.reason === "string") parts.push(`: “${d.reason}”`);
  if (typeof d.comment === "string" && d.comment) parts.push(`: “${d.comment}”`);
  return parts.join(" ");
}

export default function PrivilegedDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { can, me } = useSession();
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const [reviewing, setReviewing] = useState(false);
  const key = [...orgKey, "pam", "detail", id];
  const req = useQuery({
    queryKey: key,
    queryFn: () => api<PamRequestDetail>(`/privileged-access/requests/${id}`),
    refetchInterval: (q) => (q.state.data?.status === "active" ? 30_000 : false),
  });

  const back = (
    <Link href="/privileged" className="mb-3 inline-flex items-center gap-1.5 text-sm text-muted hover:text-fg">
      <ArrowLeft className="size-4" /> Privileged access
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
  const breakGlass = r.kind === "break_glass";
  const canPostReview =
    breakGlass &&
    r.post_review_status === "pending" &&
    r.status !== "active" &&
    can("privileged_access.manage") &&
    r.requested_by?.id !== me.user.id;

  return (
    <>
      <PageHeader
        back={back}
        title={`${r.role?.name ?? "Privileged role"} for ${r.identity?.name ?? "someone"}`}
        description={breakGlass ? "Emergency (break-glass) access" : "Time-limited elevation"}
        actions={
          <>
            {canPostReview && <Button onClick={() => setReviewing(true)}>Review this use</Button>}
            <PamActions
              request={r}
              size="md"
              onChanged={() => queryClient.invalidateQueries({ queryKey: key })}
            />
          </>
        }
      />

      <div className="space-y-5">
        {r.status === "active" && (
          <Callout tone={breakGlass ? "critical" : "high"} icon={breakGlass ? <Siren className="size-4" /> : undefined}>
            Active now. The access is removed automatically in{" "}
            <strong>
              <Countdown until={r.ends_at} />
            </strong>{" "}
            ({formatDateTime(r.ends_at)}).
          </Callout>
        )}
        {breakGlass && r.post_review_status === "pending" && r.status !== "active" && (
          <Callout tone="warning">
            This emergency use still needs a review by someone other than {r.requested_by?.name ?? "the person who activated it"}.
          </Callout>
        )}

        <div className="grid gap-5 lg:grid-cols-2">
          <Card>
            <CardHeader title="Details" />
            <dl className="divide-y divide-border">
              <DetailRow label="Status">
                <StatusBadge map={PAM_STATUS} value={r.status} />
              </DetailRow>
              <DetailRow label="Person">
                {r.identity?.name ?? "—"}
                {r.identity?.email && <span className="block text-xs text-subtle">{r.identity.email}</span>}
              </DetailRow>
              <DetailRow label="Role">{r.role?.name ?? "—"}</DetailRow>
              <DetailRow label={breakGlass ? "Activated by" : "Requested by"}>{r.requested_by?.name ?? "—"}</DetailRow>
              <DetailRow label="Reason">
                <p className="whitespace-pre-wrap">{r.reason}</p>
              </DetailRow>
              {r.ticket_ref && <DetailRow label="Ticket">{r.ticket_ref}</DetailRow>}
              <DetailRow label="Length">{formatMinutes(r.duration_minutes)}</DetailRow>
              {!breakGlass && (
                <DetailRow label="Approvals">
                  {r.approvals.length} of {r.approvals_required} needed
                  {r.approvals_required > 1 && (
                    <Badge tone="high" className="ml-2">
                      Critical role
                    </Badge>
                  )}
                </DetailRow>
              )}
              <DetailRow label="Requested">{formatDateTime(r.created_at)}</DetailRow>
              {r.activated_at && <DetailRow label="Started">{formatDateTime(r.activated_at)}</DetailRow>}
              {r.ended_at && (
                <DetailRow label="Ended">
                  {formatDateTime(r.ended_at)}
                  {r.ended_by && ` by ${r.ended_by.name}`}
                  {r.end_reason && <span className="block text-muted">“{r.end_reason}”</span>}
                </DetailRow>
              )}
              {r.post_review_status && (
                <DetailRow label="After-use review">
                  <StatusBadge map={POST_REVIEW} value={r.post_review_status} />
                  {r.post_reviewed_by && <span className="ml-2 text-muted">by {r.post_reviewed_by.name}</span>}
                  {r.post_review_notes && <p className="mt-1 text-muted">“{r.post_review_notes}”</p>}
                </DetailRow>
              )}
            </dl>
          </Card>

          <div className="space-y-5">
            {!breakGlass && (
              <Card>
                <CardHeader
                  title="Approvals"
                  description="Nobody can approve their own elevation, and each approver counts once."
                />
                {r.approvals.length === 0 ? (
                  <p className="text-sm text-muted">No approvals yet.</p>
                ) : (
                  <ul className="space-y-3 text-sm">
                    {r.approvals.map((a) => (
                      <li key={a.user_id}>
                        <p className="font-medium">{a.email}</p>
                        <p className="text-xs text-subtle">{formatDateTime(a.at)}</p>
                        {a.comment && <p className="mt-1 text-muted">“{a.comment}”</p>}
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            )}
            <Card>
              <CardHeader title="Activity" description="Everything that happened with this access, in order." />
              {r.activity.length === 0 ? (
                <p className="text-sm text-muted">Nothing recorded yet.</p>
              ) : (
                <ol className="relative space-y-4 border-l border-border pl-5">
                  {r.activity.map((a, n) => (
                    <li key={n} className="relative">
                      <span
                        className={`absolute top-1.5 -left-[25px] size-2.5 rounded-full ${
                          a.event === "ended" || a.event === "rejected"
                            ? "bg-subtle"
                            : a.event.includes("break_glass")
                              ? "bg-critical"
                              : a.event === "activated" || a.event === "sign_in"
                                ? "bg-high"
                                : "bg-primary"
                        }`}
                        aria-hidden
                      />
                      <p className="text-sm font-medium">
                        {ACTIVITY_LABELS[a.event] ?? a.event.replaceAll("_", " ")}{" "}
                        <span className="font-normal text-muted">{detailText(a.details)}</span>
                      </p>
                      <p className="text-xs text-subtle">{formatDateTime(a.at)}</p>
                    </li>
                  ))}
                </ol>
              )}
            </Card>
          </div>
        </div>
      </div>

      {reviewing && <PostReviewDialog request={r} onClose={() => setReviewing(false)} />}
    </>
  );
}
