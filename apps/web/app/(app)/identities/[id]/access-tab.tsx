"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plus, ShieldAlert, Trash2, TriangleAlert } from "lucide-react";
import { useMemo, useState } from "react";
import { Dialog } from "@/components/dialog";
import { PrivilegedBadge, useAccessRoles } from "@/components/identity-ui";
import { useToast } from "@/components/providers";
import { useOrgKey, useSession } from "@/components/session";
import {
  Badge,
  Button,
  Callout,
  Card,
  CardHeader,
  EmptyState,
  Field,
  Input,
  Select,
  Skeleton,
  Table,
  Td,
  Textarea,
  Th,
} from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { formatDate, timeAgo } from "@/lib/format";
import type { Tone } from "@/lib/labels";
import type { IdentityDetail } from "@/lib/types";

type HeldRole = {
  role_id: string;
  key: string;
  name: string;
  privileged: boolean;
  via: string;
  label: string;
  ref: string | null;
  expires_at: string | null;
};
type GrantSource = {
  type: "role" | "entitlement";
  role_id?: string;
  role?: string;
  via: string;
  label: string;
  ref: string | null;
  expires_at: string | null;
};
type Grant = {
  grant_id: string;
  application_id: string;
  application: string;
  protocol: string;
  entitlement_id: string;
  entitlement: string;
  entitlement_key: string;
  privileged: boolean;
  sources: GrantSource[];
  provisioning_state: string;
  granted_at: string;
  expires_at: string | null;
  last_used_at: string | null;
};
type AccessOut = {
  roles: HeldRole[];
  grants: Grant[];
  exceptions: { id: string; entitlement_id: string; source: string; expires_at: string | null }[];
};
type SodWarning = { rule_id: string; rule: string; enforcement: string };
type AppSummary = { id: string; name: string; protocol: string };
type AppDetail = AppSummary & {
  entitlements: { id: string; key: string; name: string; description: string | null; privileged: boolean }[];
};

const PROVISIONING: Record<string, { label: string; tone: Tone; help: string }> = {
  pending: { label: "Being set up", tone: "info", help: "The change is queued for the application." },
  provisioned: { label: "Active in app", tone: "success", help: "The application confirmed the access." },
  failed: { label: "Retrying", tone: "warning", help: "The application didn't respond; the system retries." },
  not_required: { label: "Sign-in access", tone: "neutral", help: "Given at sign-in; nothing to set up in the app." },
  removed: { label: "Removed", tone: "neutral", help: "" },
  awaiting_confirmation: { label: "Waiting for owner", tone: "warning", help: "The application owner must make the change by hand and confirm it." },
};

const VIA_TONE: Record<string, Tone> = {
  direct: "primary",
  request: "info",
  privileged: "high",
  mover_hold: "warning",
  group: "neutral",
  rule: "neutral",
};

/** End of the chosen day, local time, as an ISO timestamp. */
const endOfDay = (d: string) => (d ? new Date(`${d}T23:59:59`).toISOString() : null);

function sourceText(s: GrantSource) {
  if (s.type === "role") return `${s.role} · ${s.label}`;
  return s.via === "direct" ? "Exception granted directly" : s.label;
}

// --- Dialogs -----------------------------------------------------------------------------

