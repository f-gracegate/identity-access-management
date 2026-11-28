"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ClipboardCheck, Info, Plus } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Dialog } from "@/components/dialog";
import {
  ErrorRow,
  ListSkeleton,
  MemberSelect,
  RECURRENCE,
  ReviewProgress,
  REVIEW_SCOPES,
  REVIEWER_MODES,
  StatusBadge,
  useApplications,
  useDepartments,
  type AccessReview,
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
  Input,
  PageHeader,
  Select,
  Table,
  Td,
  Th,
} from "@/components/ui";
import { api, ApiError, errorMessage } from "@/lib/api";
import { formatDate } from "@/lib/format";
import { REVIEW_STATUS } from "@/lib/labels";
import { useUrlState } from "@/lib/use-url-state";

function CreateReviewDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const router = useRouter();
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"all" | "department" | "application" | "privileged">("all");
  const [scopeId, setScopeId] = useState("");
  const [mode, setMode] = useState<"manager" | "app_owner" | "specific">("manager");
  const [reviewer, setReviewer] = useState("");
  const [dueDays, setDueDays] = useState("14");
  const [autoRevoke, setAutoRevoke] = useState(true);
  const [recurrence, setRecurrence] = useState("");
  const [startNow, setStartNow] = useState(true);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const departments = useDepartments();
  const apps = useApplications(open && scope === "application");

  const create = useMutation({
    mutationFn: () =>
      api<AccessReview>("/access-reviews", {
        method: "POST",
        body: {
          name: name.trim(),
          scope,
          scope_id: scope === "department" || scope === "application" ? scopeId || null : null,
          reviewer_mode: mode,
          reviewer_user_id: mode === "specific" ? reviewer || null : null,
          due_in_days: Number(dueDays) || 14,
          auto_revoke: autoRevoke,
          recurrence_days: recurrence ? Number(recurrence) : null,
          start_now: startNow,
        },
      }),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "access-reviews"] });
      toast(
        "success",
        r.status === "active"
          ? `Review started with ${r.summary.total} item${r.summary.total === 1 ? "" : "s"}. Reviewers have been notified.`
          : "Review saved as a draft.",
      );
      onClose();
      router.push(`/reviews/${r.id}`);
    },
    onError: (err) => {
      if (err instanceof ApiError) setErrors(err.fieldErrors());
    },
  });

  const needsScopeId = scope === "department" || scope === "application";
  const valid =
    name.trim().length >= 3 && (!needsScopeId || scopeId) && (mode !== "specific" || reviewer);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      wide
      title="New access review"
      description="Ask reviewers to confirm who should keep their access. Also called a certification campaign."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="new-review" loading={create.isPending} disabled={!valid}>
            {startNow ? "Start review" : "Save draft"}
          </Button>
        </>
      }
    >
      <form
        id="new-review"
        className="space-y-4"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          setErrors({});
          if (valid) create.mutate();
        }}
      >
        {create.isError && <Callout tone="critical">{errorMessage(create.error)}</Callout>}
        <Field label="Name" htmlFor="rv-name" error={errors.name}>
          <Input
            id="rv-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Q1 2027 core banking access review"
            maxLength={160}
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="What to review" htmlFor="rv-scope">
            <Select
              id="rv-scope"
              value={scope}
              onChange={(e) => {
                setScope(e.target.value as typeof scope);
                setScopeId("");
              }}
            >
              {(["all", "department", "application", "privileged"] as const).map((s) => (
                <option key={s} value={s}>
                  {REVIEW_SCOPES[s]}
                </option>
              ))}
            </Select>
          </Field>
          {scope === "department" && (
            <Field label="Department" htmlFor="rv-dept" error={errors.scope_id}>
              <Select id="rv-dept" value={scopeId} onChange={(e) => setScopeId(e.target.value)}>
                <option value="">{departments.isPending ? "Loading…" : "Choose a department"}</option>
                {(departments.data ?? []).map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {scope === "application" && (
            <Field label="Application" htmlFor="rv-app" error={errors.scope_id}>
              <Select id="rv-app" value={scopeId} onChange={(e) => setScopeId(e.target.value)}>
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
          )}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Who reviews"
            htmlFor="rv-mode"
            hint={
              mode === "manager"
                ? "People without a manager go to you instead."
                : mode === "app_owner"
                  ? "Apps without an owner go to you instead."
                  : undefined
            }
          >
            <Select id="rv-mode" value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
              {Object.entries(REVIEWER_MODES).map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </Select>
          </Field>
          {mode === "specific" && (
            <Field label="Reviewer" htmlFor="rv-reviewer" error={errors.reviewer_user_id}>
              <MemberSelect id="rv-reviewer" value={reviewer} onChange={setReviewer} />
            </Field>
          )}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Due in (days)" htmlFor="rv-due" error={errors.due_in_days} hint="Between 1 and 120 days.">
            <Input
              id="rv-due"
              type="number"
              inputMode="numeric"
              min={1}
              max={120}
              value={dueDays}
              onChange={(e) => setDueDays(e.target.value)}
            />
          </Field>
          <Field label="Repeat" htmlFor="rv-repeat" hint="A new review is prepared when this one is completed.">
            <Select id="rv-repeat" value={recurrence} onChange={(e) => setRecurrence(e.target.value)}>
              {RECURRENCE.map((r) => (
                <option key={r.value} value={r.value}>
                  {r.label}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <label className="flex gap-2.5 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-primary"
            checked={autoRevoke}
            onChange={(e) => setAutoRevoke(e.target.checked)}
          />
          <span>
            <span className="block font-medium">Remove access automatically when the review is completed</span>
            <span className="block text-muted">
              If off, &ldquo;Remove&rdquo; decisions are only recorded and someone must remove the access by hand.
            </span>
          </span>
        </label>
        <label className="flex gap-2.5 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-primary"
            checked={startNow}
            onChange={(e) => setStartNow(e.target.checked)}
          />
          <span>
            <span className="block font-medium">Start now</span>
            <span className="block text-muted">Reviewers are notified straight away. Otherwise it is saved as a draft.</span>
          </span>
        </label>
      </form>
    </Dialog>
  );
}

export default function ReviewsPage() {
  const { can } = useSession();
  const orgKey = useOrgKey();
  const url = useUrlState();
  const status = url.get("status");
  const [creating, setCreating] = useState(false);

  const reviews = useQuery({
    queryKey: [...orgKey, "access-reviews", status],
    queryFn: () => api<AccessReview[]>("/access-reviews", { query: { status } }),
  });
  const rows = reviews.data ?? [];
  const myPending = rows.reduce((n, r) => n + (r.status === "active" ? (r.my_pending ?? 0) : 0), 0);

  return (
    <>
      <PageHeader
        title="Access reviews"
        description="Regular checks where managers and app owners confirm who should still have access. Auditors and regulators ask for this evidence."
        actions={
          can("access_reviews.manage") && (
            <Button onClick={() => setCreating(true)}>
              <Plus className="size-4" /> New review
            </Button>
          )
        }
      />

      <div className="mb-4 space-y-3">
        {myPending > 0 && (
          <Callout tone="warning" icon={<ClipboardCheck className="size-4" />}>
            You have {myPending} access decision{myPending === 1 ? "" : "s"} waiting.
          </Callout>
        )}
        <Callout tone="info" icon={<Info className="size-4" />}>
          Nobody can certify their own access. If you appear in a review, those items go to someone else.
        </Callout>
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <label htmlFor="rv-status" className="text-sm text-muted">
          Status
        </label>
        <Select
          id="rv-status"
          value={status}
          onChange={(e) => url.set({ status: e.target.value || null })}
          className="w-48"
        >
          <option value="">Any status</option>
          {Object.entries(REVIEW_STATUS).map(([v, s]) => (
            <option key={v} value={v}>
              {s.label}
            </option>
          ))}
        </Select>
      </div>

      <Card padded={false}>
        {reviews.isPending ? (
          <ListSkeleton />
        ) : reviews.isError ? (
          <ErrorRow error={reviews.error} onRetry={() => reviews.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState
            icon={<ClipboardCheck className="size-5" />}
            title="No access reviews yet"
            description={
              can("access_reviews.manage")
                ? "Start one to have managers confirm their team's access. Many banks run one every quarter."
                : "When you're asked to review someone's access, it appears here."
            }
          />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Review</Th>
                <Th>Status</Th>
                <Th>Progress</Th>
                <Th>Due</Th>
                <Th>Waiting for you</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="hover:bg-surface-2/50">
                  <Td>
                    <Link href={`/reviews/${r.id}`} className="font-medium text-primary-text hover:underline">
                      {r.name}
                    </Link>
                    <p className="text-xs text-subtle">
                      {REVIEW_SCOPES[r.scope] ?? r.scope}
                      {r.scope_name ? `: ${r.scope_name}` : ""} · {REVIEWER_MODES[r.reviewer_mode]}
                    </p>
                  </Td>
                  <Td>
                    <div className="flex flex-wrap gap-1.5">
                      <StatusBadge map={REVIEW_STATUS} value={r.status} />
                      {r.overdue && <Badge tone="critical">Overdue</Badge>}
                    </div>
                  </Td>
                  <Td>
                    <ReviewProgress summary={r.summary} />
                  </Td>
                  <Td className="text-sm whitespace-nowrap text-muted">
                    {r.status === "completed" ? `Done ${formatDate(r.completed_at)}` : formatDate(r.due_at)}
                  </Td>
                  <Td className="text-sm">
                    {r.status === "active" && (r.my_pending ?? 0) > 0 ? (
                      <Badge tone="warning">{r.my_pending} to decide</Badge>
                    ) : (
                      <span className="text-subtle">—</span>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {creating && <CreateReviewDialog open onClose={() => setCreating(false)} />}
    </>
  );
}
