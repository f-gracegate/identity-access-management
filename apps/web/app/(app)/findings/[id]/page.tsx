"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CheckCircle2, Eye, Siren, XCircle } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { Dialog } from "@/components/dialog";
import { useToast } from "@/components/providers";
import { useOrgKey, useSession } from "@/components/session";
import { FindingStatusBadge, KeyValues, SeverityBadge, type Finding } from "@/components/security-ui";
import { Button, Callout, Card, CardHeader, Field, PageHeader, Skeleton, Textarea } from "@/components/ui";
import { api, errorMessage } from "@/lib/api";
import { formatDateTime } from "@/lib/format";

type Action = "acknowledged" | "resolved" | "dismissed" | "incident" | "open";

const ACTIONS: Record<Action, { title: string; description: string; confirm: string; noteRequired: boolean; danger?: boolean }> = {
  acknowledged: {
    title: "Acknowledge this finding",
    description: "Lets your team know someone is looking into it. It stays on the list until it is resolved or dismissed.",
    confirm: "Acknowledge",
    noteRequired: false,
  },
  resolved: {
    title: "Mark as resolved",
    description: "Use this when you have fixed the underlying problem, for example set up MFA or removed unused access.",
    confirm: "Mark resolved",
    noteRequired: false,
  },
  dismissed: {
    title: "Dismiss this finding",
    description: "Use this when the finding is expected or not a risk, for example a known business trip. Explain why so auditors can follow your reasoning.",
    confirm: "Dismiss",
    noteRequired: true,
  },
  incident: {
    title: "Escalate to a confirmed incident",
    description:
      "Only do this after investigating and confirming that something really went wrong, for example an account was used by someone else. It is recorded as a security incident in the audit trail and reports, and may need to be reported under your incident procedures.",
    confirm: "Confirm incident",
    noteRequired: true,
    danger: true,
  },
  open: {
    title: "Reopen this finding",
    description: "Puts the finding back on the list of things that need attention.",
    confirm: "Reopen",
    noteRequired: false,
  },
};

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-subtle">{label}</dt>
      <dd className="mt-0.5 text-sm">{children}</dd>
    </div>
  );
}

