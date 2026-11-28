"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileUp, Search, UserPlus, Users } from "lucide-react";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Dialog } from "@/components/dialog";
import {
  EngineStateCallout,
  IdentityPicker,
  IdentityStatusBadge,
  MfaSummary,
  PersonCell,
  PrivilegedBadge,
  TemporaryPasswordNotice,
  identityTypeLabel,
  useDepartments,
  type PickedIdentity,
} from "@/components/identity-ui";
import { Pager } from "@/components/pager";
import { useOrgKey, useSession } from "@/components/session";
import {
  Badge,
  Button,
  ButtonLink,
  Callout,
  Card,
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
import { api, ApiError, errorMessage } from "@/lib/api";
import { timeAgo } from "@/lib/format";
import { IDENTITY_STATUS, IDENTITY_TYPES } from "@/lib/labels";
import type { Identity, IdentityDetail, Page } from "@/lib/types";
import { useUrlState } from "@/lib/use-url-state";

const PAGE_SIZE = 25;

type Setup = "email" | "temporary_password" | "none";

const SETUP_OPTIONS: { value: Setup; label: string; help: string }[] = [
  {
    value: "email",
    label: "Email them a set-up link",
    help: "They choose their own password (and set up MFA if required) from the link.",
  },
  {
    value: "temporary_password",
    label: "Give them a temporary password",
    help: "Shown to you once. They must change it the first time they sign in.",
  },
  {
    value: "none",
    label: "No password (signs in through the company directory)",
    help: "For people who sign in with Microsoft, Google or Active Directory.",
  },
];

// --- Add person --------------------------------------------------------------------------

function AddPersonDialog({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const departments = useDepartments();
  const [form, setForm] = useState({
    email: "",
    first_name: "",
    last_name: "",
    employee_id: "",
    identity_type: "employee",
    department_id: "",
    job_title: "",
    location: "",
    start_date: "",
    end_date: "",
  });
  const [manager, setManager] = useState<PickedIdentity | null>(null);
  const [setup, setSetup] = useState<Setup>("email");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<IdentityDetail | null>(null);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  const create = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = {
        email: form.email.trim(),
        first_name: form.first_name.trim(),
        last_name: form.last_name.trim(),
        identity_type: form.identity_type,
        setup,
      };
      for (const k of ["employee_id", "job_title", "location", "start_date", "end_date", "department_id"] as const) {
        if (form[k].trim()) body[k] = form[k].trim();
      }
      if (manager) body.manager_id = manager.id;
      return api<IdentityDetail>("/identities", { method: "POST", body });
    },
    onSuccess: (res) => {
      setCreated(res);
      queryClient.invalidateQueries({ queryKey: [...orgKey, "identities"] });
    },
    onError: (err) => {
      if (err instanceof ApiError) setErrors(err.fieldErrors());
    },
  });

  const temporary = form.identity_type === "contractor" || form.identity_type === "temporary";

  if (created) {
    return (
      <Dialog
        open
        onClose={onClose}
        title={`${created.display_name} added`}
        description={
          created.temporary_password
            ? undefined
            : setup === "email"
              ? `We're emailing ${created.email} a link to set up their sign-in.`
              : "They can sign in through your company directory once it's connected."
        }
        footer={
          <>
            <Button variant="secondary" onClick={onClose}>
              Done
            </Button>
            <ButtonLink href={`/identities/${created.id}`}>Open profile</ButtonLink>
          </>
        }
      >
        <div className="space-y-4">
          {created.temporary_password && (
            <TemporaryPasswordNotice password={created.temporary_password} name={created.display_name} />
          )}
          <p className="text-sm text-muted">
            Access from their department, job and groups is being granted automatically.
            {created.end_date && ` Their access ends on ${created.end_date}.`}
          </p>
          <EngineStateCallout state={created.engine_state} />
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title="Add a person"
      description="Add an employee, contractor, student or service account to the directory."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="add-person"
            loading={create.isPending}
            disabled={!form.email || !form.first_name}
          >
            Add person
          </Button>
        </>
      }
    >
      <form
        id="add-person"
        noValidate
        className="space-y-4"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          setErrors({});
          create.mutate();
        }}
      >
        {create.isError && Object.keys(errors).length === 0 && (
          <Callout tone="critical">{errorMessage(create.error)}</Callout>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="First name" htmlFor="p-first" error={errors.first_name}>
            <Input id="p-first" value={form.first_name} onChange={set("first_name")} invalid={!!errors.first_name} />
          </Field>
          <Field label="Last name" htmlFor="p-last" error={errors.last_name}>
            <Input id="p-last" value={form.last_name} onChange={set("last_name")} />
          </Field>
          <Field label="Work email" htmlFor="p-email" error={errors.email} className="sm:col-span-2">
            <Input id="p-email" type="email" value={form.email} onChange={set("email")} invalid={!!errors.email} />
          </Field>
          <Field label="Type" htmlFor="p-type">
            <Select id="p-type" value={form.identity_type} onChange={set("identity_type")}>
              {Object.entries(IDENTITY_TYPES).map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Employee ID" htmlFor="p-emp" optional error={errors.employee_id}>
            <Input id="p-emp" value={form.employee_id} onChange={set("employee_id")} />
          </Field>
          <Field label="Department" htmlFor="p-dept" optional>
            <Select id="p-dept" value={form.department_id} onChange={set("department_id")}>
              <option value="">No department</option>
              {(departments.data ?? []).map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Job title" htmlFor="p-job" optional>
            <Input id="p-job" value={form.job_title} onChange={set("job_title")} />
          </Field>
          <Field label="Location" htmlFor="p-loc" optional hint="For example Accra head office or Kumasi branch.">
            <Input id="p-loc" value={form.location} onChange={set("location")} />
          </Field>
          <Field label="Manager" htmlFor="p-mgr" optional hint="Managers approve their team's access requests.">
            <IdentityPicker id="p-mgr" value={manager} onChange={setManager} />
          </Field>
          <Field label="Start date" htmlFor="p-start" optional>
            <Input id="p-start" type="date" value={form.start_date} onChange={set("start_date")} />
          </Field>
          <Field
            label="End date"
            htmlFor="p-end"
            optional={!temporary}
            error={errors.end_date}
            hint={
              temporary
                ? "Contractors and temporary staff should have an end date. If you leave it empty, your organisation's maximum is used."
                : "Access is removed automatically on this date."
            }
          >
            <Input id="p-end" type="date" value={form.end_date} onChange={set("end_date")} />
          </Field>
        </div>

        <fieldset className="space-y-2">
          <legend className="mb-1.5 text-sm font-medium text-fg">How will they set up their sign-in?</legend>
          {SETUP_OPTIONS.map((o) => (
            <label
              key={o.value}
              className="flex cursor-pointer gap-3 rounded-[var(--radius-control)] border border-border p-3 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary-soft/40"
            >
              <input
                type="radio"
                name="setup"
                value={o.value}
                checked={setup === o.value}
                onChange={() => setSetup(o.value)}
                className="mt-0.5"
              />
              <span>
                <span className="block font-medium text-fg">{o.label}</span>
                <span className="block text-muted">{o.help}</span>
              </span>
            </label>
          ))}
        </fieldset>
      </form>
    </Dialog>
  );
}

// --- CSV import --------------------------------------------------------------------------

type ImportRow = {
  row: number;
  email: string | null;
  status: "ok" | "created" | "error";
  error?: string;
  id?: string;
  temporary_password?: string;
};
type ImportResult = { rows: number; created: number; errors: number; results: ImportRow[] };

const CSV_COLUMNS = [
  ["email", "Required. Work email address."],
  ["first_name", "First name."],
  ["last_name", "Last name."],
  ["employee_id", "Staff number from HR."],
  ["identity_type", "employee, contractor, student, temporary or service (default employee)."],
  ["department", "Department name. New names are created for you."],
  ["job_title", "Job title."],
  ["location", "Office or branch."],
  ["manager_email", "The manager's email. They must be in the directory or in the same file."],
  ["start_date", "YYYY-MM-DD, for example 2026-01-15."],
  ["end_date", "YYYY-MM-DD. Contractors without one get your organisation's maximum."],
];

const SAMPLE =
  "email,first_name,last_name,employee_id,identity_type,department,job_title,location,manager_email,start_date,end_date\n" +
  "ama.mensah@example.com,Ama,Mensah,EMP001,employee,Finance,Accountant,Accra,,2026-01-15,\n";

function ImportDialog({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const [csv, setCsv] = useState("");
  const [setup, setSetup] = useState<Setup>("email");
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  const run = useMutation({
    mutationFn: (dryRun: boolean) =>
      api<ImportResult>("/identities/import", { method: "POST", body: { csv, setup, dry_run: dryRun } }),
    onSuccess: (res, dryRun) => {
      if (dryRun) setPreview(res);
      else {
        setResult(res);
        queryClient.invalidateQueries({ queryKey: [...orgKey, "identities"] });
        queryClient.invalidateQueries({ queryKey: [...orgKey, "departments"] });
      }
    },
  });

  const shown = result ?? preview;
  const okRows = preview ? preview.rows - preview.errors : 0;
  const passwords = (result?.results ?? []).filter((r) => r.temporary_password);

  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={result ? "Import finished" : "Import people from a CSV file"}
      description={
        result
          ? `${result.created} of ${result.rows} people added.`
          : "First we check the file without changing anything. You then confirm the import."
      }
      footer={
        result ? (
          <Button onClick={onClose}>Done</Button>
        ) : preview ? (
          <>
            <Button variant="secondary" onClick={() => setPreview(null)}>
              Back
            </Button>
            <Button loading={run.isPending} disabled={okRows === 0} onClick={() => run.mutate(false)}>
              Import {okRows} {okRows === 1 ? "person" : "people"}
            </Button>
          </>
        ) : (
          <>
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button loading={run.isPending} disabled={csv.trim().length < 10} onClick={() => run.mutate(true)}>
              Check file
            </Button>
          </>
        )
      }
    >
      <div className="space-y-4">
        {run.isError && <Callout tone="critical">{errorMessage(run.error)}</Callout>}

        {!shown && (
          <>
            <Field label="CSV file" htmlFor="csv-file" hint="Save your spreadsheet as CSV (comma separated), then choose it here.">
              <input
                id="csv-file"
                type="file"
                accept=".csv,text/csv"
                className="block w-full text-sm text-muted file:mr-3 file:rounded-md file:border file:border-border-strong file:bg-surface file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-fg"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (file) setCsv(await file.text());
                }}
              />
            </Field>
            <Field label="Or paste the contents" htmlFor="csv-text">
              <Textarea
                id="csv-text"
                value={csv}
                onChange={(e) => setCsv(e.target.value)}
                placeholder={SAMPLE}
                className="min-h-32 font-mono text-xs"
              />
            </Field>
            <Field label="How will they set up their sign-in?" htmlFor="csv-setup">
              <Select id="csv-setup" value={setup} onChange={(e) => setSetup(e.target.value as Setup)}>
                {SETUP_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            </Field>
            <details className="rounded-[var(--radius-control)] border border-border p-3 text-sm">
              <summary className="cursor-pointer font-medium text-fg">Columns the file can have</summary>
              <p className="mt-2 text-muted">
                The first row must be the column names. Only <code>email</code> is required; order doesn&apos;t matter.
              </p>
              <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
                {CSV_COLUMNS.map(([c, d]) => (
                  <div key={c} className="contents">
                    <dt className="font-mono text-xs text-fg">{c}</dt>
                    <dd className="text-muted">{d}</dd>
                  </div>
                ))}
              </dl>
            </details>
          </>
        )}

        {shown && (
          <>
            {!result && (
              <Callout tone={shown.errors ? "warning" : "success"}>
                {shown.rows} row{shown.rows === 1 ? "" : "s"} checked: {shown.rows - shown.errors} ready to import
                {shown.errors ? `, ${shown.errors} with problems (they will be skipped)` : ""}. Nothing has been
                saved yet.
              </Callout>
            )}
            {passwords.length > 0 && (
              <Callout tone="warning" title="Copy the temporary passwords now">
                They are shown only once. Give each person theirs privately.
              </Callout>
            )}
            <div className="max-h-80 overflow-y-auto rounded-[var(--radius-control)] border border-border">
              <Table>
                <thead>
                  <tr>
                    <Th>Row</Th>
                    <Th>Email</Th>
                    <Th>Result</Th>
                  </tr>
                </thead>
                <tbody>
                  {shown.results.map((r) => (
                    <tr key={r.row}>
                      <Td className="text-subtle tabular-nums">{r.row}</Td>
                      <Td className="text-sm">{r.email || "—"}</Td>
                      <Td className="text-sm">
                        {r.status === "error" ? (
                          <span className="text-critical-text">{r.error}</span>
                        ) : r.status === "created" ? (
                          <span className="flex flex-wrap items-center gap-2">
                            <Badge tone="success">Added</Badge>
                            {r.temporary_password && (
                              <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-xs select-all">
                                {r.temporary_password}
                              </code>
                            )}
                          </span>
                        ) : (
                          <Badge tone="info">Ready</Badge>
                        )}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

// --- Page --------------------------------------------------------------------------------

export default function IdentitiesPage() {
  const { can } = useSession();
  const url = useUrlState();
  const orgKey = useOrgKey();
  const departments = useDepartments();
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [q, setQ] = useState(url.get("q"));

  const filters = {
    q: url.get("q"),
    status: url.get("status"),
    type: url.get("type"),
    department_id: url.get("department"),
    privileged: url.get("privileged"),
    mfa: url.get("mfa"),
  };
  const hasFilters = Object.values(filters).some(Boolean);

  const list = useQuery({
    queryKey: [...orgKey, "identities", filters, url.page],
    queryFn: () =>
      api<Page<Identity>>("/identities", {
        query: { ...filters, page: url.page, page_size: PAGE_SIZE },
      }),
    placeholderData: (prev) => prev,
  });

  return (
    <>
      <PageHeader
        title="Users & identities"
        description="Everyone who can sign in to your organisation's applications: staff, contractors, students and service accounts."
        actions={
          can("users.create") && (
            <>
              <Button variant="secondary" onClick={() => setImporting(true)}>
                <FileUp className="size-4" /> Import CSV
              </Button>
              <Button onClick={() => setAdding(true)}>
                <UserPlus className="size-4" /> Add person
              </Button>
            </>
          )
        }
      />

      <Card padded={false}>
        <div className="flex flex-wrap items-end gap-3 border-b border-border p-4">
          <form
            className="relative min-w-56 flex-1"
            onSubmit={(e) => {
              e.preventDefault();
              url.set({ q: q.trim() || null });
            }}
          >
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-subtle" />
            <Input
              aria-label="Search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onBlur={() => q.trim() !== filters.q && url.set({ q: q.trim() || null })}
              placeholder="Search name, email, employee ID or job title"
              className="pl-9"
            />
          </form>
          <Select aria-label="Status" value={filters.status} onChange={(e) => url.set({ status: e.target.value })} className="w-36">
            <option value="">Any status</option>
            {Object.entries(IDENTITY_STATUS).map(([v, s]) => (
              <option key={v} value={v}>
                {s.label}
              </option>
            ))}
          </Select>
          <Select aria-label="Type" value={filters.type} onChange={(e) => url.set({ type: e.target.value })} className="w-40">
            <option value="">Any type</option>
            {Object.entries(IDENTITY_TYPES).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Department"
            value={filters.department_id}
            onChange={(e) => url.set({ department: e.target.value })}
            className="w-44"
          >
            <option value="">Any department</option>
            {(departments.data ?? []).map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </Select>
          <Select
            aria-label="Privileged"
            value={filters.privileged}
            onChange={(e) => url.set({ privileged: e.target.value })}
            className="w-40"
          >
            <option value="">Any access</option>
            <option value="true">Privileged only</option>
            <option value="false">Not privileged</option>
          </Select>
          <Select aria-label="MFA" value={filters.mfa} onChange={(e) => url.set({ mfa: e.target.value })} className="w-36">
            <option value="">Any MFA</option>
            <option value="true">MFA set up</option>
            <option value="false">MFA not set up</option>
          </Select>
          {hasFilters && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setQ("");
                url.set({ q: null, status: null, type: null, department: null, privileged: null, mfa: null });
              }}
            >
              Clear filters
            </Button>
          )}
        </div>

        {list.isPending ? (
          <div className="space-y-2 p-4">
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
          </div>
        ) : list.isError ? (
          <div className="p-4">
            <Callout tone="critical">{errorMessage(list.error)}</Callout>
          </div>
        ) : list.data.items.length === 0 ? (
          <EmptyState
            icon={<Users className="size-5" />}
            title={hasFilters ? "No one matches these filters" : "No one in the directory yet"}
            description={
              hasFilters
                ? "Try a different search or clear the filters."
                : "Add people one at a time, import a CSV from HR, or connect your directory in Settings."
            }
            action={
              !hasFilters &&
              can("users.create") && (
                <Button onClick={() => setAdding(true)}>
                  <UserPlus className="size-4" /> Add person
                </Button>
              )
            }
          />
        ) : (
          <>
            <Table>
              <thead>
                <tr>
                  <Th>Person</Th>
                  <Th>Type</Th>
                  <Th>Department</Th>
                  <Th>Job title</Th>
                  <Th>Manager</Th>
                  <Th>Status</Th>
                  <Th>MFA</Th>
                  <Th>Last sign-in</Th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((i) => (
                  <tr key={i.id} className="hover:bg-surface-2/50">
                    <Td>
                      <Link href={`/identities/${i.id}`} className="block hover:underline">
                        <PersonCell
                          name={i.display_name}
                          email={i.email}
                          sub={i.privileged ? <span className="mt-1 block"><PrivilegedBadge /></span> : undefined}
                        />
                      </Link>
                    </Td>
                    <Td className="text-sm text-muted">{identityTypeLabel(i.identity_type)}</Td>
                    <Td className="text-sm text-muted">{i.department?.name ?? "—"}</Td>
                    <Td className="text-sm text-muted">{i.job_title ?? "—"}</Td>
                    <Td className="text-sm">
                      {i.manager ? (
                        <Link href={`/identities/${i.manager.id}`} className="text-primary-text hover:underline">
                          {i.manager.name}
                        </Link>
                      ) : (
                        <span className="text-subtle">—</span>
                      )}
                    </Td>
                    <Td>
                      <div className="flex flex-col items-start gap-1">
                        <IdentityStatusBadge status={i.status} />
                        {i.offboard_at && <Badge tone="warning">Leaving</Badge>}
                      </div>
                    </Td>
                    <Td>
                      <MfaSummary identity={i} />
                    </Td>
                    <Td className="text-sm whitespace-nowrap text-muted">{timeAgo(i.last_login_at)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
            <Pager
              page={list.data.page}
              total={list.data.total}
              pageSize={list.data.page_size}
              noun={["person", "people"]}
              onPage={(p) => url.set({ page: String(p) }, true)}
            />
          </>
        )}
      </Card>

      {adding && <AddPersonDialog onClose={() => setAdding(false)} />}
      {importing && <ImportDialog onClose={() => setImporting(false)} />}
    </>
  );
}
