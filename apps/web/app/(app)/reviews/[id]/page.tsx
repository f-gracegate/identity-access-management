"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, Download, Info, Play, UserCog, X } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { Dialog } from "@/components/dialog";
import {
  ConfirmDialog,
  ErrorRow,
  ListSkeleton,
  MemberSelect,
  REVIEW_DECISION,
  REVIEW_OUTCOME,
  REVIEW_SCOPES,
  REVIEWER_MODES,
  ReasonDialog,
  ReviewProgress,
  StatusBadge,
  Tabs,
  recurrenceLabel,
  type ReviewDetail,
  type ReviewItem,
} from "@/components/governance-ui";
import { useToast } from "@/components/providers";
import { useOrgKey, useSession } from "@/components/session";
import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Field,
  PageHeader,
  StatCard,
  Table,
  Td,
  Th,
} from "@/components/ui";
import { api, downloadFile, errorMessage } from "@/lib/api";
import { formatDate, formatDateTime, timeAgo } from "@/lib/format";
import { REVIEW_FLAGS, REVIEW_STATUS, type Tone } from "@/lib/labels";
import { useUrlState } from "@/lib/use-url-state";

const FLAG_TONE: Record<string, Tone> = {
  privileged: "high",
  dormant: "warning",
  no_manager: "warning",
  exception: "info",
  unused: "warning",
  ending_soon: "info",
};

type CompleteResult = ReviewDetail & {
  result: { kept: number; revoked: number; needs_rule_change: number; not_reviewed: number };
};

