"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, KeyRound, Pencil, Plus, RefreshCw, ShieldAlert, Stethoscope, Trash2 } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import {
  ACCOUNT_STATUS,
  apiFieldErrors,
  AppStatusBadge,
  checkUri,
  checkUris,
  ConnectionDetails,
  HealthBadge,
  IdentityLink,
  IdentityPicker,
  JobsExplainer,
  JobsTable,
  ProtocolBadge,
  provisioningLabel,
  RiskBadge,
  SecretOnce,
  splitLines,
  Tabs,
  TestChecks,
  Toggle,
  type AppDetail,
  type Entitlement,
  type IdentityRef,
  type Job,
  type TestResult,
} from "@/components/apps-ui";
import { Dialog } from "@/components/dialog";
import { Pager } from "@/components/pager";
import { useToast } from "@/components/providers";
import { useOrgKey, useSession } from "@/components/session";
import {
  Badge,
  Button,
  Callout,
  Card,
  CardHeader,
  cn,
  EmptyState,
  Field,
  Input,
  PageHeader,
  Select,
  Skeleton,
  StatCard,
  Table,
  Td,
  Textarea,
  Th,
} from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { formatDateTime, timeAgo } from "@/lib/format";
import { APP_RISK, IDENTITY_STATUS, PROVISIONING_MODES } from "@/lib/labels";
import { useUrlState } from "@/lib/use-url-state";

type Page<T> = { items: T[]; total: number; page: number; page_size: number };
type AppUser = {
  id: string;
  display_name: string;
  email: string;
  status: string;
  job_title: string | null;
  department: { id: string; name: string } | null;
  entitlements: string[];
  account_status: string | null;
};
type AppAccount = {
  id: string;
  username: string;
  external_id: string | null;
  status: string;
  identity: IdentityRef | null;
  entitlements: string[];
  last_synced_at: string | null;
};

const PAGE_SIZE = 25;

function useAppKey(id: string) {
  return useOrgKey("applications", id);
}

// --- Overview -----------------------------------------------------------------------------

