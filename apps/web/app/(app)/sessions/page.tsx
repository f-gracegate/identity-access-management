"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, Info, RefreshCw } from "lucide-react";
import Link from "next/link";
import { Suspense } from "react";
import { Pager } from "@/components/pager";
import { useToast } from "@/components/providers";
import { useOrgKey } from "@/components/session";
import { RiskScore, type SignInEvent } from "@/components/security-ui";
import { Badge, Button, Callout, Card, EmptyState, PageHeader, Skeleton, Table, Td, Th, cn } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { EVENT_CATEGORIES } from "@/lib/labels";
import type { Page } from "@/lib/types";
import { useUrlState } from "@/lib/use-url-state";

const PAGE_SIZE = 50;
const VIEWS = [
  { value: "", label: "All activity" },
  { value: "failed", label: "Failed only" },
  { value: "risky", label: "Risky only" },
];

function SessionsView() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const url = useUrlState();
  const view = url.get("view");
  const page = url.page;

  const { data, isPending, error } = useQuery({
    queryKey: useOrgKey("security-events", { view, page }),
    queryFn: () =>
      api<Page<SignInEvent>>("/security-events", {
        query: {
          outcome: view === "failed" ? "failure" : undefined,
          risky: view === "risky" ? true : undefined,
          page,
          page_size: PAGE_SIZE,
        },
      }),
    placeholderData: keepPreviousData,
  });

  const collect = useMutation({
    mutationFn: () => api<{ collected: number }>("/security-events/collect", { method: "POST" }),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "security-events"] });
      toast("success", r.collected ? `${r.collected} new sign-in event${r.collected === 1 ? "" : "s"} collected.` : "Already up to date.");
    },
    onError: (e) => toast("error", errorMessage(e)),
  });

  return (
    <>
      <PageHeader
        title="Devices & sessions"
        description="Sign-in activity across your organisation, with a risk score for each attempt."
        actions={
          <Button variant="secondary" loading={collect.isPending} onClick={() => collect.mutate()}>
            <RefreshCw className="size-4" /> Refresh from sign-in service
          </Button>
        }
      />

      <div className="mb-5">
        <Callout tone="info" icon={<Info className="size-4" />}>
          To end someone&apos;s sessions or remove a registered device, open their page under{" "}
          <Link href="/identities" className="font-medium underline">
            Users &amp; identities
          </Link>
          . New activity is collected automatically every few minutes. A high risk score is a reason to check, not
          proof that an account is compromised.
        </Callout>
      </div>

      <Card padded={false}>
        <div className="flex gap-1 border-b border-border p-3" role="tablist" aria-label="Filter activity">
          {VIEWS.map((v) => (
            <button
              key={v.value}
              type="button"
              role="tab"
              aria-selected={view === v.value}
              onClick={() => url.set({ view: v.value })}
              className={cn(
                "rounded-lg px-3 py-1.5 text-sm",
                view === v.value ? "bg-primary-soft font-medium text-primary-text" : "text-muted hover:bg-surface-2 hover:text-fg",
              )}
            >
              {v.label}
            </button>
          ))}
        </div>

        {error ? (
          <div className="p-5">
            <Callout tone="critical">{errorMessage(error)}</Callout>
          </div>
        ) : isPending ? (
          <div className="space-y-2 p-4">
            <Skeleton className="h-10" />
            <Skeleton className="h-10" />
            <Skeleton className="h-10" />
          </div>
        ) : !data?.items.length ? (
          <EmptyState
            icon={<Activity className="size-5" />}
            title="No sign-in activity yet"
            description="Activity appears here once people sign in through your sign-in service."
          />
        ) : (
          <>
            <Table>
              <thead>
                <tr>
                  <Th>Time</Th>
                  <Th>Person</Th>
                  <Th>What happened</Th>
                  <Th>Application</Th>
                  <Th>IP address</Th>
                  <Th>Country</Th>
                  <Th>Risk</Th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((e) => {
                  const failed = e.outcome === "failure";
                  return (
                    <tr key={e.id}>
                      <Td className="whitespace-nowrap text-sm text-muted">{formatDateTime(e.occurred_at)}</Td>
                      <Td className="text-sm">
                        {e.identity ? (
                          <Link href={`/identities/${e.identity.id}`} className="font-medium hover:underline">
                            {e.identity.name}
                          </Link>
                        ) : (
                          <span className="text-muted">{e.username || "Unknown"}</span>
                        )}
                      </Td>
                      <Td>
                        <Badge tone={failed ? "critical" : "success"}>{EVENT_CATEGORIES[e.category] ?? e.category}</Badge>
                        {failed && e.error && <span className="mt-1 block text-xs text-subtle">{e.error.replaceAll("_", " ")}</span>}
                      </Td>
                      <Td className="text-sm">
                        {e.application ? (
                          <Link href={`/applications/${e.application.id}`} className="hover:underline">
                            {e.application.name}
                          </Link>
                        ) : (
                          <span className="text-subtle">{e.client_id ?? "—"}</span>
                        )}
                      </Td>
                      <Td className="font-mono text-xs text-muted">{e.ip_address ?? "—"}</Td>
                      <Td className="text-sm">{e.country ?? "—"}</Td>
                      <Td>
                        <RiskScore score={e.risk_score} reasons={e.risk_reasons} />
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
            <Pager page={page} total={data.total} pageSize={PAGE_SIZE} noun={["event", "events"]} onPage={(p) => url.set({ page: String(p) })} />
          </>
        )}
      </Card>
    </>
  );
}

export default function SessionsPage() {
  return (
    <Suspense fallback={<Skeleton className="h-80" />}>
      <SessionsView />
    </Suspense>
  );
}
