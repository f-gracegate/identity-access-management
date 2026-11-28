"use client";

import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { Download, ScrollText, ShieldCheck, ShieldX } from "lucide-react";
import { Fragment, Suspense, useState } from "react";
import { Pager } from "@/components/pager";
import { useToast } from "@/components/providers";
import { useOrgKey } from "@/components/session";
import { FilterBar, KeyValues } from "@/components/security-ui";
import { Button, Callout, Card, EmptyState, Field, Input, PageHeader, Select, Skeleton, Table, Td, Th } from "@/components/ui";
import { api, downloadFile, errorMessage } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { auditLabel } from "@/lib/labels";
import type { AuditEntry, Page } from "@/lib/types";
import { useUrlState } from "@/lib/use-url-state";

type Entry = AuditEntry & { sequence: number | null; entry_hash: string | null };
type Verification = { valid: boolean; checked: number; break_at: number | null; reason?: string; head?: string };

const PAGE_SIZE = 50;
// The API filters by action prefix, so each area is the start of the action name.
const AREAS = [
  { value: "", label: "Everything" },
  { value: "auth.", label: "Console sign-ins" },
  { value: "identity.", label: "Users & identities" },
  { value: "group.", label: "Groups" },
  { value: "access_role.", label: "Roles" },
  { value: "application.", label: "Applications" },
  { value: "access_request.", label: "Access requests" },
  { value: "access_review.", label: "Access reviews" },
  { value: "privileged_access.", label: "Privileged access" },
  { value: "break_glass.", label: "Emergency access" },
  { value: "policy.", label: "Security policy" },
  { value: "change.", label: "Critical changes (dual approval)" },
  { value: "finding.", label: "Findings" },
  { value: "member.", label: "Console team" },
  { value: "organisation.", label: "Organisation" },
  { value: "api_key.", label: "API keys" },
  { value: "webhook.", label: "Webhooks" },
  { value: "directory.", label: "Directories" },
  { value: "service_account.", label: "Service accounts" },
  { value: "audit.", label: "Audit exports" },
];
const EXPORT_DAYS = [30, 90, 365, 1095, 3650];

/** Date input (YYYY-MM-DD) to an ISO timestamp at the start or end of that day. */
function dayBound(value: string, end: boolean) {
  if (!value) return undefined;
  return new Date(`${value}T${end ? "23:59:59" : "00:00:00"}`).toISOString();
}

function VerifyResult({ result }: { result: Verification }) {
  if (result.valid) {
    return (
      <Callout tone="success" icon={<ShieldCheck className="size-4" />} title="The audit trail is intact">
        All {result.checked.toLocaleString("en-GB")} entries were checked. Each one links to the one before it, and
        none has been changed or removed since it was written.
      </Callout>
    );
  }
  return (
    <Callout tone="critical" icon={<ShieldX className="size-4" />} title={`Integrity check failed at entry ${result.break_at}`}>
      {result.reason ?? "The chain of entries is broken."} {result.checked.toLocaleString("en-GB")} entries were checked.
      This can mean records were altered outside the console. Export the log and contact support.
    </Callout>
  );
}