export default function FindingDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { can } = useSession();
  const toast = useToast();
  const queryClient = useQueryClient();
  const orgKey = useOrgKey();
  const key = useOrgKey("findings", "detail", id);
  const [action, setAction] = useState<Action | null>(null);
  const [note, setNote] = useState("");

  const { data: f, error, isPending } = useQuery({ queryKey: key, queryFn: () => api<Finding>(`/findings/${id}`) });

  const update = useMutation({
    mutationFn: (body: { status: Action; note?: string }) => api<Finding>(`/findings/${id}`, { method: "PATCH", body }),
    onSuccess: (res) => {
      queryClient.setQueryData(key, res);
      queryClient.invalidateQueries({ queryKey: [...orgKey, "findings"] });
      queryClient.invalidateQueries({ queryKey: [...orgKey, "analytics"] });
      toast("success", "Finding updated.");
      setAction(null);
      setNote("");
    },
  });

  const back = (
    <Link href="/findings" className="mb-3 inline-flex items-center gap-1 text-sm text-muted hover:text-fg">
      <ArrowLeft className="size-4" /> Findings
    </Link>
  );

  if (isPending) return <Skeleton className="h-96" />;
  if (error || !f) {
    return (
      <>
        {back}
        <Callout tone="critical">{errorMessage(error)}</Callout>
      </>
    );
  }

  const manage = can("findings.manage");
  const closed = f.status === "resolved" || f.status === "dismissed";
  const spec = action ? ACTIONS[action] : null;
  const noteTooShort = !!spec?.noteRequired && note.trim().length < 5;

  return (
    <>
      <PageHeader
        back={back}
        title={f.title}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <SeverityBadge severity={f.severity} />
            <FindingStatusBadge status={f.status} />
            <span>{f.kind_label}</span>
          </span>
        }
        actions={
          manage && (
            <>
              {f.status === "open" && (
                <Button variant="secondary" onClick={() => setAction("acknowledged")}>
                  <Eye className="size-4" /> Acknowledge
                </Button>
              )}
              {!closed && (
                <>
                  <Button variant="secondary" onClick={() => setAction("resolved")}>
                    <CheckCircle2 className="size-4" /> Resolve
                  </Button>
                  <Button variant="secondary" onClick={() => setAction("dismissed")}>
                    <XCircle className="size-4" /> Dismiss
                  </Button>
                </>
              )}
              {f.status !== "incident" && (
                <Button variant="danger" onClick={() => setAction("incident")}>
                  <Siren className="size-4" /> Escalate to incident
                </Button>
              )}
              {(closed || f.status === "incident") && (
                <Button variant="ghost" onClick={() => setAction("open")}>
                  Reopen
                </Button>
              )}
            </>
          )
        }
      />

      {f.is_incident ? (
        <div className="mb-5">
          <Callout tone="critical" icon={<Siren className="size-4" />} title="Confirmed security incident">
            An administrator investigated this finding and confirmed it as a real incident.
          </Callout>
        </div>
      ) : (
        <div className="mb-5">
          <Callout tone="info">
            This is a risk indicator, not proof of compromise. Check the evidence below and confirm with the person or
            application owner before acting.
          </Callout>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="space-y-6">
          <Card>
            <CardHeader title="What we noticed" />
            <p className="text-sm whitespace-pre-line">{f.description || "No description recorded."}</p>
          </Card>
          {f.recommendation && (
            <Card>
              <CardHeader title="What we recommend" />
              <p className="text-sm whitespace-pre-line">{f.recommendation}</p>
            </Card>
          )}
          <Card>
            <CardHeader title="Evidence" description="The facts our checks used to raise this finding." />
            <KeyValues data={f.evidence} />
          </Card>
        </div>

        <Card>
          <dl className="space-y-4">
            {f.identity && (
              <Detail label="Person">
                <Link href={`/identities/${f.identity.id}`} className="font-medium text-primary hover:underline">
                  {f.identity.name}
                </Link>
                {f.identity.email && <span className="block text-xs text-subtle">{f.identity.email}</span>}
              </Detail>
            )}
            {f.application && (
              <Detail label="Application">
                <Link href={`/applications/${f.application.id}`} className="font-medium text-primary hover:underline">
                  {f.application.name}
                </Link>
              </Detail>
            )}
            <Detail label="First seen">{formatDateTime(f.first_seen_at)}</Detail>
            <Detail label="Last seen">{formatDateTime(f.last_seen_at)}</Detail>
            <Detail label="Times seen">{f.occurrences}</Detail>
            {f.resolved_at && (
              <Detail label="Closed">
                {formatDateTime(f.resolved_at)}
                {f.resolved_by && <span className="block text-xs text-subtle">by {f.resolved_by.name}</span>}
              </Detail>
            )}
            {f.resolution_note && (
              <Detail label="Note">
                <span className="whitespace-pre-line">{f.resolution_note}</span>
              </Detail>
            )}
          </dl>
        </Card>
      </div>

      {spec && action && (
        <Dialog
          open
          onClose={() => {
            setAction(null);
            update.reset();
          }}
          title={spec.title}
          description={spec.description}
          footer={
            <>
              <Button variant="secondary" onClick={() => setAction(null)}>
                Cancel
              </Button>
              <Button
                variant={spec.danger ? "danger" : "primary"}
                loading={update.isPending}
                disabled={noteTooShort}
                onClick={() => update.mutate({ status: action, note: note.trim() || undefined })}
              >
                {spec.confirm}
              </Button>
            </>
          }
        >
          <div className="space-y-4">
            {update.isError && <Callout tone="critical">{errorMessage(update.error)}</Callout>}
            <Field
              label="Note"
              htmlFor="finding-note"
              optional={!spec.noteRequired}
              hint={spec.noteRequired ? "Required. At least a short sentence explaining your decision." : "Shown in the finding history and audit trail."}
            >
              <Textarea id="finding-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} />
            </Field>
          </div>
        </Dialog>
      )}
    </>
  );
}