function OverviewTab({ app }: { app: AppDetail }) {
  const { can } = useSession();
  const toast = useToast();
  const queryClient = useQueryClient();
  const appKey = useAppKey(app.id);
  const [result, setResult] = useState<TestResult | null>(null);
  const [rotating, setRotating] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);

  const test = useMutation({
    mutationFn: () => api<TestResult>(`/applications/${app.id}/test-connection`, { method: "POST" }),
    onSuccess: (r) => {
      setResult(r);
      queryClient.invalidateQueries({ queryKey: appKey });
    },
    onError: (err) => toast("error", errorMessage(err)),
  });
  const rotate = useMutation({
    mutationFn: () =>
      api<{ client_secret: string; rotated_at: string }>(`/applications/${app.id}/rotate-secret`, { method: "POST" }),
    onSuccess: (r) => {
      setSecret(r.client_secret);
      queryClient.invalidateQueries({ queryKey: appKey });
    },
    onError: (err) => toast("error", errorMessage(err)),
  });
  const shown = result ?? app.last_test_result;
  const canRotate = can("applications.manage") && app.protocol === "oidc" && !app.public_client && app.has_client_secret;

  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="People with access" value={app.users} hint={app.assignment === "open" ? "Open to everyone" : "Assigned only"} />
        <StatCard label="Risk level" value={APP_RISK[app.risk_level]?.label ?? app.risk_level} hint={APP_RISK[app.risk_level]?.help} />
        <StatCard label="Entitlements" value={app.entitlements.length} hint={`${app.entitlements.filter((e) => e.privileged).length} privileged`} />
        <StatCard label="Accounts kept up to date" value={provisioningLabel(app.provisioning)} hint={app.last_sync_at ? `Last sync ${timeAgo(app.last_sync_at)}` : undefined} />
      </div>

      {app.engine_state === "error" && (
        <Callout tone="critical" title="Not registered with the sign-in service">
          {app.last_test_result?.error ?? "Save the application again or test the connection to retry."}
        </Callout>
      )}

      <Card>
        <CardHeader
          title="Connection details"
          description="Give these to the team that runs the application so they can connect it."
          action={
            canRotate && (
              <Button variant="secondary" size="sm" onClick={() => setRotating(true)}>
                <KeyRound className="size-4" /> Rotate client secret
              </Button>
            )
          }
        />
        <ConnectionDetails app={app} />
        {app.protocol === "oidc" && !app.public_client && (
          <p className="mt-3 text-[13px] text-subtle">
            The client secret is never shown again after it is created.{" "}
            {app.secret_rotated_at && `Last changed ${formatDateTime(app.secret_rotated_at)}.`}
          </p>
        )}
      </Card>

      {app.protocol !== "bookmark" || app.provisioning === "scim" ? (
        <Card>
          <CardHeader
            title="Connection test"
            description={
              app.last_tested_at ? `Last tested ${timeAgo(app.last_tested_at)}.` : "Check that sign-in and provisioning are set up correctly."
            }
            action={
              can("applications.manage") && (
                <Button variant="secondary" size="sm" loading={test.isPending} onClick={() => test.mutate()}>
                  <Stethoscope className="size-4" /> Test connection
                </Button>
              )
            }
          />
          {shown ? (
            <>
              <div className="mb-3">
                <Badge tone={shown.ok ? "success" : "critical"}>{shown.ok ? "All checks passed" : "Something needs fixing"}</Badge>
              </div>
              <TestChecks result={shown} />
            </>
          ) : (
            <p className="text-sm text-muted">Not tested yet.</p>
          )}
        </Card>
      ) : null}

      {app.description && (
        <Card>
          <CardHeader title="About" />
          <p className="text-sm text-muted">{app.description}</p>
        </Card>
      )}

      <Dialog
        open={rotating}
        onClose={() => {
          setRotating(false);
          setSecret(null);
          rotate.reset();
        }}
        title={secret ? "New client secret" : "Rotate the client secret?"}
        description={
          secret
            ? undefined
            : "The old secret stops working straight away. The application will fail to sign people in until its team puts the new secret in place."
        }
        footer={
          secret ? (
            <Button
              onClick={() => {
                setRotating(false);
                setSecret(null);
              }}
            >
              I&apos;ve stored it
            </Button>
          ) : (
            <>
              <Button variant="secondary" onClick={() => setRotating(false)}>
                Cancel
              </Button>
              <Button variant="danger" loading={rotate.isPending} onClick={() => rotate.mutate()}>
                Rotate secret
              </Button>
            </>
          )
        }
      >
        {secret ? (
          <SecretOnce value={secret} />
        ) : (
          <p className="text-sm text-muted">Agree a time with the application team before you do this.</p>
        )}
      </Dialog>
    </div>
  );
}

// --- Settings -----------------------------------------------------------------------------

