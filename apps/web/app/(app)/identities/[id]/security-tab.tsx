"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, LockOpen, LogOut, Monitor, ShieldCheck, ShieldOff, Smartphone } from "lucide-react";
import { useState } from "react";
import { Dialog } from "@/components/dialog";
import { TemporaryPasswordNotice, mfaLabel } from "@/components/identity-ui";
import { useToast } from "@/components/providers";
import { useOrgKey, useSession } from "@/components/session";
import {
  Badge,
  Button,
  Callout,
  Card,
  CardHeader,
  EmptyState,
  Skeleton,
  Table,
  Td,
  Th,
} from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { formatDateTime, timeAgo } from "@/lib/format";
import type { IdentityDetail } from "@/lib/types";

type Credentials = {
  methods: string[];
  credentials?: { id: string; type: string; label: string | null; created_at: string | null }[];
};
type SignInSession = {
  id: string;
  ip_address: string | null;
  started_at: string | null;
  last_access_at: string | null;
  applications: string[];
};
type Device = {
  id: string;
  name: string;
  platform: string | null;
  status: string;
  registered_at: string | null;
  last_seen_at: string | null;
};

function ConfirmDialog({
  title,
  description,
  confirmLabel,
  loading,
  error,
  onConfirm,
  onClose,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  loading: boolean;
  error: unknown;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      description={description}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" loading={loading} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {error ? <Callout tone="critical">{errorMessage(error)}</Callout> : <p className="text-sm text-muted">This is recorded in the audit trail.</p>}
    </Dialog>
  );
}

function ResetPasswordDialog({ identity, onClose }: { identity: IdentityDetail; onClose: () => void }) {
  const [method, setMethod] = useState<"email" | "temporary_password">("email");
  const reset = useMutation({
    mutationFn: () =>
      api<{ method: string; temporary_password?: string }>(`/identities/${identity.id}/reset-password`, {
        method: "POST",
        body: { method },
      }),
  });
  const done = reset.data;

  return (
    <Dialog
      open
      onClose={onClose}
      title={done ? "Password reset" : `Reset ${identity.display_name}'s password`}
      description={
        done
          ? done.temporary_password
            ? undefined
            : `We've emailed ${identity.email} a link to choose a new password.`
          : "Their current password stops working straight away."
      }
      footer={
        done ? (
          <Button onClick={onClose}>Done</Button>
        ) : (
          <>
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="danger" loading={reset.isPending} onClick={() => reset.mutate()}>
              Reset password
            </Button>
          </>
        )
      }
    >
      {done ? (
        done.temporary_password ? (
          <TemporaryPasswordNotice password={done.temporary_password} name={identity.display_name} />
        ) : (
          <p className="text-sm text-muted">The link expires after a short time. They can ask again if it does.</p>
        )
      ) : (
        <div className="space-y-3">
          {reset.isError && <Callout tone="critical">{errorMessage(reset.error)}</Callout>}
          {(
            [
              ["email", "Email them a reset link", "Safest. They choose a new password themselves."],
              [
                "temporary_password",
                "Create a temporary password",
                "Shown to you once to give them in person or by phone. They must change it at next sign-in.",
              ],
            ] as const
          ).map(([v, label, help]) => (
            <label
              key={v}
              className="flex cursor-pointer gap-3 rounded-[var(--radius-control)] border border-border p-3 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary-soft/40"
            >
              <input type="radio" name="reset-method" checked={method === v} onChange={() => setMethod(v)} className="mt-0.5" />
              <span>
                <span className="block font-medium text-fg">{label}</span>
                <span className="block text-muted">{help}</span>
              </span>
            </label>
          ))}
        </div>
      )}
    </Dialog>
  );
}