function AssignRoleDialog({
  identity,
  held,
  onClose,
  onDone,
}: {
  identity: IdentityDetail;
  held: HeldRole[];
  onClose: () => void;
  onDone: (warnings: SodWarning[]) => void;
}) {
  const roles = useAccessRoles();
  const [roleId, setRoleId] = useState("");
  const [expires, setExpires] = useState("");
  const direct = new Set(held.filter((h) => h.via === "direct").map((h) => h.role_id));
  const options = (roles.data ?? []).filter((r) => !r.privileged && !direct.has(r.id));
  const chosen = options.find((r) => r.id === roleId);

  const assign = useMutation({
    mutationFn: () =>
      api<{ added: number; sod_warnings: SodWarning[] }>(`/identities/${identity.id}/roles`, {
        method: "POST",
        body: { role_id: roleId, expires_at: endOfDay(expires) },
      }),
    onSuccess: (res) => onDone(res.sod_warnings ?? []),
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Assign a role to ${identity.display_name}`}
      description="A role bundles the access someone needs for a job. Privileged roles aren't listed: they are granted through time-limited elevation or an approved request."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={assign.isPending} disabled={!roleId} onClick={() => assign.mutate()}>
            Assign role
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {assign.isError && <Callout tone="critical">{errorMessage(assign.error)}</Callout>}
        <Field label="Role" htmlFor="ar-role" hint={chosen?.description ?? undefined}>
          <Select id="ar-role" value={roleId} onChange={(e) => setRoleId(e.target.value)} disabled={roles.isPending}>
            <option value="">{roles.isPending ? "Loading roles…" : "Choose a role"}</option>
            {options.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Access ends on" htmlFor="ar-exp" optional hint="Leave empty to keep the role until someone removes it.">
          <Input id="ar-exp" type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
        </Field>
      </div>
    </Dialog>
  );
}

function ExceptionDialog({ identity, onClose }: { identity: IdentityDetail; onClose: () => void }) {
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const toast = useToast();
  const [appId, setAppId] = useState("");
  const [entId, setEntId] = useState("");
  const [reason, setReason] = useState("");
  const [expires, setExpires] = useState("");

  const apps = useQuery({
    queryKey: [...orgKey, "applications"],
    queryFn: () => api<AppSummary[]>("/applications"),
  });
  const app = useQuery({
    queryKey: [...orgKey, "application", appId],
    queryFn: () => api<AppDetail>(`/applications/${appId}`),
    enabled: !!appId,
  });
  const ents = (app.data?.entitlements ?? []).filter((e) => !e.privileged);

  const grant = useMutation({
    mutationFn: () =>
      api(`/identities/${identity.id}/entitlements`, {
        method: "POST",
        body: { entitlement_id: entId, reason: reason.trim(), expires_at: endOfDay(expires) },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "identity", identity.id] });
      toast("success", "Exception granted.");
      onClose();
    },
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title="Grant an access exception"
      description="Use this for one-off access that no role covers. Exceptions are flagged in access reviews, so give a clear reason."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={grant.isPending} disabled={!entId || reason.trim().length < 3} onClick={() => grant.mutate()}>
            Grant access
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {grant.isError && <Callout tone="critical">{errorMessage(grant.error)}</Callout>}
        <Field label="Application" htmlFor="ex-app">
          <Select
            id="ex-app"
            value={appId}
            onChange={(e) => {
              setAppId(e.target.value);
              setEntId("");
            }}
          >
            <option value="">{apps.isPending ? "Loading…" : "Choose an application"}</option>
            {(apps.data ?? [])
              .filter((a) => a.protocol !== "system")
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
          </Select>
        </Field>
        <Field
          label="Access"
          htmlFor="ex-ent"
          hint={
            appId && !app.isPending && ents.length === 0
              ? "This application has no non-privileged access levels to grant."
              : ents.find((e) => e.id === entId)?.description ?? "Privileged access needs an approved request instead."
          }
        >
          <Select id="ex-ent" value={entId} onChange={(e) => setEntId(e.target.value)} disabled={!appId || app.isPending}>
            <option value="">{appId && app.isPending ? "Loading…" : "Choose access"}</option>
            {ents.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Reason" htmlFor="ex-reason" hint="For example: covering for a colleague on leave until 30 June.">
          <Textarea id="ex-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} />
        </Field>
        <Field label="Access ends on" htmlFor="ex-exp" optional hint="Strongly recommended for exceptions.">
          <Input id="ex-exp" type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
        </Field>
      </div>
    </Dialog>
  );
}

// --- Tab ---------------------------------------------------------------------------------

export function AccessTab({ identity }: { identity: IdentityDetail }) {
  const { can, me } = useSession();
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const key = [...orgKey, "identity", identity.id, "access"];
  const [assigning, setAssigning] = useState(false);
  const [granting, setGranting] = useState(false);
  const [warnings, setWarnings] = useState<SodWarning[]>([]);

  const access = useQuery({ queryKey: key, queryFn: () => api<AccessOut>(`/identities/${identity.id}/access`) });

  const removeRole = useMutation({
    mutationFn: (roleId: string) => api(`/identities/${identity.id}/roles/${roleId}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "identity", identity.id] });
      toast("success", "Role removed. Access it gave is being removed from the applications.");
    },
    onError: (e) => toast("error", errorMessage(e)),
  });
  const removeException = useMutation({
    mutationFn: (entId: string) => api(`/identities/${identity.id}/entitlements/${entId}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "identity", identity.id] });
      toast("success", "Exception removed.");
    },
    onError: (e) => toast("error", errorMessage(e)),
  });

  const byApp = useMemo(() => {
    const map = new Map<string, Grant[]>();
    for (const g of access.data?.grants ?? []) {
      const list = map.get(g.application) ?? [];
      list.push(g);
      map.set(g.application, list);
    }
    return [...map.entries()];
  }, [access.data]);

  const deactivated = identity.status === "deactivated";
  const isSelf = identity.linked_user?.id === me.user.id;
  const canAssign = can("roles.assign") && !deactivated && !isSelf;

  if (access.isPending) return <Skeleton className="h-64" />;
  if (access.isError) return <Callout tone="critical">{errorMessage(access.error)}</Callout>;
  const { roles } = access.data;

  return (
    <div className="space-y-6">
      {isSelf && can("roles.assign") && (
        <Callout tone="info">This is your own identity. Ask another administrator to change your access.</Callout>
      )}
      {warnings.length > 0 && (
        <Callout
          tone="warning"
          icon={<TriangleAlert className="size-4" />}
          title="Separation-of-duties warning"
          action={
            <Button variant="ghost" size="sm" onClick={() => setWarnings([])}>
              Dismiss
            </Button>
          }
        >
          The role was assigned, but it conflicts with these rules: {warnings.map((w) => w.rule).join(", ")}. The
          conflict is recorded and will be flagged in the next access review.
        </Callout>
      )}

      <Card padded={false}>
        <div className="p-5 pb-0">
          <CardHeader
            title="Roles"
            description="Roles come from groups, department or job rules, or are assigned directly."
            action={
              canAssign && (
                <Button size="sm" onClick={() => setAssigning(true)}>
                  <Plus className="size-4" /> Assign role
                </Button>
              )
            }
          />
        </div>
        {roles.length === 0 ? (
          <EmptyState title="No roles" description="This person doesn't hold any roles yet." />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Role</Th>
                <Th>How it&apos;s held</Th>
                <Th>Ends</Th>
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {roles.map((r) => (
                <tr key={`${r.role_id}-${r.via}-${r.ref}`}>
                  <Td>
                    <span className="flex flex-wrap items-center gap-2 font-medium">
                      {r.name} {r.privileged && <PrivilegedBadge />}
                    </span>
                  </Td>
                  <Td>
                    <Badge tone={VIA_TONE[r.via] ?? "neutral"}>{r.label}</Badge>
                  </Td>
                  <Td className="text-sm text-muted">{r.expires_at ? formatDate(r.expires_at) : "No end date"}</Td>
                  <Td className="text-right">
                    {canAssign && r.via === "direct" && (
                      <Button
                        variant="ghost"
                        size="sm"
                        loading={removeRole.isPending && removeRole.variables === r.role_id}
                        onClick={() => removeRole.mutate(r.role_id)}
                      >
                        <Trash2 className="size-4" /> Remove
                      </Button>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        {roles.some((r) => r.via === "mover_hold") && (
          <div className="border-t border-border p-4">
            <Callout tone="warning">
              Roles marked “Kept pending mover review” are from this person&apos;s previous job. Their manager is asked
              to confirm whether they still need them; otherwise they end automatically on the date shown.
            </Callout>
          </div>
        )}
      </Card>

      <Card padded={false}>
        <div className="p-5 pb-0">
          <CardHeader
            title="Access in applications"
            description="What this person can do in each application, and why."
            action={
              canAssign &&
              can("applications.read") && (
                <Button size="sm" variant="secondary" onClick={() => setGranting(true)}>
                  <KeyRound className="size-4" /> Grant exception
                </Button>
              )
            }
          />
        </div>
        {byApp.length === 0 ? (
          <EmptyState title="No application access" description="Access appears here once a role or exception grants it." />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Access</Th>
                <Th>Granted by</Th>
                <Th>In the application</Th>
                <Th>Last used</Th>
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </tr>
            </thead>
            {byApp.map(([appName, grants]) => (
              <tbody key={appName}>
                <tr>
                  <td colSpan={5} className="border-b border-border bg-surface-2/40 px-4 py-2 text-sm font-semibold text-fg">
                    {appName}
                  </td>
                </tr>
                {grants.map((g) => {
                  const p = PROVISIONING[g.provisioning_state] ?? { label: g.provisioning_state, tone: "neutral" as Tone, help: "" };
                  const isException = g.sources.some((s) => s.type === "entitlement" && s.via === "direct");
                  return (
                    <tr key={g.grant_id}>
                      <Td>
                        <span className="flex flex-wrap items-center gap-2 font-medium">
                          {g.entitlement}
                          {g.privileged && <ShieldAlert className="size-4 text-high-text" aria-label="Privileged" />}
                        </span>
                        {g.expires_at && <span className="text-xs text-subtle">Ends {formatDate(g.expires_at)}</span>}
                      </Td>
                      <Td>
                        <ul className="space-y-0.5 text-sm text-muted">
                          {g.sources.map((s, n) => (
                            <li key={n}>{sourceText(s)}</li>
                          ))}
                        </ul>
                      </Td>
                      <Td>
                        <span title={p.help}>
                          <Badge tone={p.tone}>{p.label}</Badge>
                        </span>
                      </Td>
                      <Td className="text-sm whitespace-nowrap text-muted">
                        {g.last_used_at ? timeAgo(g.last_used_at) : "Not recorded"}
                      </Td>
                      <Td className="text-right">
                        {canAssign && isException && (
                          <Button
                            variant="ghost"
                            size="sm"
                            loading={removeException.isPending && removeException.variables === g.entitlement_id}
                            onClick={() => removeException.mutate(g.entitlement_id)}
                          >
                            <Trash2 className="size-4" /> Remove exception
                          </Button>
                        )}
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            ))}
          </Table>
        )}
      </Card>

      {assigning && (
        <AssignRoleDialog
          identity={identity}
          held={roles}
          onClose={() => setAssigning(false)}
          onDone={(w) => {
            setAssigning(false);
            setWarnings(w);
            queryClient.invalidateQueries({ queryKey: [...orgKey, "identity", identity.id] });
            toast("success", "Role assigned. Access is being granted in the applications.");
          }}
        />
      )}
      {granting && <ExceptionDialog identity={identity} onClose={() => setGranting(false)} />}
    </div>
  );
}
