"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, FolderTree, KeyRound, Plus, RefreshCw, Send, Trash2, UserCog, Webhook } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { CopyField } from "@/components/copy-field";
import { Dialog } from "@/components/dialog";
import {
  Checklist,
  ConfirmDialog,
  ErrorRow,
  ListSkeleton,
  PersonPicker,
  Tabs,
  type IdentityLite,
} from "@/components/governance-ui";
import { useToast } from "@/components/providers";
import { useOrgKey, useSession } from "@/components/session";
import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Field,
  Input,
  PageHeader,
  Select,
  Table,
  Td,
  Textarea,
  Th,
} from "@/components/ui";
import { api, ApiError, errorMessage } from "@/lib/api";
import { formatDate, timeAgo } from "@/lib/format";
import { WEBHOOK_EVENTS, type Tone } from "@/lib/labels";
import { useUrlState } from "@/lib/use-url-state";

// --- Types --------------------------------------------------------------------------------

type DirectoryKind = "active_directory" | "ldap" | "entra_id" | "google_workspace";
type Directory = {
  id: string;
  kind: DirectoryKind;
  name: string;
  config: Record<string, unknown> & { redirect_uri?: string };
  status: "pending" | "connected" | "error" | string;
  last_sync_at: string | null;
  last_result: (Record<string, unknown> & { ok?: boolean; error?: string }) | null;
  created_at: string;
};
type ServiceAccount = {
  id: string;
  name: string;
  description: string | null;
  client_id: string;
  owner: { id: string; name: string; email: string | null; status?: string } | null;
  status: string;
  rotation_days: number;
  secret_rotated_at: string | null;
  rotation_due: boolean;
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
  token_endpoint: string;
  client_secret?: string;
};
type ApiKey = {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  status: string;
  allowed_ips: string[];
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  secret?: string;
};
type WebhookEndpoint = {
  id: string;
  url: string;
  description: string | null;
  events: string[];
  active: boolean;
  consecutive_failures: number;
  created_at: string;
  last_delivery: { event: string; status: string; response_status: number | null; at: string } | null;
  secret?: string;
};

const DIRECTORY_KINDS: Record<DirectoryKind, { label: string; help: string }> = {
  active_directory: {
    label: "Active Directory",
    help: "Import staff from your Windows domain and let them sign in with their domain password.",
  },
  ldap: { label: "LDAP directory", help: "Import staff from OpenLDAP or another LDAP server." },
  entra_id: {
    label: "Microsoft Entra ID",
    help: "Let staff sign in with their Microsoft 365 work account.",
  },
  google_workspace: {
    label: "Google Workspace",
    help: "Let staff sign in with their Google work account.",
  },
};

const DIR_STATUS: Record<string, { label: string; tone: Tone }> = {
  pending: { label: "Setting up", tone: "info" },
  connected: { label: "Connected", tone: "success" },
  error: { label: "Problem", tone: "critical" },
};

const SCOPE_HELP: Record<string, { label: string; help: string }> = {
  "identities:read": { label: "Read people", help: "See people, roles and applications." },
  "identities:write": {
    label: "Manage people",
    help: "Create, update, suspend and offboard people, e.g. from your HR or payroll system.",
  },
  "access:read": { label: "Read access", help: "See who has which roles and app access." },
  "access:write": { label: "Change access", help: "Assign and remove roles." },
  "audit:read": { label: "Read audit trail", help: "Read audit logs and findings, e.g. for a SIEM." },
  scim: {
    label: "SCIM provisioning",
    help: "For HR systems or Microsoft Entra ID to create and update people in this product automatically.",
  },
};

function isLdap(kind: string) {
  return kind === "active_directory" || kind === "ldap";
}

function SecretOnce({ children }: { children: ReactNode }) {
  return (
    <div className="space-y-3">
      <Callout tone="warning" title="Copy this now">
        For your security it is shown only once. If it is lost, create a new one.
      </Callout>
      {children}
    </div>
  );
}

function SectionHeader({ title, description, action }: { title: string; description: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h2 className="text-[15px] font-semibold">{title}</h2>
        <p className="mt-0.5 max-w-3xl text-[13px] text-muted">{description}</p>
      </div>
      {action}
    </div>
  );
}

// --- Directories --------------------------------------------------------------------------