function AuditView() {
  const toast = useToast();
  const url = useUrlState();
  const action = url.get("action");
  const actor = url.get("actor");
  const since = url.get("since");
  const until = url.get("until");
  const page = url.page;
  const [actorDraft, setActorDraft] = useState(actor);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [exportDays, setExportDays] = useState(90);
  const [exporting, setExporting] = useState(false);

  const { data, isPending, error } = useQuery({
    queryKey: useOrgKey("audit", { action, actor, since, until, page }),
    queryFn: () =>
      api<Page<Entry>>("/audit-logs", {
        query: { action, actor, since: dayBound(since, false), until: dayBound(until, true), page, page_size: PAGE_SIZE },
      }),
    placeholderData: keepPreviousData,
  });

  const verify = useMutation({ mutationFn: () => api<Verification>("/audit-logs/verify") });

  async function exportCsv() {
    setExporting(true);
    try {
      await downloadFile(`/audit-logs/export.csv?days=${exportDays}`, "audit-log.csv");
    } catch (e) {
      toast("error", errorMessage(e));
    } finally {
      setExporting(false);
    }
  }

  return (
    <>
      <PageHeader
        title="Audit logs"
        description="A permanent record of every administrative and security action in this organisation. Entries cannot be edited or deleted, and each one is chained to the one before it so tampering can be detected."
        actions={
          <>
            <Button variant="secondary" loading={verify.isPending} onClick={() => verify.mutate()}>
              <ShieldCheck className="size-4" /> Verify integrity
            </Button>
            <Select aria-label="Export period" value={exportDays} onChange={(e) => setExportDays(Number(e.target.value))} className="w-36">
              {EXPORT_DAYS.map((d) => (
                <option key={d} value={d}>
                  {d >= 365 ? `Last ${Math.round(d / 365)} year${d >= 730 ? "s" : ""}` : `Last ${d} days`}
                </option>
              ))}
            </Select>
            <Button variant="secondary" loading={exporting} onClick={exportCsv}>
              <Download className="size-4" /> Export CSV
            </Button>
          </>
        }
      />

      {(verify.data || verify.isError) && (
        <div className="mb-5">
          {verify.data ? <VerifyResult result={verify.data} /> : <Callout tone="critical">{errorMessage(verify.error)}</Callout>}
        </div>
      )}

      <Card padded={false}>
        <FilterBar>
          <Field label="Area" htmlFor="a-area" className="sm:w-60">
            <Select id="a-area" value={action} onChange={(e) => url.set({ action: e.target.value })}>
              {AREAS.map((a) => (
                <option key={a.value} value={a.value}>
                  {a.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Who" htmlFor="a-actor" className="sm:w-60">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                url.set({ actor: actorDraft.trim() });
              }}
            >
              <Input
                id="a-actor"
                placeholder="Name or email, then Enter"
                value={actorDraft}
                onChange={(e) => setActorDraft(e.target.value)}
                onBlur={() => actorDraft.trim() !== actor && url.set({ actor: actorDraft.trim() })}
              />
            </form>
          </Field>
          <Field label="From" htmlFor="a-since" className="sm:w-44">
            <Input id="a-since" type="date" value={since} onChange={(e) => url.set({ since: e.target.value })} />
          </Field>
          <Field label="To" htmlFor="a-until" className="sm:w-44">
            <Input id="a-until" type="date" value={until} onChange={(e) => url.set({ until: e.target.value })} />
          </Field>
        </FilterBar>

        {error ? (
          <div className="p-5">
            <Callout tone="critical">{errorMessage(error)}</Callout>
          </div>
        ) : isPending ? (
          <div className="p-5">
            <Skeleton className="h-48" />
          </div>
        ) : !data?.items.length ? (
          <EmptyState icon={<ScrollText className="size-5" />} title="No matching entries" description="Try a wider date range or another area." />
        ) : (
          <>
            <Table>
              <thead>
                <tr>
                  <Th>#</Th>
                  <Th>When</Th>
                  <Th>Action</Th>
                  <Th>Who</Th>
                  <Th>IP address</Th>
                  <Th>
                    <span className="sr-only">Details</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((e) => {
                  const open = expanded === e.id;
                  const hasDetails = Object.keys(e.details ?? {}).length > 0 || e.resource_type;
                  return (
                    <Fragment key={e.id}>
                      <tr>
                        <Td className="font-mono text-xs text-subtle">{e.sequence ?? "—"}</Td>
                        <Td className="whitespace-nowrap text-sm text-muted">{formatDateTime(e.created_at)}</Td>
                        <Td className="font-medium">{auditLabel(e.action)}</Td>
                        <Td className="text-sm text-muted">{e.actor_label ?? "System"}</Td>
                        <Td className="font-mono text-xs text-subtle">{e.ip_address ?? "—"}</Td>
                        <Td className="text-right">
                          {hasDetails && (
                            <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setExpanded(open ? null : e.id)}>
                              {open ? "Hide" : "Details"}
                            </Button>
                          )}
                        </Td>
                      </tr>
                      {open && (
                        <tr>
                          <td colSpan={6} className="border-b border-border bg-surface-2/40 px-4 py-3">
                            <KeyValues
                              data={{
                                ...(e.resource_type ? { record_type: e.resource_type, record_id: e.resource_id } : {}),
                                ...e.details,
                                ...(e.entry_hash ? { entry_fingerprint: e.entry_hash } : {}),
                              }}
                            />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </Table>
            <Pager page={page} total={data.total} pageSize={PAGE_SIZE} noun={["entry", "entries"]} onPage={(p) => url.set({ page: String(p) })} />
          </>
        )}
      </Card>
    </>
  );
}

export default function AuditPage() {
  return (
    <Suspense fallback={<Skeleton className="h-80" />}>
      <AuditView />
    </Suspense>
  );
}
