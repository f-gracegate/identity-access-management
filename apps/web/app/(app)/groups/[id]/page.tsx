"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Pencil, Plus, Trash2, UserMinus, UserPlus, Zap } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { Dialog } from "@/components/dialog";
import {
  ConditionsEditor,
  ConditionsSummary,
  IdentityPicker,
  IdentityStatusBadge,
  PersonCell,
  fromDrafts,
  identityTypeLabel,
  toDrafts,
  useAccessRoles,
  useDepartments,
  type GroupDetail,
  type PickedIdentity,
} from "@/components/identity-ui";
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
  PageHeader,
  Select,
  Skeleton,
  Table,
  Td,
  Textarea,
  Th,
} from "@/components/ui";
import { api, errorMessage } from "@/lib/api";

function EditGroupDialog({ group, onClose }: { group: GroupDetail; onClose: () => void }) {
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const toast = useToast();
  const departments = useDepartments();
  const [name, setName] = useState(group.name);
  const [description, setDescription] = useState(group.description ?? "");
  const [conditions, setConditions] = useState(toDrafts(group.conditions));

  const save = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = { name: name.trim(), description: description.trim() || null };
      if (group.kind === "dynamic") body.conditions = fromDrafts(conditions);
      return api(`/groups/${group.id}`, { method: "PATCH", body });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "groups"] });
      queryClient.invalidateQueries({ queryKey: [...orgKey, "group", group.id] });
      toast("success", group.kind === "dynamic" ? "Saved. Membership and access are being updated." : "Group saved.");
      onClose();
    },
  });

  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={`Edit ${group.name}`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={save.isPending}
            disabled={name.trim().length < 2 || (group.kind === "dynamic" && fromDrafts(conditions).length === 0)}
            onClick={() => save.mutate()}
          >
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {save.isError && <Callout tone="critical">{errorMessage(save.error)}</Callout>}
        <Field label="Name" htmlFor="eg-name">
          <Input id="eg-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
        </Field>
        <Field label="Description" htmlFor="eg-desc" optional>
          <Textarea id="eg-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300} />
        </Field>
        {group.kind === "dynamic" && (
          <div>
            <p className="mb-2 text-sm font-medium text-fg">Conditions</p>
            <ConditionsEditor value={conditions} onChange={setConditions} departments={departments.data} />
            <p className="mt-2 text-[13px] text-warning-text">
              Changing conditions adds and removes members straight away, and their access changes with them.
            </p>
          </div>
        )}
      </div>
    </Dialog>
  );
}

function AddMembersDialog({ group, onClose }: { group: GroupDetail; onClose: () => void }) {
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const toast = useToast();
  const [picked, setPicked] = useState<PickedIdentity[]>([]);
  const existing = group.members.map((m) => m.id);

  const add = useMutation({
    mutationFn: () =>
      api<{ added: number }>(`/groups/${group.id}/members`, {
        method: "POST",
        body: { identity_ids: picked.map((p) => p.id) },
      }),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "group", group.id] });
      queryClient.invalidateQueries({ queryKey: [...orgKey, "groups"] });
      toast("success", `${res.added} ${res.added === 1 ? "person" : "people"} added.`);
      onClose();
    },
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Add people to ${group.name}`}
      description={
        group.roles.length
          ? `They will get: ${group.roles.map((r) => r.name).join(", ")}.`
          : "This group doesn't grant any roles yet."
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={add.isPending} disabled={picked.length === 0} onClick={() => add.mutate()}>
            Add {picked.length || ""} {picked.length === 1 ? "person" : "people"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {add.isError && <Callout tone="critical">{errorMessage(add.error)}</Callout>}
        <Field label="Find a person" htmlFor="am-pick" hint="Pick as many people as you like. Offboarded people can't be added.">
          <IdentityPicker
            id="am-pick"
            value={null}
            excludeIds={[...existing, ...picked.map((p) => p.id)]}
            onChange={(p) => p && setPicked((all) => [...all, p])}
          />
        </Field>
        {picked.length > 0 && (
          <ul className="divide-y divide-border rounded-[var(--radius-control)] border border-border">
            {picked.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                <span className="min-w-0 truncate">
                  <span className="font-medium">{p.name}</span>
                  <span className="text-subtle"> · {p.email}</span>
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Remove ${p.name}`}
                  onClick={() => setPicked((all) => all.filter((x) => x.id !== p.id))}
                >
                  <Trash2 className="size-4" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Dialog>
  );
}

