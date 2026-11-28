import type { Metadata } from "next";
import Link from "next/link";
import { PoweredBy, ProductMark } from "@/components/powered-by";

export const metadata: Metadata = { title: "Terms of Service" };

export default function Page() {
  return (
    <div className="mx-auto max-w-2xl px-5 py-10">
      <Link href="/login">
        <ProductMark />
      </Link>
      <h1 className="mt-10 text-2xl font-semibold tracking-tight">Terms of Service</h1>
      <p className="mt-1 text-sm text-muted">
        The rules for using our identity and access management service, provided by GraceGate Technologies in Ghana.
      </p>
      <div className="mt-6 rounded-[var(--radius-control)] border border-warning/30 bg-warning-soft p-4 text-sm text-warning-text">
        Pilot version. The full terms and data-processing agreement will be published after legal review and before
        commercial launch.
      </div>
      <Section title="What the service does">
        <p>
          The service lets your organisation manage the identities of its workforce (employees, contractors, students
          and service accounts), control how they sign in, and decide which applications and permissions each person
          has. It includes single sign-on, multi-factor authentication, joiner, mover and leaver automation, access
          requests and reviews, privileged access, risk findings and an audit trail.
        </p>
      </Section>
      <ul className="mt-6 list-disc space-y-3 pl-5 text-sm leading-relaxed">
        <li>
          Your organisation decides who gets access to what. Approvals, role assignments, access reviews and
          offboarding are your decisions; the service carries them out and records them.
        </li>
        <li>
          Findings and risk scores are indicators that something may need a closer look, not proof that an account
          has been compromised. Check them before acting against a person, and don&apos;t treat a finding alone as
          evidence of wrongdoing.
        </li>
        <li>
          The service helps you evidence access controls, for example MFA coverage, access reviews and an
          integrity-checked audit trail. It does not make your organisation compliant with any law, standard or
          regulator&apos;s rules by itself. Compliance depends on how you configure and use it, and on your own
          policies and processes. We do not claim approval or endorsement by the Bank of Ghana or any other regulator.
        </li>
        <li>
          Only add personal data you are entitled to process, and make sure you have a lawful basis for it under the
          Data Protection Act, 2012 (Act 843). Tell your workforce that you use this service to manage their accounts.
        </li>
        <li>
          Protect your console: require multi-factor authentication for administrators, give the owner and security
          administrator roles to as few people as possible, and keep API keys, client secrets and directory
          credentials in a secrets manager.
        </li>
        <li>
          Changes that weaken security, such as turning MFA off, and grants of the most powerful console roles need a
          second administrator&apos;s approval. You are responsible for who you give approval rights to. Emergency
          (break-glass) access is for genuine emergencies and is always recorded.
        </li>
        <li>
          Connected applications remain your responsibility. If an application is misconfigured, or keeps its own
          local accounts outside single sign-on, the service cannot control access to it.
        </li>
        <li>
          Plans are prepaid monthly or yearly in Ghana cedis. If a plan lapses, your data is kept and people can keep
          signing in for the contracted period, but you can&apos;t add administrators, identities or integrations
          until you renew.
        </li>
        <li>
          You can export your data and close your organisation from Settings → Data and privacy. Billing records and
          the audit trail are kept as the law requires.
        </li>
      </ul>
      <p className="mt-8 text-[13px] text-muted">Contact: support@gracegate.example. Last updated 28 November 2026.</p>
      <div className="mt-12">
        <PoweredBy />
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-7 text-sm leading-relaxed">
      <h2 className="mb-2 text-base font-semibold text-fg">{title}</h2>
      {children}
    </section>
  );
}
