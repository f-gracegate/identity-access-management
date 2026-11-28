# identity_guard

Identity Guard: access approvals, security alerts and an authenticator on Android and iOS.
Powered by GraceGate Technologies.

The mobile app for the Identity and Access Management console. It is for administrators,
approvers and security staff who need to act away from their desk. Everything else about
identities, applications and policies is managed on the web console.

## Screens

| Tab | What it does | Shown when the member has |
| --- | --- | --- |
| **Approvals** | Access requests waiting for me, pending privileged elevations I can approve, and critical changes that need a second administrator. Each one shows who asked, what, why and for how long. Rejecting needs a reason; approving a critical change needs the console password again. | `access_requests.approve`, `privileged_access.approve` or `changes.approve` |
| **Alerts** | Open and acknowledged critical/high security findings, with details and **Acknowledge**. A finding is a risk indicator, not proof that an account is compromised. | `findings.read` (`findings.manage` to acknowledge) |
| **Authenticator** | A built-in TOTP authenticator for the person's own accounts. Works offline, and also opens from the sign-in screen. | always |
| **More** | My console account, organisation switcher, notifications, push test, app lock, two-step sign-in status, sign out, about. | always |

**Emergency actions.** From a finding's person, or from **Find a person** on the Alerts tab
(`users.read`), a person's page offers **Suspend now** (`users.suspend`, reason required) and
**End all sessions** (`sessions.revoke`). There is no other identity administration on mobile.

**Confirming it's you.** Every approve/reject decision and every emergency action asks for
Face ID, fingerprint or the phone passcode before anything is sent, whether or not the app lock
is on. A phone without a screen lock cannot send them.

## API

The app uses the console API at `/api/v1` with bearer tokens (`client: "mobile"` on sign-in and
MFA), rotates the refresh token once when the access token expires, and sends the chosen
organisation in `X-Organisation-Id`. Permissions come from `GET /api/v1/auth/me`
(`memberships[].permissions`, dotted names such as `access_requests.approve`).

| Screen | Calls |
| --- | --- |
| Approvals | `GET /access-requests?to_approve=true`, `POST /access-requests/{id}/approve` / `reject`; `GET /privileged-access/requests?status=pending`, `POST /privileged-access/requests/{id}/approve` / `reject`; `GET /security/changes?status=pending`, `POST /security/changes/{id}/decide` |
| Alerts | `GET /findings?severity=critical,high&status=open,acknowledged`, `GET /findings/{id}`, `PATCH /findings/{id}` |
| People | `GET /identities?q=`, `GET /identities/{id}`, `POST /identities/{id}/suspend`, `POST /identities/{id}/sessions/revoke-all` |
| More | `GET /notifications`, `POST /notifications/read`, `POST /me/push-devices`, `POST /me/push-devices/test`, `POST /auth/logout` |

Notification links open in the app: `/security/findings/ID`, `/governance/requests/ID`,
`/privileged/ID` and `/security/changes/ID`.

## Authenticator

- Add an account by scanning its `otpauth://` QR code (camera, via `mobile_scanner`), pasting
  the `otpauth://totp/...` link, or typing the setup key with an account name (6 digits, 30 s,
  SHA1).
- Supports SHA1, SHA256 and SHA512, 6–8 digits, periods of 5–300 s. Counter-based (HOTP) codes
  are not supported.
- Codes are generated on the phone (RFC 6238, `lib/core/totp.dart`, HMAC from `crypto`), so they
  work offline. Tap a code to copy it.
- Secrets are stored only in secure storage (iOS Keychain, readable while the phone is unlocked
  and never restored onto another device; Android Keystore). They are never sent to the server,
  are kept when you sign out, and are not backed up: keep each website's recovery codes.

## Running

```
flutter pub get
flutter run --dart-define=API_BASE_URL=https://api.example.com
```

Without `API_BASE_URL` the app talks to a local API on port 8400 (`localhost` on the iOS
simulator, `10.0.2.2` on the Android emulator). Plain HTTP is only allowed to those local
addresses. Push notifications need the `FIREBASE_API_KEY`, `FIREBASE_APP_ID`,
`FIREBASE_SENDER_ID` and `FIREBASE_PROJECT_ID` dart-defines; without them the app works and
reports push as not set up.

Fonts are bundled (Poppins for text, Montserrat for headings; see `assets/fonts/OFL-*`), so the
app never fetches fonts at run time.

## Checks

```
dart format -l 100 lib test
flutter analyze
flutter test
```

`test/totp_test.dart` checks the authenticator against the RFC 6238 and RFC 4226 test vectors;
`test/app_test.dart` drives the screens against a fake API.