function AddRoleDialog({ group, onClose }: { group: GroupDetail; onClose: () => void }) {
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const toast = useToast();
  const roles = useAccessRoles();
  const [roleId, setRoleId] = useState("");
  const have = new Set(group.roles.map((r) => r.id));
  const options = (roles.data ?? []).filter((r) => !r.privileged && !have.has(r.id));
  const chosen = options.find((r) => r.id === roleId);

  const add = useMutation({
    mutationFn: () => api(`/groups/${group.id}/roles`, { method: "POST", body: { role_id: roleId } }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "group", group.id] });
      queryClient.invalidateQueries({ queryKey: [...orgKey, "groups"] });
      toast("success", "Role added. Members are getting the access now.");
      onClose();
    },
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Give ${group.name} a role`}
      description={`All ${group.member_count} current and future members get this role. Privileged roles can't be given to a whole group.`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={add.isPending} disabled={!roleId} onClick={() => add.mutate()}>
            Add role
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {add.isError && <Callout tone="critical">{errorMessage(add.error)}</Callout>}
        <Field label="Role" htmlFor="gr-role" hint={chosen?.description ?? undefined}>
          <Select id="gr-role" value={roleId} onChange={(e) => setRoleId(e.target.value)}>
            <option value="">{roles.isPending ? "Loading roles…" : "Choose a role"}</option>
            {options.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </Select>
        </Field>
      </div>
    </Dialog>
  );
}