function SettingsTab({ app }: { app: AppDetail }) {
  const { can } = useSession();
  const toast = useToast();
  const router = useRouter();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const editable = can("applications.manage") && !app.system;

  const [name, setName] = useState(app.name);
  const [description, setDescription] = useState(app.description ?? "");
  const [launchUrl, setLaunchUrl] = useState(app.launch_url ?? "");
  const [risk, setRisk] = useState(app.risk_level);
  const [assignment, setAssignment] = useState(app.assignment);
  const [owner, setOwner] = useState<IdentityRef | null>(app.owner);
  const [status, setStatus] = useState(app.status);
  const [redirects, setRedirects] = useState(app.redirect_uris.join("\n"));
  const [logoutRedirects, setLogoutRedirects] = useState(app.post_logout_redirect_uris.join("\n"));
  const [origins, setOrigins] = useState(app.web_origins.join("\n"));
  const [acsUrl, setAcsUrl] = useState(app.saml_acs_url ?? "");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [deleting, setDeleting] = useState(false);
  const [confirmName, setConfirmName] = useState("");

  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api<AppDetail>(`/applications/${app.id}`, { method: "PATCH", body }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "applications"] });
      toast("success", "Application saved.");
    },
    onError: (err) => {
      setErrors(apiFieldErrors(err));
      // The API may have saved but failed to update the sign-in service.
      queryClient.invalidateQueries({ queryKey: [...orgKey, "applications"] });
    },
  });
  const remove = useMutation({
    mutationFn: () => api(`/applications/${app.id}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "applications"] });
      toast("success", `${app.name} deleted.`);
      router.push("/applications");
    },
    onError: (err) => toast("error", errorMessage(err)),
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    const v: Record<string, string> = {};
    if (name.trim().length < 2) v.name = "Enter a name of at least 2 characters.";
    if (launchUrl.trim()) {
      const bad = checkUri(launchUrl, false);
      if (bad) v.launch_url = bad;
    }
    if (app.protocol === "oidc") {
      const list = splitLines(redirects);
      if (!list.length) v.redirect_uris = "Keep at least one exact redirect address.";
      else if (checkUris(list)) v.redirect_uris = checkUris(list)!;
      const lo = checkUris(splitLines(logoutRedirects));
      if (lo) v.post_logout_redirect_uris = lo;
      const or = checkUris(splitLines(origins), false);
      if (or) v.web_origins = or;
    }
    if (app.protocol === "saml") {
      if (!acsUrl.trim()) v.saml_acs_url = "Enter the ACS URL.";
      else if (checkUri(acsUrl, false)) v.saml_acs_url = checkUri(acsUrl, false)!;
    }
    setErrors(v);
    if (Object.keys(v).length) return;
    const body: Record<string, unknown> = {
      name: name.trim(),
      description: description.trim() || null,
      launch_url: launchUrl.trim() || null,
      risk_level: risk,
      assignment,
      owner_identity_id: owner?.id ?? null,
      status,
    };
    if (app.protocol === "oidc") {
      body.redirect_uris = splitLines(redirects);
      body.post_logout_redirect_uris = splitLines(logoutRedirects);
      body.web_origins = splitLines(origins);
    }
    if (app.protocol === "saml") body.saml_acs_url = acsUrl.trim();
    save.mutate(body);
  }

  if (app.system) {
    return (
      <Callout tone="info" title="Managed for you">
        The employee portal is built in. Its sign-in settings are kept correct automatically and can&apos;t be changed or
        deleted.
      </Callout>
    );
  }

  return (
    <div className="space-y-6">
      {!editable && <Callout tone="info">You can view these settings. Changing them needs the applications permission.</Callout>}
      <Card>
        <form className="space-y-4" noValidate onSubmit={submit}>
          {save.isError && <Callout tone="critical">{errorMessage(save.error)}</Callout>}
          <fieldset disabled={!editable} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Name" htmlFor="s-name" error={errors.name}>
                <Input id="s-name" value={name} onChange={(e) => setName(e.target.value)} invalid={!!errors.name} />
              </Field>
              <Field label="Status" htmlFor="s-status" hint={status === "disabled" ? "Nobody can sign in while disabled. Access is kept." : "People with access can sign in."}>
                <Select id="s-status" value={status} onChange={(e) => setStatus(e.target.value as AppDetail["status"])}>
                  <option value="active">Active</option>
                  <option value="disabled">Disabled</option>
                </Select>
              </Field>
            </div>
            <Field label="Description" htmlFor="s-desc" optional>
              <Textarea id="s-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={400} />
            </Field>
            <Field label="Launch address" htmlFor="s-launch" optional={app.protocol !== "bookmark"} error={errors.launch_url}>
              <Input id="s-launch" value={launchUrl} onChange={(e) => setLaunchUrl(e.target.value)} invalid={!!errors.launch_url} />
            </Field>

            {app.protocol === "oidc" && (
              <>
                <Field
                  label="Redirect addresses"
                  htmlFor="s-redirects"
                  error={errors.redirect_uris}
                  hint="One per line. Exact addresses only; https, http://localhost or an app scheme like com.example.app:/callback. Changing these is recorded as a trust change."
                >
                  <Textarea id="s-redirects" value={redirects} onChange={(e) => setRedirects(e.target.value)} className="font-mono text-[13px]" invalid={!!errors.redirect_uris} />
                </Field>
                <Field label="After sign-out, send people to" htmlFor="s-logout" optional error={errors.post_logout_redirect_uris}>
                  <Textarea id="s-logout" value={logoutRedirects} onChange={(e) => setLogoutRedirects(e.target.value)} className="font-mono text-[13px]" />
                </Field>
                <Field label="Web origins" htmlFor="s-origins" optional error={errors.web_origins}>
                  <Textarea id="s-origins" value={origins} onChange={(e) => setOrigins(e.target.value)} className="min-h-14 font-mono text-[13px]" />
                </Field>
                <p className="text-[13px] text-subtle">
                  Client type: {app.public_client ? "public (PKCE, no secret)" : "confidential (with a client secret)"}. To change it, register the
                  application again.
                </p>
              </>
            )}
            {app.protocol === "saml" && (
              <Field label="ACS URL" htmlFor="s-acs" error={errors.saml_acs_url} hint={`Entity ID: ${app.client_id} (can't be changed).`}>
                <Input id="s-acs" value={acsUrl} onChange={(e) => setAcsUrl(e.target.value)} invalid={!!errors.saml_acs_url} />
              </Field>
            )}

            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Risk level" htmlFor="s-risk" hint={APP_RISK[risk]?.help}>
                <Select id="s-risk" value={risk} onChange={(e) => setRisk(e.target.value)}>
                  {Object.entries(APP_RISK).map(([v, r]) => (
                    <option key={v} value={v}>
                      {r.label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field
                label="Who gets access"
                htmlFor="s-assign"
                hint={assignment === "open" ? "Every active identity can sign in." : "Only people given access through roles, rules, groups or requests."}
              >
                <Select id="s-assign" value={assignment} onChange={(e) => setAssignment(e.target.value as AppDetail["assignment"])}>
                  <option value="assigned">Only people given access</option>
                  <option value="open">Everyone in the organisation</option>
                </Select>
              </Field>
            </div>
            <Field label="Application owner" htmlFor="s-owner" optional hint="Approves access and confirms manual account changes.">
              {editable ? (
                <IdentityPicker id="s-owner" value={owner} onChange={setOwner} />
              ) : (
                <p className="text-sm">{owner?.name ?? "—"}</p>
              )}
            </Field>
          </fieldset>
          {editable && (
            <div className="flex justify-end">
              <Button type="submit" loading={save.isPending}>
                Save changes
              </Button>
            </div>
          )}
        </form>
      </Card>

      {editable && (
        <Card className="border-critical/40">
          <CardHeader
            title="Delete application"
            description="Removes it from the sign-in service and takes access away from everyone who has it. The audit history is kept."
            action={
              <Button variant="danger" size="sm" onClick={() => setDeleting(true)}>
                <Trash2 className="size-4" /> Delete
              </Button>
            }
          />
        </Card>
      )}

      <Dialog
        open={deleting}
        onClose={() => {
          setDeleting(false);
          setConfirmName("");
        }}
        title={`Delete ${app.name}?`}
        description={`${app.users} ${app.users === 1 ? "person loses" : "people lose"} access immediately. This can't be undone.`}
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleting(false)}>
              Cancel
            </Button>
            <Button variant="danger" loading={remove.isPending} disabled={confirmName.trim() !== app.name} onClick={() => remove.mutate()}>
              Delete application
            </Button>
          </>
        }
      >
        <Field label={`Type ${app.name} to confirm`} htmlFor="del-name">
          <Input id="del-name" value={confirmName} onChange={(e) => setConfirmName(e.target.value)} autoComplete="off" />
        </Field>
      </Dialog>
    </div>
  );
}

// --- Entitlements -------------------------------------------------------------------------

function EntitlementDialog({ app, ent, onClose }: { app: AppDetail; ent?: Entitlement; onClose: () => void }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const [key, setKey] = useState(ent?.key ?? "");
  const [name, setName] = useState(ent?.name ?? "");
  const [description, setDescription] = useState(ent?.description ?? "");
  const [privileged, setPrivileged] = useState(ent?.privileged ?? false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: () => {
      const body = { key: key.trim(), name: name.trim(), description: description.trim() || null, privileged };
      return ent
        ? api<Entitlement>(`/applications/${app.id}/entitlements/${ent.id}`, { method: "PATCH", body })
        : api<Entitlement>(`/applications/${app.id}/entitlements`, { method: "POST", body });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "applications"] });
      queryClient.invalidateQueries({ queryKey: [...orgKey, "entitlement-catalogue"] });
      toast("success", ent ? "Entitlement saved." : "Entitlement added.");
      onClose();
    },
    onError: (err) => setErrors(apiFieldErrors(err)),
  });
  const keyValid = /^[A-Za-z0-9_.:-]{1,64}$/.test(key.trim());
  return (
    <Dialog
      open
      onClose={onClose}
      title={ent ? `Edit ${ent.name}` : "Add an entitlement"}
      description="An entitlement is one thing people can do in the application, such as “Approve payments”."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="ent-form" loading={save.isPending} disabled={!keyValid || !name.trim()}>
            {ent ? "Save" : "Add entitlement"}
          </Button>
        </>
      }
    >
      <form
        id="ent-form"
        className="space-y-4"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          setErrors({});
          save.mutate();
        }}
      >
        {save.isError && <Callout tone="critical">{errorMessage(save.error)}</Callout>}
        <Field label="Name" htmlFor="ent-name" error={errors.name}>
          <Input id="ent-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Approve payments" />
        </Field>
        <Field
          label="Key"
          htmlFor="ent-key"
          error={errors.key ?? (key && !keyValid ? "Use letters, numbers and _ . : - only (up to 64)." : undefined)}
          hint={ent ? "The key can't be changed. Create a new entitlement if you need a different one." : "The value the application receives in the roles claim, e.g. payments.approve. It can't be changed later."}
        >
          <Input id="ent-key" value={key} onChange={(e) => setKey(e.target.value)} disabled={!!ent} className="font-mono" placeholder="payments.approve" />
        </Field>
        <Field label="Description" htmlFor="ent-desc" optional>
          <Textarea id="ent-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300} />
        </Field>
        <Toggle
          label="Privileged"
          help="For admin-level or high-impact actions. Privileged entitlements can only be given through privileged roles or time-limited elevation, never by everyday roles or automatic rules."
          checked={privileged}
          onChange={setPrivileged}
        />
      </form>
    </Dialog>
  );
}

