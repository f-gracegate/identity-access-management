import type { Metadata } from "next";
import Link from "next/link";
import { PoweredBy, ProductMark } from "@/components/powered-by";

export const metadata: Metadata = { title: "Privacy Notice" };

export default function Page() {
  return (
    <div className="mx-auto max-w-2xl px-5 py-10">
      <Link href="/login">
        <ProductMark />
      </Link>
      <h1 className="mt-10 text-2xl font-semibold tracking-tight">Privacy Notice</h1>
      <p className="mt-1 text-sm text-muted">How we handle personal data under Ghana’s Data Protection Act, 2012 (Act 843).</p>
      <div className="mt-6 rounded-[var(--radius-control)] border border-warning/30 bg-warning-soft p-4 text-sm text-warning-text">
        Pilot version. This notice will be reviewed by a lawyer, and our registration with the Data Protection
        Commission confirmed, before commercial launch.
      </div>
      <Section title="Who we are and our role">
        <p>
          This identity and access management service is provided by GraceGate Technologies, Ghana. Organisations use
          it to manage the accounts of their workforce. For workforce identity data,{" "}
          <strong>the customer organisation is the data controller</strong> and we act as its{" "}
          <strong>data processor</strong>, following its instructions under a data-processing agreement. For the
          accounts of administrators who sign in to the console, and for billing, we are the controller.
        </p>
      </Section>
      <Section title="What we process">
        <ul className="list-disc space-y-1.5 pl-5">
          <li>
            Identity profiles: name, work email, username, employee ID, department, job title, location, manager,
            start and end dates, and the source system (for example HR or a directory).
          </li>
          <li>
            Sign-in events: time, outcome, application, IP address, approximate country and a risk score with its
            reasons.
          </li>
          <li>Device registrations: MFA authenticators, passkeys and active sessions.</li>
          <li>
            Access history: roles, groups and application access granted or removed, access requests, reviews and
            privileged access, with who approved them.
          </li>
          <li>
            The audit trail: a tamper-evident record of administrative and security actions, including the
            administrator and IP address.
          </li>
          <li>Risk findings, and notes administrators add when they resolve them.</li>
          <li>Console administrators: name, email, role, sign-in history and MFA status. Billing plan and payments.</li>
        </ul>
      </Section>
      <Section title="The sign-in service">
        <p>
          Sign-in runs on a dedicated, Keycloak-based sign-in service for each organisation. It holds password hashes
          and MFA credentials such as authenticator secrets and passkey public keys. We never see or store plain
          passwords, and these credentials are never included in data exports.
        </p>
      </Section>
      <Section title="Why, and who else is involved">
        <p>
          To sign people in to their organisation&apos;s applications, keep access in step with their jobs, detect
          risky sign-ins, keep the service secure, and bill and support customers. We don&apos;t sell data, use it
          for advertising, or combine one organisation&apos;s data with another&apos;s. Other providers: our hosting
          provider, Paystack (payments), Google Firebase (phone notifications) and our email provider, each bound by
          contract.
        </p>
      </Section>
      <Section title="Automated checks">
        <p>
          The service scores sign-ins and raises findings automatically, for example a sign-in from an unexpected
          country or an account nobody has used for months. These are risk indicators for administrators to check,
          not proof of compromise or wrongdoing. Decisions about a person&apos;s access are made by their
          organisation&apos;s administrators.
        </p>
      </Section>
      <Section title="How long we keep it">
        <ul className="list-disc space-y-1.5 pl-5">
          <li>
            Sign-in events and resolved or dismissed findings: one year by default. Each organisation can choose from
            90 days to ten years within its plan.
          </li>
          <li>
            Identity profiles and access history: while the organisation is a customer. After someone leaves, their
            sign-in account is deleted after the organisation&apos;s chosen delay (30 days by default); their record
            and history stay for the audit period.
          </li>
          <li>The audit trail and billing records: as long as the law requires.</li>
          <li>Notifications: 180 days. Data exports: 7 days. Closed organisations: erased after a 30-day cooling-off period.</li>
        </ul>
      </Section>
      <Section title="Security">
        <p>
          Each organisation&apos;s data is isolated at the database level and in its own sign-in service. Data is
          encrypted in transit and sensitive values at rest. Console passwords are hashed with Argon2id. Weakening
          security settings needs a second administrator. Administrative actions are recorded in an append-only,
          hash-chained audit trail.
        </p>
      </Section>
      <Section title="Your rights">
        <p>
          If your employer or school uses this service to manage your account, contact them first: they control your
          data and decide on your access. We will help them respond. Console administrators can access or correct
          their details under <em>Settings</em>. You may complain to the Data Protection Commission of Ghana.
        </p>
      </Section>
      <p className="mt-8 text-[13px] text-muted">Contact: privacy@gracegate.example. Last updated 28 November 2026.</p>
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
