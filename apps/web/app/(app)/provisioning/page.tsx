"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { FileClock } from "lucide-react";
import { JobsExplainer, JobsTable, JOB_TARGETS, type AppSummary, type Job } from "@/components/apps-ui";
import { Pager } from "@/components/pager";
import { useOrgKey, useSession } from "@/components/session";
import { Callout, Card, cn, EmptyState, PageHeader, Select } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { useUrlState } from "@/lib/use-url-state";

type Page<T> = { items: T[]; total: number; page: number; page_size: number };

const PAGE_SIZE = 25;
const FILTERS = [
  { value: "", label: "All changes" },
  { value: "failed,dead", label: "Failed or retrying" },
  { value: "awaiting_confirmation", label: "Waiting for owner" },
  { value: "pending,running", label: "Queued" },
  { value: "succeeded", label: "Done" },
];

export default function ProvisioningPage() {
  const { can, me } = useSession();
  const url = useUrlState();
  const status = FILTERS.some((f) => f.value === url.get("status")) ? url.get("status") : "";
  const target = url.get("target");
  const page = url.page;

  const jobs = useQuery({
    queryKey: useOrgKey("jobs", { status, target, page }),
    queryFn: () =>
      api<Page<Job>>("/provisioning/jobs", { query: { status, target, page, page_size: PAGE_SIZE } }),
    placeholderData: keepPreviousData,
  });
  // Application owners may confirm manual tasks for their own applications.
  const apps = useQuery({
    queryKey: useOrgKey("applications"),
    queryFn: () => api<AppSummary[]>("/applications"),
  });
  const myEmail = me.user.email.toLowerCase();
  const ownedAppIds = new Set(
    (apps.data ?? []).filter((a) => a.owner?.email?.toLowerCase() === myEmail).map((a) => a.id),
  );
  const canConfirm = (j: Job) =>
    can("provisioning.manage") || (!!j.application && ownedAppIds.has(j.application.id));

  return (
    <>
      <PageHeader
        title="Provisioning & workflows"
        description="Every account change sent to the sign-in service and your applications, and the manual tasks waiting for application owners."
      />

      <div className="mb-5">
        <JobsExplainer />
      </div>

      <Card padded={false}>
        <div className="flex flex-col gap-3 border-b border-border p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by status">
            {FILTERS.map((f) => (
              <button
                key={f.value || "all"}
                type="button"
                aria-pressed={status === f.value}
                onClick={() => url.set({ status: f.value || null })}
                className={cn(
                  "rounded-full px-3 py-1.5 text-[13px] font-medium transition-colors",
                  status === f.value ? "bg-primary text-white" : "bg-surface-2 text-muted hover:text-fg",
                )}
              >
                {f.label}
              </button>
            ))}
          </div>
          <Select
            aria-label="Filter by where the change goes"
            value={target}
            onChange={(e) => url.set({ target: e.target.value || null })}
            className="sm:w-56"
          >
            <option value="">Everywhere</option>
            {Object.entries(JOB_TARGETS).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </Select>
        </div>
        {jobs.isError ? (
          <div className="p-4">
            <Callout tone="critical">{errorMessage(jobs.error)}</Callout>
          </div>
        ) : (
          <>
            <JobsTable
              jobs={jobs.data?.items ?? []}
              loading={jobs.isPending}
              canConfirm={canConfirm}
              empty={
                <EmptyState
                  icon={<FileClock className="size-5" />}
                  title={status || target ? "Nothing matches this filter" : "No changes yet"}
                  description={
                    status === "failed,dead"
                      ? "Every change has gone through. Nothing needs attention."
                      : status === "awaiting_confirmation"
                        ? "No manual tasks are waiting for an application owner."
                        : "Changes appear here when people join, move or leave, or when access is granted or removed."
                  }
                />
              }
            />
            {jobs.data && jobs.data.total > 0 && (
              <Pager
                page={page}
                total={jobs.data.total}
                pageSize={PAGE_SIZE}
                noun={["change", "changes"]}
                onPage={(p) => url.set({ page: p > 1 ? String(p) : null }, true)}
              />
            )}
          </>
        )}
      </Card>
    </>
  );
}