export default function ReviewDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { can, me } = useSession();
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const url = useUrlState();
  const canManage = can("access_reviews.manage");
  const view = url.get("view") || "pending";
  const mine = canManage ? url.get("mine") === "1" : true;

  const [selected, setSelected] = useState<string[]>([]);
  const [revokeTarget, setRevokeTarget] = useState<string[] | null>(null);
  const [reassigning, setReassigning] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [exporting, setExporting] = useState(false);

  const key = [...orgKey, "access-reviews", "detail", id, view, mine];
  const review = useQuery({
    queryKey: key,
    queryFn: () =>
      api<ReviewDetail>(`/access-reviews/${id}`, {
        query: { mine: mine || undefined, decision: view === "all" ? undefined : view },
      }),
    placeholderData: (prev) => (prev?.id === id ? prev : undefined),
  });

  function refresh() {
    queryClient.invalidateQueries({ queryKey: [...orgKey, "access-reviews"] });
  }

  const decideOne = useMutation({
    mutationFn: ({ itemId, decision, comment }: { itemId: string; decision: "keep" | "revoke"; comment?: string }) =>
      api<ReviewItem>(`/access-reviews/${id}/items/${itemId}`, {
        method: "POST",
        body: { decision, comment: comment || null },
      }),
    onSuccess: () => {
      refresh();
      setRevokeTarget(null);
    },
    onError: (err) => toast("error", errorMessage(err)),
  });
  const decideMany = useMutation({
    mutationFn: ({ ids, decision, comment }: { ids: string[]; decision: "keep" | "revoke"; comment?: string }) =>
      api<{ decided: number }>(`/access-reviews/${id}/items`, {
        method: "POST",
        body: { item_ids: ids, decision, comment: comment || null },
      }),
    onSuccess: (res, v) => {
      refresh();
      setSelected([]);
      setRevokeTarget(null);
      toast("success", `${res.decided} item${res.decided === 1 ? "" : "s"} marked “${v.decision === "keep" ? "Keep" : "Remove"}”.`);
    },
    onError: (err) => toast("error", errorMessage(err)),
  });
  const start = useMutation({
    mutationFn: () => api(`/access-reviews/${id}/start`, { method: "POST" }),
    onSuccess: () => {
      refresh();
      toast("success", "Review started. Reviewers have been notified.");
    },
    onError: (err) => toast("error", errorMessage(err)),
  });
  const cancel = useMutation({
    mutationFn: () => api(`/access-reviews/${id}/cancel`, { method: "POST" }),
    onSuccess: () => {
      refresh();
      setCancelling(false);
      toast("success", "Review cancelled. No access was changed.");
    },
  });

  const back = (
    <Link href="/reviews" className="mb-3 inline-flex items-center gap-1.5 text-sm text-muted hover:text-fg">
      <ArrowLeft className="size-4" /> Access reviews
    </Link>
  );

  if (review.isPending && !review.data) return <ListSkeleton rows={4} />;
  if (review.isError)
    return (
      <>
        {back}
        <ErrorRow error={review.error} onRetry={() => review.refetch()} />
      </>
    );

  const r = review.data;
  const active = r.status === "active";
  const completed = r.status === "completed";
  const items = r.items;
  const canDecide = (i: ReviewItem) => active && (i.reviewer?.id === me.user.id || canManage);
  const selectable = items.filter((i) => canDecide(i));
  const allSelected = selectable.length > 0 && selectable.every((i) => selected.includes(i.id));
  const busy = decideOne.isPending || decideMany.isPending;

  async function exportCsv() {
    setExporting(true);
    try {
      await downloadFile(`/access-reviews/${id}/evidence.csv`, `access-review-${id}.csv`);
    } catch (e) {
      toast("error", errorMessage(e));
    } finally {
      setExporting(false);
    }
  }

  return (
    <>
      <PageHeader
        back={back}
        title={r.name}
        description={
          <>
            {REVIEW_SCOPES[r.scope] ?? r.scope}
            {r.scope_name ? `: ${r.scope_name}` : ""} · Reviewed by {REVIEWER_MODES[r.reviewer_mode].toLowerCase()}
            {r.reviewer ? ` (${r.reviewer.name})` : ""} · {recurrenceLabel(r.recurrence_days)}
          </>
        }
        actions={
          <>
            <Button variant="secondary" onClick={exportCsv} loading={exporting}>
              <Download className="size-4" /> Export evidence (CSV)
            </Button>
            {canManage && (r.status === "draft" || active) && (
              <Button variant="ghost" onClick={() => setCancelling(true)}>
                Cancel review
              </Button>
            )}
            {canManage && r.status === "draft" && (
              <Button onClick={() => start.mutate()} loading={start.isPending}>
                <Play className="size-4" /> Start review
              </Button>
            )}
            {canManage && active && <Button onClick={() => setCompleting(true)}>Complete review</Button>}
          </>
        }
      />

      <div className="mb-5 flex flex-wrap items-center gap-2">
        <StatusBadge map={REVIEW_STATUS} value={r.status} />
        {r.overdue && <Badge tone="critical">Overdue</Badge>}
        <span className="text-sm text-muted">
          {completed
            ? `Completed ${formatDateTime(r.completed_at)}${r.completed_by ? ` by ${r.completed_by.name}` : ""}`
            : `Due ${formatDate(r.due_at)}`}
        </span>
        <span className="text-sm text-muted">
          · {r.auto_revoke ? "Removals happen automatically on completion" : "Removals are recorded only"}
        </span>
      </div>

      {r.reason && (
        <div className="mb-4">
          <Callout tone="info" icon={<Info className="size-4" />}>
            {r.reason}
          </Callout>
        </div>
      )}

      <div className="mb-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="sm:col-span-2 lg:col-span-1">
          <p className="mb-3 text-[13px] font-medium text-muted">Progress</p>
          <ReviewProgress summary={r.summary} />
        </Card>
        <StatCard label="Not decided" value={r.summary.pending} tone="warning" />
        <StatCard label="Keep" value={r.summary.kept} tone="success" />
        <StatCard label="Remove" value={r.summary.revoked} tone="critical" />
      </div>

      <div className="mb-4">
        <Callout tone="neutral" icon={<Info className="size-4" />}>
          Nobody can certify their own access: if you appear in this review, your items are sent to someone
          else. Choosing &ldquo;Remove&rdquo; needs a short reason, which goes into the audit evidence.
        </Callout>
      </div>

      <Tabs
        label="Filter items"
        value={view}
        onChange={(v) => {
          setSelected([]);
          url.set({ view: v === "pending" ? null : v });
        }}
        tabs={[
          { value: "pending", label: "Not decided" },
          { value: "keep", label: "Keep" },
          { value: "revoke", label: "Remove" },
          { value: "all", label: "All items" },
        ]}
      />

      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        {canManage ? (
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="size-4 accent-primary"
              checked={mine}
              onChange={(e) => {
                setSelected([]);
                url.set({ mine: e.target.checked ? "1" : null });
              }}
            />
            Only items assigned to me
          </label>
        ) : (
          <p className="text-sm text-muted">Showing the items assigned to you.</p>
        )}
        {selected.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-muted">{selected.length} selected</span>
            <Button
              size="sm"
              variant="secondary"
              loading={decideMany.isPending}
              onClick={() => decideMany.mutate({ ids: selected, decision: "keep" })}
            >
              <Check className="size-4" /> Keep all
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setRevokeTarget(selected)}>
              <X className="size-4" /> Remove all
            </Button>
            {canManage && (
              <Button size="sm" variant="secondary" onClick={() => setReassigning(true)}>
                <UserCog className="size-4" /> Reassign
              </Button>
            )}
          </div>
        )}
      </div>

      <Card padded={false}>
        {items.length === 0 ? (
          <EmptyState
            icon={<Check className="size-5" />}
            title={view === "pending" ? "Nothing left to decide" : "No items here"}
            description={
              view === "pending" && active
                ? canManage
                  ? "Every item has a decision. You can complete the review."
                  : "Thank you. All your items have a decision."
                : r.status === "draft"
                  ? "Items are collected when the review starts."
                  : undefined
            }
          />
        ) : (
          <Table>
            <thead>
              <tr>
                {active && (
                  <Th className="w-10">
                    <input
                      type="checkbox"
                      aria-label="Select all"
                      className="size-4 accent-primary"
                      checked={allSelected}
                      disabled={selectable.length === 0}
                      onChange={(e) => setSelected(e.target.checked ? selectable.map((i) => i.id) : [])}
                    />
                  </Th>
                )}
                <Th>Person</Th>
                <Th>Access</Th>
                <Th>Granted through</Th>
                <Th>Flags</Th>
                <Th>Reviewer</Th>
                <Th>Decision</Th>
                {completed && <Th>Outcome</Th>}
              </tr>
            </thead>
            <tbody>
              {items.map((i) => {
                const decidable = canDecide(i);
                const outcome = i.outcome ? REVIEW_OUTCOME[i.outcome] : null;
                return (
                  <tr key={i.id} className={selected.includes(i.id) ? "bg-primary-soft/30" : undefined}>
                    {active && (
                      <Td>
                        <input
                          type="checkbox"
                          aria-label={`Select ${i.identity.name}`}
                          className="size-4 accent-primary"
                          disabled={!decidable}
                          checked={selected.includes(i.id)}
                          onChange={(e) =>
                            setSelected((s) => (e.target.checked ? [...s, i.id] : s.filter((x) => x !== i.id)))
                          }
                        />
                      </Td>
                    )}
                    <Td>
                      <p className="font-medium">{i.identity.name}</p>
                      <p className="text-xs text-subtle">
                        {i.identity.job_title || i.identity.email}
                        {" · "}last sign-in {timeAgo(i.identity.last_login_at).toLowerCase()}
                      </p>
                    </Td>
                    <Td>
                      <p className="font-medium">{i.entitlement?.name ?? "—"}</p>
                      <p className="text-xs text-subtle">{i.application?.name ?? ""}</p>
                      {i.entitlement?.privileged && (
                        <Badge tone="high" className="mt-1">
                          Privileged
                        </Badge>
                      )}
                    </Td>
                    <Td className="text-[13px] text-muted">
                      {i.sources.length
                        ? i.sources.map((s, n) => <span key={n} className="block">{s.label ?? s.via}</span>)
                        : "—"}
                    </Td>
                    <Td>
                      <div className="flex max-w-48 flex-wrap gap-1">
                        {i.flags.length
                          ? i.flags.map((f) => (
                              <Badge key={f} tone={FLAG_TONE[f] ?? "neutral"}>
                                {REVIEW_FLAGS[f] ?? f}
                              </Badge>
                            ))
                          : <span className="text-subtle">—</span>}
                      </div>
                    </Td>
                    <Td className="text-sm">
                      {i.reviewer ? (
                        <>
                          {i.reviewer.name}
                          {i.reviewer.id === me.user.id && <span className="text-subtle"> (you)</span>}
                        </>
                      ) : (
                        <span className="text-warning-text">No reviewer</span>
                      )}
                    </Td>
                    <Td>
                      {decidable ? (
                        <div className="flex flex-col gap-1.5">
                          <div className="flex gap-1">
                            <Button
                              size="sm"
                              variant={i.decision === "keep" ? "primary" : "secondary"}
                              disabled={busy}
                              onClick={() => decideOne.mutate({ itemId: i.id, decision: "keep" })}
                              aria-pressed={i.decision === "keep"}
                            >
                              <Check className="size-3.5" /> Keep
                            </Button>
                            <Button
                              size="sm"
                              variant={i.decision === "revoke" ? "danger" : "secondary"}
                              disabled={busy}
                              onClick={() => setRevokeTarget([i.id])}
                              aria-pressed={i.decision === "revoke"}
                            >
                              <X className="size-3.5" /> Remove
                            </Button>
                          </div>
                          {i.comment && <p className="max-w-56 text-xs text-muted">“{i.comment}”</p>}
                        </div>
                      ) : (
                        <div>
                          <StatusBadge map={REVIEW_DECISION} value={i.decision} />
                          {i.decided_by && (
                            <p className="mt-1 text-xs text-subtle">
                              {i.decided_by.name} · {formatDate(i.decided_at)}
                            </p>
                          )}
                          {i.comment && <p className="mt-0.5 max-w-56 text-xs text-muted">“{i.comment}”</p>}
                        </div>
                      )}
                    </Td>
                    {completed && (
                      <Td>
                        {outcome ? (
                          <span title={outcome.help}>
                            <Badge tone={outcome.tone}>{outcome.label}</Badge>
                            {i.outcome === "needs_rule_change" && (
                              <p className="mt-1 max-w-56 text-xs text-muted">{outcome.help}</p>
                            )}
                          </span>
                        ) : i.decision === "pending" ? (
                          <Badge tone="neutral">Not reviewed (kept)</Badge>
                        ) : (
                          <span className="text-subtle">—</span>
                        )}
                      </Td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>

      {revokeTarget && (
      <ReasonDialog
        open
        onClose={() => setRevokeTarget(null)}
        title={
          revokeTarget.length > 1 ? `Remove access for ${revokeTarget.length} items?` : "Remove this access?"
        }
        description={
          r.auto_revoke
            ? "The access is removed when the review is completed. You can change your mind until then."
            : "Your decision is recorded. Someone must then remove the access by hand."
        }
        label="Why should it be removed?"
        confirmLabel="Remove access"
        danger
        loading={busy}
        onSubmit={(comment) => {
          if (revokeTarget.length === 1)
            decideOne.mutate({ itemId: revokeTarget[0], decision: "revoke", comment });
          else decideMany.mutate({ ids: revokeTarget, decision: "revoke", comment });
        }}
      />
      )}

      {reassigning && (
        <ReassignDialog
          reviewId={id}
          itemIds={selected}
          onClose={() => setReassigning(false)}
          onDone={() => {
            setSelected([]);
            refresh();
          }}
        />
      )}
      {completing && (
        <CompleteDialog
          review={r}
          onClose={() => setCompleting(false)}
          onDone={() => {
            refresh();
            url.set({ view: "all" });
          }}
        />
      )}
      <ConfirmDialog
        open={cancelling}
        onClose={() => setCancelling(false)}
        title="Cancel this review?"
        confirmLabel="Cancel review"
        cancelLabel="Keep it"
        danger
        loading={cancel.isPending}
        error={cancel.isError ? cancel.error : undefined}
        onConfirm={() => cancel.mutate()}
      >
        <p>No access is changed, and decisions made so far are not applied. The review stays in the history.</p>
      </ConfirmDialog>
    </>
  );
}

function ReassignDialog({
  reviewId,
  itemIds,
  onClose,
  onDone,
}: {
  reviewId: string;
  itemIds: string[];
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [reviewer, setReviewer] = useState("");
  const reassign = useMutation({
    mutationFn: () =>
      api<{ reassigned: number }>(`/access-reviews/${reviewId}/reassign`, {
        method: "POST",
        body: { item_ids: itemIds, reviewer_user_id: reviewer },
      }),
    onSuccess: (res) => {
      toast(
        "success",
        res.reassigned === itemIds.length
          ? `${res.reassigned} item${res.reassigned === 1 ? "" : "s"} reassigned.`
          : `${res.reassigned} of ${itemIds.length} reassigned. Items already decided, or about the new reviewer's own access, were skipped.`,
      );
      onDone();
      onClose();
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Reassign ${itemIds.length} item${itemIds.length === 1 ? "" : "s"}`}
      description="Choose who should decide instead. Only undecided items move, and never to the person whose access it is."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => reassign.mutate()} loading={reassign.isPending} disabled={!reviewer}>
            Reassign
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {reassign.isError && <Callout tone="critical">{errorMessage(reassign.error)}</Callout>}
        <Field label="New reviewer" htmlFor="reassign-to" hint="The reviewer gets a notification.">
          <MemberSelect id="reassign-to" value={reviewer} onChange={setReviewer} />
        </Field>
      </div>
    </Dialog>
  );
}

function CompleteDialog({
  review,
  onClose,
  onDone,
}: {
  review: ReviewDetail;
  onClose: () => void;
  onDone: () => void;
}) {
  const [force, setForce] = useState(false);
  const [result, setResult] = useState<CompleteResult["result"] | null>(null);
  const pending = review.summary.pending;
  const complete = useMutation({
    mutationFn: () =>
      api<CompleteResult>(`/access-reviews/${review.id}/complete`, { method: "POST", body: { force } }),
    onSuccess: (res) => {
      setResult(res.result);
      onDone();
    },
  });

  if (result) {
    return (
      <Dialog
        open
        onClose={onClose}
        title="Review completed"
        description="The evidence is ready to export for your auditors."
        footer={<Button onClick={onClose}>Done</Button>}
      >
        <ul className="space-y-2 text-sm">
          <li>
            <strong>{result.kept}</strong> kept
          </li>
          <li>
            <strong>{result.revoked}</strong> removed
          </li>
          {result.needs_rule_change > 0 && (
            <li>
              <strong>{result.needs_rule_change}</strong> need a rule change.{" "}
              <span className="text-muted">
                This access comes from an automatic rule or an app open to everyone, so it can&apos;t be removed
                for one person here. Change the rule or the app&apos;s assignment.
              </span>
            </li>
          )}
          {result.not_reviewed > 0 && (
            <li>
              <strong>{result.not_reviewed}</strong> not reviewed (kept, and marked as not reviewed in the evidence)
            </li>
          )}
        </ul>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title="Complete this review?"
      description={
        review.auto_revoke
          ? "Access marked “Remove” is taken away now. This can't be undone from here."
          : "Decisions are recorded. Access marked “Remove” must then be removed by hand."
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Not yet
          </Button>
          <Button onClick={() => complete.mutate()} loading={complete.isPending} disabled={pending > 0 && !force}>
            Complete review
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-sm">
        {complete.isError && <Callout tone="critical">{errorMessage(complete.error)}</Callout>}
        <p className="text-muted">
          {review.summary.kept} to keep · {review.summary.revoked} to remove · {pending} not decided
        </p>
        {pending > 0 && (
          <>
            <Callout tone="warning">
              {pending} item{pending === 1 ? " still needs" : "s still need"} a decision. You can chase the
              reviewers, reassign the items, or complete anyway.
            </Callout>
            <label className="flex gap-2.5">
              <input
                type="checkbox"
                className="mt-0.5 size-4 accent-primary"
                checked={force}
                onChange={(e) => setForce(e.target.checked)}
              />
              <span>
                <span className="block font-medium">Complete anyway</span>
                <span className="block text-muted">
                  Undecided items are kept, and marked &ldquo;not reviewed&rdquo; in the evidence so auditors can
                  see they were not checked.
                </span>
              </span>
            </label>
          </>
        )}
        {review.recurrence_days && (
          <p className="text-muted">
            The next review ({recurrenceLabel(review.recurrence_days).toLowerCase()}) will be prepared as a draft.
          </p>
        )}
      </div>
    </Dialog>
  );
}
