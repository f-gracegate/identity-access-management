"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, KeyRound, Pencil, Plus, Scale, ShieldCheck, Trash2, Users, Workflow } from "lucide-react";
import Link from "next/link";
import { Fragment, useState } from "react";
import {
  AccessRoleDialog,
  apiFieldErrors,
  ConditionBuilder,
  describeCondition,
  fromDraft,
  permissionLabel,
  RESERVED_PERMISSIONS,
  Tabs,
  toDraft,
  Toggle,
  type AccessRole,
  type DraftCondition,
  type IdentityRef,
  type RoleRule,
} from "@/components/apps-ui";
import { Dialog } from "@/components/dialog";
import { useToast } from "@/components/providers";
import { useOrgKey, useSession } from "@/components/session";
import {
  Badge,
  Button,
  Callout,
  Card,
  cn,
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
import type { RoleInfo } from "@/lib/types";
import { useUrlState } from "@/lib/use-url-state";

type SodRule = {
  id: string;
  name: string;
  description: string | null;
  enforcement: "block" | "warn";
  enabled: boolean;
  role_a: { id: string; name: string };
  role_b: { id: string; name: string };
  created_at: string;
};
type ConsoleRole = { key: string; name: string; description: string | null; permissions: string[]; members?: number };
type PermissionGroup = { group: string; permissions: string[] };

function Loading() {
  return (
    <div className="space-y-2 p-4">
      <Skeleton className="h-12" />
      <Skeleton className="h-12" />
      <Skeleton className="h-12" />
    </div>
  );
}

function useAccessRoles() {
  return useQuery({
    queryKey: useOrgKey("access-roles"),
    queryFn: () => api<AccessRole[]>("/access-roles"),
  });
}

// --- Access roles -------------------------------------------------------------------------

function AccessRolesTab() {
  const { can } = useSession();
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const roles = useAccessRoles();
  const [editing, setEditing] = useState<AccessRole | "new" | null>(null);
  const [deleting, setDeleting] = useState<AccessRole | null>(null);
  const manage = can("roles.manage");
  const remove = useMutation({
    mutationFn: (r: AccessRole) => api(`/access-roles/${r.id}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: orgKey });
      toast("success", "Role deleted. Access is being removed from everyone who held it through this role.");
      setDeleting(null);
    },
    onError: (err) => toast("error", errorMessage(err)),
  });

  return (
    <>
      <Card padded={false}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div>
            <h2 className="text-[15px] font-semibold">Access roles</h2>
            <p className="mt-0.5 text-[13px] text-muted">
              Bundles of application access for a job. Give a role to a person, a group or an assignment rule.
            </p>
          </div>
          {manage && (
            <Button size="sm" onClick={() => setEditing("new")}>
              <Plus className="size-4" /> Create role
            </Button>
          )}
        </div>
        {roles.isPending ? (
          <Loading />
        ) : roles.isError ? (
          <div className="p-4">
            <Callout tone="critical">{errorMessage(roles.error)}</Callout>
          </div>
        ) : roles.data.length === 0 ? (
          <EmptyState
            icon={<KeyRound className="size-5" />}
            title="No access roles yet"
            description="Create a role such as “Teller” or “HR officer” and choose the access it includes."
          />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Role</Th>
                <Th>Access included</Th>
                <Th>Rules</Th>
                <Th>Holders</Th>
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {roles.data.map((r) => {
                const apps = [...new Set(r.entitlements.map((e) => e.application.name))];
                return (
                  <tr key={r.id}>
                    <Td>
                      <Link href={`/roles/${r.id}`} className="font-medium text-fg hover:text-primary hover:underline">
                        {r.name}
                      </Link>
                      {r.description && <p className="max-w-sm truncate text-xs text-subtle">{r.description}</p>}
                      {r.owner && <p className="text-xs text-subtle">Owner: {r.owner.name}</p>}
                    </Td>
                    <Td>
                      <p className="text-sm">
                        {r.entitlements.length} {r.entitlements.length === 1 ? "entitlement" : "entitlements"}
                      </p>
                      <p className="max-w-xs truncate text-xs text-subtle">{apps.join(", ") || "None yet"}</p>
                    </Td>
                    <Td>
                      <div className="flex flex-wrap gap-1">
                        {r.privileged && <Badge tone="high">Privileged</Badge>}
                        {r.requires_approval ? <Badge tone="info">Needs approval</Badge> : <Badge>No approval</Badge>}
                        {r.requestable && <Badge>In portal</Badge>}
                        {r.max_duration_days && <Badge tone="warning">Max {r.max_duration_days} days</Badge>}
                      </div>
                    </Td>
                    <Td>
                      <span className="inline-flex items-center gap-1 text-sm">
                        <Users className="size-3.5 text-subtle" /> {r.holders}
                      </span>
                    </Td>
                    <Td className="text-right">
                      {manage && (
                        <div className="flex justify-end gap-1">
                          <Button variant="ghost" size="sm" onClick={() => setEditing(r)} aria-label={`Edit ${r.name}`}>
                            <Pencil className="size-4" />
                          </Button>
                          <Button variant="ghost" size="sm" onClick={() => setDeleting(r)} aria-label={`Delete ${r.name}`}>
                            <Trash2 className="size-4" />
                          </Button>
                        </div>
                      )}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>
      {editing && (
        <AccessRoleDialog open role={editing === "new" ? undefined : editing} onClose={() => setEditing(null)} />
      )}
      <Dialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title={`Delete ${deleting?.name ?? "role"}?`}
        description={
          deleting
            ? `${deleting.holders} ${deleting.holders === 1 ? "person" : "people"} hold this role. Access they only had through it is removed, along with its rules.`
            : undefined
        }
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={remove.isPending} onClick={() => deleting && remove.mutate(deleting)}>
              Delete role
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted">This can&apos;t be undone. Removals are sent to each application and checked.</p>
      </Dialog>
    </>
  );
}

// --- Assignment rules ---------------------------------------------------------------------

type Preview = { matching: number; sample: IdentityRef[] };

function RuleDialog({ rule, roles, onClose }: { rule?: RoleRule; roles: AccessRole[]; onClose: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const assignable = roles.filter((r) => !r.privileged);
  const [name, setName] = useState(rule?.name ?? "");
  const [roleId, setRoleId] = useState(rule?.role_id ?? assignable[0]?.id ?? "");
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [conds, setConds] = useState<DraftCondition[]>(
    rule?.conditions.map(toDraft) ?? [{ attribute: "department", operator: "equals", value: "" }],
  );
  const [preview, setPreview] = useState<{ key: string; data: Preview } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const conditions = conds.map(fromDraft);
  const condKey = JSON.stringify([roleId, conditions]);
  const complete = conditions.every((c) => (Array.isArray(c.value) ? c.value.length > 0 : !!c.value));
  const previewed = preview?.key === condKey;

  const runPreview = useMutation({
    mutationFn: () =>
      api<Preview>("/role-rules/preview", {
        method: "POST",
        body: { role_id: roleId, name: name.trim().length >= 2 ? name.trim() : "Preview", conditions },
      }),
    onSuccess: (data) => setPreview({ key: condKey, data }),
    onError: (err) => toast("error", errorMessage(err)),
  });
  const save = useMutation({
    mutationFn: () =>
      rule
        ? api<RoleRule>(`/role-rules/${rule.id}`, { method: "PATCH", body: { name: name.trim(), conditions, enabled } })
        : api<RoleRule>("/role-rules", { method: "POST", body: { role_id: roleId, name: name.trim(), conditions, enabled } }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: orgKey });
      toast("success", rule ? "Rule saved. Access is being updated." : "Rule added. Matching people are getting the role now.");
      onClose();
    },
    onError: (err) => setErrors(apiFieldErrors(err)),
  });

  return (
    <Dialog
      open
      onClose={onClose}
      wide
      title={rule ? `Edit ${rule.name}` : "Add an assignment rule"}
      description="Give a role automatically to everyone who matches. When someone stops matching (for example they move department), the role is removed."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="secondary"
            loading={runPreview.isPending}
            disabled={!roleId || !complete}
            onClick={() => runPreview.mutate()}
          >
            <Users className="size-4" /> Preview who matches
          </Button>
          <Button
            loading={save.isPending}
            disabled={!previewed || name.trim().length < 2}
            onClick={() => {
              setErrors({});
              save.mutate();
            }}
            title={previewed ? undefined : "Preview who matches first"}
          >
            {rule ? "Save rule" : "Add rule"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {save.isError && <Callout tone="critical">{errorMessage(save.error)}</Callout>}
        <Field label="Rule name" htmlFor="rule-name" error={errors.name}>
          <Input id="rule-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Finance staff get Finance basics" />
        </Field>
        <Field
          label="Role to give"
          htmlFor="rule-role"
          hint={rule ? "The role can't change. Create a new rule for a different role." : "Privileged roles can't be given automatically."}
        >
          <Select id="rule-role" value={roleId} onChange={(e) => setRoleId(e.target.value)} disabled={!!rule}>
            {(rule ? roles : assignable).map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </Select>
        </Field>
        <div>
          <p className="mb-1.5 text-sm font-medium">Who it applies to</p>
          <ConditionBuilder value={conds} onChange={setConds} />
          {errors.conditions && <p className="mt-1 text-[13px] text-critical-text">{errors.conditions}</p>}
        </div>
        <Toggle label="Rule is on" checked={enabled} onChange={setEnabled} />
        {previewed && preview && (
          <Callout tone={preview.data.matching === 0 ? "warning" : "info"} title={`${preview.data.matching} ${preview.data.matching === 1 ? "person matches" : "people match"}`}>
            {preview.data.matching === 0
              ? "Nobody matches yet. Check the spelling of the values (they must match the directory exactly)."
              : preview.data.sample.map((s) => s.name).join(", ") + (preview.data.matching > preview.data.sample.length ? " and others." : ".")}
          </Callout>
        )}
        {!previewed && complete && <p className="text-[13px] text-subtle">Preview who matches before saving.</p>}
      </div>
    </Dialog>
  );
}

function RulesTab() {
  const { can } = useSession();
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const roles = useAccessRoles();
  const rules = useQuery({
    queryKey: [...orgKey, "role-rules"],
    queryFn: () => api<RoleRule[]>("/role-rules"),
  });
  const [editing, setEditing] = useState<RoleRule | "new" | null>(null);
  const [deleting, setDeleting] = useState<RoleRule | null>(null);
  const manage = can("roles.manage");
  const toggle = useMutation({
    mutationFn: (r: RoleRule) => api(`/role-rules/${r.id}`, { method: "PATCH", body: { enabled: !r.enabled } }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: orgKey });
      toast("success", "Rule updated.");
    },
    onError: (err) => toast("error", errorMessage(err)),
  });
  const remove = useMutation({
    mutationFn: (r: RoleRule) => api(`/role-rules/${r.id}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: orgKey });
      toast("success", "Rule deleted.");
      setDeleting(null);
    },
    onError: (err) => toast("error", errorMessage(err)),
  });
  const hasAssignable = (roles.data ?? []).some((r) => !r.privileged);

  return (
    <>
      <Card padded={false}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div>
            <h2 className="text-[15px] font-semibold">Assignment rules</h2>
            <p className="mt-0.5 text-[13px] text-muted">
              Give roles automatically based on department, location, job title and more. Joiners get access on day one;
              movers lose what they no longer need.
            </p>
          </div>
          {manage && (
            <Button size="sm" onClick={() => setEditing("new")} disabled={!hasAssignable}>
              <Plus className="size-4" /> Add rule
            </Button>
          )}
        </div>
        {rules.isPending ? (
          <Loading />
        ) : rules.isError ? (
          <div className="p-4">
            <Callout tone="critical">{errorMessage(rules.error)}</Callout>
          </div>
        ) : rules.data.length === 0 ? (
          <EmptyState
            icon={<Workflow className="size-5" />}
            title="No assignment rules yet"
            description={hasAssignable ? "Add a rule to give a role to everyone who matches." : "Create a non-privileged access role first."}
          />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Rule</Th>
                <Th>Gives</Th>
                <Th>Conditions</Th>
                <Th>Matching now</Th>
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {rules.data.map((r) => (
                <tr key={r.id} className={r.enabled ? undefined : "opacity-60"}>
                  <Td>
                    <p className="font-medium">{r.name}</p>
                    {!r.enabled && <Badge>Off</Badge>}
                  </Td>
                  <Td>
                    {r.role ? (
                      <Link href={`/roles/${r.role.id}`} className="hover:text-primary hover:underline">
                        {r.role.name}
                      </Link>
                    ) : (
                      "—"
                    )}
                  </Td>
                  <Td>
                    <ul className="space-y-0.5 text-[13px] text-muted">
                      {r.conditions.map((c, i) => (
                        <li key={i}>
                          {i > 0 && <span className="text-subtle">and </span>}
                          {describeCondition(c)}
                        </li>
                      ))}
                    </ul>
                  </Td>
                  <Td>{r.matching ?? "—"}</Td>
                  <Td className="text-right">
                    {manage && (
                      <div className="flex justify-end gap-1">
                        <Button variant="ghost" size="sm" loading={toggle.isPending && toggle.variables?.id === r.id} onClick={() => toggle.mutate(r)}>
                          {r.enabled ? "Turn off" : "Turn on"}
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => setEditing(r)} aria-label={`Edit ${r.name}`}>
                          <Pencil className="size-4" />
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => setDeleting(r)} aria-label={`Delete ${r.name}`}>
                          <Trash2 className="size-4" />
                        </Button>
                      </div>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {editing && roles.data && (
        <RuleDialog rule={editing === "new" ? undefined : editing} roles={roles.data} onClose={() => setEditing(null)} />
      )}
      <Dialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title={`Delete ${deleting?.name ?? "rule"}?`}
        description="People who only had the role through this rule lose it."
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={remove.isPending} onClick={() => deleting && remove.mutate(deleting)}>
              Delete rule
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted">{deleting?.matching ?? 0} people match it right now.</p>
      </Dialog>
    </>
  );
}

// --- Separation of duties -----------------------------------------------------------------

function SodDialog({ roles, onClose }: { roles: AccessRole[]; onClose: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [enforcement, setEnforcement] = useState<"block" | "warn">("block");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: () =>
      api<SodRule>("/sod-rules", {
        method: "POST",
        body: { name: name.trim(), description: description.trim() || null, role_a_id: a, role_b_id: b, enforcement },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "sod-rules"] });
      toast("success", "Separation-of-duties rule added.");
      onClose();
    },
    onError: (err) => setErrors(apiFieldErrors(err)),
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title="Add a separation-of-duties rule"
      description="Stop one person from holding two roles that together allow fraud, such as creating and approving payments."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={save.isPending} disabled={name.trim().length < 3 || !a || !b || a === b} onClick={() => save.mutate()}>
            Add rule
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {save.isError && <Callout tone="critical">{errorMessage(save.error)}</Callout>}
        <Field label="Name" htmlFor="sod-name" error={errors.name}>
          <Input id="sod-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Create vs approve payments" />
        </Field>
        <Field label="Description" htmlFor="sod-desc" optional>
          <Textarea id="sod-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="First role" htmlFor="sod-a">
            <Select id="sod-a" value={a} onChange={(e) => setA(e.target.value)}>
              <option value="">Choose a role</option>
              {roles.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Can't be held with" htmlFor="sod-b" error={a && a === b ? "Choose two different roles." : undefined}>
            <Select id="sod-b" value={b} onChange={(e) => setB(e.target.value)}>
              <option value="">Choose a role</option>
              {roles.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <fieldset>
          <legend className="mb-1.5 text-sm font-medium">When someone would get both</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {(
              [
                ["block", "Block it", "The second role is refused. Use for real conflicts."],
                ["warn", "Warn only", "Allowed, but approvers and reviewers see a warning."],
              ] as const
            ).map(([v, t, h]) => (
              <button
                key={v}
                type="button"
                aria-pressed={enforcement === v}
                onClick={() => setEnforcement(v)}
                className={cn(
                  "rounded-[var(--radius-control)] border p-3 text-left text-sm",
                  enforcement === v ? "border-primary bg-primary-soft/50" : "border-border hover:bg-surface-2",
                )}
              >
                <span className="block font-medium">{t}</span>
                <span className="mt-0.5 block text-[13px] text-muted">{h}</span>
              </button>
            ))}
          </div>
        </fieldset>
      </div>
    </Dialog>
  );
}

function SodTab() {
  const { can } = useSession();
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const roles = useAccessRoles();
  const rules = useQuery({ queryKey: [...orgKey, "sod-rules"], queryFn: () => api<SodRule[]>("/sod-rules") });
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<SodRule | null>(null);
  const manage = can("roles.manage");
  const remove = useMutation({
    mutationFn: (r: SodRule) => api(`/sod-rules/${r.id}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "sod-rules"] });
      toast("success", "Rule deleted.");
      setDeleting(null);
    },
    onError: (err) => toast("error", errorMessage(err)),
  });
  return (
    <>
      <Card padded={false}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div>
            <h2 className="text-[15px] font-semibold">Separation of duties</h2>
            <p className="mt-0.5 text-[13px] text-muted">Pairs of roles one person should never hold together.</p>
          </div>
          {manage && (
            <Button size="sm" onClick={() => setAdding(true)} disabled={(roles.data?.length ?? 0) < 2}>
              <Plus className="size-4" /> Add rule
            </Button>
          )}
        </div>
        {rules.isPending ? (
          <Loading />
        ) : rules.isError ? (
          <div className="p-4">
            <Callout tone="critical">{errorMessage(rules.error)}</Callout>
          </div>
        ) : rules.data.length === 0 ? (
          <EmptyState icon={<Scale className="size-5" />} title="No separation-of-duties rules yet" />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Rule</Th>
                <Th>Roles</Th>
                <Th>Enforcement</Th>
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {rules.data.map((r) => (
                <tr key={r.id}>
                  <Td>
                    <p className="font-medium">{r.name}</p>
                    {r.description && <p className="max-w-sm text-xs text-subtle">{r.description}</p>}
                  </Td>
                  <Td className="text-sm">
                    <Link href={`/roles/${r.role_a.id}`} className="hover:text-primary hover:underline">
                      {r.role_a.name}
                    </Link>{" "}
                    <span className="text-subtle">and</span>{" "}
                    <Link href={`/roles/${r.role_b.id}`} className="hover:text-primary hover:underline">
                      {r.role_b.name}
                    </Link>
                  </Td>
                  <Td>{r.enforcement === "block" ? <Badge tone="critical">Blocked</Badge> : <Badge tone="warning">Warning</Badge>}</Td>
                  <Td className="text-right">
                    {manage && (
                      <Button variant="ghost" size="sm" onClick={() => setDeleting(r)} aria-label={`Delete ${r.name}`}>
                        <Trash2 className="size-4" />
                      </Button>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {adding && roles.data && <SodDialog roles={roles.data} onClose={() => setAdding(false)} />}
      <Dialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title={`Delete ${deleting?.name ?? "rule"}?`}
        description="People will be able to hold both roles again."
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={remove.isPending} onClick={() => deleting && remove.mutate(deleting)}>
              Delete rule
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted">Existing access isn&apos;t changed.</p>
      </Dialog>
    </>
  );
}

// --- Console roles ------------------------------------------------------------------------

function ConsoleRoleDialog({
  role,
  catalogue,
  onClose,
}: {
  role?: ConsoleRole;
  catalogue: PermissionGroup[];
  onClose: () => void;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const [name, setName] = useState(role?.name ?? "");
  const [description, setDescription] = useState(role?.description ?? "");
  const [perms, setPerms] = useState<string[]>(role?.permissions ?? []);
  const save = useMutation({
    mutationFn: () => {
      const body = { name: name.trim(), description: description.trim() || null, permissions: perms };
      return role
        ? api<ConsoleRole>(`/console-roles/${role.key}`, { method: "PUT", body })
        : api<ConsoleRole>("/console-roles", { method: "POST", body });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "console-roles"] });
      toast("success", role ? "Console role saved." : "Console role created. You can now give it to team members.");
      onClose();
    },
  });
  const chosen = new Set(perms);
  return (
    <Dialog
      open
      onClose={onClose}
      wide
      title={role ? `Edit ${role.name}` : "Create a console role"}
      description="Choose exactly what members with this role can do in this console."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={save.isPending} disabled={name.trim().length < 2 || perms.length === 0} onClick={() => save.mutate()}>
            {role ? "Save role" : "Create role"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {save.isError && <Callout tone="critical">{errorMessage(save.error)}</Callout>}
        <Field label="Name" htmlFor="cr-name">
          <Input id="cr-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Helpdesk" maxLength={80} />
        </Field>
        <Field label="Description" htmlFor="cr-desc" optional>
          <Textarea id="cr-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300} />
        </Field>
        <div className="space-y-4">
          {catalogue.map((g) => (
            <fieldset key={g.group}>
              <legend className="mb-1.5 text-xs font-semibold tracking-wide text-muted uppercase">{g.group}</legend>
              <div className="grid gap-1.5 sm:grid-cols-2">
                {g.permissions.map((p) => {
                  const reserved = RESERVED_PERMISSIONS.has(p);
                  return (
                    <label key={p} className={cn("flex items-start gap-2 text-sm", reserved && "opacity-50")}>
                      <input
                        type="checkbox"
                        className="mt-0.5 size-4 accent-primary"
                        disabled={reserved}
                        checked={chosen.has(p)}
                        onChange={(e) => setPerms(e.target.checked ? [...perms, p] : perms.filter((x) => x !== p))}
                      />
                      <span>
                        {permissionLabel(p)}
                        {reserved && <span className="block text-xs text-subtle">System roles only</span>}
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          ))}
        </div>
        <p className="text-[13px] text-subtle">
          Billing, approving critical changes and emergency access always stay with the built-in roles.
        </p>
      </div>
    </Dialog>
  );
}

function ConsoleRolesTab() {
  const { membership } = useSession();
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const isOwner = membership?.role === "owner";
  const system = useQuery({
    queryKey: ["roles"],
    queryFn: () => api<RoleInfo[]>("/roles", { org: false }),
    staleTime: Infinity,
  });
  const catalogue = useQuery({
    queryKey: [...orgKey, "permissions"],
    queryFn: () => api<PermissionGroup[]>("/permissions"),
    staleTime: Infinity,
  });
  const custom = useQuery({
    queryKey: [...orgKey, "console-roles"],
    queryFn: () => api<ConsoleRole[]>("/console-roles"),
  });
  const [editing, setEditing] = useState<ConsoleRole | "new" | null>(null);
  const [deleting, setDeleting] = useState<ConsoleRole | null>(null);
  const remove = useMutation({
    mutationFn: (r: ConsoleRole) => api(`/console-roles/${r.key}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "console-roles"] });
      toast("success", "Console role deleted.");
      setDeleting(null);
    },
    onError: (err) => toast("error", errorMessage(err)),
  });

  const columns = [
    ...(system.data ?? []).map((r) => ({ key: r.value, name: r.label, permissions: new Set(r.permissions), custom: false })),
    ...(custom.data ?? []).map((r) => ({ key: r.key, name: r.name, permissions: new Set(r.permissions), custom: true })),
  ];

  return (
    <div className="space-y-6">
      <Callout tone="info" icon={<ShieldCheck className="size-4" />}>
        Console roles decide what your administrators can do in <strong>this console</strong>. What employees can do inside
        business applications is set by access roles instead. Give console roles to people on the Team page.
      </Callout>

      <Card padded={false}>
        <div className="border-b border-border px-5 py-4">
          <h2 className="text-[15px] font-semibold">Built-in roles</h2>
        </div>
        {system.isPending ? (
          <Loading />
        ) : (
          <dl className="grid gap-x-8 gap-y-3 p-5 text-sm sm:grid-cols-2">
            {(system.data ?? []).map((r) => (
              <div key={r.value}>
                <dt className="font-medium">{r.label}</dt>
                <dd className="text-muted">{r.description}</dd>
              </div>
            ))}
          </dl>
        )}
      </Card>

      <Card padded={false}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div>
            <h2 className="text-[15px] font-semibold">Custom roles</h2>
            <p className="mt-0.5 text-[13px] text-muted">
              {isOwner ? "Build a role from exactly the permissions a job needs." : "Only organisation owners can create or change custom roles."}
            </p>
          </div>
          {isOwner && catalogue.data && (
            <Button size="sm" onClick={() => setEditing("new")}>
              <Plus className="size-4" /> Create console role
            </Button>
          )}
        </div>
        {custom.isPending ? (
          <Loading />
        ) : custom.isError ? (
          <div className="p-4">
            <Callout tone="critical">{errorMessage(custom.error)}</Callout>
          </div>
        ) : custom.data.length === 0 ? (
          <EmptyState title="No custom roles" description="The built-in roles cover most teams." />
        ) : (
          <ul className="divide-y divide-border">
            {custom.data.map((r) => (
              <li key={r.key} className="flex flex-wrap items-center gap-3 px-5 py-3 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="font-medium">{r.name}</p>
                  <p className="text-xs text-subtle">
                    {r.description ? `${r.description} · ` : ""}
                    {r.permissions.length} permissions · {r.members ?? 0} {r.members === 1 ? "member" : "members"}
                  </p>
                </div>
                {isOwner && catalogue.data && (
                  <div className="flex gap-1">
                    <Button variant="ghost" size="sm" onClick={() => setEditing(r)} aria-label={`Edit ${r.name}`}>
                      <Pencil className="size-4" />
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => setDeleting(r)} aria-label={`Delete ${r.name}`}>
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card padded={false}>
        <div className="border-b border-border px-5 py-4">
          <h2 className="text-[15px] font-semibold">Permission matrix</h2>
          <p className="mt-0.5 text-[13px] text-muted">Which role can do what. A tick means the role has the permission.</p>
        </div>
        {catalogue.isPending || system.isPending ? (
          <Loading />
        ) : catalogue.isError ? (
          <div className="p-4">
            <Callout tone="critical">{errorMessage(catalogue.error)}</Callout>
          </div>
        ) : (
          <div className="max-h-[70vh] overflow-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead className="sticky top-0 z-10">
                <tr>
                  <th scope="col" className="sticky left-0 z-20 border-b border-border bg-surface-2 px-4 py-2.5 text-xs font-medium text-muted uppercase">
                    Permission
                  </th>
                  {columns.map((c) => (
                    <th key={c.key} scope="col" className="border-b border-border bg-surface-2 px-2 py-2.5 text-center text-xs font-medium text-muted">
                      <span className="block min-w-20">{c.name}</span>
                      {c.custom && <span className="block font-normal text-subtle">Custom</span>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {catalogue.data.map((g) => (
                  <Fragment key={g.group}>
                    <tr>
                      <th
                        colSpan={columns.length + 1}
                        scope="colgroup"
                        className="border-b border-border bg-surface px-4 pt-4 pb-1.5 text-xs font-semibold tracking-wide text-fg uppercase"
                      >
                        {g.group}
                      </th>
                    </tr>
                    {g.permissions.map((p) => (
                      <tr key={p} className="hover:bg-surface-2/50">
                        <th scope="row" className="sticky left-0 border-b border-border bg-surface px-4 py-2 font-normal">
                          {permissionLabel(p)}
                          <code className="block text-[11px] text-subtle">{p}</code>
                        </th>
                        {columns.map((c) => (
                          <td key={c.key} className="border-b border-border px-2 py-2 text-center">
                            {c.permissions.has(p) ? (
                              <Check className="mx-auto size-4 text-success" aria-label="Yes" />
                            ) : (
                              <span className="text-subtle" aria-label="No">
                                ·
                              </span>
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {editing && catalogue.data && (
        <ConsoleRoleDialog role={editing === "new" ? undefined : editing} catalogue={catalogue.data} onClose={() => setEditing(null)} />
      )}
      <Dialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title={`Delete ${deleting?.name ?? "role"}?`}
        description={
          deleting && (deleting.members ?? 0) > 0
            ? `${deleting.members} ${deleting.members === 1 ? "member has" : "members have"} this role. Move them to another role on the Team page first.`
            : "Nobody has this role, so it can be deleted safely."
        }
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={remove.isPending}
              disabled={(deleting?.members ?? 0) > 0}
              onClick={() => deleting && remove.mutate(deleting)}
            >
              Delete role
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted">This can&apos;t be undone.</p>
      </Dialog>
    </div>
  );
}

// --- Page ---------------------------------------------------------------------------------

const TABS = [
  { value: "access", label: "Access roles" },
  { value: "rules", label: "Assignment rules" },
  { value: "sod", label: "Separation of duties" },
  { value: "console", label: "Console roles" },
];

export default function RolesPage() {
  const url = useUrlState();
  const tab = TABS.some((t) => t.value === url.get("tab")) ? url.get("tab") : "access";
  return (
    <>
      <PageHeader
        title="Roles & permissions"
        description="Access roles bundle what people can do in business applications. Rules hand them out automatically, separation of duties keeps risky combinations apart, and console roles control your administrators."
      />
      <Tabs tabs={TABS} value={tab} onChange={(v) => url.set({ tab: v === "access" ? null : v })} />
      {tab === "access" && <AccessRolesTab />}
      {tab === "rules" && <RulesTab />}
      {tab === "sod" && <SodTab />}
      {tab === "console" && <ConsoleRolesTab />}
    </>
  );
}