function EntitlementsTab({ app }: { app: AppDetail }) {
  const { can } = useSession();
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const [editing, setEditing] = useState<Entitlement | "new" | null>(null);
  const [deleting, setDeleting] = useState<Entitlement | null>(null);
  const manage = can("applications.manage") && !app.system;
  const remove = useMutation({
    mutationFn: (e: Entitlement) => api(`/applications/${app.id}/entitlements/${e.id}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "applications"] });
      queryClient.invalidateQueries({ queryKey: [...orgKey, "entitlement-catalogue"] });
      toast("success", "Entitlement deleted. Access is being removed from everyone who held it.");
      setDeleting(null);
    },
    onError: (err) => toast("error", errorMessage(err)),
  });
  return (
    <div className="space-y-4">
      <Callout tone="info" icon={<ShieldAlert className="size-4" />}>
        Entitlements are what people can do inside {app.name}. Roles bundle them for a job. Privileged entitlements can only be
        granted through privileged roles or time-limited elevation.
      </Callout>
      <Card padded={false}>
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <h2 className="text-[15px] font-semibold">Entitlements</h2>
          {manage && (
            <Button size="sm" onClick={() => setEditing("new")}>
              <Plus className="size-4" /> Add entitlement
            </Button>
          )}
        </div>
        {app.entitlements.length === 0 ? (
          <EmptyState title="No entitlements yet" />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Entitlement</Th>
                <Th>Key</Th>
                <Th>Type</Th>
                <Th>Holders</Th>
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {app.entitlements.map((e) => (
                <tr key={e.id}>
                  <Td>
                    <p className="font-medium">{e.name}</p>
                    {e.description && <p className="max-w-md text-xs text-subtle">{e.description}</p>}
                  </Td>
                  <Td>
                    <code className="text-[13px]">{e.key}</code>
                  </Td>
                  <Td>{e.privileged ? <Badge tone="high">Privileged</Badge> : <Badge>Standard</Badge>}</Td>
                  <Td>{e.holders}</Td>
                  <Td className="text-right">
                    {manage && (
                      <div className="flex justify-end gap-1">
                        <Button variant="ghost" size="sm" onClick={() => setEditing(e)} aria-label={`Edit ${e.name}`}>
                          <Pencil className="size-4" />
                        </Button>
                        {e.key !== "user" && (
                          <Button variant="ghost" size="sm" onClick={() => setDeleting(e)} aria-label={`Delete ${e.name}`}>
                            <Trash2 className="size-4" />
                          </Button>
                        )}
                      </div>
                    )}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {editing && <EntitlementDialog app={app} ent={editing === "new" ? undefined : editing} onClose={() => setEditing(null)} />}
      <Dialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title={`Delete ${deleting?.name ?? "entitlement"}?`}
        description={
          deleting
            ? `${deleting.holders} ${deleting.holders === 1 ? "person loses" : "people lose"} this access, and it is removed from every role that includes it.`
            : undefined
        }
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleting(null)}>
              Cancel
            </Button>
            <Button variant="danger" loading={remove.isPending} onClick={() => deleting && remove.mutate(deleting)}>
              Delete entitlement
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted">The removal is sent to the application and checked afterwards.</p>
      </Dialog>
    </div>
  );
}

// --- Users --------------------------------------------------------------------------------

function UsersTab({ app }: { app: AppDetail }) {
  const [page, setPage] = useState(1);
  const users = useQuery({
    queryKey: useOrgKey("applications", app.id, "users", page),
    queryFn: () => api<Page<AppUser>>(`/applications/${app.id}/users`, { query: { page, page_size: PAGE_SIZE } }),
    placeholderData: keepPreviousData,
  });
  const showAccount = app.provisioning !== "none";
  return (
    <Card padded={false}>
      <div className="border-b border-border px-5 py-4">
        <h2 className="text-[15px] font-semibold">Who has access</h2>
        <p className="mt-0.5 text-[13px] text-muted">
          {app.assignment === "open"
            ? "This application is open to everyone, so every active identity is listed."
            : "People given access through roles, rules, groups, approved requests or exceptions."}
        </p>
      </div>
      {users.isPending ? (
        <div className="space-y-2 p-4">
          <Skeleton className="h-12" />
          <Skeleton className="h-12" />
        </div>
      ) : users.isError ? (
        <div className="p-4">
          <Callout tone="critical">{errorMessage(users.error)}</Callout>
        </div>
      ) : users.data.items.length === 0 ? (
        <EmptyState title="Nobody has access yet" description="Add this application's entitlements to a role, then assign the role." />
      ) : (
        <>
          <Table>
            <thead>
              <tr>
                <Th>Person</Th>
                <Th>Department</Th>
                <Th>Entitlements</Th>
                <Th>Identity</Th>
                {showAccount && <Th>App account</Th>}
              </tr>
            </thead>
            <tbody>
              {users.data.items.map((u) => {
                const st = IDENTITY_STATUS[u.status];
                const acct = u.account_status ? ACCOUNT_STATUS[u.account_status] : null;
                return (
                  <tr key={u.id}>
                    <Td>
                      <IdentityLink identity={{ id: u.id, name: u.display_name, email: u.email }} />
                      <p className="text-xs text-subtle">
                        {u.email}
                        {u.job_title ? ` · ${u.job_title}` : ""}
                      </p>
                    </Td>
                    <Td className="text-sm text-muted">{u.department?.name ?? "—"}</Td>
                    <Td>
                      <div className="flex max-w-sm flex-wrap gap-1">
                        {u.entitlements.map((e) => (
                          <Badge key={e}>{e}</Badge>
                        ))}
                      </div>
                    </Td>
                    <Td>
                      <Badge tone={st?.tone ?? "neutral"}>{st?.label ?? u.status}</Badge>
                    </Td>
                    {showAccount && (
                      <Td>
                        {acct ? (
                          <Badge tone={acct.tone}>{acct.label}</Badge>
                        ) : (
                          <span className="text-xs text-subtle">Not created yet</span>
                        )}
                      </Td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </Table>
          <Pager page={page} total={users.data.total} pageSize={PAGE_SIZE} noun={["person", "people"]} onPage={setPage} />
        </>
      )}
    </Card>
  );
}

// --- Provisioning -------------------------------------------------------------------------

function ProvisioningTab({ app }: { app: AppDetail }) {
  const { can, me } = useSession();
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const manage = can("provisioning.manage") && !app.system;
  const [mode, setMode] = useState(app.provisioning);
  const [baseUrl, setBaseUrl] = useState(app.scim_base_url ?? "");
  const [token, setToken] = useState("");
  const [jobPage, setJobPage] = useState(1);

  const accounts = useQuery({
    queryKey: [...orgKey, "applications", app.id, "accounts"],
    queryFn: () => api<AppAccount[]>(`/applications/${app.id}/accounts`),
  });
  const jobs = useQuery({
    queryKey: [...orgKey, "jobs", { application_id: app.id, page: jobPage }],
    queryFn: () =>
      api<Page<Job>>("/provisioning/jobs", { query: { application_id: app.id, page: jobPage, page_size: 10 } }),
    placeholderData: keepPreviousData,
  });

  const save = useMutation({
    mutationFn: () =>
      api<AppDetail>(`/applications/${app.id}/provisioning`, {
        method: "PUT",
        body: {
          mode,
          scim_base_url: mode === "scim" ? baseUrl.trim() : null,
          scim_token: mode === "scim" && token.trim() ? token.trim() : null,
        },
      }),
    onSuccess: () => {
      setToken("");
      queryClient.invalidateQueries({ queryKey: [...orgKey, "applications"] });
      toast("success", "Provisioning settings saved.");
    },
    onError: (err) => toast("error", errorMessage(err)),
  });
  const sync = useMutation({
    mutationFn: () => api<{ queued: number }>(`/applications/${app.id}/provisioning/sync`, { method: "POST" }),
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: orgKey });
      toast("success", `Sync started for ${r.queued} ${r.queued === 1 ? "person" : "people"}.`);
    },
    onError: (err) => toast("error", errorMessage(err)),
  });

  if (app.system) {
    return <Callout tone="info">The employee portal has no separate accounts to provision.</Callout>;
  }

  const ownsApp = !!app.owner?.email && app.owner.email.toLowerCase() === me.user.email.toLowerCase();
  const dirty =
    mode !== app.provisioning || (mode === "scim" && (baseUrl.trim() !== (app.scim_base_url ?? "") || !!token.trim()));

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader
          title="How accounts in this application are kept up to date"
          description={app.last_sync_at ? `Last full sync ${timeAgo(app.last_sync_at)}.` : undefined}
          action={
            manage &&
            app.provisioning !== "none" && (
              <Button variant="secondary" size="sm" loading={sync.isPending} onClick={() => sync.mutate()}>
                <RefreshCw className="size-4" /> Sync now
              </Button>
            )
          }
        />
        <div className="grid gap-2 md:grid-cols-3">
          {(
            [
              ["none", "People sign in with single sign-on only. The application creates its own accounts, or there are none."],
              ["scim", "Accounts are created, updated and disabled in the application automatically when people join, move or leave."],
              ["manual", "Each change becomes a task for the application owner, who makes it by hand and confirms it here."],
            ] as const
          ).map(([v, help]) => (
            <button
              key={v}
              type="button"
              disabled={!manage}
              aria-pressed={mode === v}
              onClick={() => setMode(v)}
              className={cn(
                "rounded-[var(--radius-control)] border p-3 text-left text-sm disabled:cursor-default",
                mode === v ? "border-primary bg-primary-soft/50" : "border-border enabled:hover:bg-surface-2",
              )}
            >
              <span className="block font-medium">{PROVISIONING_MODES[v]}</span>
              <span className="mt-0.5 block text-[13px] text-muted">{help}</span>
            </button>
          ))}
        </div>
        {mode === "scim" && (
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <Field
              label="SCIM base URL"
              htmlFor="scim-url"
              hint="From the application's provisioning or SCIM settings, e.g. https://app.example.com/scim/v2."
            >
              <Input id="scim-url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} disabled={!manage} />
            </Field>
            <Field
              label="Bearer token"
              htmlFor="scim-token"
              optional={app.has_scim_token}
              hint={app.has_scim_token ? "A token is saved. Leave empty to keep it, or paste a new one to replace it." : "The token the application issued for provisioning. It is stored encrypted."}
            >
              <Input
                id="scim-token"
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                disabled={!manage}
                autoComplete="off"
                placeholder={app.has_scim_token ? "••••••••" : ""}
              />
            </Field>
          </div>
        )}
        {manage && (
          <div className="mt-4 flex justify-end">
            <Button
              loading={save.isPending}
              disabled={!dirty || (mode === "scim" && (!baseUrl.trim() || (!app.has_scim_token && !token.trim())))}
              onClick={() => save.mutate()}
            >
              Save provisioning
            </Button>
          </div>
        )}
      </Card>

      <Card padded={false}>
        <div className="border-b border-border px-5 py-4">
          <h2 className="text-[15px] font-semibold">Accounts in {app.name}</h2>
          <p className="mt-0.5 text-[13px] text-muted">Accounts this console created or matched in the application.</p>
        </div>
        {accounts.isPending ? (
          <div className="p-4">
            <Skeleton className="h-12" />
          </div>
        ) : (accounts.data ?? []).length === 0 ? (
          <EmptyState title="No accounts yet" description={app.provisioning === "none" ? "Turn on provisioning to manage accounts here." : "Run a sync to create them."} />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Account</Th>
                <Th>Person</Th>
                <Th>Entitlements</Th>
                <Th>Status</Th>
                <Th>Last synced</Th>
              </tr>
            </thead>
            <tbody>
              {accounts.data!.map((a) => {
                const st = ACCOUNT_STATUS[a.status];
                return (
                  <tr key={a.id}>
                    <Td>
                      <p className="font-medium">{a.username}</p>
                      {a.external_id && <p className="font-mono text-xs text-subtle">{a.external_id}</p>}
                    </Td>
                    <Td>
                      {a.identity ? <IdentityLink identity={a.identity} /> : <Badge tone="warning">No matching identity</Badge>}
                    </Td>
                    <Td>
                      <div className="flex max-w-xs flex-wrap gap-1">
                        {a.entitlements.map((e) => (
                          <Badge key={e}>{e}</Badge>
                        ))}
                      </div>
                    </Td>
                    <Td>
                      <Badge tone={st?.tone ?? "neutral"}>{st?.label ?? a.status}</Badge>
                    </Td>
                    <Td className="text-sm text-muted">{timeAgo(a.last_synced_at)}</Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>

      <Card padded={false}>
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <h2 className="text-[15px] font-semibold">Recent changes for this application</h2>
          <Link href="/provisioning" className="text-sm text-primary hover:underline">
            All provisioning
          </Link>
        </div>
        <div className="p-4 pb-0">
          <JobsExplainer />
        </div>
        <JobsTable
          jobs={jobs.data?.items ?? []}
          loading={jobs.isPending}
          showApplication={false}
          canConfirm={() => can("provisioning.manage") || ownsApp}
          empty={<EmptyState title="No changes yet" />}
        />
        {jobs.data && jobs.data.total > 10 && (
          <Pager page={jobPage} total={jobs.data.total} pageSize={10} noun={["change", "changes"]} onPage={setJobPage} />
        )}
      </Card>
    </div>
  );
}

// --- Page ---------------------------------------------------------------------------------

const TABS = [
  { value: "overview", label: "Overview & connection" },
  { value: "settings", label: "Settings" },
  { value: "entitlements", label: "Entitlements" },
  { value: "users", label: "Users" },
  { value: "provisioning", label: "Provisioning" },
];

export default function ApplicationPage() {
  const { id } = useParams<{ id: string }>();
  const url = useUrlState();
  const tab = TABS.some((t) => t.value === url.get("tab")) ? url.get("tab") : "overview";
  const app = useQuery({
    queryKey: useAppKey(id),
    queryFn: () => api<AppDetail>(`/applications/${id}`),
  });

  const back = (
    <Link href="/applications" className="mb-3 inline-flex items-center gap-1 text-sm text-muted hover:text-fg">
      <ChevronLeft className="size-4" /> Applications
    </Link>
  );

  if (app.isPending) {
    return (
      <>
        {back}
        <Skeleton className="mb-6 h-10 w-64" />
        <Skeleton className="h-64" />
      </>
    );
  }
  if (app.isError) {
    return (
      <>
        {back}
        <Callout tone="critical">{errorMessage(app.error)}</Callout>
      </>
    );
  }
  const a = app.data;
  return (
    <>
      <PageHeader
        back={back}
        title={
          <span className="flex flex-wrap items-center gap-2">
            {a.name} {a.system && <Badge tone="primary">Built in</Badge>}
          </span>
        }
        description={
          <span className="mt-1 flex flex-wrap items-center gap-2">
            <ProtocolBadge protocol={a.protocol} publicClient={a.public_client} />
            <RiskBadge risk={a.risk_level} />
            <HealthBadge health={a.health} />
            <AppStatusBadge app={a} />
            {a.owner && <span className="text-[13px] text-muted">Owner: {a.owner.name}</span>}
          </span>
        }
      />
      <Tabs
        tabs={TABS.map((t) => (t.value === "entitlements" ? { ...t, count: a.entitlements.length } : t.value === "users" ? { ...t, count: a.users } : t))}
        value={tab}
        onChange={(v) => url.set({ tab: v === "overview" ? null : v })}
      />
      {/* Key on updated data so edit forms start from the saved values. */}
      {tab === "overview" && <OverviewTab app={a} />}
      {tab === "settings" && <SettingsTab key={JSON.stringify([a.name, a.status, a.risk_level, a.owner?.id, a.redirect_uris])} app={a} />}
      {tab === "entitlements" && <EntitlementsTab app={a} />}
      {tab === "users" && <UsersTab app={a} />}
      {tab === "provisioning" && <ProvisioningTab key={`${a.provisioning}-${a.scim_base_url}`} app={a} />}
    </>
  );
}
