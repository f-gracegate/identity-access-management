"use client";

import { Building2 } from "lucide-react";
import { useSession } from "@/components/session";
import { Badge, ButtonLink, Card, CardHeader } from "@/components/ui";
import { formatDate } from "@/lib/format";

export default function AccountSettingsPage() {
  const { me } = useSession();
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title="Your account" />
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-subtle">Name</dt>
            <dd className="font-medium">{me.user.full_name || "—"}</dd>
          </div>
          <div>
            <dt className="text-subtle">Email</dt>
            <dd className="font-medium">{me.user.email}</dd>
          </div>
          <div>
            <dt className="text-subtle">Two-step sign-in</dt>
            <dd>{me.user.mfa_enabled ? <Badge tone="success">On</Badge> : <Badge tone="warning">Off</Badge>}</dd>
          </div>
          <div>
            <dt className="text-subtle">Member since</dt>
            <dd>{formatDate(me.user.created_at)}</dd>
          </div>
        </dl>
      </Card>

      <Card>
        <CardHeader
          title="Organisations"
          description="Organisations whose console you can use. Each has its own identities, applications, policies, console team and subscription."
          action={
            <ButtonLink href="/onboarding" variant="secondary" size="sm">
              <Building2 className="size-4" /> Add an organisation
            </ButtonLink>
          }
        />
        {me.memberships.length ? (
          <ul className="divide-y divide-border text-sm">
            {me.memberships.map((m) => (
              <li key={m.organisation_id} className="flex justify-between py-2">
                <span className="font-medium">{m.organisation_name}</span>
                <span className="text-subtle">{m.role_label}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted">You aren&apos;t part of an organisation yet.</p>
        )}
      </Card>
    </div>
  );
}
