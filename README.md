# Identity and Access Management

Project 04 of the GraceGate portfolio: a Ghana-first identity and access management platform for
SMEs, banks, fintechs, schools, hospitals, government and enterprises. *One identity. Controlled
access. Complete visibility.* Powered by GraceGate Technologies.

- **Identity engine:** Keycloak 26, one realm per customer organisation, driven through a
  replaceable adapter (`backend/app/engine/`). Sign-in, MFA, passkeys, OIDC, OAuth 2.0, SAML 2.0,
  sessions and signing keys.
- **Control plane:** FastAPI + PostgreSQL (row-level security on every tenant table) + Redis.
  Identities and joiner/mover/leaver lifecycle, roles and attribute rules, SSO applications,
  provisioning (Keycloak, SCIM, manual tasks), access requests and reviews, privileged access
  and break glass, risk findings, hash-chained audit, billing.
- **Web console** (Next.js) and **employee portal** (`/portal/<organisation>`).
- **Mobile app** "Identity Guard" (Flutter): approvals, alerts, emergency actions, authenticator.

See [docs/PRD.md](docs/PRD.md) for what's built and what's left.

## Run it locally

```bash
docker compose up --build
```

| Service | Address |
| --- | --- |
| Web console | http://localhost:3840 |
| API (docs at `/api/docs`) | http://localhost:8400 |
| Keycloak (sign-in pages, admin `kcadmin` / `kcadmin_dev`, development only) | http://localhost:8480 |
| Mailpit (emails Keycloak sends) | http://localhost:8425 |

Sign in to the console with the development seed account `Admin` / `password`; you must change
the password at first sign-in. The seed also creates **Demo Fintech Ghana** with 24 people, 7
applications, roles, rules, a review campaign and a month of sign-in history. Its employee
portal is at http://localhost:3840/portal/demo-fintech (demo people have no password: reset one
from their page with "Temporary password" to try it).

## Tests

```bash
docker compose run --rm backend pytest                 # 100+ tests, in-memory engine
docker compose run --rm backend pytest tests_engine    # live Keycloak adapter tests
cd apps/web && npm run lint && npx next build
cd apps/mobile && flutter analyze && flutter test
```

## Layout

```
backend/            FastAPI app (app/engine = Keycloak boundary, app/iam = IAM services)
backend/tests       API and service tests (fake engine)
backend/tests_engine  tests against a real Keycloak
apps/web            Next.js console and employee portal
apps/mobile         Flutter app (Android and iOS)
deploy/             production compose (Caddy, Keycloak + its own database, backups)
docs/               PRD, API, security, threat model, operations, deployment
```