function DirectoryDialog({ onClose }: { onClose: () => void }) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const [kind, setKind] = useState<DirectoryKind>("active_directory");
  const [name, setName] = useState("");
  const [urlValue, setUrlValue] = useState("ldaps://");
  const [bindDn, setBindDn] = useState("");
  const [usersDn, setUsersDn] = useState("");
  const [userAttr, setUserAttr] = useState("");
  const [startTls, setStartTls] = useState(false);
  const [tenant, setTenant] = useState("");
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<Directory | null>(null);
  const ldap = isLdap(kind);

  const create = useMutation({
    mutationFn: () =>
      api<Directory>("/directories", {
        method: "POST",
        body: ldap
          ? {
              kind,
              name: name.trim(),
              connection_url: urlValue.trim(),
              bind_dn: bindDn.trim(),
              users_dn: usersDn.trim(),
              username_attribute: userAttr.trim() || null,
              start_tls: startTls,
              secret,
            }
          : { kind, name: name.trim(), tenant: tenant.trim(), client_id: clientId.trim(), secret },
      }),
    onSuccess: (d) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "directories"] });
      setCreated(d);
    },
    onError: (err) => {
      if (err instanceof ApiError) setErrors(err.fieldErrors());
    },
  });

  const valid =
    name.trim().length >= 2 &&
    secret &&
    (ldap ? urlValue.trim().length > 8 && bindDn.trim() && usersDn.trim() : tenant.trim() && clientId.trim());

  if (created) {
    const ok = created.status === "connected";
    return (
      <Dialog
        open
        onClose={onClose}
        title={ok ? `${created.name} connected` : "Saved, but the connection failed"}
        footer={<Button onClick={onClose}>Done</Button>}
      >
        <div className="space-y-4 text-sm">
          {!ok && (
            <Callout tone="critical">
              {String(created.last_result?.error ?? "The sign-in service could not reach the directory.")} Check the
              details, delete this connection and add it again.
            </Callout>
          )}
          {ok && isLdap(created.kind) && (
            <p className="text-muted">
              The connection test passed. Use <strong>Sync now</strong> to import staff from the directory.
            </p>
          )}
          {created.config.redirect_uri && (
            <>
              <p className="text-muted">
                One last step: register this redirect URI in{" "}
                {created.kind === "entra_id"
                  ? "the Microsoft Entra admin centre (App registrations → your app → Authentication → Web)"
                  : "the Google Cloud console (APIs & Services → Credentials → your OAuth client → Authorised redirect URIs)"}
                . Sign-in won&apos;t work until you do.
              </p>
              <CopyField label="Redirect URI" value={created.config.redirect_uri} />
            </>
          )}
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      wide
      title="Connect a directory"
      description="Bring in staff from an existing directory, or let them sign in with their work account."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="dir-form" loading={create.isPending} disabled={!valid}>
            Connect
          </Button>
        </>
      }
    >
      <form
        id="dir-form"
        className="space-y-4"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          setErrors({});
          if (valid) create.mutate();
        }}
      >
        {create.isError && <Callout tone="critical">{errorMessage(create.error)}</Callout>}
        <div className="grid gap-2 sm:grid-cols-2">
          {(Object.keys(DIRECTORY_KINDS) as DirectoryKind[]).map((k) => (
            <label
              key={k}
              className={`flex cursor-pointer gap-2.5 rounded-[var(--radius-control)] border p-3 text-sm ${
                kind === k ? "border-primary bg-primary-soft/40" : "border-border"
              }`}
            >
              <input
                type="radio"
                name="dir-kind"
                className="mt-0.5 accent-primary"
                checked={kind === k}
                onChange={() => setKind(k)}
              />
              <span>
                <span className="block font-medium">{DIRECTORY_KINDS[k].label}</span>
                <span className="block text-xs text-muted">{DIRECTORY_KINDS[k].help}</span>
              </span>
            </label>
          ))}
        </div>
        <Field label="Name" htmlFor="dir-name" error={errors.name}>
          <Input
            id="dir-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={ldap ? "e.g. Head office domain" : "e.g. Microsoft 365 sign-in"}
          />
        </Field>
        {ldap ? (
          <>
            <Field
              label="Server address"
              htmlFor="dir-url"
              error={errors.connection_url}
              hint="Use ldaps:// so passwords are encrypted, e.g. ldaps://dc1.bank.local:636"
            >
              <Input id="dir-url" value={urlValue} onChange={(e) => setUrlValue(e.target.value)} />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Bind DN (service account)" htmlFor="dir-bind" error={errors.bind_dn}>
                <Input
                  id="dir-bind"
                  value={bindDn}
                  onChange={(e) => setBindDn(e.target.value)}
                  placeholder="CN=svc-iam,OU=Service,DC=bank,DC=local"
                />
              </Field>
              <Field label="Bind password" htmlFor="dir-secret" error={errors.secret}>
                <Input id="dir-secret" type="password" autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} />
              </Field>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Users DN (where staff accounts are)" htmlFor="dir-users" error={errors.users_dn}>
                <Input
                  id="dir-users"
                  value={usersDn}
                  onChange={(e) => setUsersDn(e.target.value)}
                  placeholder="OU=Staff,DC=bank,DC=local"
                />
              </Field>
              <Field
                label="Username attribute"
                htmlFor="dir-attr"
                optional
                hint={kind === "active_directory" ? "Default: sAMAccountName" : "Default: uid"}
              >
                <Input id="dir-attr" value={userAttr} onChange={(e) => setUserAttr(e.target.value)} />
              </Field>
            </div>
            <label className="flex gap-2.5 text-sm">
              <input
                type="checkbox"
                className="mt-0.5 size-4 accent-primary"
                checked={startTls}
                onChange={(e) => setStartTls(e.target.checked)}
              />
              <span>
                <span className="block font-medium">Use StartTLS</span>
                <span className="block text-muted">Only needed if your server uses ldap:// instead of ldaps://.</span>
              </span>
            </label>
          </>
        ) : (
          <>
            <Field
              label={kind === "entra_id" ? "Tenant ID" : "Workspace domain"}
              htmlFor="dir-tenant"
              error={errors.tenant}
              hint={
                kind === "entra_id"
                  ? "Found in Microsoft Entra admin centre → Overview → Tenant ID."
                  : "Your company's Google domain, e.g. bank.com.gh"
              }
            >
              <Input id="dir-tenant" value={tenant} onChange={(e) => setTenant(e.target.value)} />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Client ID" htmlFor="dir-client" error={errors.client_id}>
                <Input id="dir-client" value={clientId} onChange={(e) => setClientId(e.target.value)} />
              </Field>
              <Field label="Client secret" htmlFor="dir-secret" error={errors.secret}>
                <Input id="dir-secret" type="password" autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} />
              </Field>
            </div>
            <p className="text-[13px] text-subtle">
              After connecting you&apos;ll get a redirect URI to paste into {DIRECTORY_KINDS[kind].label}.
            </p>
          </>
        )}
        <p className="text-xs text-subtle">Passwords and secrets are stored encrypted and never shown again.</p>
      </form>
    </Dialog>
  );
}

