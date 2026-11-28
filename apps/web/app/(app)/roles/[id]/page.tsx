"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, Pencil, Trash2 } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import {
  AccessRoleDialog,
  ASSIGNMENT_SOURCES,
  describeCondition,
  IdentityLink,
  type AccessRoleDetail,
} from "@/components/apps-ui";
import { Dialog } from "@/components/dialog";
import { useToast } from "@/components/providers";
import { useOrgKey, useSession } from "@/components/session";
import {
  Badge,
  Button,
  Callout,
  Card,
  CardHeader,
  EmptyState,
  PageHeader,
  Skeleton,
  StatCard,
  Table,
  Td,
  Th,
} from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { formatDate } from "@/lib/format";
import { IDENTITY_STATUS } from "@/lib/labels";

export default function AccessRolePage() {
  const { id } = useParams<{ id: string }>();
  const { can } = useSession();
  const toast = useToast();
  const router = useRouter();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const role = useQuery({
    queryKey: [...orgKey, "access-role", id],
    queryFn: () => api<AccessRoleDetail>(`/access-roles/${id}`),
  });
  const remove = useMutation({
    mutationFn: () => api(`/access-roles/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "access-roles"] });
      toast("success", "Role deleted.");
      router.push("/roles");
    },
    onError: (err) => toast("error", errorMessage(err)),
  });

  const back = (
    <Link href="/roles" className="mb-3 inline-flex items-center gap-1 text-sm text-muted hover:text-fg">
      <ChevronLeft className="size-4" /> Roles & permissions
    </Link>
  );
  if (role.isPending) {
    return (
      <>
        {back}
        <Skeleton className="mb-6 h-10 w-64" />
        <Skeleton className="h-64" />
      </>
    );
  }
  if (role.isError) {
    return (
      <>
        {back}
        <Callout tone="critical">{errorMessage(role.error)}</Callout>
      </>
    );
  }
  const r = role.data;
  const manage = can("roles.manage");
  const byApp = new Map<string, { id: string; name: string; ents: AccessRoleDetail["entitlements"] }>();
  for (const e of r.entitlements) {
    const g = byApp.get(e.application.id) ?? { id: e.application.id, name: e.application.name, ents: [] };
    g.ents.push(e);
    byApp.set(e.application.id, g);
  }

  return (
    <>
      <PageHeader
        back={back}
        title={r.name}
        description={r.description ?? undefined}
        actions={
          manage && (
            <>
              <Button variant="secondary" onClick={() => setEditing(true)}>
                <Pencil className="size-4" /> Edit role
              </Button>
              <Button variant="danger" onClick={() => setDeleting(true)}>
                <Trash2 className="size-4" /> Delete
              </Button>
            </>
          )
        }
      />

      <div className="mb-6 flex flex-wrap gap-2">
        {r.privileged && <Badge tone="high">Privileged</Badge>}
        {r.requires_approval ? <Badge tone="info">Needs approval</Badge> : <Badge>No approval needed</Badge>}
        {r.requestable ? <Badge>Requestable from the portal</Badge> : <Badge>Not in the portal</Badge>}
        {r.max_duration_days && <Badge tone="warning">Held for at most {r.max_duration_days} days</Badge>}
        <code className="self-center text-xs text-subtle">{r.key}</code>
      </div>

      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <StatCard label="People holding it" value={r.holders} />
        <StatCard label="Applications" value={byApp.size} hint={`${r.entitlements.length} entitlements`} />
        <StatCard label="Owner" value={<span className="text-lg">{r.owner?.name ?? "Not set"}</span>} hint={r.owner?.email ?? undefined} />
      </div>

      {r.privileged && (
        <div className="mb-6">
          <Callout tone="warning">
            Privileged roles always need approval and can&apos;t be handed out by assignment rules. They are the only way to
            include privileged entitlements.
          </Callout>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader title="Access included" />
          {byApp.size === 0 ? (
            <p className="text-sm text-muted">No access yet. Edit the role to add entitlements.</p>
          ) : (
            <div className="space-y-4">
              {[...byApp.values()].map((g) => (
                <div key={g.id}>
                  <Link href={`/applications/${g.id}?tab=entitlements`} className="text-sm font-medium hover:text-primary hover:underline">
                    {g.name}
                  </Link>
                  <ul className="mt-1 space-y-1">
                    {g.ents.map((e) => (
                      <li key={e.id} className="flex items-center gap-2 text-sm">
                        <span>{e.name}</span>
                        <code className="text-xs text-subtle">{e.key}</code>
                        {e.privileged && <Badge tone="high">Privileged</Badge>}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card>
          <CardHeader title="How people get it automatically" />
          <div className="space-y-4">
            <div>
              <p className="mb-1 text-xs font-semibold tracking-wide text-muted uppercase">Assignment rules</p>
              {r.rules.length === 0 ? (
                <p className="text-sm text-muted">None.</p>
              ) : (
                <ul className="space-y-2">
                  {r.rules.map((rule) => (
                    <li key={rule.id} className="text-sm">
                      <span className="font-medium">{rule.name}</span> {!rule.enabled && <Badge>Off</Badge>}
                      <span className="block text-[13px] text-muted">{rule.conditions.map(describeCondition).join(" and ")}</span>
                    </li>
                  ))}
                </ul>
              )}
              <Link href="/roles?tab=rules" className="mt-1 inline-block text-[13px] text-primary hover:underline">
                Manage assignment rules
              </Link>
            </div>
            <div>
              <p className="mb-1 text-xs font-semibold tracking-wide text-muted uppercase">Groups that grant it</p>
              {r.groups.length === 0 ? (
                <p className="text-sm text-muted">None.</p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {r.groups.map((g) => (
                    <Link key={g.id} href={`/groups/${g.id}`}>
                      <Badge tone="primary">{g.name}</Badge>
                    </Link>
                  ))}
                </div>
              )}
            </div>
          </div>
        </Card>
      </div>

      <Card padded={false} className="mt-6">
        <div className="border-b border-border px-5 py-4">
          <h2 className="text-[15px] font-semibold">Direct assignments</h2>
          <p className="mt-0.5 text-[13px] text-muted">People given this role directly, by a request or by elevation.</p>
        </div>
        {r.direct_assignments.length === 0 ? (
          <EmptyState title="No direct assignments" />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Person</Th>
                <Th>Status</Th>
                <Th>How</Th>
                <Th>Ends</Th>
              </tr>
            </thead>
            <tbody>
              {r.direct_assignments.map((a, i) => {
                const st = a.identity?.status ? IDENTITY_STATUS[a.identity.status] : null;
                return (
                  <tr key={a.identity?.id ?? i}>
                    <Td>
                      <IdentityLink identity={a.identity} />
                      {a.identity?.email && <p className="text-xs text-subtle">{a.identity.email}</p>}
                    </Td>
                    <Td>{st ? <Badge tone={st.tone}>{st.label}</Badge> : "—"}</Td>
                    <Td className="text-sm">{ASSIGNMENT_SOURCES[a.source] ?? a.source}</Td>
                    <Td className="text-sm text-muted">{a.expires_at ? formatDate(a.expires_at) : "No end date"}</Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>

      {editing && <AccessRoleDialog open role={r} onClose={() => setEditing(false)} />}
      <Dialog
        open={deleting}
        onClose={() => setDeleting(false)}
        title={`Delete ${r.name}?`}
        description={`${r.holders} ${r.holders === 1 ? "person holds" : "people hold"} this role. Access they only had through it is removed, along with its ${r.rules.length} rule${r.rules.length === 1 ? "" : "s"}.`}
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleting(false)}>
              Cancel
            </Button>
            <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate()}>
              Delete role
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted">This can&apos;t be undone.</p>
      </Dialog>
    </>
  );
}
