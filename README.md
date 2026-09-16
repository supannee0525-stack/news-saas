# Newborn NEWS — SaaS edition

Multi-tenant version of the Newborn Early Warning Score tool: many hospitals/wards use one
installation, each with their own staff, their own patient records, and their own LINE alert group.

The single-tenant tool in `/root/newborn-news-app` is untouched and keeps running at
`https://ai4you.click/newborn-news/`. This project is a separate app at
`https://ai4you.click/newborn-saas/`.

## How tenancy works

- **Logto** handles authentication only: who is signing in, verified email/password/social.
- **This app owns the tenant model** (`organizations`, `memberships`) in its own SQLite database.
  Tenant membership and roles are never read from the client — they come from the session row.
- Every data query is scoped by the `org_id` stored on the **session**, checked against a
  `memberships` row. A request cannot name its own org.
- Roles: `owner` > `admin` > `member`. Only `admin`+ can read/change org settings or invite people.

Keeping the tenant model local (rather than using Logto Organizations) means the isolation logic
is testable here, works on any Logto plan, and can adopt Logto Organizations later without a
data migration.

## Scoring integrity

`public/app.js` is loaded by both the browser and the server, so the score stored in the database
is produced by the same rules the staff member saw on screen. The server recomputes every
assessment from the raw vitals and ignores any score sent by the client.

## Layout

```
server.js          HTTP routing, static files, security headers
src/config.js      environment configuration
src/db.js          SQLite schema + connection
src/auth.js        Logto OIDC login (server-side), session cookies
src/jwt.js         JWKS fetch + JWT signature/claim verification
src/tenants.js     organizations, memberships, invites, per-org settings
src/assessments.js assessment storage (server-side scoring)
src/line.js        per-tenant LINE push/reply/webhook signature
public/            calculator UI, org console, shared scoring core
test/run-tests.js  isolation + auth test suite
```

## Run and test

```bash
npm start          # http://127.0.0.1:5640
npm test           # tenant isolation + auth suite
npm run check      # syntax + tests
```

Service: `systemctl restart newborn-news-saas` (env file `/etc/newborn-news-saas.env`).

## Logto setup (one time)

1. In Logto Console create an application of type **Traditional Web**.
2. Redirect URI: `https://ai4you.click/newborn-saas/auth/callback`
3. Post sign-out redirect URI: `https://ai4you.click/newborn-saas/`
4. Put the values in `/etc/newborn-news-saas.env`:
   ```
   LOGTO_ENDPOINT=https://<tenant-id>.logto.app
   LOGTO_APP_ID=...
   LOGTO_APP_SECRET=...
   ```
5. `systemctl restart newborn-news-saas`

Until those are set every `/api/*` route answers `401` and the app shows only the login screen —
it fails closed on purpose, because patient data lives behind it.

## LINE alerts per tenant

Each organization sets its own LINE channel in the org console (`/newborn-saas/console.html`):
Channel access token + Channel secret. The webhook URL shown there
(`/newborn-saas/api/line/webhook/<org-id>`) goes into that tenant's LINE Developers Console.
Inviting the bot to a group and posting one message binds that group to the organization.

An assessment that reaches Medium/High risk, or has a blood pressure below target, is saved and
pushes an alert to that organization's group. Repeat sends of the same case within 10 minutes are
suppressed.

## Wristband barcode

The HN field has a camera button that reads the barcode on a patient wristband. It uses the
browser's own `BarcodeDetector` where that exists (Android Chrome) and falls back to the bundled
ZXing decoder (`public/vendor/zxing.js`, refreshed with `npm run build:vendor`) elsewhere, so
iPhones work too. Decoding happens on the device — no image is uploaded anywhere.

Scanning a known HN fills in the name, gestational age and birth date the unit recorded earlier,
and works out today's DOL from that birth date (**the day of birth counts as DOL 1**). An unknown
HN prompts the nurse to enter those once; saving the assessment remembers them for next time.
Patient records are per-organization, like everything else.

## Not done yet

- Billing/plan enforcement (`organizations.plan` exists but nothing reads it).
- Patient data is stored in plain SQLite: file permissions only, no encryption at rest.
- No audit log of who viewed a record.
- Regulatory review (Thai FDA medical-device classification) has not been done.
