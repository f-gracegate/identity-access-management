"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Building2, Plus, Trash2, UsersRound, Zap } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Dialog } from "@/components/dialog";
import {
  ConditionsEditor,
  ConditionsSummary,
  emptyCondition,
  fromDrafts,
  useDepartments,
  type ConditionDraft,
  type Group,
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
  Skeleton,
  Table,
  Td,
  Textarea,
  Th,
} from "@/components/ui";
import { api, ApiError, errorMessage } from "@/lib/api";
import type { Department } from "@/lib/types";

// --- Departments -------------------------------------------------------------------------

function DepartmentsCard() {
  const { orgId, can } = useSession();
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const departments = useDepartments();
  const [name, setName] = useState("");
  const [deleting, setDeleting] = useState<Department | null>(null);
  const canManage = can("departments.manage");

  const create = useMutation({
    mutationFn: () => api<Department>(`/organisations/${orgId}/departments`, { method: "POST", body: { name: name.trim() } }),
    onSuccess: (d) => {
      setName("");
      queryClient.invalidateQueries({ queryKey: [...orgKey, "departments"] });
      toast("success", `${d.name} added.`);
    },
  });
  const remove = useMutation({
    mutationFn: (d: Department) => api(`/organisations/${orgId}/departments/${d.id}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "departments"] });
      queryClient.invalidateQueries({ queryKey: [...orgKey, "identities"] });
      toast("success", "Department deleted.");
      setDeleting(null);
    },
  });

  return (
    <Card>
      <CardHeader
        title={
          <span className="flex items-center gap-2">
            <Building2 className="size-4 text-muted" /> Departments
          </span>
        }
        description="Departments organise people and can drive access automatically through rules and dynamic groups."
      />
      {canManage && (
        <form
          className="mb-4 flex gap-2"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (name.trim()) create.mutate();
          }}
        >
          <Input
            aria-label="New department name"
            placeholder="For example Finance or Customer Service"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
          />
          <Button type="submit" loading={create.isPending} disabled={!name.trim()}>
            <Plus className="size-4" /> Add
          </Button>
        </form>
      )}
      {create.isError && (
        <div className="mb-3">
          <Callout tone="critical">{errorMessage(create.error)}</Callout>
        </div>
      )}
      {departments.isPending ? (
        <Skeleton className="h-24" />
      ) : (departments.data ?? []).length === 0 ? (
        <p className="text-sm text-muted">No departments yet.</p>
      ) : (
        <ul className="divide-y divide-border rounded-[var(--radius-control)] border border-border">
          {departments.data!.map((d) => (
            <li key={d.id} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
              <Link href={`/identities?department=${d.id}`} className="font-medium hover:underline">
                {d.name}
              </Link>
              {canManage && (
                <Button variant="ghost" size="sm" onClick={() => setDeleting(d)} aria-label={`Delete ${d.name}`}>
                  <Trash2 className="size-4" />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {deleting && (
        <Dialog
          open
          onClose={() => {
            remove.reset();
            setDeleting(null);
          }}
          title={`Delete ${deleting.name}?`}
          description="People in this department stay in the directory but will have no department. Access given by department rules or dynamic groups is removed from them."
          footer={
            <>
              <Button variant="secondary" onClick={() => setDeleting(null)}>
                Cancel
              </Button>
              <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate(deleting)}>
                Delete department
              </Button>
            </>
          }
        >
          {remove.isError ? (
            <Callout tone="critical">{errorMessage(remove.error)}</Callout>
          ) : (
            <p className="text-sm text-muted">This can&apos;t be undone, but you can create the department again.</p>
          )}
        </Dialog>
      )}
    </Card>
  );
}

// --- Create group ------------------------------------------------------------------------

function CreateGroupDialog({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const departments = useDepartments();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [kind, setKind] = useState<"static" | "dynamic">("static");
  const [conditions, setConditions] = useState<ConditionDraft[]>([emptyCondition()]);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const create = useMutation({
    mutationFn: () =>
      api<Group>("/groups", {
        method: "POST",
        body: {
          name: name.trim(),
          description: description.trim() || null,
          kind,
          conditions: kind === "dynamic" ? fromDrafts(conditions) : [],
        },
      }),
    onSuccess: (g) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "groups"] });
      router.push(`/groups/${g.id}`);
    },
    onError: (err) => {
      if (err instanceof ApiError) setErrors(err.fieldErrors());
    },
  });

  const ready = name.trim().length >= 2 && (kind === "static" || fromDrafts(conditions).length > 0);
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title="Create a group"
      description="Groups collect people so you can give them the same roles in one step."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={create.isPending} disabled={!ready} onClick={() => create.mutate()}>
            Create group
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {create.isError && Object.keys(errors).length === 0 && <Callout tone="critical">{errorMessage(create.error)}</Callout>}
        <Field label="Name" htmlFor="g-name" error={errors.name}>
          <Input id="g-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
        </Field>
        <Field label="Description" htmlFor="g-desc" optional>
          <Textarea id="g-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300} />
        </Field>
        <fieldset className="grid gap-2 sm:grid-cols-2">
          <legend className="mb-1.5 text-sm font-medium text-fg">Who is in the group?</legend>
          {(
            [
              ["static", "People I choose", "You add and remove members by hand."],
              ["dynamic", "People who match conditions", "Membership updates automatically, for example everyone in Finance in Accra."],
            ] as const
          ).map(([v, label, help]) => (
            <label
              key={v}
              className="flex cursor-pointer gap-3 rounded-[var(--radius-control)] border border-border p-3 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary-soft/40"
            >
              <input type="radio" name="g-kind" checked={kind === v} onChange={() => setKind(v)} className="mt-0.5" />
              <span>
                <span className="block font-medium text-fg">{label}</span>
                <span className="block text-muted">{help}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {kind === "dynamic" && (
          <div>
            <p className="mb-2 text-sm font-medium text-fg">Conditions</p>
            <ConditionsEditor value={conditions} onChange={setConditions} departments={departments.data} />
          </div>
        )}
        <p className="text-[13px] text-subtle">The type can&apos;t be changed later. You add roles after creating the group.</p>
      </div>
    </Dialog>
  );
}

// --- Page --------------------------------------------------------------------------------

export default function GroupsPage() {
  const { can } = useSession();
  const orgKey = useOrgKey();
  const [creating, setCreating] = useState(false);
  const groups = useQuery({ queryKey: [...orgKey, "groups"], queryFn: () => api<Group[]>("/groups") });

  return (
    <>
      <PageHeader
        title="Groups & departments"
        description="Organise people, then give a whole group the roles it needs. New joiners get the right access automatically."
        actions={
          can("groups.manage") && (
            <Button onClick={() => setCreating(true)}>
              <Plus className="size-4" /> Create group
            </Button>
          )
        }
      />

      <div className="grid gap-6 lg:grid-cols-3">
        <Card padded={false} className="lg:col-span-2">
          <div className="p-5 pb-0">
            <CardHeader
              title={
                <span className="flex items-center gap-2">
                  <UsersRound className="size-4 text-muted" /> Groups
                </span>
              }
              description="Every member of a group holds the roles the group grants."
            />
          </div>
          {groups.isPending ? (
            <div className="space-y-2 p-4">
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
            </div>
          ) : groups.isError ? (
            <div className="p-4">
              <Callout tone="critical">{errorMessage(groups.error)}</Callout>
            </div>
          ) : groups.data.length === 0 ? (
            <EmptyState
              icon={<UsersRound className="size-5" />}
              title="No groups yet"
              description="Create a group, for example “Tellers” or “All Kumasi staff”, and give it roles."
              action={
                can("groups.manage") && (
                  <Button onClick={() => setCreating(true)}>
                    <Plus className="size-4" /> Create group
                  </Button>
                )
              }
            />
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Group</Th>
                  <Th>Members</Th>
                  <Th>Roles granted</Th>
                </tr>
              </thead>
              <tbody>
                {groups.data.map((g) => (
                  <tr key={g.id} className="hover:bg-surface-2/50">
                    <Td>
                      <Link href={`/groups/${g.id}`} className="font-medium text-fg hover:underline">
                        {g.name}
                      </Link>
                      <div className="mt-1 flex flex-wrap items-center gap-2">
                        {g.kind === "dynamic" ? (
                          <Badge tone="info">
                            <Zap className="size-3" /> Automatic
                          </Badge>
                        ) : (
                          <Badge>Chosen members</Badge>
                        )}
                        {g.kind === "dynamic" ? (
                          <span className="text-xs">
                            <ConditionsSummary conditions={g.conditions} />
                          </span>
                        ) : (
                          g.description && <span className="text-xs text-muted">{g.description}</span>
                        )}
                      </div>
                    </Td>
                    <Td className="text-sm tabular-nums">{g.member_count}</Td>
                    <Td>
                      {g.roles.length === 0 ? (
                        <span className="text-xs text-subtle">None yet</span>
                      ) : (
                        <span className="flex flex-wrap gap-1">
                          {g.roles.map((r) => (
                            <Badge key={r.id} tone={r.privileged ? "high" : "primary"}>
                              {r.name}
                            </Badge>
                          ))}
                        </span>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>

        <DepartmentsCard />
      </div>

      {creating && <CreateGroupDialog onClose={() => setCreating(false)} />}
    </>
  );
}
