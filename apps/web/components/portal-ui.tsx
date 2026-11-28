"use client";

// Employee self-service portal. Public page: people sign in through their organisation's
// sign-in service (the backend handles the OIDC flow) and get a short-lived portal cookie
// scoped to /api/v1/portal. Nothing here uses the console session or organisation header.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AppWindow,
  CircleAlert,
  ExternalLink,
  Fingerprint,
  KeyRound,
  LogOut,
  MonitorSmartphone,
  ShieldCheck,
  ShieldOff,
  Smartphone,
  UserRound,
} from "lucide-react";
import Link from "next/link";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import { Dialog } from "@/components/dialog";
import { PoweredBy, ProductMark } from "@/components/powered-by";
import { useToast } from "@/components/providers";
import {
  Badge,
  Button,
  buttonClass,
  Callout,
  Card,
  cn,
  EmptyState,
  Field,
  Input,
  Skeleton,
  Spinner,
  Textarea,
} from "@/components/ui";
import { formatDate, formatDateTime, initials, timeAgo } from "@/lib/format";
import { APPROVER_TYPES, MFA_METHODS, REQUEST_STATUS, type Tone } from "@/lib/labels";

// --- Tiny API client ------------------------------------------------------------------------

class PortalError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function readCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie.split("; ").find((c) => c.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

const base = (slug: string) => `/api/v1/portal/${encodeURIComponent(slug)}`;

async function portalFetch<T>(
  slug: string,
  path: string,
  options: { method?: "GET" | "POST" | "DELETE"; body?: unknown } = {},
): Promise<T> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (method !== "GET") {
    const csrf = readCookie("iam_portal_csrf");
    if (csrf) headers["x-csrf-token"] = csrf;
  }
  let res: Response;
  try {
    res = await fetch(`${base(slug)}${path}`, {
      method,
      headers,
      credentials: "include",
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch {
    throw new PortalError(0, "network_error", "Can't reach the server. Check your connection.");
  }
  if (!res.ok) {
    let code = "http_error";
    let message = "Something went wrong. Please try again.";
    try {
      const data = await res.json();
      if (data?.error) {
        code = data.error.code ?? code;
        message = data.error.message ?? message;
      }
    } catch {
      /* not JSON */
    }
    throw new PortalError(res.status, code, message);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function messageOf(e: unknown) {
  return e instanceof Error ? e.message : "Something went wrong. Please try again.";
}

// --- Types --------------------------------------------------------------------------------

type PortalInfo = {
  name: string;
  slug: string;
  ready: boolean;
  providers: { alias: string; name: string; kind: string }[];
};
type PortalMe = {
  id: string;
  name: string;
  email: string;
  job_title: string | null;
  manager: string | null;
  organisation: string;
  mfa_enrolled: boolean;
  passkey_enrolled: boolean;
  mfa_required: boolean;
  credentials: { type: string; label: string | null; created_at: string | number | null }[];
};
type PortalApp = { id: string; name: string; description: string | null; launch_url: string | null; protocol: string };
type PortalAccess = {
  roles: { role_id: string; name: string; privileged: boolean; via: string; label: string; expires_at: string | null }[];
  grants: {
    grant_id: string;
    application: string;
    entitlement: string;
    privileged: boolean;
    sources: { label?: string }[];
    expires_at: string | null;
  }[];
};
type CatalogueRole = {
  id: string;
  name: string;
  description: string | null;
  held: boolean;
  requires_approval: boolean;
  max_duration_days: number | null;
};
type PortalRequest = {
  id: string;
  status: string;
  name: string;
  justification: string;
  created_at: string;
  decided_at: string | null;
  current_step: number | null;
  steps: { step: number; approver_type: string; decision: string; comment: string | null }[];
};
type PortalSession = {
  id: string;
  ip_address: string | null;
  started_at: string | null;
  last_access_at: string | null;
  applications: string[];
  current: boolean;
};

const SIGN_IN_ERRORS: Record<string, string> = {
  expired: "Your sign-in took too long or the link has expired. Please sign in again.",
  signin_failed: "We couldn't finish signing you in. Please try again.",
  no_access:
    "Your account isn't set up for this portal, or it has been switched off. Please contact your IT team.",
  access_denied: "The sign-in or set-up step was cancelled. Nothing was changed.",
  login_required: "Please sign in again.",
  temporarily_unavailable: "The sign-in service is busy right now. Please try again in a few minutes.",
};

const STEP_TONE: Record<string, Tone> = { approved: "success", rejected: "critical", pending: "warning" };

function credDate(v: string | number | null) {
  if (v === null || v === undefined) return null;
  const d = typeof v === "number" ? new Date(v) : new Date(v);
  return Number.isNaN(d.getTime()) ? null : formatDate(d.toISOString());
}

// --- Layout -------------------------------------------------------------------------------

function Shell({ children, header }: { children: ReactNode; header?: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-bg">
      {header}
      <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-6 sm:px-6 sm:py-8">{children}</main>
      <footer className="border-t border-border px-4 py-5">
        <div className="mx-auto flex max-w-5xl flex-col items-center gap-3 text-xs text-subtle sm:flex-row sm:justify-between">
          <div className="flex gap-4">
            <Link href="/legal/privacy" className="hover:text-fg">
              Privacy
            </Link>
            <Link href="/legal/terms" className="hover:text-fg">
              Terms
            </Link>
          </div>
          <PoweredBy />
        </div>
      </footer>
    </div>
  );
}

function Section({
  id,
  title,
  description,
  icon,
  children,
  action,
}: {
  id: string;
  title: string;
  description?: ReactNode;
  icon: ReactNode;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-20">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary-text">
            {icon}
          </span>
          <div>
            <h2 className="text-lg font-semibold text-fg">{title}</h2>
            {description && <p className="text-sm text-muted">{description}</p>}
          </div>
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

function SectionError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { slug } = useParams<{ slug: string }>();
  if (error instanceof PortalError && error.status === 401) {
    return (
      <Callout
        tone="warning"
        action={
          <a href={`${base(slug)}/login`} className={buttonClass("primary", "sm")}>
            Sign in again
          </a>
        }
      >
        For your security you were signed out after a while. Please sign in again.
      </Callout>
    );
  }
  return (
    <Callout
      tone="critical"
      action={
        <Button size="sm" variant="secondary" onClick={onRetry}>
          Try again
        </Button>
      }
    >
      {messageOf(error)}
    </Callout>
  );
}

function ErrorBanner({ code }: { code: string }) {
  const router = useRouter();
  const pathname = usePathname();
  return (
    <div className="mb-5">
      <Callout
        tone="critical"
        icon={<CircleAlert className="size-4" />}
        action={
          <Button size="sm" variant="ghost" onClick={() => router.replace(pathname)}>
            Dismiss
          </Button>
        }
      >
        {SIGN_IN_ERRORS[code] ?? `Something went wrong while signing in (${code}). Please try again.`}
      </Callout>
    </div>
  );
}

// --- Signed out ---------------------------------------------------------------------------

function SignedOut({ slug, info, error }: { slug: string; info: PortalInfo; error: string }) {
  return (
    <Shell>
      <div className="mx-auto flex max-w-md flex-col items-center pt-6 text-center sm:pt-16">
        <ProductMark compact />
        <h1 className="mt-5 text-2xl font-semibold tracking-tight">{info.name}</h1>
        <p className="mt-1 text-muted">Staff portal: your apps, access and security in one place.</p>
        <div className="mt-6 w-full text-left">{error && <ErrorBanner code={error} />}</div>
        {info.ready ? (
          <>
            {/* A full page navigation: the backend redirects to the sign-in service. */}
            <a href={`${base(slug)}/login`} className={buttonClass("primary", "md", "h-12 w-full text-base")}>
              Sign in
            </a>
            {info.providers.length > 0 && (
              <p className="mt-3 text-sm text-muted">
                You can use your {info.providers.map((p) => p.name).join(" or ")} work account.
              </p>
            )}
          </>
        ) : (
          <Callout tone="info">
            Sign-in for {info.name} is still being set up. Please try again a little later.
          </Callout>
        )}
        <p className="mt-8 text-xs text-subtle">
          Only use this page on a device you trust. Sign out when you finish on a shared computer.
        </p>
      </div>
    </Shell>
  );
}

// --- Signed-in sections -------------------------------------------------------------------

function AppsSection({ slug }: { slug: string }) {
  const apps = useQuery({ queryKey: ["portal", slug, "apps"], queryFn: () => portalFetch<PortalApp[]>(slug, "/apps") });
  return (
    <Section id="apps" title="My apps" description="Open the systems you have access to." icon={<AppWindow className="size-4" />}>
      {apps.isPending ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-24" />
          ))}
        </div>
      ) : apps.isError ? (
        <SectionError error={apps.error} onRetry={() => apps.refetch()} />
      ) : (apps.data ?? []).length === 0 ? (
        <Card>
          <EmptyState
            icon={<AppWindow className="size-5" />}
            title="No apps yet"
            description="When you're given access to an application, it appears here. You can ask for access below."
          />
        </Card>
      ) : (
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {apps.data!.map((a) => {
            const inner = (
              <>
                <span className="flex size-10 items-center justify-center rounded-xl bg-primary text-sm font-semibold text-white">
                  {initials(a.name)}
                </span>
                <span className="mt-3 flex items-center gap-1 text-sm font-medium text-fg">
                  <span className="truncate">{a.name}</span>
                  {a.launch_url && <ExternalLink className="size-3.5 shrink-0 text-subtle" aria-hidden />}
                </span>
                {a.description && <span className="mt-0.5 line-clamp-2 text-xs text-muted">{a.description}</span>}
              </>
            );
            const cls =
              "flex h-full flex-col rounded-[var(--radius-card)] border border-border bg-surface p-4 shadow-[var(--shadow-card)]";
            return (
              <li key={a.id}>
                {a.launch_url ? (
                  <a
                    href={a.launch_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={cn(cls, "transition-colors hover:border-primary hover:bg-primary-soft/30")}
                    aria-label={`Open ${a.name} in a new tab`}
                  >
                    {inner}
                  </a>
                ) : (
                  <div className={cn(cls, "opacity-70")} title="No link has been set for this app">
                    {inner}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

function SecuritySection({ slug, me }: { slug: string; me: PortalMe }) {
  const actions = [
    { action: "totp", label: "Set up authenticator app", icon: <Smartphone className="size-4" /> },
    { action: "passkey", label: "Add a passkey", icon: <Fingerprint className="size-4" /> },
    { action: "password", label: "Change password", icon: <KeyRound className="size-4" /> },
  ];
  return (
    <Section
      id="security"
      title="Security"
      description="How you prove it's really you when you sign in."
      icon={<ShieldCheck className="size-4" />}
    >
      <Card>
        {me.mfa_required && !me.mfa_enrolled && (
          <div className="mb-4">
            <Callout tone="warning" icon={<ShieldOff className="size-4" />} title="Please set up a second sign-in step">
              Your organisation requires it. Add an authenticator app or a passkey so nobody can sign in with just your
              password.
            </Callout>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          {me.mfa_enrolled ? (
            <Badge tone="success">
              <ShieldCheck className="size-3" /> Two-step sign-in on
            </Badge>
          ) : (
            <Badge tone={me.mfa_required ? "critical" : "warning"}>
              <ShieldOff className="size-3" /> Two-step sign-in off
            </Badge>
          )}
          {me.passkey_enrolled && (
            <Badge tone="success">
              <Fingerprint className="size-3" /> Passkey set up
            </Badge>
          )}
        </div>

        <h3 className="mt-5 mb-2 text-sm font-medium">Your sign-in methods</h3>
        {me.credentials.length === 0 ? (
          <p className="text-sm text-muted">We couldn&apos;t load your sign-in methods right now.</p>
        ) : (
          <ul className="divide-y divide-border rounded-[var(--radius-control)] border border-border">
            {me.credentials.map((c, i) => (
              <li key={i} className="flex items-center justify-between gap-3 px-3 py-2.5 text-sm">
                <span className="min-w-0">
                  <span className="block font-medium">{MFA_METHODS[c.type] ?? c.type}</span>
                  {c.label && <span className="block truncate text-xs text-subtle">{c.label}</span>}
                </span>
                {credDate(c.created_at) && <span className="shrink-0 text-xs text-subtle">Added {credDate(c.created_at)}</span>}
              </li>
            ))}
          </ul>
        )}

        <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          {actions.map((a) => (
            <a
              key={a.action}
              href={`${base(slug)}/login?action=${a.action}`}
              className={buttonClass(a.action === "password" ? "secondary" : !me.mfa_enrolled ? "primary" : "secondary", "md")}
            >
              {a.icon} {a.label}
            </a>
          ))}
        </div>
        <p className="mt-2 text-xs text-subtle">These open your organisation&apos;s secure sign-in page and bring you back here.</p>
      </Card>
    </Section>
  );
}

function AccessSection({ slug }: { slug: string }) {
  const access = useQuery({
    queryKey: ["portal", slug, "access"],
    queryFn: () => portalFetch<PortalAccess>(slug, "/access"),
  });
  return (
    <Section
      id="access"
      title="My access"
      description="Your roles and what they let you do in each app."
      icon={<UserRound className="size-4" />}
    >
      {access.isPending ? (
        <Skeleton className="h-32" />
      ) : access.isError ? (
        <SectionError error={access.error} onRetry={() => access.refetch()} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card>
            <h3 className="mb-3 text-sm font-medium">Roles</h3>
            {access.data.roles.length === 0 ? (
              <p className="text-sm text-muted">You don&apos;t have any roles yet.</p>
            ) : (
              <ul className="space-y-2.5">
                {access.data.roles.map((r) => (
                  <li key={`${r.role_id}-${r.via}`} className="text-sm">
                    <p className="font-medium">
                      {r.name} {r.privileged && <Badge tone="high">Privileged</Badge>}
                    </p>
                    <p className="text-xs text-subtle">
                      {r.label}
                      {r.expires_at ? ` · until ${formatDate(r.expires_at)}` : ""}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <Card>
            <h3 className="mb-3 text-sm font-medium">App permissions</h3>
            {access.data.grants.length === 0 ? (
              <p className="text-sm text-muted">No app permissions yet.</p>
            ) : (
              <ul className="space-y-2.5">
                {access.data.grants.map((g) => (
                  <li key={g.grant_id} className="text-sm">
                    <p>
                      <span className="font-medium">{g.application}</span>
                      <span className="text-muted"> · {g.entitlement}</span>
                      {g.privileged && (
                        <Badge tone="high" className="ml-1.5">
                          Privileged
                        </Badge>
                      )}
                    </p>
                    <p className="text-xs text-subtle">
                      {g.sources.map((s) => s.label).filter(Boolean).join(" · ")}
                      {g.expires_at ? ` · until ${formatDate(g.expires_at)}` : ""}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      )}
    </Section>
  );
}

function RequestDialog({ slug, role, onClose }: { slug: string; role: CatalogueRole; onClose: () => void }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [why, setWhy] = useState("");
  const [days, setDays] = useState("");
  const max = role.max_duration_days ?? 365;
  const send = useMutation({
    mutationFn: () =>
      portalFetch<PortalRequest>(slug, "/requests", {
        method: "POST",
        body: { role_id: role.id, justification: why.trim(), duration_days: days ? Number(days) : null },
      }),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: ["portal", slug] });
      toast(
        "success",
        r.status === "fulfilled" ? `You now have ${role.name}.` : "Request sent. We'll let you know when it's decided.",
      );
      onClose();
    },
  });
  const valid = why.trim().length >= 10;
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Request ${role.name}`}
      description={
        role.requires_approval
          ? "Your manager and the people responsible will be asked to approve it."
          : "This role doesn't need approval, so you should get it straight away."
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="portal-request" loading={send.isPending} disabled={!valid}>
            Send request
          </Button>
        </>
      }
    >
      <form
        id="portal-request"
        className="space-y-4"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (valid) send.mutate();
        }}
      >
        {send.isError && <Callout tone="critical">{messageOf(send.error)}</Callout>}
        {role.description && <p className="text-sm text-muted">{role.description}</p>}
        <Field label="Why do you need it?" htmlFor="pr-why" hint="At least 10 characters. Your approvers read this.">
          <Textarea
            id="pr-why"
            value={why}
            onChange={(e) => setWhy(e.target.value)}
            maxLength={1000}
            placeholder="e.g. I'm joining the loans team from Monday."
          />
        </Field>
        <Field
          label="For how many days?"
          htmlFor="pr-days"
          optional
          hint={role.max_duration_days ? `Up to ${role.max_duration_days} days.` : "Leave empty if you need it ongoing."}
        >
          <Input
            id="pr-days"
            type="number"
            inputMode="numeric"
            min={1}
            max={max}
            value={days}
            onChange={(e) => setDays(e.target.value)}
            className="sm:w-40"
          />
        </Field>
      </form>
    </Dialog>
  );
}

function RequestSection({ slug }: { slug: string }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [requesting, setRequesting] = useState<CatalogueRole | null>(null);
  const catalogue = useQuery({
    queryKey: ["portal", slug, "catalogue"],
    queryFn: () => portalFetch<CatalogueRole[]>(slug, "/catalogue"),
  });
  const requests = useQuery({
    queryKey: ["portal", slug, "requests"],
    queryFn: () => portalFetch<PortalRequest[]>(slug, "/requests"),
  });
  const cancel = useMutation({
    mutationFn: (id: string) => portalFetch<PortalRequest>(slug, `/requests/${id}/cancel`, { method: "POST" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["portal", slug, "requests"] });
      toast("success", "Request cancelled.");
    },
    onError: (e) => toast("error", messageOf(e)),
  });
  const pendingRoles = new Set(
    (requests.data ?? []).filter((r) => r.status === "pending").map((r) => r.name),
  );

  return (
    <Section
      id="request"
      title="Request access"
      description="Ask for a role you need for your work."
      icon={<KeyRound className="size-4" />}
    >
      <div className="grid gap-4 lg:grid-cols-2">
        <Card padded={false}>
          <h3 className="border-b border-border px-4 py-3 text-sm font-medium">Roles you can ask for</h3>
          {catalogue.isPending ? (
            <div className="p-4">
              <Skeleton className="h-20" />
            </div>
          ) : catalogue.isError ? (
            <div className="p-4">
              <SectionError error={catalogue.error} onRetry={() => catalogue.refetch()} />
            </div>
          ) : catalogue.data.length === 0 ? (
            <p className="px-4 py-6 text-sm text-muted">There are no roles to request at the moment.</p>
          ) : (
            <ul className="divide-y divide-border">
              {catalogue.data.map((r) => (
                <li key={r.id} className="flex items-center gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1 text-sm">
                    <p className="font-medium">{r.name}</p>
                    {r.description && <p className="line-clamp-2 text-xs text-muted">{r.description}</p>}
                  </div>
                  {r.held ? (
                    <Badge tone="success">You have this</Badge>
                  ) : pendingRoles.has(r.name) ? (
                    <Badge tone="warning">Requested</Badge>
                  ) : (
                    <Button size="sm" variant="secondary" onClick={() => setRequesting(r)}>
                      Request
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card padded={false}>
          <h3 className="border-b border-border px-4 py-3 text-sm font-medium">My requests</h3>
          {requests.isPending ? (
            <div className="p-4">
              <Skeleton className="h-20" />
            </div>
          ) : requests.isError ? (
            <div className="p-4">
              <SectionError error={requests.error} onRetry={() => requests.refetch()} />
            </div>
          ) : requests.data.length === 0 ? (
            <p className="px-4 py-6 text-sm text-muted">You haven&apos;t asked for anything yet.</p>
          ) : (
            <ul className="divide-y divide-border">
              {requests.data.map((r) => {
                const status = REQUEST_STATUS[r.status] ?? { label: r.status, tone: "neutral" as Tone };
                return (
                  <li key={r.id} className="space-y-2 px-4 py-3 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="min-w-0 flex-1 font-medium">{r.name}</p>
                      <Badge tone={status.tone}>{status.label}</Badge>
                    </div>
                    <p className="text-xs text-subtle">
                      Asked {timeAgo(r.created_at).toLowerCase()}
                      {r.decided_at ? ` · decided ${formatDate(r.decided_at)}` : ""}
                    </p>
                    {r.steps.length > 0 && (
                      <ol className="flex flex-wrap gap-1.5">
                        {r.steps.map((s) => (
                          <li key={s.step}>
                            <Badge tone={STEP_TONE[s.decision] ?? "neutral"}>
                              {s.step}. {APPROVER_TYPES[s.approver_type] ?? s.approver_type}:{" "}
                              {s.decision === "pending"
                                ? r.status === "pending" && s.step === r.current_step
                                  ? "waiting"
                                  : "not yet"
                                : s.decision}
                            </Badge>
                          </li>
                        ))}
                      </ol>
                    )}
                    {r.steps
                      .filter((s) => s.comment)
                      .map((s) => (
                        <p key={s.step} className="text-xs text-muted">
                          {APPROVER_TYPES[s.approver_type] ?? s.approver_type}: “{s.comment}”
                        </p>
                      ))}
                    {r.status === "pending" && (
                      <Button
                        size="sm"
                        variant="ghost"
                        loading={cancel.isPending && cancel.variables === r.id}
                        onClick={() => cancel.mutate(r.id)}
                      >
                        Cancel request
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>
      {requesting && <RequestDialog slug={slug} role={requesting} onClose={() => setRequesting(null)} />}
    </Section>
  );
}

function SessionsSection({ slug }: { slug: string }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const sessions = useQuery({
    queryKey: ["portal", slug, "sessions"],
    queryFn: () => portalFetch<PortalSession[]>(slug, "/sessions"),
  });
  const end = useMutation({
    mutationFn: (id: string) => portalFetch<void>(slug, `/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["portal", slug, "sessions"] });
      toast("success", "That session has been signed out.");
    },
    onError: (e) => toast("error", messageOf(e)),
  });
  return (
    <Section
      id="sessions"
      title="Where you're signed in"
      description="If you don't recognise a session, sign it out and change your password."
      icon={<MonitorSmartphone className="size-4" />}
    >
      {sessions.isPending ? (
        <Skeleton className="h-24" />
      ) : sessions.isError ? (
        <SectionError error={sessions.error} onRetry={() => sessions.refetch()} />
      ) : sessions.data.length === 0 ? (
        <Card>
          <p className="text-sm text-muted">No active sessions found.</p>
        </Card>
      ) : (
        <Card padded={false}>
          <ul className="divide-y divide-border">
            {sessions.data.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="font-medium">
                    {s.ip_address ?? "Unknown address"}{" "}
                    {s.current && <Badge tone="primary">This device</Badge>}
                  </p>
                  <p className="text-xs text-subtle">
                    Started {formatDateTime(s.started_at)} · last active {timeAgo(s.last_access_at).toLowerCase()}
                  </p>
                  {s.applications.length > 0 && (
                    <p className="truncate text-xs text-subtle">Apps: {s.applications.join(", ")}</p>
                  )}
                </div>
                {!s.current && (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={end.isPending && end.variables === s.id}
                    onClick={() => end.mutate(s.id)}
                  >
                    Sign out
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </Section>
  );
}

const NAV = [
  { id: "apps", label: "My apps" },
  { id: "request", label: "Request access" },
  { id: "access", label: "My access" },
  { id: "security", label: "Security" },
  { id: "sessions", label: "Sessions" },
];

function SignedIn({ slug, me, error }: { slug: string; me: PortalMe; error: string }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const logout = useMutation({
    mutationFn: () => portalFetch<{ end_session_url: string }>(slug, "/logout", { method: "POST" }),
    onSuccess: (res) => {
      queryClient.removeQueries({ queryKey: ["portal", slug] });
      window.location.assign(res.end_session_url || `/portal/${slug}`);
    },
    onError: (e) => {
      if (e instanceof PortalError && e.status === 401)
        queryClient.invalidateQueries({ queryKey: ["portal", slug, "me"] });
      else toast("error", messageOf(e));
    },
  });

  const header = (
    <header className="sticky top-0 z-20 border-b border-border bg-surface/95 backdrop-blur">
      <div className="mx-auto flex max-w-5xl items-center gap-3 px-4 py-3 sm:px-6">
        <ProductMark compact />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">{me.organisation}</p>
          <p className="truncate text-xs text-subtle">Staff portal</p>
        </div>
        <div className="hidden min-w-0 text-right sm:block">
          <p className="truncate text-sm font-medium">{me.name}</p>
          <p className="truncate text-xs text-subtle">{me.email}</p>
        </div>
        <Button variant="secondary" size="sm" loading={logout.isPending} onClick={() => logout.mutate()}>
          <LogOut className="size-4" /> <span className="hidden sm:inline">Sign out</span>
          <span className="sr-only sm:hidden">Sign out</span>
        </Button>
      </div>
      <nav className="mx-auto max-w-5xl overflow-x-auto px-2 sm:px-4" aria-label="Portal sections">
        <ul className="flex min-w-max gap-1 pb-2">
          {NAV.map((n) => (
            <li key={n.id}>
              <a href={`#${n.id}`} className="block rounded-full px-3 py-1.5 text-sm text-muted hover:bg-surface-2 hover:text-fg">
                {n.label}
              </a>
            </li>
          ))}
        </ul>
      </nav>
    </header>
  );

  return (
    <Shell header={header}>
      {error && <ErrorBanner code={error} />}
      <div className="mb-6">
        <h1 className="text-2xl font-semibold tracking-tight">Hello, {me.name.split(" ")[0] || me.name}</h1>
        <p className="mt-1 text-sm text-muted">
          {[me.job_title, me.manager ? `Manager: ${me.manager}` : null].filter(Boolean).join(" · ") || me.email}
        </p>
      </div>
      {me.mfa_required && !me.mfa_enrolled && (
        <div className="mb-6">
          <Callout
            tone="warning"
            icon={<ShieldOff className="size-4" />}
            action={
              <a href="#security" className={buttonClass("secondary", "sm")}>
                Set it up
              </a>
            }
          >
            Your organisation requires a second sign-in step. Please set it up now.
          </Callout>
        </div>
      )}
      <div className="space-y-10">
        <AppsSection slug={slug} />
        <RequestSection slug={slug} />
        <AccessSection slug={slug} />
        <SecuritySection slug={slug} me={me} />
        <SessionsSection slug={slug} />
      </div>
    </Shell>
  );
}

// --- Entry --------------------------------------------------------------------------------

export function PortalView() {
  const { slug } = useParams<{ slug: string }>();
  const params = useSearchParams();
  const error = params.get("error") ?? "";

  const info = useQuery({
    queryKey: ["portal", slug, "info"],
    queryFn: () => portalFetch<PortalInfo>(slug, ""),
    retry: false,
    staleTime: 5 * 60_000,
  });
  const me = useQuery({
    queryKey: ["portal", slug, "me"],
    queryFn: () => portalFetch<PortalMe>(slug, "/me"),
    retry: false,
    enabled: info.isSuccess,
  });

  if (info.isPending || (info.isSuccess && me.isPending)) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Spinner className="size-6" />
      </div>
    );
  }

  if (info.isError) {
    const notFound = info.error instanceof PortalError && info.error.status === 404;
    return (
      <Shell>
        <div className="mx-auto max-w-md pt-16 text-center">
          <ProductMark compact />
          <h1 className="mt-5 text-xl font-semibold">{notFound ? "Page not found" : "We can't load this page"}</h1>
          <p className="mt-2 text-sm text-muted">
            {notFound
              ? "Check the address with your IT team. It looks like /portal/your-organisation."
              : messageOf(info.error)}
          </p>
          {!notFound && (
            <Button className="mt-4" variant="secondary" onClick={() => info.refetch()}>
              Try again
            </Button>
          )}
        </div>
      </Shell>
    );
  }

  if (me.isError) {
    const err = me.error;
    if (err instanceof PortalError && err.status === 401) {
      return <SignedOut slug={slug} info={info.data} error={error || (err.code === "account_inactive" ? "no_access" : "")} />;
    }
    return (
      <Shell>
        <div className="mx-auto max-w-md pt-16">
          <SectionError error={err} onRetry={() => me.refetch()} />
        </div>
      </Shell>
    );
  }

  return <SignedIn slug={slug} me={me.data!} error={error} />;
}
