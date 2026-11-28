"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AppWindow, ChevronLeft, Globe, Link2, Lock, Plus, ShieldCheck, Smartphone, Users } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import {
  apiFieldErrors,
  AppStatusBadge,
  checkUri,
  checkUris,
  ConnectionDetails,
  HealthBadge,
  IdentityPicker,
  ProtocolBadge,
  provisioningLabel,
  RiskBadge,
  SecretOnce,
  splitLines,
  Toggle,
  type AppDetail,
  type AppSummary,
  type IdentityRef,
} from "@/components/apps-ui";
import { Dialog } from "@/components/dialog";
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
import { APP_RISK } from "@/lib/labels";

type Kind = "oidc" | "saml" | "bookmark";

const KINDS: { value: Kind; title: string; body: string; icon: ReactNode }[] = [
  {
    value: "oidc",
    title: "OpenID Connect",
    body: "Modern web or mobile apps. People sign in once with their work account. Best choice when the app supports it.",
    icon: <Globe className="size-5" />,
  },
  {
    value: "saml",
    title: "SAML 2.0",
    body: "Older or enterprise software (HR, ERP, core banking portals) that asks for an entity ID and ACS URL.",
    icon: <ShieldCheck className="size-5" />,
  },
  {
    value: "bookmark",
    title: "Link only",
    body: "Apps without single sign-on. People open it from their portal, and who has access is still tracked here.",
    icon: <Link2 className="size-5" />,
  },
];

function KindCard({ kind, onPick }: { kind: (typeof KINDS)[number]; onPick: () => void }) {
  return (
    <button
      type="button"
      onClick={onPick}
      className="flex w-full items-start gap-3 rounded-[var(--radius-card)] border border-border p-4 text-left transition-colors hover:border-primary hover:bg-primary-soft/40"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary-text">
        {kind.icon}
      </span>
      <span>
        <span className="block font-medium">{kind.title}</span>
        <span className="mt-0.5 block text-[13px] text-muted">{kind.body}</span>
      </span>
    </button>
  );
}