export default function GroupPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { can } = useSession();
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const key = [...orgKey, "group", id];
  const [dialog, setDialog] = useState<null | "edit" | "members" | "role" | "delete">(null);

  const q = useQuery({ queryKey: key, queryFn: () => api<GroupDetail>(`/groups/${id}`) });

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: key });
    queryClient.invalidateQueries({ queryKey: [...orgKey, "groups"] });
  };
  const removeMember = useMutation({
    mutationFn: (identityId: string) => api(`/groups/${id}/members/${identityId}`, { method: "DELETE" }),
    onSuccess: () => {
      refresh();
      toast("success", "Removed from the group. Access it gave is being removed.");
    },
    onError: (e) => toast("error", errorMessage(e)),
  });
  const removeRole = useMutation({
    mutationFn: (roleId: string) => api(`/groups/${id}/roles/${roleId}`, { method: "DELETE" }),
    onSuccess: () => {
      refresh();
      toast("success", "Role removed from the group.");
    },
    onError: (e) => toast("error", errorMessage(e)),
  });
  const del = useMutation({
    mutationFn: () => api(`/groups/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "groups"] });
      toast("success", "Group deleted.");
      router.push("/groups");
    },
  });

  const back = (
    <Link href="/groups" className="mb-3 inline-flex items-center gap-1.5 text-sm text-muted hover:text-fg">
      <ArrowLeft className="size-4" /> Groups & departments
    </Link>
  );
  if (q.isPending)
    return (
      <>
        {back}
        <Skeleton className="mb-6 h-14 w-72" />
        <Skeleton className="h-64" />
      </>
    );
  if (q.isError)
    return (
      <>
        {back}
        <Callout tone="critical">{errorMessage(q.error)}</Callout>
      </>
    );

  const g = q.data;
  const manage = can("groups.manage");
  const assign = can("roles.assign");
  const dynamic = g.kind === "dynamic";

  return (
    <>
      <PageHeader
        back={back}
        title={
          <span className="flex flex-wrap items-center gap-3">
            {g.name}
            {dynamic ? (
              <Badge tone="info">
                <Zap className="size-3" /> Automatic membership
              </Badge>
            ) : (
              <Badge>Chosen members</Badge>
            )}
          </span>
        }
        description={g.description ?? undefined}
        actions={
          manage && (
            <>
              <Button variant="secondary" onClick={() => setDialog("edit")}>
                <Pencil className="size-4" /> Edit
              </Button>
              <Button variant="secondary" onClick={() => setDialog("delete")}>
                <Trash2 className="size-4" /> Delete
              </Button>
            </>
          )
        }
      />

      {dynamic && (
        <div className="mb-5">
          <Callout tone="info" icon={<Zap className="size-4" />} title="Members are added automatically">
            Everyone whose profile matches: <ConditionsSummary conditions={g.conditions} />. When someone&apos;s
            department, job or location changes, they join or leave this group by themselves.
          </Callout>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <Card padded={false} className="lg:col-span-2">
          <div className="p-5 pb-0">
            <CardHeader
              title={`Members (${g.members.length})`}
              action={
                manage &&
                !dynamic && (
                  <Button size="sm" onClick={() => setDialog("members")}>
                    <UserPlus className="size-4" /> Add people
                  </Button>
                )
              }
            />
          </div>
          {g.members.length === 0 ? (
            <EmptyState
              title="No members"
              description={dynamic ? "Nobody matches the conditions yet." : "Add people to give them this group's roles."}
            />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Person</Th>
                  <Th>Type</Th>
                  <Th>Status</Th>
                  <Th>Membership</Th>
                  <Th>
                    <span className="sr-only">Actions</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {g.members.map((m) => (
                  <tr key={m.id}>
                    <Td>
                      <Link href={`/identities/${m.id}`} className="block hover:underline">
                        <PersonCell name={m.display_name} email={m.email} />
                      </Link>
                    </Td>
                    <Td className="text-sm text-muted">{identityTypeLabel(m.identity_type)}</Td>
                    <Td>
                      <IdentityStatusBadge status={m.status} />
                    </Td>
                    <Td className="text-sm text-muted">{m.membership_source === "rule" ? "From conditions" : "Added by hand"}</Td>
                    <Td className="text-right">
                      {manage && m.membership_source !== "rule" && (
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={removeMember.isPending && removeMember.variables === m.id}
                          onClick={() => removeMember.mutate(m.id)}
                        >
                          <UserMinus className="size-4" /> Remove
                        </Button>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>

        <Card>
          <CardHeader
            title="Roles this group grants"
            description="Every member holds these roles."
            action={
              assign && (
                <Button size="sm" variant="secondary" onClick={() => setDialog("role")}>
                  <Plus className="size-4" /> Add role
                </Button>
              )
            }
          />
          {g.roles.length === 0 ? (
            <p className="text-sm text-muted">No roles yet. Members get no extra access from this group.</p>
          ) : (
            <ul className="divide-y divide-border rounded-[var(--radius-control)] border border-border">
              {g.roles.map((r) => (
                <li key={r.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                  <span className="flex items-center gap-2 font-medium">
                    {r.name}
                    {r.privileged && <Badge tone="high">Privileged</Badge>}
                  </span>
                  {assign && (
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Remove ${r.name}`}
                      loading={removeRole.isPending && removeRole.variables === r.id}
                      onClick={() => removeRole.mutate(r.id)}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      {dialog === "edit" && <EditGroupDialog group={g} onClose={() => setDialog(null)} />}
      {dialog === "members" && <AddMembersDialog group={g} onClose={() => setDialog(null)} />}
      {dialog === "role" && <AddRoleDialog group={g} onClose={() => setDialog(null)} />}
      {dialog === "delete" && (
        <Dialog
          open
          onClose={() => {
            del.reset();
            setDialog(null);
          }}
          title={`Delete ${g.name}?`}
          description={`The ${g.members.length} members stay in the directory, but lose the roles this group gives them${
            g.roles.length ? ` (${g.roles.map((r) => r.name).join(", ")})` : ""
          }, unless they hold them another way.`}
          footer={
            <>
              <Button variant="secondary" onClick={() => setDialog(null)}>
                Cancel
              </Button>
              <Button variant="danger" loading={del.isPending} onClick={() => del.mutate()}>
                Delete group
              </Button>
            </>
          }
        >
          {del.isError ? (
            <Callout tone="critical">{errorMessage(del.error)}</Callout>
          ) : (
            <p className="text-sm text-muted">This can&apos;t be undone.</p>
          )}
        </Dialog>
      )}
    </>
  );
}