export function SecurityTab({ identity }: { identity: IdentityDetail }) {
  const { can } = useSession();
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const base = [...orgKey, "identity", identity.id];
  const [confirm, setConfirm] = useState<null | "mfa" | "unlock" | "all-sessions">(null);
  const [resetting, setResetting] = useState(false);

  const creds = useQuery({
    queryKey: [...base, "credentials"],
    queryFn: () => api<Credentials>(`/identities/${identity.id}/credentials`),
  });
  const sessions = useQuery({
    queryKey: [...base, "sessions"],
    queryFn: () => api<SignInSession[]>(`/identities/${identity.id}/sessions`),
    enabled: can("sessions.read"),
  });
  const devices = useQuery({
    queryKey: [...base, "devices"],
    queryFn: () => api<Device[]>(`/identities/${identity.id}/devices`),
    enabled: can("sessions.read"),
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: base });
  const action = useMutation({
    mutationFn: (kind: "mfa" | "unlock" | "all-sessions") =>
      kind === "mfa"
        ? api<{ removed: number }>(`/identities/${identity.id}/reset-mfa`, { method: "POST" })
        : kind === "unlock"
          ? api(`/identities/${identity.id}/unlock`, { method: "POST" })
          : api(`/identities/${identity.id}/sessions/revoke-all`, { method: "POST" }),
    onSuccess: (_res, kind) => {
      refresh();
      setConfirm(null);
      toast(
        "success",
        kind === "mfa"
          ? "MFA reset. They will set it up again at their next sign-in."
          : kind === "unlock"
            ? "Lockout cleared. They can sign in again."
            : "All sessions ended. They must sign in again everywhere.",
      );
    },
  });
  const endSession = useMutation({
    mutationFn: (sid: string) => api(`/identities/${identity.id}/sessions/${sid}`, { method: "DELETE" }),
    onSuccess: () => {
      refresh();
      toast("success", "Session ended.");
    },
    onError: (e) => toast("error", errorMessage(e)),
  });
  const revokeDevice = useMutation({
    mutationFn: (did: string) => api(`/identities/${identity.id}/devices/${did}`, { method: "DELETE" }),
    onSuccess: () => {
      refresh();
      toast("success", "Device removed. It is no longer trusted.");
    },
    onError: (e) => toast("error", errorMessage(e)),
  });

  const deactivated = identity.status === "deactivated";
  const canReset = can("credentials.reset") && !deactivated;
  const methods = (creds.data?.methods ?? identity.mfa_methods).filter((m) => m !== "password");

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader
          title="Sign-in methods"
          description="How this person proves who they are when they sign in."
          action={
            canReset && (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" onClick={() => setResetting(true)}>
                  <KeyRound className="size-4" /> Reset password
                </Button>
                <Button size="sm" variant="secondary" onClick={() => setConfirm("mfa")} disabled={methods.length === 0}>
                  <ShieldOff className="size-4" /> Reset MFA
                </Button>
                <Button size="sm" variant="secondary" onClick={() => setConfirm("unlock")}>
                  <LockOpen className="size-4" /> Clear lockout
                </Button>
              </div>
            )
          }
        />
        {creds.isPending ? (
          <Skeleton className="h-16" />
        ) : (
          <>
            {creds.isError && (
              <div className="mb-3">
                <Callout tone="warning">{errorMessage(creds.error)} Showing the last known methods.</Callout>
              </div>
            )}
            {identity.status === "locked" && (
              <div className="mb-3">
                <Callout tone="high">
                  This account is locked after repeated failed sign-ins. Clear the lockout once you&apos;ve checked with the person.
                </Callout>
              </div>
            )}
            {methods.length === 0 ? (
              <Callout tone={identity.privileged ? "critical" : "warning"} icon={<ShieldOff className="size-4" />}>
                No multi-factor method is set up.{" "}
                {identity.privileged ? "This person has privileged access, so MFA matters most here." : ""}
              </Callout>
            ) : (
              <ul className="divide-y divide-border rounded-[var(--radius-control)] border border-border">
                {(creds.data?.credentials?.filter((c) => c.type !== "password") ?? methods.map((m) => ({ id: m, type: m, label: null, created_at: null }))).map((c) => (
                  <li key={c.id} className="flex items-center gap-3 px-4 py-3 text-sm">
                    <ShieldCheck className="size-4 text-success" />
                    <span className="flex-1">
                      <span className="font-medium">{mfaLabel(c.type)}</span>
                      {c.label && <span className="text-muted"> · {c.label}</span>}
                    </span>
                    {c.created_at && <span className="text-xs text-subtle">Added {formatDateTime(c.created_at)}</span>}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </Card>

      {can("sessions.read") && (
        <Card padded={false}>
          <div className="p-5 pb-0">
            <CardHeader
              title="Active sessions"
              description="Places where this person is signed in right now."
              action={
                can("sessions.revoke") &&
                (sessions.data?.length ?? 0) > 0 && (
                  <Button size="sm" variant="secondary" onClick={() => setConfirm("all-sessions")}>
                    <LogOut className="size-4" /> End all sessions
                  </Button>
                )
              }
            />
          </div>
          {sessions.isPending ? (
            <div className="p-4">
              <Skeleton className="h-12" />
            </div>
          ) : sessions.isError ? (
            <div className="p-4">
              <Callout tone="warning">{errorMessage(sessions.error)}</Callout>
            </div>
          ) : sessions.data.length === 0 ? (
            <EmptyState icon={<Monitor className="size-5" />} title="Not signed in anywhere" />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Applications</Th>
                  <Th>IP address</Th>
                  <Th>Started</Th>
                  <Th>Last active</Th>
                  <Th>
                    <span className="sr-only">Actions</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {sessions.data.map((s) => (
                  <tr key={s.id}>
                    <Td className="text-sm">{s.applications.length ? s.applications.join(", ") : "Sign-in portal"}</Td>
                    <Td className="font-mono text-xs">{s.ip_address ?? "—"}</Td>
                    <Td className="text-sm text-muted">{formatDateTime(s.started_at)}</Td>
                    <Td className="text-sm text-muted">{timeAgo(s.last_access_at)}</Td>
                    <Td className="text-right">
                      {can("sessions.revoke") && (
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={endSession.isPending && endSession.variables === s.id}
                          onClick={() => endSession.mutate(s.id)}
                        >
                          <LogOut className="size-4" /> End session
                        </Button>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>
      )}

      {can("sessions.read") && (
        <Card padded={false}>
          <div className="p-5 pb-0">
            <CardHeader title="Trusted devices" description="Phones and computers registered to this person." />
          </div>
          {devices.isPending ? (
            <div className="p-4">
              <Skeleton className="h-12" />
            </div>
          ) : devices.isError ? (
            <div className="p-4">
              <Callout tone="warning">{errorMessage(devices.error)}</Callout>
            </div>
          ) : devices.data.length === 0 ? (
            <EmptyState icon={<Smartphone className="size-5" />} title="No registered devices" />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Device</Th>
                  <Th>Status</Th>
                  <Th>Registered</Th>
                  <Th>Last seen</Th>
                  <Th>
                    <span className="sr-only">Actions</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {devices.data.map((d) => (
                  <tr key={d.id}>
                    <Td>
                      <p className="font-medium">{d.name}</p>
                      {d.platform && <p className="text-xs text-subtle">{d.platform}</p>}
                    </Td>
                    <Td>
                      <Badge tone={d.status === "revoked" ? "neutral" : d.status === "active" ? "success" : "info"}>
                        {d.status === "revoked" ? "Removed" : d.status.charAt(0).toUpperCase() + d.status.slice(1)}
                      </Badge>
                    </Td>
                    <Td className="text-sm text-muted">{formatDateTime(d.registered_at)}</Td>
                    <Td className="text-sm text-muted">{timeAgo(d.last_seen_at)}</Td>
                    <Td className="text-right">
                      {can("sessions.revoke") && d.status !== "revoked" && (
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={revokeDevice.isPending && revokeDevice.variables === d.id}
                          onClick={() => revokeDevice.mutate(d.id)}
                        >
                          Remove
                        </Button>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>
      )}

      {confirm && (
        <ConfirmDialog
          title={
            confirm === "mfa"
              ? "Reset multi-factor authentication?"
              : confirm === "unlock"
                ? "Clear the lockout?"
                : "End all sessions?"
          }
          description={
            confirm === "mfa"
              ? "Their authenticator apps, security keys and passkeys are removed. They will set up MFA again at their next sign-in. Only do this after confirming who they are, for example by phone or in person."
              : confirm === "unlock"
                ? "They can try to sign in again straight away."
                : "They are signed out of every application and must sign in again."
          }
          confirmLabel={confirm === "mfa" ? "Reset MFA" : confirm === "unlock" ? "Clear lockout" : "End all sessions"}
          loading={action.isPending}
          error={action.error}
          onConfirm={() => action.mutate(confirm)}
          onClose={() => {
            action.reset();
            setConfirm(null);
          }}
        />
      )}
      {resetting && <ResetPasswordDialog identity={identity} onClose={() => setResetting(false)} />}
    </div>
  );
}