function AddApplicationDialog({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const router = useRouter();
  const [kind, setKind] = useState<Kind | null>(null);
  const [created, setCreated] = useState<AppDetail | null>(null);

  // Shared fields
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [launchUrl, setLaunchUrl] = useState("");
  const [risk, setRisk] = useState("standard");
  const [assignment, setAssignment] = useState<"assigned" | "open">("assigned");
  const [owner, setOwner] = useState<IdentityRef | null>(null);
  // OIDC
  const [publicClient, setPublicClient] = useState(false);
  const [redirects, setRedirects] = useState("");
  const [logoutRedirects, setLogoutRedirects] = useState("");
  const [origins, setOrigins] = useState("");
  // SAML
  const [entityId, setEntityId] = useState("");
  const [acsUrl, setAcsUrl] = useState("");
  const [nameIdFormat, setNameIdFormat] = useState("email");

  const [errors, setErrors] = useState<Record<string, string>>({});

  function validate(): Record<string, string> {
    const e: Record<string, string> = {};
    if (name.trim().length < 2) e.name = "Enter a name of at least 2 characters.";
    if (kind === "oidc") {
      const list = splitLines(redirects);
      if (list.length === 0) e.redirect_uris = "Add at least one exact redirect address.";
      else {
        const bad = checkUris(list);
        if (bad) e.redirect_uris = bad;
      }
      const lo = checkUris(splitLines(logoutRedirects));
      if (lo) e.post_logout_redirect_uris = lo;
      const or = checkUris(splitLines(origins), false);
      if (or) e.web_origins = or;
    }
    if (kind === "saml") {
      if (!entityId.trim()) e.saml_entity_id = "Enter the entity ID the application gave you.";
      if (!acsUrl.trim()) e.saml_acs_url = "Enter the ACS URL the application gave you.";
      else {
        const bad = checkUri(acsUrl, false);
        if (bad) e.saml_acs_url = bad;
      }
    }
    if (kind === "bookmark" && !launchUrl.trim()) e.launch_url = "Enter the address people open.";
    if (launchUrl.trim()) {
      const bad = checkUri(launchUrl, false);
      if (bad) e.launch_url = bad;
    }
    return e;
  }

  const create = useMutation({
    mutationFn: () =>
      api<AppDetail>("/applications", {
        method: "POST",
        body: {
          name: name.trim(),
          description: description.trim() || null,
          protocol: kind,
          public_client: kind === "oidc" ? publicClient : false,
          redirect_uris: kind === "oidc" ? splitLines(redirects) : [],
          post_logout_redirect_uris: kind === "oidc" ? splitLines(logoutRedirects) : [],
          web_origins: kind === "oidc" ? splitLines(origins) : [],
          saml_entity_id: kind === "saml" ? entityId.trim() : null,
          saml_acs_url: kind === "saml" ? acsUrl.trim() : null,
          saml_name_id_format: nameIdFormat,
          launch_url: launchUrl.trim() || null,
          risk_level: risk,
          assignment,
          owner_identity_id: owner?.id ?? null,
        },
      }),
    onSuccess: (app) => {
      queryClient.invalidateQueries({ queryKey: [...orgKey, "applications"] });
      setCreated(app);
    },
    onError: (err) => setErrors(apiFieldErrors(err)),
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    const v = validate();
    setErrors(v);
    if (Object.keys(v).length === 0) create.mutate();
  }

  const title = created
    ? `${created.name} is registered`
    : kind
      ? `Add ${KINDS.find((k) => k.value === kind)?.title} application`
      : "Add an application";

  return (
    <Dialog
      open
      onClose={onClose}
      wide
      title={title}
      description={
        created
          ? "Give these details to the team that runs the application."
          : kind
            ? undefined
            : "How does this application let people sign in?"
      }
      footer={
        created ? (
          <>
            <Button variant="secondary" onClick={onClose}>
              Close
            </Button>
            <Button onClick={() => router.push(`/applications/${created.id}`)}>Open application</Button>
          </>
        ) : kind ? (
          <>
            <Button variant="secondary" onClick={() => setKind(null)}>
              <ChevronLeft className="size-4" /> Back
            </Button>
            <Button type="submit" form="add-app-form" loading={create.isPending}>
              Register application
            </Button>
          </>
        ) : (
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
        )
      }
    >
      {created ? (
        <div className="space-y-5">
          {created.engine_state === "error" && (
            <Callout tone="critical" title="Saved, but the sign-in service did not register it">
              {created.last_test_result?.error ?? "Open the application and save it again, or test the connection."}
            </Callout>
          )}
          {created.client_secret && <SecretOnce value={created.client_secret} />}
          <ConnectionDetails app={created} />
          {created.protocol !== "bookmark" && (
            <p className="text-sm text-muted">
              Next: add entitlements (what people can do in the app) and choose who gets access.
            </p>
          )}
        </div>
      ) : !kind ? (
        <div className="space-y-3">
          {KINDS.map((k) => (
            <KindCard key={k.value} kind={k} onPick={() => setKind(k.value)} />
          ))}
        </div>
      ) : (
        <form id="add-app-form" className="space-y-4" noValidate onSubmit={submit}>
          {create.isError && <Callout tone="critical">{errorMessage(create.error)}</Callout>}
          <Field label="Name" htmlFor="app-name" error={errors.name} hint="What people see in their portal.">
            <Input id="app-name" value={name} onChange={(e) => setName(e.target.value)} invalid={!!errors.name} />
          </Field>
          <Field label="Description" htmlFor="app-desc" optional error={errors.description}>
            <Textarea id="app-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={400} />
          </Field>

          {kind === "oidc" && (
            <div className="space-y-4 rounded-[var(--radius-control)] border border-border p-4">
              <div className="grid gap-2 sm:grid-cols-2">
                {[
                  { pub: false, icon: <Lock className="size-4" />, t: "Web app with a server", b: "Keeps a client secret safely on its server." },
                  { pub: true, icon: <Smartphone className="size-4" />, t: "Mobile or single-page app", b: "Runs on the device, so it uses PKCE and no secret." },
                ].map((o) => (
                  <button
                    key={String(o.pub)}
                    type="button"
                    onClick={() => setPublicClient(o.pub)}
                    aria-pressed={publicClient === o.pub}
                    className={cn(
                      "rounded-[var(--radius-control)] border p-3 text-left text-sm",
                      publicClient === o.pub ? "border-primary bg-primary-soft/50" : "border-border hover:bg-surface-2",
                    )}
                  >
                    <span className="flex items-center gap-2 font-medium">
                      {o.icon} {o.t}
                    </span>
                    <span className="mt-0.5 block text-[13px] text-muted">{o.b}</span>
                  </button>
                ))}
              </div>
              <Toggle
                label="Public client (PKCE, no secret)"
                help="Turn on for mobile apps and apps that run fully in the browser."
                checked={publicClient}
                onChange={setPublicClient}
              />
              <Field
                label="Redirect addresses"
                htmlFor="app-redirects"
                error={errors.redirect_uris}
                hint="One per line. Exact addresses only, no wildcards (*). Use https, http://localhost for testing, or an app scheme like com.example.app:/callback."
              >
                <Textarea
                  id="app-redirects"
                  value={redirects}
                  onChange={(e) => setRedirects(e.target.value)}
                  placeholder="https://payroll.example.com.gh/auth/callback"
                  invalid={!!errors.redirect_uris}
                  className="font-mono text-[13px]"
                />
              </Field>
              <Field
                label="After sign-out, send people to"
                htmlFor="app-logout"
                optional
                error={errors.post_logout_redirect_uris}
                hint="One per line, same rules as redirect addresses."
              >
                <Textarea
                  id="app-logout"
                  value={logoutRedirects}
                  onChange={(e) => setLogoutRedirects(e.target.value)}
                  placeholder="https://payroll.example.com.gh/"
                  className="font-mono text-[13px]"
                />
              </Field>
              <Field
                label="Web origins"
                htmlFor="app-origins"
                optional
                error={errors.web_origins}
                hint="Only for apps that call the sign-in service from the browser. One per line, e.g. https://app.example.com."
              >
                <Textarea
                  id="app-origins"
                  value={origins}
                  onChange={(e) => setOrigins(e.target.value)}
                  className="min-h-14 font-mono text-[13px]"
                />
              </Field>
            </div>
          )}

          {kind === "saml" && (
            <div className="space-y-4 rounded-[var(--radius-control)] border border-border p-4">
              <p className="text-[13px] text-muted">
                Find these in the application&apos;s single sign-on (SAML) settings. It may call them &ldquo;SP entity ID&rdquo;
                and &ldquo;Assertion Consumer Service URL&rdquo;.
              </p>
              <Field label="Entity ID" htmlFor="app-entity" error={errors.saml_entity_id}>
                <Input
                  id="app-entity"
                  value={entityId}
                  onChange={(e) => setEntityId(e.target.value)}
                  placeholder="https://hr.example.com/saml/metadata"
                  invalid={!!errors.saml_entity_id}
                />
              </Field>
              <Field label="ACS URL" htmlFor="app-acs" error={errors.saml_acs_url}>
                <Input
                  id="app-acs"
                  value={acsUrl}
                  onChange={(e) => setAcsUrl(e.target.value)}
                  placeholder="https://hr.example.com/saml/acs"
                  invalid={!!errors.saml_acs_url}
                />
              </Field>
              <Field label="Identify people by" htmlFor="app-nameid">
                <Select id="app-nameid" value={nameIdFormat} onChange={(e) => setNameIdFormat(e.target.value)}>
                  <option value="email">Email address</option>
                  <option value="username">Username</option>
                  <option value="persistent">A permanent ID that never changes</option>
                </Select>
              </Field>
            </div>
          )}

          <Field
            label="Launch address"
            htmlFor="app-launch"
            optional={kind !== "bookmark"}
            error={errors.launch_url}
            hint={kind === "bookmark" ? "The address people open from their portal." : "Where the portal tile sends people."}
          >
            <Input
              id="app-launch"
              value={launchUrl}
              onChange={(e) => setLaunchUrl(e.target.value)}
              placeholder="https://app.example.com"
              invalid={!!errors.launch_url}
            />
          </Field>

          <Field label="Risk level" htmlFor="app-risk" hint={APP_RISK[risk]?.help}>
            <Select id="app-risk" value={risk} onChange={(e) => setRisk(e.target.value)}>
              {Object.entries(APP_RISK).map(([v, r]) => (
                <option key={v} value={v}>
                  {r.label}: {r.help}
                </option>
              ))}
            </Select>
          </Field>

          <fieldset>
            <legend className="mb-1.5 text-sm font-medium">Who gets access</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {[
                { v: "assigned" as const, t: "Only people given access", b: "Through roles, rules, groups or approved requests." },
                { v: "open" as const, t: "Everyone in the organisation", b: "Every active identity can sign in." },
              ].map((o) => (
                <button
                  key={o.v}
                  type="button"
                  aria-pressed={assignment === o.v}
                  onClick={() => setAssignment(o.v)}
                  className={cn(
                    "rounded-[var(--radius-control)] border p-3 text-left text-sm",
                    assignment === o.v ? "border-primary bg-primary-soft/50" : "border-border hover:bg-surface-2",
                  )}
                >
                  <span className="block font-medium">{o.t}</span>
                  <span className="mt-0.5 block text-[13px] text-muted">{o.b}</span>
                </button>
              ))}
            </div>
            {assignment === "open" && (risk === "high" || risk === "critical") && (
              <p className="mt-2 text-[13px] text-warning-text">
                This is a {APP_RISK[risk].label.toLowerCase()}-risk application. Consider giving access only to the
                people who need it.
              </p>
            )}
          </fieldset>

          <Field
            label="Application owner"
            htmlFor="app-owner"
            optional
            hint="The person responsible for the app. They approve access and confirm manual account changes."
          >
            <IdentityPicker id="app-owner" value={owner} onChange={setOwner} />
          </Field>
        </form>
      )}
    </Dialog>
  );
}

export default function ApplicationsPage() {
  const { can } = useSession();
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState("");
  const apps = useQuery({
    queryKey: useOrgKey("applications"),
    queryFn: () => api<AppSummary[]>("/applications"),
  });

  const f = q.trim().toLowerCase();
  const list = (apps.data ?? []).filter(
    (a) => !f || a.name.toLowerCase().includes(f) || (a.description ?? "").toLowerCase().includes(f),
  );

  return (
    <>
      <PageHeader
        title="Applications"
        description="The business applications people sign in to with their work account, who can use each one, and how their accounts are kept up to date."
        actions={
          can("applications.manage") && (
            <Button onClick={() => setAdding(true)}>
              <Plus className="size-4" /> Add application
            </Button>
          )
        }
      />

      {apps.isError && (
        <div className="mb-5">
          <Callout tone="critical">{errorMessage(apps.error)}</Callout>
        </div>
      )}

      <Card padded={false}>
        <div className="border-b border-border p-4">
          <Input
            aria-label="Search applications"
            placeholder="Search applications"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="sm:max-w-xs"
          />
        </div>
        {apps.isPending ? (
          <div className="space-y-2 p-4">
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
          </div>
        ) : list.length === 0 ? (
          <EmptyState
            icon={<AppWindow className="size-5" />}
            title={f ? "No applications match" : "No applications yet"}
            description={
              f ? "Try another search." : "Register an application so people can sign in to it with their work account."
            }
            action={
              !f &&
              can("applications.manage") && (
                <Button onClick={() => setAdding(true)}>
                  <Plus className="size-4" /> Add application
                </Button>
              )
            }
          />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Application</Th>
                <Th>Sign-in</Th>
                <Th>Risk</Th>
                <Th>Access</Th>
                <Th>Accounts</Th>
                <Th>Health</Th>
                <Th>Status</Th>
              </tr>
            </thead>
            <tbody>
              {list.map((a) => (
                <tr key={a.id} className={a.status === "disabled" ? "opacity-60" : undefined}>
                  <Td>
                    <Link href={`/applications/${a.id}`} className="font-medium text-fg hover:text-primary hover:underline">
                      {a.name}
                    </Link>
                    {a.system && (
                      <Badge tone="primary" className="ml-2">
                        Built in
                      </Badge>
                    )}
                    <p className="max-w-xs truncate text-xs text-subtle">
                      {a.system ? "Managed for you; can't be changed." : a.owner ? `Owner: ${a.owner.name}` : a.description || "No owner set"}
                    </p>
                  </Td>
                  <Td>
                    <ProtocolBadge protocol={a.protocol} />
                  </Td>
                  <Td>
                    <RiskBadge risk={a.risk_level} />
                  </Td>
                  <Td>
                    <p className="text-sm">{a.assignment === "open" ? "Everyone" : "Assigned only"}</p>
                    <p className="flex items-center gap-1 text-xs text-subtle">
                      <Users className="size-3" /> {a.users} {a.users === 1 ? "person" : "people"}
                    </p>
                  </Td>
                  <Td className="text-sm text-muted">{a.system ? "—" : provisioningLabel(a.provisioning)}</Td>
                  <Td>
                    <HealthBadge health={a.health} />
                  </Td>
                  <Td>
                    <AppStatusBadge app={a} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {adding && <AddApplicationDialog onClose={() => setAdding(false)} />}
    </>
  );
}
