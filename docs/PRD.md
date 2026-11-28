# Project 04: Identity and Access Management (PRD summary)

Ghana-first, hybrid market (SMEs, banks, fintechs, schools, hospitals, government, large
enterprises), full scope delivered in phases. Brand undecided (`BRAND_PRODUCT_NAME`).
Positioning: *One identity. Controlled access. Complete visibility.*

The platform answers five questions for an organisation:

1. Who is accessing our systems? (identity directory, sign-in events)
2. Is the person who they claim to be? (passwords, MFA, passkeys, risk signals)
3. What can they access? (roles, entitlements, grants with reasons)
4. Should that access still be active? (reviews, dormant/orphan detection, leaver automation)
5. Can we prove who granted, changed, used or revoked it? (hash-chained audit, lifecycle history,
   offboarding reports)

## Architecture decision

Keycloak 26 is the identity engine (one realm per customer organisation) behind a replaceable
boundary (`backend/app/engine/`). It owns credentials and the standard protocols: password
checks, TOTP, passkeys/WebAuthn, OpenID Connect, OAuth 2.0 (authorization code + PKCE, client
credentials), SAML 2.0, sessions, token signing keys and brute-force lockout. We did not write
our own protocol engine. This product is the control plane: identities and lifecycle, roles and
policies, approvals, reviews, provisioning, privileged access, risk findings, audit, billing.

## What's built (first pass, 2026-11-28)

| Module (spec §2.3) | Status |
| --- | --- |
| 1. Identity management | Done: create (email link / temporary password / none), CSV import with dry run, enterprise API and inbound SCIM, types (employee, contractor, student, temporary, service), statuses (invited, active, suspended, locked, offboarded), managers with loop checks, lifecycle history, duplicate checks (email, username, employee ID) |
| 2. Authentication | Done via Keycloak: password policy, lockout, session lifetimes, refresh-token rotation with reuse refusal, password reset (email or temporary), unlock |
| 3. MFA | Done: requirement everyone / privileged / off, TOTP, passkeys (WebAuthn passwordless), security keys, reset MFA, enrolment read back from the engine, built-in authenticator in the mobile app |
| 4. SSO | Done: OIDC (confidential and public/PKCE clients, exact redirect URIs only), SAML 2.0 (metadata URL), client roles in tokens (`resource_access.<client>.roles`), connection test, secret rotation |
| 5. RBAC and ABAC | Done: system + custom console roles; access roles bundling entitlements; groups (static and dynamic); attribute rules (department, location, type, job title, employee ID, custom attributes) with preview; time-limited assignments |
| 6. User provisioning | Done: idempotent jobs with retries and back-off; Keycloak accounts and client roles; outbound SCIM 2.0 to applications with read-back verification; manual tasks the app owner confirms |
| 7. Access governance | Done: access requests with approval chains (manager → app/role owner → security), no self-approval; review campaigns (all, department, application, privileged) with risk flags, bulk decisions, reassignment, auto-revoke, recurrence, overdue escalation, CSV evidence; mover reviews |
| 8. Privileged access | Done (workflow tier): no standing privileged roles via direct assignment; just-in-time elevation with reason/ticket, dual approval for critical apps, automatic expiry, activity log; break-glass accounts sealed until an emergency, critical finding on use, post-use review by someone else |
| 9. Application management | Done: register, risk level, open vs assigned, owner, entitlements, users, accounts, health |
| 10. Directory integration | Done (needs real-tenant testing): Active Directory / LDAP user federation via Keycloak (LDAPS or StartTLS enforced) with sync into the directory; Microsoft Entra ID and Google Workspace sign-in federation |
| 11. Session management | Done: per-person sessions from the engine, end one or all, employee self-service |
| 12. Device and login risk | Done: sign-in events collected from Keycloak; failed-login bursts, new network, unexpected country, impossible travel, privileged off-hours, offboarded-identity sign-in, lockouts; trusted devices (mobile) |
| 13. Audit and compliance | Done: append-only, per-organisation hash-chained audit log with verification and CSV export; append-only lifecycle, policy and privileged-activity history |
| 14. API and service identities | Done: service accounts (OAuth client credentials) with owners and rotation tracking; enterprise API keys with scopes and IP allow-lists; signed webhooks |
| Security policy and dual control | Done: weakening changes need re-authentication and a second administrator (self-approved and flagged when the organisation has nobody else); sensitive console roles and signing-key rotation go through the same flow |
| Findings | Done: dormant identities, MFA not set up, privileged without MFA, SoD conflicts, orphaned accounts, unused privileged access, excessive access vs peers, stale service secrets, provisioning failures, overdue reviews; auto-resolve when cleared; only a person escalates to "confirmed incident" |
| Employee portal | Done: sign in through the organisation's realm (code + PKCE, server-side confidential client), my apps, my access, request access, sessions, set up authenticator / passkey / change password (Keycloak required actions) |
| Web console | Done: overview dashboard, users & identities, groups & departments, applications, authentication & MFA, roles & permissions, access requests, provisioning, privileged access, access reviews, findings, devices & sessions, audit logs, integrations, console team, settings |
| Mobile app (Flutter, "Identity Guard") | Done: approvals (access, privileged, critical changes) behind biometric confirmation, high/critical findings, emergency suspend / end sessions, offline TOTP authenticator, push |
| Billing | Done: Starter GH₵250 (25 users), Business GH₵650 (100), Professional GH₵1,500 (300), Enterprise custom; plan-gated features; Paystack MoMo/card prepaid |
| Data protection (Act 843) | Done: export, erasure (also deletes the realm), retention for sign-in events |

## Left to do

- **Login approval by push** (approve a sign-in on the phone): needs a Keycloak authenticator
  SPI (Java) or a CIBA flow; the mobile app has the inbox and push plumbing ready.
- **Employee sign-in in the mobile app** (OIDC with PKCE via AppAuth): today the app signs in
  console users; the authenticator works for anyone.
- **Directory sync for Entra ID / Google Workspace users** (Graph / Directory API import). SSO
  federation works now; user import is LDAP/AD only.
- **SCIM connector library** (Microsoft 365, Google Workspace, Slack, Zoho, local banking apps)
  and outbound SCIM groups.
- **Password vaulting, privileged session proxy and recording** (spec: later advanced release).
- **GeoIP database** for country on every event (today country comes from upstream details
  when present; network-based new-location detection works without it).
- **Sender-constrained tokens (DPoP / mTLS)** for high-security integrations.
- **Keycloak login theme** with the product brand and house fonts.
- **Console sign-in through the organisation's own realm** (admins currently use the console
  account; option to federate console sign-in to the customer's IdP).
- **Load and failover testing** of Keycloak (clustered, Infinispan) and the API; HA deployment.
- **Report PDFs** (access review evidence, offboarding certificate) — CSV today.
- **Devices on the phone**: register the authenticator app as a trusted device.
- **Independent penetration test** including SAML/OIDC protocol tests and tenant isolation.
- Owner tasks: lawyer review of terms/privacy and DPAs, Data Protection Commission registration,
  CSA licensing clarification for any managed services, pilot design partners (3–5), pricing
  validation, final brand name, app store accounts, Firebase project, Paystack live keys, SMTP
  provider, hosting region decision.

## Not claimed

The product helps organisations implement and evidence access controls relevant to the Bank of
Ghana Cyber and Information Security Directive 2026 and Act 843. It is not Bank of Ghana
approved, and compliance depends on each organisation's implementation and governance.