function DirectoriesTab() {
  const { can } = useSession();
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const canManage = can("directories.manage");
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<Directory | null>(null);
  const dirs = useQuery({ queryKey: [...orgKey, "directories"], queryFn: () => api<Directory[]>("/directories") });
  const sync = useMutation({
    mutationFn: (id: string) => api<Directory>(`/directories/${id}/sync`, { method: "POST" }),
    onSuccess: (d) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "directories"] });
      const n = Number(d.last_result?.identities_created ?? 0);
      toast("success", `Sync finished. ${n} new ${n === 1 ? "person" : "people"} added.`);
    },
    onError: (err) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "directories"] });
      toast("error", errorMessage(err));
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/directories/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "directories"] });
      toast("success", "Directory disconnected.");
      setDeleting(null);
    },
  });

  return (
    <>
      <SectionHeader
        title="Directories and work-account sign-in"
        description="Connect Active Directory or LDAP to import staff, or Microsoft Entra ID / Google Workspace so staff sign in with their work account."
        action={
          canManage && (
            <Button size="sm" onClick={() => setAdding(true)}>
              <Plus className="size-4" /> Connect directory
            </Button>
          )
        }
      />
      <Card padded={false}>
        {dirs.isPending ? (
          <ListSkeleton />
        ) : dirs.isError ? (
          <ErrorRow error={dirs.error} onRetry={() => dirs.refetch()} />
        ) : (dirs.data ?? []).length === 0 ? (
          <EmptyState
            icon={<FolderTree className="size-5" />}
            title="No directories connected"
            description="Most banks and larger organisations connect their Active Directory so staff are created automatically."
          />
        ) : (
          <ul className="divide-y divide-border">
            {dirs.data!.map((d) => {
              const status = DIR_STATUS[d.status] ?? { label: d.status, tone: "neutral" as Tone };
              const r = d.last_result;
              return (
                <li key={d.id} className="space-y-3 px-5 py-4">
                  <div className="flex flex-wrap items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">
                        {d.name} <Badge tone={status.tone}>{status.label}</Badge>
                      </p>
                      <p className="text-sm text-muted">
                        {DIRECTORY_KINDS[d.kind]?.label ?? d.kind}
                        {isLdap(d.kind) ? ` · ${String(d.config.connection_url ?? "")}` : ` · ${String(d.config.tenant ?? "")}`}
                      </p>
                      <p className="text-xs text-subtle">
                        {isLdap(d.kind)
                          ? d.last_sync_at
                            ? `Last synced ${timeAgo(d.last_sync_at).toLowerCase()}${
                                r?.identities_created !== undefined ? ` · ${String(r.identities_created)} new people` : ""
                              }`
                            : "Not synced yet"
                          : "Sign-in federation"}
                      </p>
                      {r && r.ok === false && r.error && (
                        <p className="mt-1 text-xs text-critical-text">{String(r.error)}</p>
                      )}
                    </div>
                    {canManage && (
                      <div className="flex gap-1.5">
                        {isLdap(d.kind) && d.status !== "pending" && (
                          <Button
                            size="sm"
                            variant="secondary"
                            loading={sync.isPending && sync.variables === d.id}
                            onClick={() => sync.mutate(d.id)}
                          >
                            <RefreshCw className="size-4" /> Sync now
                          </Button>
                        )}
                        <Button size="sm" variant="ghost" onClick={() => setDeleting(d)} aria-label={`Disconnect ${d.name}`}>
                          <Trash2 className="size-4" />
                        </Button>
                      </div>
                    )}
                  </div>
                  {d.config.redirect_uri && (
                    <div className="max-w-2xl">
                      <CopyField label="Redirect URI to register" value={d.config.redirect_uri} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      {adding && <DirectoryDialog onClose={() => setAdding(false)} />}
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => {
          setDeleting(null);
          remove.reset();
        }}
        title={`Disconnect ${deleting?.name ?? "directory"}?`}
        confirmLabel="Disconnect"
        danger
        loading={remove.isPending}
        error={remove.isError ? remove.error : undefined}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
      >
        <p>
          {deleting && isLdap(deleting.kind)
            ? "People already imported stay in the directory, but they can no longer sign in with their domain password and changes stop syncing."
            : "Staff can no longer sign in with this work account. Their identities are kept."}
        </p>
      </ConfirmDialog>
    </>
  );
}

// --- Service accounts ---------------------------------------------------------------------

function SecretResult({ account, onClose, title }: { account: ServiceAccount; onClose: () => void; title: string }) {
  return (
    <Dialog open onClose={onClose} title={title} footer={<Button onClick={onClose}>I&apos;ve saved it</Button>}>
      <SecretOnce>
        <CopyField label="Client ID" value={account.client_id} />
        {account.client_secret && <CopyField label="Client secret" value={account.client_secret} />}
        <CopyField label="Token endpoint" value={account.token_endpoint} />
        <p className="text-[13px] text-muted">
          The system gets an access token by sending the client ID and secret to the token endpoint with{" "}
          <code className="rounded bg-surface-2 px-1">grant_type=client_credentials</code>.
        </p>
      </SecretOnce>
    </Dialog>
  );
}

function ServiceAccountDialog({ onClose }: { onClose: () => void }) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [owner, setOwner] = useState<IdentityLite | null>(null);
  const [rotation, setRotation] = useState("90");
  const [expires, setExpires] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<ServiceAccount | null>(null);
  const create = useMutation({
    mutationFn: () =>
      api<ServiceAccount>("/service-accounts", {
        method: "POST",
        body: {
          name: name.trim(),
          description: description.trim() || null,
          owner_identity_id: owner!.id,
          rotation_days: Number(rotation) || 90,
          expires_in_days: expires ? Number(expires) : null,
        },
      }),
    onSuccess: (s) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "service-accounts"] });
      setCreated(s);
    },
    onError: (err) => {
      if (err instanceof ApiError) setErrors(err.fieldErrors());
    },
  });
  if (created) return <SecretResult account={created} onClose={onClose} title={`${created.name} created`} />;
  const valid = name.trim().length >= 2 && owner;
  return (
    <Dialog
      open
      onClose={onClose}
      title="New service account"
      description="A sign-in for another system (not a person), e.g. a core banking job that reads staff lists."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="sa-form" loading={create.isPending} disabled={!valid}>
            Create
          </Button>
        </>
      }
    >
      <form
        id="sa-form"
        className="space-y-4"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          setErrors({});
          if (valid) create.mutate();
        }}
      >
        {create.isError && <Callout tone="critical">{errorMessage(create.error)}</Callout>}
        <Field label="Name" htmlFor="sa-name" error={errors.name}>
          <Input id="sa-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Payroll sync" />
        </Field>
        <Field label="What is it for?" htmlFor="sa-desc" optional>
          <Textarea id="sa-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={400} />
        </Field>
        <Field
          label="Owner"
          htmlFor="sa-owner"
          error={errors.owner_identity_id}
          hint="The person responsible. They are reminded when the secret is due for rotation."
        >
          <PersonPicker id="sa-owner" value={owner} onChange={setOwner} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Rotate the secret every (days)" htmlFor="sa-rot" error={errors.rotation_days}>
            <Input id="sa-rot" type="number" inputMode="numeric" min={7} max={730} value={rotation} onChange={(e) => setRotation(e.target.value)} />
          </Field>
          <Field label="Expires after (days)" htmlFor="sa-exp" optional error={errors.expires_in_days}>
            <Input id="sa-exp" type="number" inputMode="numeric" min={1} max={1825} value={expires} onChange={(e) => setExpires(e.target.value)} />
          </Field>
        </div>
      </form>
    </Dialog>
  );
}

