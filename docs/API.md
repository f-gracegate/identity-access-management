# API

Base path `/api/v1`. Interactive docs at `/api/docs` in development. Errors are
`{"error": {"code", "message"}, "request_id"}`.

## Authentication

| Caller | How |
| --- | --- |
| Console (browser) | httpOnly cookies from `/auth/login`, `x-csrf-token` header on changes, `X-Organisation-Id` header |
| Mobile app | `Authorization: Bearer <access token>` (mobile session), `X-Organisation-Id` |
| Enterprise systems | `Authorization: Bearer iak_...` API key with scopes, optional IP allow-list |
| Employees | Portal cookie set after signing in through the organisation's realm |

Sign-in to applications (OIDC, OAuth 2.0, SAML) is served by the identity engine at
`https://<AUTH_DOMAIN>/realms/org-<id>/...`. Each application's page in the console shows its
issuer, discovery, token, JWKS, logout and SAML metadata URLs.

## Console endpoints (selection)

| Area | Endpoints |
| --- | --- |
| Identities | `GET/POST /identities`, `POST /identities/import`, `GET/PATCH /identities/{id}`, `POST /identities/{id}/suspend`, `/restore`, `/offboard`, `/cancel-offboarding`, `GET /identities/{id}/offboarding`, `/unlock`, `/reset-mfa`, `/reset-password`, `GET /identities/{id}/credentials`, `GET/DELETE /identities/{id}/sessions[/{sid}]`, `POST /identities/{id}/sessions/revoke-all`, `GET /identities/{id}/access`, `POST/DELETE /identities/{id}/roles[/{role_id}]`, `POST/DELETE /identities/{id}/entitlements[/{id}]`, `GET /identities/{id}/history`, `/events`, `/devices`, `POST /identities/{id}/link-user` |
| Groups and roles | `/groups`, `/groups/{id}/members`, `/groups/{id}/roles`, `/access-roles`, `/role-rules` (+ `/preview`), `/sod-rules`, `/permissions`, `/console-roles` |
| Applications | `GET/POST /applications`, `GET/PATCH/DELETE /applications/{id}`, `/rotate-secret`, `/test-connection`, `PUT /provisioning`, `POST /provisioning/sync`, `/users`, `/accounts`, `/entitlements` |
| Provisioning | `GET /provisioning/jobs`, `POST /provisioning/jobs/{id}/retry`, `POST /provisioning/jobs/{id}/confirm` |
| Governance | `GET/POST /access-requests`, `POST /access-requests/{id}/approve`, `/reject`, `/cancel`; `GET/POST /access-reviews`, `/start`, `/items/{item}`, `/items` (bulk), `/reassign`, `/complete`, `/cancel`, `/evidence.csv` |
| Privileged access | `/privileged-access/roles`, `/requests` (+ `/approve`, `/reject`, `/revoke`, `/post-review`), `/sessions`, `/audit`, `/break-glass` (+ `/activate`, `/seal`) |
| Security | `GET/PUT /security/policy`, `/security/policy/history`, `/security/changes` (+ `/decide`, `/cancel`), `/security/signing-keys` (+ `/rotate`), `/findings`, `/security-events` (+ `/collect`), `/audit-logs`, `/audit-logs/verify`, `/audit-logs/export.csv` |
| Integrations | `/directories` (+ `/sync`), `/service-accounts` (+ `/rotate`, `/disable`, `/owner`), `/api-keys`, `/webhooks` (+ `/test`) |
| Analytics | `/analytics/overview`, `/mfa-adoption`, `/privileged-access`, `/dormant-identities`, `/provisioning-failures` |

Critical actions (weakening the policy, approving critical changes, rotating keys) need the
administrator's password in the body (`password`) and, where someone else can approve, a second
administrator.

## Enterprise API (API key)

| Scope | Allows |
| --- | --- |
| `identities:read` | `GET /enterprise/identities/{id, employee ID or email}`, `/access` |
| `identities:write` | `POST /enterprise/identities` (joiner), `POST /enterprise/identities/{ref}/offboard` (leaver) |
| `scim` | SCIM 2.0 at `/scim/v2`: `Users` (list with `eq` filters, get, create, replace, patch, delete) and `Groups` (static groups, member patches). Deactivating or deleting a user runs the full leaver workflow |

## Webhooks

`identity.created`, `identity.updated`, `identity.suspended`, `identity.offboarded`,
`access.granted`, `access.revoked`, `access_request.decided`, `access_review.completed`,
`privileged_access.activated`, `break_glass.activated`, `finding.created`.
Header `X-IAM-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body" with the endpoint secret>`;
reject deliveries older than 5 minutes and de-duplicate on `X-IAM-Delivery`.

## Employee portal

`GET /portal/{slug}`, `/login` (redirect, optional `?action=totp|passkey|password`),
`/callback`, `POST /logout`, `GET /me`, `/apps`, `/access`, `/catalogue`, `GET/POST /requests`,
`POST /requests/{id}/cancel`, `GET/DELETE /sessions[/{id}]`.
