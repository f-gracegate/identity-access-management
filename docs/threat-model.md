# Threat model (Project 04)

An IAM compromise opens every connected application, so security is a design constraint.

| Threat | Risk | Controls in this build |
| --- | --- | --- |
| Account takeover | Attacker signs in as staff | Keycloak password policy and lockout; MFA required for everyone by default (TOTP, passkeys, security keys); failed-burst, new-network, unexpected-country and impossible-travel findings; sessions revocable per person |
| Privilege escalation | Someone grants themselves admin access | Server-side permission checks on every endpoint; nobody assigns, approves or certifies their own access; privileged roles can't be assigned directly, granted to groups or by rules — only time-limited elevation with approval (two people for critical apps); owner/security-admin console roles need a second administrator |
| Cross-tenant access | One customer reads another's data | Row-level security forced on every tenant table plus membership checks; one Keycloak realm per organisation (separate users, sessions, keys, clients); tests for both |
| Token theft | Stolen token reused | Short access tokens (5 min), refresh-token rotation with reuse refused (`revokeRefreshToken`, max reuse 0), sessions revocable, signing-key rotation |
| Session hijacking | Session cookie reused | httpOnly, Secure, SameSite cookies; CSRF tokens; portal cookie scoped to `/api/v1/portal`, 1 hour |
| Insider abuse | Administrator misuses access | Separation of duties rules; dual control for critical changes; hash-chained, append-only audit; privileged activity log; break-glass post-use review by another person; platform staff have no customer data access in the console |
| SSO misconfiguration | Token leakage or bypass | Exact redirect URIs (no wildcards, https or localhost or app schemes), PKCE S256, implicit and password grants off, ID tokens validated for signature (RS256 only), issuer, audience, expiry and nonce; standard protocols only, served by Keycloak |
| Provisioning abuse | Unauthorised accounts created in apps | Provisioning only from reconciled grants; SCIM targets checked against private/metadata addresses; jobs audited; manual changes confirmed by the owner |
| Recovery abuse | Takeover via password reset | Resets through Keycloak email links or temporary passwords that must be changed; MFA reset forces re-enrolment and ends sessions; every reset recorded in lifecycle history |
| Leaver keeps access | Former staff still signs in | Leaver workflow disables the account, ends sessions, revokes every grant in the engine and in SCIM apps, reads it back and reports what is verified; scheduled leavers and contractor end dates run automatically; a sign-in by an offboarded identity raises a critical finding |
| Audit tampering | Evidence altered or deleted | Application role can't update or delete audit, lifecycle, policy-version or privileged-activity rows; audit entries hash-chained per organisation with a verify endpoint |
| Supply chain | Malicious dependency | Hash-pinned Python locks, npm lockfile, pip-audit, npm audit, gitleaks, Trivy in CI |
| Denial of service | People can't sign in | Rate limits on sign-in, portal and APIs; Keycloak behind Caddy; worker retries; single-server today (HA is on the left-to-do list) |

Findings are risk indicators. Only a person escalates one to a confirmed incident.
