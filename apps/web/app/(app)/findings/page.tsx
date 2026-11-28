"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Suspense } from "react";
import { Pager } from "@/components/pager";
import { useOrgKey } from "@/components/session";
import {
  FINDING_KINDS,
  FilterBar,
  FindingStatusBadge,
  SeverityBadge,
  type Finding,
} from "@/components/security-ui";
import { Callout, Card, EmptyState, Field, PageHeader, Select, Skeleton, Table, Td, Th } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { timeAgo } from "@/lib/format";
import { FINDING_STATUS, SEVERITIES } from "@/lib/labels";
import type { Page } from "@/lib/types";
import { useUrlState } from "@/lib/use-url-state";

const PAGE_SIZE = 25;
const STATUS_FILTERS = [
  { value: "", label: "Needs attention (open, acknowledged, incidents)" },
  { value: "open", label: "Open" },
  { value: "acknowledged", label: "Acknowledged" },
  { value: "incident", label: "Confirmed incidents" },
  { value: "resolved", label: "Resolved" },
  { value: "dismissed", label: "Dismissed" },
  { value: "open,acknowledged,incident,resolved,dismissed", label: "All findings" },
];

function FindingsList() {
  const router = useRouter();
  const url = useUrlState();
  const status = url.get("status");
  const severity = url.get("severity");
  const kind = url.get("kind");
  const page = url.page;

  const { data, isPending, error } = useQuery({
    queryKey: useOrgKey("findings", { status, severity, kind, page }),
    queryFn: () =>
      api<Page<Finding>>("/findings", {
        query: { status: status || "open,acknowledged,incident", severity, kind, page, page_size: PAGE_SIZE },
      }),
    placeholderData: keepPreviousData,
  });

  return (
    <>
      <PageHeader
        title="Findings"
        description="Risk indicators our checks have spotted across identities, sign-ins and applications. A finding is a reason to look more closely, not proof that anything has been compromised."
      />
      <Card padded={false}>
        <FilterBar>
          <Field label="Status" htmlFor="f-status" className="sm:w-72">
            <Select id="f-status" value={status} onChange={(e) => url.set({ status: e.target.value })}>
              {STATUS_FILTERS.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Severity" htmlFor="f-severity" className="sm:w-40">
            <Select id="f-severity" value={severity} onChange={(e) => url.set({ severity: e.target.value })}>
              <option value="">Any</option>
              {SEVERITIES.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Type" htmlFor="f-kind" className="sm:w-72">
            <Select id="f-kind" value={kind} onChange={(e) => url.set({ kind: e.target.value })}>
              <option value="">Any type</option>
              {Object.entries(FINDING_KINDS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </Select>
          </Field>
        </FilterBar>

        {error ? (
          <div className="p-5">
            <Callout tone="critical">{errorMessage(error)}</Callout>
          </div>
        ) : isPending ? (
          <div className="space-y-2 p-4">
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
          </div>
        ) : !data?.items.length ? (
          <EmptyState
            icon={<ShieldCheck className="size-5" />}
            title="Nothing to look at here"
            description="No findings match these filters. New findings appear automatically as our checks run."
          />
        ) : (
          <>
            <Table>
              <thead>
                <tr>
                  <Th>Severity</Th>
                  <Th>Finding</Th>
                  <Th>Who or what</Th>
                  <Th>Status</Th>
                  <Th>Last seen</Th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((f) => (
                  <tr
                    key={f.id}
                    className="cursor-pointer hover:bg-surface-2/60"
                    onClick={() => router.push(`/findings/${f.id}`)}
                  >
                    <Td>
                      <SeverityBadge severity={f.severity} />
                    </Td>
                    <Td>
                      <Link href={`/findings/${f.id}`} className="font-medium hover:underline" onClick={(e) => e.stopPropagation()}>
                        {f.title}
                      </Link>
                      <p className="text-xs text-subtle">
                        {f.kind_label}
                        {f.occurrences > 1 && ` · seen ${f.occurrences} times`}
                      </p>
                    </Td>
                    <Td className="text-sm">
                      {f.identity && (
                        <Link href={`/identities/${f.identity.id}`} className="block hover:underline" onClick={(e) => e.stopPropagation()}>
                          {f.identity.name}
                        </Link>
                      )}
                      {f.application && (
                        <Link
                          href={`/applications/${f.application.id}`}
                          className="block text-muted hover:underline"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {f.application.name}
                        </Link>
                      )}
                      {!f.identity && !f.application && <span className="text-subtle">Organisation-wide</span>}
                    </Td>
                    <Td>
                      <FindingStatusBadge status={f.status} />
                    </Td>
                    <Td className="whitespace-nowrap text-sm text-muted">{timeAgo(f.last_seen_at)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
            <Pager page={page} total={data.total} pageSize={PAGE_SIZE} noun={["finding", "findings"]} onPage={(p) => url.set({ page: String(p) })} />
          </>
        )}
      </Card>
      <p className="mt-4 flex items-center gap-1.5 text-xs text-subtle">
        <ShieldAlert className="size-3" /> Statuses: {Object.values(FINDING_STATUS).map((s) => s.label).join(", ")}.
        Only a &ldquo;Confirmed incident&rdquo; means an administrator has investigated and confirmed a real security
        problem.
      </p>
    </>
  );
}

export default function FindingsPage() {
  return (
    <Suspense fallback={<Skeleton className="h-80" />}>
      <FindingsList />
    </Suspense>
  );
}