function OwnerDialog({ account, onClose }: { account: ServiceAccount; onClose: () => void }) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [owner, setOwner] = useState<IdentityLite | null>(null);
  const change = useMutation({
    mutationFn: () =>
      api<ServiceAccount>(`/service-accounts/${account.id}/owner`, {
        method: "PUT",
        body: { owner_identity_id: owner!.id },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "service-accounts"] });
      toast("success", "Owner changed.");
      onClose();
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Change owner of ${account.name}`}
      description={account.owner ? `Currently owned by ${account.owner.name}.` : "This account has no owner."}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => change.mutate()} loading={change.isPending} disabled={!owner}>
            Change owner
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {change.isError && <Callout tone="critical">{errorMessage(change.error)}</Callout>}
        <Field label="New owner" htmlFor="sa-new-owner">
          <PersonPicker id="sa-new-owner" value={owner} onChange={setOwner} />
        </Field>
      </div>
    </Dialog>
  );
}

function ServiceAccountsTab() {
  const { can } = useSession();
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const canManage = can("service_accounts.manage");
  const [adding, setAdding] = useState(false);
  const [confirm, setConfirm] = useState<{ action: "rotate" | "disable"; account: ServiceAccount } | null>(null);
  const [rotated, setRotated] = useState<ServiceAccount | null>(null);
  const [owning, setOwning] = useState<ServiceAccount | null>(null);
  const list = useQuery({
    queryKey: [...orgKey, "service-accounts"],
    queryFn: () => api<ServiceAccount[]>("/service-accounts"),
  });
  const act = useMutation({
    mutationFn: ({ action, account }: { action: "rotate" | "disable"; account: ServiceAccount }) =>
      api<ServiceAccount>(`/service-accounts/${account.id}/${action}`, { method: "POST" }),
    onSuccess: (s, { action }) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "service-accounts"] });
      setConfirm(null);
      if (action === "rotate") setRotated(s);
      else toast("success", `${s.name} disabled. It can no longer get tokens.`);
    },
  });

  return (
    <>
      <SectionHeader
        title="Service accounts"
        description="Sign-ins for other systems, using the OAuth client-credentials flow. Each has a named owner and a secret that should be rotated regularly."
        action={
          canManage && (
            <Button size="sm" onClick={() => setAdding(true)}>
              <Plus className="size-4" /> New service account
            </Button>
          )
        }
      />
      <Card padded={false}>
        {list.isPending ? (
          <ListSkeleton />
        ) : list.isError ? (
          <ErrorRow error={list.error} onRetry={() => list.refetch()} />
        ) : (list.data ?? []).length === 0 ? (
          <EmptyState
            icon={<Bot className="size-5" />}
            title="No service accounts"
            description="Create one when another system needs to call your applications or this product."
          />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Name</Th>
                <Th>Owner</Th>
                <Th>Secret</Th>
                <Th>Last used</Th>
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {list.data!.map((s) => (
                <tr key={s.id} className={s.status === "disabled" ? "opacity-60" : undefined}>
                  <Td>
                    <p className="font-medium">
                      {s.name} {s.status === "disabled" && <Badge>Disabled</Badge>}
                    </p>
                    <p className="font-mono text-xs text-subtle">{s.client_id}</p>
                    {s.expires_at && <p className="text-xs text-subtle">Expires {formatDate(s.expires_at)}</p>}
                  </Td>
                  <Td className="text-sm">
                    {s.owner ? (
                      <>
                        {s.owner.name}
                        {s.owner.status === "deactivated" && (
                          <Badge tone="warning" className="ml-1.5">
                            Owner has left
                          </Badge>
                        )}
                      </>
                    ) : (
                      <Badge tone="warning">No owner</Badge>
                    )}
                  </Td>
                  <Td className="text-sm">
                    {s.rotation_due ? (
                      <Badge tone="warning">Rotation due</Badge>
                    ) : (
                      <span className="text-muted">Rotated {formatDate(s.secret_rotated_at ?? s.created_at)}</span>
                    )}
                    <p className="text-xs text-subtle">Every {s.rotation_days} days</p>
                  </Td>
                  <Td className="text-sm text-muted">{timeAgo(s.last_used_at)}</Td>
                  <Td className="text-right">
                    {canManage && s.status !== "disabled" && (
                      <div className="flex justify-end gap-1">
                        <Button size="sm" variant="secondary" onClick={() => setConfirm({ action: "rotate", account: s })}>
                          <RefreshCw className="size-4" /> Rotate
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setOwning(s)} title="Change owner">
                          <UserCog className="size-4" />
                          <span className="sr-only">Change owner</span>
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setConfirm({ action: "disable", account: s })}>
                          Disable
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
      {adding && <ServiceAccountDialog onClose={() => setAdding(false)} />}
      {owning && <OwnerDialog account={owning} onClose={() => setOwning(null)} />}
      {rotated && <SecretResult account={rotated} onClose={() => setRotated(null)} title="New secret created" />}
      <ConfirmDialog
        open={confirm !== null}
        onClose={() => {
          setConfirm(null);
          act.reset();
        }}
        title={
          confirm?.action === "rotate" ? `Rotate the secret for ${confirm.account.name}?` : `Disable ${confirm?.account.name}?`
        }
        confirmLabel={confirm?.action === "rotate" ? "Rotate secret" : "Disable"}
        danger={confirm?.action === "disable"}
        loading={act.isPending}
        error={act.isError ? act.error : undefined}
        onConfirm={() => confirm && act.mutate(confirm)}
      >
        <p>
          {confirm?.action === "rotate"
            ? "The old secret stops working immediately. Update the system that uses it with the new secret straight away."
            : "The system using this account can no longer get tokens. Anything relying on it will stop working."}
        </p>
      </ConfirmDialog>
    </>
  );
}

// --- API keys -----------------------------------------------------------------------------

function scimUrl() {
  return typeof window === "undefined" ? "/api/v1/scim/v2" : `${window.location.origin}/api/v1/scim/v2`;
}

function ApiKeyDialog({ scopes, onClose }: { scopes: string[]; onClose: () => void }) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [expiry, setExpiry] = useState("365");
  const [ips, setIps] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<ApiKey | null>(null);
  const create = useMutation({
    mutationFn: () =>
      api<ApiKey>("/api-keys", {
        method: "POST",
        body: {
          name: name.trim(),
          scopes: selected,
          expires_in_days: expiry ? Number(expiry) : null,
          allowed_ips: ips
            .split(/[\s,]+/)
            .map((s) => s.trim())
            .filter(Boolean),
        },
      }),
    onSuccess: (k) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "api-keys"] });
      setCreated(k);
    },
    onError: (err) => {
      if (err instanceof ApiError) setErrors(err.fieldErrors());
    },
  });

  if (created) {
    return (
      <Dialog open onClose={onClose} title={`${created.name} created`} footer={<Button onClick={onClose}>I&apos;ve saved it</Button>}>
        <SecretOnce>
          <CopyField label="API key" value={created.secret ?? ""} />
          <p className="text-[13px] text-muted">
            Send it in the <code className="rounded bg-surface-2 px-1">Authorization: Bearer …</code> header.
          </p>
          {created.scopes.includes("scim") && <CopyField label="SCIM base URL" value={scimUrl()} />}
        </SecretOnce>
      </Dialog>
    );
  }

  const valid = name.trim().length >= 2 && selected.length > 0;
  return (
    <Dialog
      open
      onClose={onClose}
      wide
      title="New API key"
      description="Lets another system use this product's API. Give it only the permissions it needs."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="key-form" loading={create.isPending} disabled={!valid}>
            Create key
          </Button>
        </>
      }
    >
      <form
        id="key-form"
        className="space-y-4"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          setErrors({});
          if (valid) create.mutate();
        }}
      >
        {create.isError && <Callout tone="critical">{errorMessage(create.error)}</Callout>}
        <Field label="Name" htmlFor="key-name" error={errors.name}>
          <Input id="key-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. HR system (SCIM)" />
        </Field>
        <div>
          <p className="mb-1.5 text-sm font-medium">What may it do?</p>
          <Checklist
            name="scopes"
            value={selected}
            onChange={setSelected}
            options={scopes.map((s) => ({
              value: s,
              label: SCOPE_HELP[s]?.label ?? s,
              help: SCOPE_HELP[s] ? `${SCOPE_HELP[s].help} (${s})` : undefined,
            }))}
          />
          {errors.scopes && <p className="mt-1 text-[13px] text-critical-text">{errors.scopes}</p>}
        </div>
        {selected.includes("scim") && (
          <Callout tone="info">
            Point your HR system or Microsoft Entra ID provisioning at <strong>{scimUrl()}</strong> and use this key
            as the secret token.
          </Callout>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Expires after" htmlFor="key-exp">
            <Select id="key-exp" value={expiry} onChange={(e) => setExpiry(e.target.value)}>
              <option value="30">30 days</option>
              <option value="90">90 days</option>
              <option value="180">6 months</option>
              <option value="365">1 year</option>
              <option value="730">2 years</option>
            </Select>
          </Field>
          <Field
            label="Allowed IP addresses"
            htmlFor="key-ips"
            optional
            error={errors.allowed_ips}
            hint="One per line, e.g. 41.66.200.10 or 10.0.0.0/24. Leave empty to allow any address."
          >
            <Textarea id="key-ips" value={ips} onChange={(e) => setIps(e.target.value)} className="min-h-16 font-mono text-[13px]" />
          </Field>
        </div>
      </form>
    </Dialog>
  );
}

function ApiKeysTab() {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const keys = useQuery({
    queryKey: [...orgKey, "api-keys"],
    queryFn: () => api<{ scopes: string[]; keys: ApiKey[] }>("/api-keys"),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api<ApiKey>(`/api-keys/${id}`, { method: "DELETE" }),
    onSuccess: (k) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "api-keys"] });
      toast("success", `${k.name} revoked.`);
      setRevoking(null);
    },
  });
  const rows = keys.data?.keys ?? [];

  return (
    <>
      <SectionHeader
        title="API keys"
        description="For your own systems to read or change people and access through the API, including SCIM provisioning from HR systems."
        action={
          <Button size="sm" onClick={() => setAdding(true)} disabled={!keys.data}>
            <Plus className="size-4" /> New API key
          </Button>
        }
      />
      <div className="mb-4">
        <Callout tone="info" title="SCIM provisioning">
          HR systems and Microsoft Entra ID can create, update and offboard people here automatically. Create a key
          with the <strong>SCIM provisioning</strong> permission and use this base URL:
          <div className="mt-2 max-w-xl">
            <CopyField label="SCIM base URL" value={scimUrl()} />
          </div>
        </Callout>
      </div>
      <Card padded={false}>
        {keys.isPending ? (
          <ListSkeleton />
        ) : keys.isError ? (
          <ErrorRow error={keys.error} onRetry={() => keys.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState icon={<KeyRound className="size-5" />} title="No API keys" description="Create one for each system that needs access." />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Name</Th>
                <Th>Permissions</Th>
                <Th>Allowed from</Th>
                <Th>Last used</Th>
                <Th>Expires</Th>
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((k) => {
                const revoked = k.status !== "active";
                return (
                  <tr key={k.id} className={revoked ? "opacity-60" : undefined}>
                    <Td>
                      <p className="font-medium">
                        {k.name} {revoked && <Badge>{k.status === "revoked" ? "Revoked" : k.status}</Badge>}
                      </p>
                      <p className="font-mono text-xs text-subtle">{k.prefix}…</p>
                    </Td>
                    <Td>
                      <div className="flex max-w-64 flex-wrap gap-1">
                        {k.scopes.map((s) => (
                          <Badge key={s} tone={s === "scim" || s.endsWith(":write") ? "warning" : "neutral"}>
                            {SCOPE_HELP[s]?.label ?? s}
                          </Badge>
                        ))}
                      </div>
                    </Td>
                    <Td className="text-[13px] text-muted">{k.allowed_ips.length ? k.allowed_ips.join(", ") : "Anywhere"}</Td>
                    <Td className="text-sm text-muted">{timeAgo(k.last_used_at)}</Td>
                    <Td className="text-sm whitespace-nowrap text-muted">{k.expires_at ? formatDate(k.expires_at) : "Never"}</Td>
                    <Td className="text-right">
                      {!revoked && (
                        <Button size="sm" variant="ghost" onClick={() => setRevoking(k)}>
                          Revoke
                        </Button>
                      )}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>
      {adding && keys.data && <ApiKeyDialog scopes={keys.data.scopes} onClose={() => setAdding(false)} />}
      <ConfirmDialog
        open={revoking !== null}
        onClose={() => {
          setRevoking(null);
          revoke.reset();
        }}
        title={`Revoke ${revoking?.name ?? "this key"}?`}
        confirmLabel="Revoke key"
        danger
        loading={revoke.isPending}
        error={revoke.isError ? revoke.error : undefined}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
      >
        <p>The key stops working immediately. This can&apos;t be undone; create a new key if you need one.</p>
      </ConfirmDialog>
    </>
  );
}

// --- Webhooks -----------------------------------------------------------------------------

function WebhookDialog({ events, onClose }: { events: string[]; onClose: () => void }) {
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const [urlValue, setUrlValue] = useState("https://");
  const [description, setDescription] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<WebhookEndpoint | null>(null);
  const create = useMutation({
    mutationFn: () =>
      api<WebhookEndpoint>("/webhooks", {
        method: "POST",
        body: { url: urlValue.trim(), description: description.trim() || null, events: selected },
      }),
    onSuccess: (w) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "webhooks"] });
      setCreated(w);
    },
    onError: (err) => {
      if (err instanceof ApiError) setErrors(err.fieldErrors());
    },
  });

  if (created) {
    return (
      <Dialog open onClose={onClose} title="Webhook added" footer={<Button onClick={onClose}>I&apos;ve saved it</Button>}>
        <SecretOnce>
          <CopyField label="Signing secret" value={created.secret ?? ""} />
          <p className="text-[13px] text-muted">
            Every delivery carries an <code className="rounded bg-surface-2 px-1">X-IAM-Signature: t=…,v1=…</code>{" "}
            header. Compute an HMAC-SHA256 of <code className="rounded bg-surface-2 px-1">t.body</code> with this
            secret and compare it with <code>v1</code> to be sure the message came from us.
          </p>
        </SecretOnce>
      </Dialog>
    );
  }

  const options = WEBHOOK_EVENTS.filter((e) => events.includes(e.value)).map((e) => ({
    value: e.value,
    label: e.label,
    help: e.value,
  }));
  const valid = /^https?:\/\/.+/.test(urlValue.trim()) && selected.length > 0;
  return (
    <Dialog
      open
      onClose={onClose}
      wide
      title="Add a webhook"
      description="We send a signed message to your system whenever one of these things happens."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="hook-form" loading={create.isPending} disabled={!valid}>
            Add webhook
          </Button>
        </>
      }
    >
      <form
        id="hook-form"
        className="space-y-4"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          setErrors({});
          if (valid) create.mutate();
        }}
      >
        {create.isError && <Callout tone="critical">{errorMessage(create.error)}</Callout>}
        <Field label="Address (URL)" htmlFor="hook-url" error={errors.url} hint="Must be reachable from the internet. Use https://.">
          <Input id="hook-url" type="url" value={urlValue} onChange={(e) => setUrlValue(e.target.value)} />
        </Field>
        <Field label="Description" htmlFor="hook-desc" optional>
          <Input id="hook-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={200} placeholder="e.g. SIEM alerts" />
        </Field>
        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <p className="text-sm font-medium">Events</p>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setSelected(selected.length === options.length ? [] : options.map((o) => o.value))}
            >
              {selected.length === options.length ? "Clear all" : "Select all"}
            </Button>
          </div>
          <Checklist name="events" value={selected} onChange={setSelected} options={options} />
          {errors.events && <p className="mt-1 text-[13px] text-critical-text">{errors.events}</p>}
        </div>
      </form>
    </Dialog>
  );
}

function WebhooksTab() {
  const { can } = useSession();
  const orgKey = useOrgKey();
  const queryClient = useQueryClient();
  const toast = useToast();
  const canManage = can("applications.manage");
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<WebhookEndpoint | null>(null);
  const hooks = useQuery({
    queryKey: [...orgKey, "webhooks"],
    queryFn: () => api<{ events: string[]; webhooks: WebhookEndpoint[] }>("/webhooks"),
  });
  const test = useMutation({
    mutationFn: (id: string) =>
      api<{ delivered: boolean; response_status: number | null; error: string | null }>(`/webhooks/${id}/test`, {
        method: "POST",
      }),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "webhooks"] });
      if (res.delivered) toast("success", `Test delivered (your system answered ${res.response_status}).`);
      else
        toast(
          "error",
          `Test failed${res.response_status ? ` (your system answered ${res.response_status})` : ""}${
            res.error ? `: ${res.error}` : "."
          }`,
        );
    },
    onError: (err) => toast("error", errorMessage(err)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/webhooks/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "webhooks"] });
      toast("success", "Webhook removed.");
      setDeleting(null);
    },
  });
  const rows = hooks.data?.webhooks ?? [];
  const label = (e: string) => WEBHOOK_EVENTS.find((x) => x.value === e)?.label ?? e;

  return (
    <>
      <SectionHeader
        title="Webhooks"
        description={
          <>
            Tell your other systems (HR, SIEM, ticketing) when people join, move or leave, or when access changes.
            Messages are signed with the <code className="rounded bg-surface-2 px-1">X-IAM-Signature</code> header (
            <code>t=…,v1=…</code>).
          </>
        }
        action={
          canManage && (
            <Button size="sm" onClick={() => setAdding(true)} disabled={!hooks.data}>
              <Plus className="size-4" /> Add webhook
            </Button>
          )
        }
      />
      <Card padded={false}>
        {hooks.isPending ? (
          <ListSkeleton />
        ) : hooks.isError ? (
          <ErrorRow error={hooks.error} onRetry={() => hooks.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState icon={<Webhook className="size-5" />} title="No webhooks" description="Add one to keep other systems in step." />
        ) : (
          <ul className="divide-y divide-border">
            {rows.map((w) => (
              <li key={w.id} className="flex flex-wrap items-start gap-3 px-5 py-4">
                <div className="min-w-0 flex-1">
                  <p className="font-mono text-sm break-all">{w.url}</p>
                  {w.description && <p className="text-sm text-muted">{w.description}</p>}
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {w.events.map((e) => (
                      <Badge key={e}>{label(e)}</Badge>
                    ))}
                  </div>
                  <p className="mt-1.5 text-xs text-subtle">
                    {w.last_delivery
                      ? `Last delivery ${timeAgo(w.last_delivery.at).toLowerCase()}: ${w.last_delivery.status}${
                          w.last_delivery.response_status ? ` (${w.last_delivery.response_status})` : ""
                        }`
                      : "Nothing delivered yet"}
                    {w.consecutive_failures > 0 && ` · ${w.consecutive_failures} failures in a row`}
                    {!w.active && " · Paused after repeated failures"}
                  </p>
                </div>
                {canManage && (
                  <div className="flex gap-1">
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={test.isPending && test.variables === w.id}
                      onClick={() => test.mutate(w.id)}
                    >
                      <Send className="size-4" /> Send test
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setDeleting(w)} aria-label="Remove webhook">
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      {adding && hooks.data && <WebhookDialog events={hooks.data.events} onClose={() => setAdding(false)} />}
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => {
          setDeleting(null);
          remove.reset();
        }}
        title="Remove this webhook?"
        confirmLabel="Remove"
        danger
        loading={remove.isPending}
        error={remove.isError ? remove.error : undefined}
        onConfirm={() => deleting && remove.mutate(deleting.id)}
      >
        <p>We stop sending messages to {deleting?.url} straight away.</p>
      </ConfirmDialog>
    </>
  );
}

// --- Page ---------------------------------------------------------------------------------

export default function IntegrationsPage() {
  const { can } = useSession();
  const url = useUrlState();
  const canKeys = can("api_keys.manage");
  const requested = url.get("tab") || "directories";
  const tab = requested === "api-keys" && !canKeys ? "directories" : requested;

  return (
    <>
      <PageHeader
        title="Integrations"
        description="Connect your directories, other systems and automation to this product."
      />
      <Tabs
        label="Integration types"
        value={tab}
        onChange={(v) => url.set({ tab: v === "directories" ? null : v })}
        tabs={[
          { value: "directories", label: "Directories" },
          { value: "service-accounts", label: "Service accounts" },
          { value: "api-keys", label: "API keys", hidden: !canKeys },
          { value: "webhooks", label: "Webhooks" },
        ]}
      />
      {tab === "service-accounts" ? (
        <ServiceAccountsTab />
      ) : tab === "api-keys" ? (
        <ApiKeysTab />
      ) : tab === "webhooks" ? (
        <WebhooksTab />
      ) : (
        <DirectoriesTab />
      )}
    </>
  );
}
