"use client";

import { useQuery } from "@tanstack/react-query";
import {
  Clock,
  Crown,
  KeyRound,
  ShieldAlert,
  ShieldCheck,
  TriangleAlert,
  UserCheck,
  UserMinus,
  UserPlus,
  Users,
  Unplug,
  ClipboardCheck,
  Siren,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { useOrgKey, useSession } from "@/components/session";
import { EngineStatus, MfaAdoptionTable, SignInTrend, type TrendPoint } from "@/components/security-ui";
import { Badge, Callout, Card, CardHeader, PageHeader, Select, Skeleton, StatCard, cn } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { timeAgo } from "@/lib/format";
import { SEVERITIES, SEVERITY_TONE } from "@/lib/labels";

type Overview = {
  period_days: number;
  identities: { total: number; people: number; active: number; by_status: Record<string, number>; by_type: Record<string, number> };
  mfa: { enrolled: number; eligible: number; adoption: number; passkeys: number; requirement: string };
  privileged: { identities: number; with_mfa: number; active_elevations: number; pending_elevations: number };
  dormant: { count: number; threshold_days: number };
  sign_ins: { successful: number; failed: number; failure_rate: number };
  reviews: { pending_items: number; total_items: number; completion: number };
  orphaned_accounts: number;
  provisioning: { failures: number; awaiting_confirmation: number };
  findings: { by_severity: Record<string, number>; open: number; confirmed_incidents: number };
  approvals: { access_requests: number; changes: number };
  lifecycle: { joiners: number; leavers: number };
  applications: number;
  trend: TrendPoint[];
  engine: { state: string; error: string | null };
  generated_at: string;
};

type DormantRow = { id: string; name: string; email: string; privileged: boolean; last_login_at: string | null; created_at: string };

const PERIODS = [7, 30, 90];
const MFA_REQUIREMENT: Record<string, string> = {
  everyone: "Required for everyone",
  privileged: "Required for privileged people and administrators",
  off: "Not required",
};

const n = (v: number) => v.toLocaleString("en-GB");

function ApprovalRow({ href, label, count, icon }: { href: string; label: string; count: number; icon: React.ReactNode }) {
  return (
    <Link href={href} className="flex items-center gap-3 rounded-lg px-3 py-2.5 hover:bg-surface-2">
      <span className="text-muted">{icon}</span>
      <span className="flex-1 text-sm">{label}</span>
      <Badge tone={count > 0 ? "warning" : "neutral"}>{n(count)}</Badge>
    </Link>
  );
}

export default function DashboardPage() {
  const { can } = useSession();
  const [days, setDays] = useState(30);
  const overview = useQuery({
    queryKey: useOrgKey("analytics", "overview", days),
    queryFn: () => api<Overview>("/analytics/overview", { query: { days } }),
  });
  const dormant = useQuery({
    queryKey: useOrgKey("analytics", "dormant"),
    queryFn: () => api<DormantRow[]>("/analytics/dormant-identities"),
  });
  const o = overview.data;

  return (
    <>
      <PageHeader
        title="Overview"
        description="How well your organisation's identities and access are protected, at a glance."
        actions={
          <Select aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))} className="w-40">
            {PERIODS.map((d) => (
              <option key={d} value={d}>
                Last {d} days
              </option>
            ))}
          </Select>
        }
      />

      {overview.isError && (
        <div className="mb-5">
          <Callout tone="critical">{errorMessage(overview.error)}</Callout>
        </div>
      )}

      {o && o.engine.state !== "ready" && (
        <div className="mb-5">
          <EngineStatus state={o.engine.state} error={o.engine.error} />
        </div>
      )}

      {!o ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
          {Array.from({ length: 10 }).map((_, i) => (
            <Skeleton key={i} className="h-28" />
          ))}
        </div>
      ) : (
        <div className="space-y-6">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
            <StatCard label="Total identities" value={n(o.identities.total)} hint={`${n(o.identities.people)} people with live accounts`} icon={<Users className="size-4" />} />
            <StatCard label="Active" value={n(o.identities.active)} hint="Can sign in today" icon={<UserCheck className="size-4" />} tone="success" />
            <StatCard
              label="MFA adoption"
              value={`${o.mfa.adoption}%`}
              hint={`${n(o.mfa.enrolled)} of ${n(o.mfa.eligible)} people · ${MFA_REQUIREMENT[o.mfa.requirement] ?? o.mfa.requirement}`}
              icon={<ShieldCheck className="size-4" />}
              tone={o.mfa.adoption >= 90 ? "success" : o.mfa.adoption >= 60 ? "warning" : "critical"}
            />
            <StatCard
              label="Privileged identities"
              value={n(o.privileged.identities)}
              hint={`${n(o.privileged.identities - o.privileged.with_mfa)} without MFA · ${n(o.privileged.active_elevations)} elevated now`}
              icon={<Crown className="size-4" />}
              tone={o.privileged.identities > o.privileged.with_mfa ? "critical" : "primary"}
            />
            <StatCard
              label="Dormant"
              value={n(o.dormant.count)}
              hint={`No sign-in for ${o.dormant.threshold_days}+ days`}
              icon={<Clock className="size-4" />}
              tone={o.dormant.count ? "warning" : "neutral"}
            />
            <StatCard
              label="Failed sign-ins"
              value={n(o.sign_ins.failed)}
              hint={`${o.sign_ins.failure_rate}% of attempts in the last ${days} days`}
              icon={<KeyRound className="size-4" />}
              tone={o.sign_ins.failure_rate >= 10 ? "high" : "neutral"}
            />
            <StatCard
              label="Pending review items"
              value={n(o.reviews.pending_items)}
              hint={o.reviews.total_items ? `${o.reviews.completion}% of open reviews decided` : "No access reviews in progress"}
              icon={<ClipboardCheck className="size-4" />}
              tone={o.reviews.pending_items ? "info" : "neutral"}
            />
            <StatCard
              label="Orphaned accounts"
              value={n(o.orphaned_accounts)}
              hint="App accounts with no matching person"
              icon={<Unplug className="size-4" />}
              tone={o.orphaned_accounts ? "high" : "neutral"}
            />
            <StatCard
              label="Provisioning failures"
              value={n(o.provisioning.failures)}
              hint={`${n(o.provisioning.awaiting_confirmation)} manual tasks waiting for app owners`}
              icon={<TriangleAlert className="size-4" />}
              tone={o.provisioning.failures ? "critical" : "neutral"}
            />
            <StatCard
              label="Joiners and leavers"
              value={`${n(o.lifecycle.joiners)} / ${n(o.lifecycle.leavers)}`}
              hint={`Added / offboarded in the last ${days} days`}
              icon={<UserPlus className="size-4" />}
              tone="info"
            />
          </div>

          <Card>
            <CardHeader
              title="Sign-in activity"
              description={`${n(o.sign_ins.successful)} successful and ${n(o.sign_ins.failed)} failed sign-ins in the last ${days} days.`}
              action={can("sessions.read") && <Link href="/sessions" className="text-sm font-medium text-primary">View activity</Link>}
            />
            <SignInTrend points={o.trend} days={days} />
          </Card>

          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader
                title="Findings by severity"
                description="Findings are risk indicators that need a look. They are not proof that an account has been compromised."
                action={can("findings.read") && <Link href="/findings" className="text-sm font-medium text-primary">All findings</Link>}
              />
              <ul className="space-y-2">
                {SEVERITIES.map((s) => {
                  const count = o.findings.by_severity[s.value] ?? 0;
                  const pct = o.findings.open ? (count / o.findings.open) * 100 : 0;
                  return (
                    <li key={s.value}>
                      <Link href={`/findings?severity=${s.value}`} className="flex items-center gap-3 rounded-lg px-1 py-1 hover:bg-surface-2">
                        <Badge tone={SEVERITY_TONE[s.value]} dot className="w-20 justify-start">
                          {s.label}
                        </Badge>
                        <div className="h-2 flex-1 overflow-hidden rounded-full bg-surface-2">
                          <div
                            className={cn("h-full rounded-full", {
                              "bg-critical": s.value === "critical",
                              "bg-high": s.value === "high",
                              "bg-warning": s.value === "medium",
                              "bg-primary": s.value === "low",
                            })}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <span className="w-10 text-right text-sm tabular-nums">{n(count)}</span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
              <div className="mt-4 flex items-center gap-3 rounded-lg border border-border p-3 text-sm">
                <Siren className="size-4 text-critical" />
                <span className="flex-1">
                  <span className="font-medium">Confirmed incidents</span>
                  <span className="block text-xs text-muted">Findings an administrator investigated and confirmed as a real security incident.</span>
                </span>
                <Link href="/findings?status=incident" className="font-semibold tabular-nums">
                  {n(o.findings.confirmed_incidents)}
                </Link>
              </div>
            </Card>

            <Card>
              <CardHeader title="Waiting for approval" description="Decisions that need someone in your organisation." />
              <div className="-mx-3 space-y-1">
                <ApprovalRow href="/requests" label="Access requests" count={o.approvals.access_requests} icon={<UserPlus className="size-4" />} />
                <ApprovalRow href="/authentication" label="Critical security changes (need a second administrator)" count={o.approvals.changes} icon={<ShieldAlert className="size-4" />} />
                <ApprovalRow href="/privileged" label="Privileged access elevations" count={o.privileged.pending_elevations} icon={<Crown className="size-4" />} />
                <ApprovalRow href="/reviews" label="Access review items to decide" count={o.reviews.pending_items} icon={<ClipboardCheck className="size-4" />} />
              </div>
              <div className="mt-4 grid grid-cols-2 gap-3 border-t border-border pt-4 text-sm">
                <div className="flex items-center gap-2">
                  <UserPlus className="size-4 text-success" />
                  <span>
                    <span className="font-semibold">{n(o.lifecycle.joiners)}</span> joiners
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <UserMinus className="size-4 text-muted" />
                  <span>
                    <span className="font-semibold">{n(o.lifecycle.leavers)}</span> leavers
                  </span>
                </div>
                <p className="col-span-2 text-xs text-subtle">People added and offboarded in the last {days} days.</p>
              </div>
            </Card>
          </div>

          <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <Card padded={false}>
              <div className="p-5 pb-0">
                <CardHeader title="MFA adoption by department" description="People with live accounts who have set up a second sign-in step." />
              </div>
              <MfaAdoptionTable />
            </Card>

            <Card>
              <CardHeader
                title="Longest without signing in"
                description={`Accounts unused for ${o.dormant.threshold_days}+ days. Consider suspending ones that are no longer needed.`}
              />
              {dormant.isPending ? (
                <Skeleton className="h-32" />
              ) : !dormant.data?.length ? (
                <p className="text-sm text-muted">No dormant accounts. Well done.</p>
              ) : (
                <ul className="divide-y divide-border text-sm">
                  {dormant.data.slice(0, 6).map((d) => (
                    <li key={d.id} className="flex items-center gap-2 py-2">
                      <Link href={`/identities/${d.id}`} className="min-w-0 flex-1 truncate font-medium hover:underline">
                        {d.name}
                      </Link>
                      {d.privileged && <Badge tone="high">Privileged</Badge>}
                      <span className="text-xs text-subtle">{d.last_login_at ? timeAgo(d.last_login_at) : "Never signed in"}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
