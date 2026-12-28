# Qbits Convert Licensing API

Base URL: `http(s)://<host>/api`. All bodies are JSON. Requests are validated
server-side; unknown fields are rejected.

## Response format

```json
{ "ok": true, "data": { ... } }
{ "ok": false, "error": { "code": "DEVICE_LIMIT_REACHED", "message": "Human readable", "details": { ... } } }
```

### Error codes

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | Invalid input; `details` is a list of `{ path, message }` |
| 400 | `INVALID_PUBLIC_KEY` | Not an Ed25519 / P-256 SPKI public key, or a private key was sent |
| 401 | `UNAUTHORIZED` | Admin session missing, expired or revoked |
| 401 | `INVALID_CREDENTIALS` | Admin login failed (same message for unknown email / wrong password) |
| 401 | `OTP_INVALID` / `OTP_EXPIRED` | Wrong or expired code (`details.attemptsRemaining`) |
| 401 | `AUTH_TOKEN_INVALID` | Post-OTP auth token invalid, expired or already used |
| 401 | `CHALLENGE_INVALID` / `SIGNATURE_INVALID` | Device proof-of-possession failed |
| 401 | `SESSION_INVALID` / `SESSION_EXPIRED` / `DEVICE_REVOKED` | Device session no longer valid; sign in again with OTP |
| 403 | `CSRF_CHECK_FAILED` | Admin mutation without `X-Requested-With: XMLHttpRequest` |
| 403 | `LICENSE_INACTIVE` | License suspended/expired or payment pending (`details.reason`) |
| 404 | `NOT_FOUND` / `DEVICE_NOT_FOUND` | Unknown resource |
| 409 | `EMAIL_IN_USE` | Duplicate customer email |
| 409 | `PAYMENT_REQUIRED` | Activating an unpaid license without `authorizeUnpaid: true` |
| 409 | `USER_HAS_ACTIVE_DEVICES` | Revoke devices before deleting the user |
| 409 | `DEVICE_LIMIT_REACHED` | Two devices already active (`details.activeDevices`) |
| 409 | `DEVICE_KEY_MISMATCH` | Known device ID presented with a different key |
| 409 | `REPLACEMENT_NOT_ALLOWED` | Invalid replacement target |
| 429 | `RATE_LIMITED` / `OTP_COOLDOWN` / `OTP_ATTEMPTS_EXCEEDED` / `RECOVERY_LIMIT_REACHED` | Throttling (`details.retryAfterSeconds` where relevant) |

---

## Admin API (`/api/admin`)

Authentication: HttpOnly, `SameSite=Strict` cookie `qc_admin_session` (JWT bound
to a server-side, revocable session). Every non-GET request must send
`X-Requested-With: XMLHttpRequest`. CORS is limited to `CORS_ORIGINS`.

| Method | Path | Body / Query | Result |
| --- | --- | --- | --- |
| POST | `/admin/login` | `{ email, password }` | `{ admin, expiresAt }` + session cookie |
| POST | `/admin/logout` | – | Revokes session, clears cookie |
| GET | `/admin/me` | – | `{ admin }` |
| GET | `/admin/stats` | – | Totals: users, students, employees, paid, unpaid, active/suspended licenses, collected INR, active devices |
| GET | `/admin/users` | `search, userType=STUDENT\|EMPLOYEE, payment=paid\|unpaid, license=ACTIVE\|SUSPENDED\|EXPIRED, page, pageSize (≤100), sort, order` | `{ items: User[], pagination }` |
| POST | `/admin/users/email-code` | `{ email }` | `{ email, expiresInSeconds, resendAfterSeconds }` — emails a 6-digit code from the configured Gmail account |
| POST | `/admin/users` | `{ name, phone, email, userType, educationLevel?, profession?, paymentDone, paymentValue, licenseStatus?, authorizeUnpaid?, maxDevices?, otp }` | `201 { user }` — `otp` is the code sent to that email. A paid amount also emails an invoice. |
| GET | `/admin/invoices` | `search, page, pageSize` | `{ items: Invoice[], pagination }` |
| GET | `/admin/invoices/:id` | – | `{ invoice }` including the email HTML |
| POST | `/admin/invoices/:id/resend` | – | `{ invoice }` — emails the invoice again |
| GET | `/admin/users/:id` | – | `{ user, devices[], activity[] }` |
| PUT | `/admin/users/:id` | `{ name, phone, email, userType, educationLevel, profession, maxDevices }` (profile only) | `{ user }` |
| DELETE | `/admin/users/:id` | `{ confirmEmail }` | `{ deleted: true }` |
| PATCH | `/admin/users/:id/status` | `{ licenseStatus, authorizeUnpaid?, reason? }` | `{ user }` |
| PATCH | `/admin/users/:id/payment` | `{ paymentDone, paymentValue, note? }` | `{ user }` |
| POST | `/admin/users/:id/backup-email-code` | `{ backupEmail }` | `{ email, expiresInSeconds, resendAfterSeconds }` — emails a 6-digit code to the backup address |
| PATCH | `/admin/users/:id/backup-email` | `{ backupEmail, otp }` (`backupEmail: null` clears it and does not need a code) | `{ user }` — `otp` is the code sent to that backup email. The backup email can then be used for Electron sign-in and recovery. |
| GET | `/admin/users/:id/devices` | – | `{ devices[], activeDevices, maxDevices }` |
| POST | `/admin/devices/:id/revoke` | `{ reason? }` | `{ device, activeDevices, maxDevices }` |
| GET | `/admin/audit-logs` | query: `category` (`admin`, `users`, `payments`, `licenses`, `devices`, `recovery`, `otp`), `actorType` (`ADMIN`/`CUSTOMER`/`SYSTEM`), `search` (customer name/email or admin email; matches deleted users via the logged email), `page`, `pageSize` ≤ 100 | `{ items: [{ id, action, actorType, adminEmail, user, deviceId, ip, metadata, createdAt }], pagination }`, newest first |

Rules enforced by the server:

- `STUDENT` requires `educationLevel` (`SCHOOL|UG|PG`) and no profession;
  `EMPLOYEE` requires `profession` and no education level (also a DB CHECK constraint).
- `paymentValue` is a non-negative INR amount with ≤ 2 decimals (DB CHECK ≥ 0).
- Payment and license status are independent. Setting `licenseStatus: ACTIVE`
  for an unpaid user requires `authorizeUnpaid: true`; the override is cleared
  when the license is suspended/expired or the payment is recorded.
- The desktop app is only allowed in when `licenseStatus = ACTIVE` **and**
  (`paymentDone` **or** the explicit unpaid override).
- Delete requires the exact email and no ACTIVE devices; audit history is kept.

`User` objects: `id, name, phone, email, userType, educationLevel, profession,
paymentDone, paymentValue ("1499.00"), paymentUpdatedAt, licenseStatus,
allowUnpaidActivation, licenseEligible, activeDevices, maxDevices, createdAt, updatedAt`.

`Device` objects (admin): `id, deviceName, maskedDeviceId ("A1B2••••C3D4"),
platform, status, keyAlgorithm, activatedAt, lastSeenAt, loggedOutAt, revokedAt,
revokeReason (ADMIN|REPLACED), replacedById`. Raw device IDs, hashes and public keys
are never returned.

### Excel export

`GET /admin/export/:kind` where `kind` is `users`, `payments` or `audit-logs`. Accepts the
same filter query parameters as the matching list endpoint (`page`/`pageSize` are ignored:
every matching row is exported, up to 50,000). Returns an `.xlsx` file
(`Content-Disposition: attachment; filename="qbits-<kind>-YYYY-MM-DD.xlsx"`, row count in
`X-Export-Rows`). Dates are shown in `EXPORT_TIMEZONE` (default `Asia/Kolkata`). Cell values
are written literally, never as formulas. Each export is audited as `DATA_EXPORTED` with the
filters and row count.

---

## Payments

Every payment is stored in the `Payment` table with its **transaction ID**, which is unique
across Razorpay and manual entries, so the same payment can never be counted twice.
The user keeps a summary (`paymentDone`, `paymentValue`, `paymentTransactionId` = latest).
Payment records are kept when a user is deleted.

### Razorpay webhook: `POST /api/webhooks/razorpay`

Configure in Razorpay Dashboard → Settings → Webhooks:

- URL: `https://<api-host>/api/webhooks/razorpay`
- Secret: the same value as `RAZORPAY_WEBHOOK_SECRET`
- Events: `payment.captured`, `order.paid`, `payment.failed`, `refund.processed`

The `X-Razorpay-Signature` header (HMAC-SHA256 of the raw body) is verified before anything
is read; invalid → `401`, secret not configured → `503`. Payment status is only ever taken
from this server-to-server call, never from the browser checkout callback.

Matching the payment to a customer, in order:

1. `notes.user_id` (pass the customer's ID in Checkout `notes` if you have it)
2. `notes.email`
3. the email the payer entered in Razorpay Checkout

| Event | Effect |
|---|---|
| `payment.captured` / `order.paid` | Stores the payment (`pay_…` ID, order ID, amount, method). Matched customer becomes paid; the amount is added to what they already paid. A customer still in their initial "awaiting payment" suspension is activated automatically (`RAZORPAY_AUTO_ACTIVATE`); a license an admin has suspended/expired is never changed. Unmatched payments are stored for an admin to assign. |
| `payment.failed` | Stored as failed; customer unchanged. A later capture of the same payment succeeds. |
| `refund.processed` | Full refund → payment marked refunded and its amount removed from the customer's paid total (unpaid if nothing remains). Partial refunds are only logged. |

Retries and duplicate events are idempotent (`result: "duplicate"`). Response:
`{ ok: true, data: { event, result } }` with `result` one of `applied`, `unmatched`,
`duplicate`, `failed_recorded`, `refunded`, `partial_refund`, `ignored`.

### Manual payments (admin)

`POST /admin/users` and `PATCH /admin/users/:id/payment` accept an optional
`transactionId` (3–100 chars: letters, digits, `- _ . / : #`) when `paymentDone` is true.
A payment record (source `MANUAL`) is stored when a user becomes paid or a new transaction
ID is entered. Re-using an existing transaction ID → `409 TRANSACTION_EXISTS`.

### Admin endpoints

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/admin/payments` | `source` (`RAZORPAY`/`MANUAL`), `status` (`CAPTURED`/`FAILED`/`REFUNDED`), `unmatched=true`, `search` (transaction/order ID, email, customer), `page`, `pageSize` | `{ items, unmatchedCount, pagination }` |
| POST | `/admin/payments/:id/assign` | `{ email }` | Links an unmatched successful payment to that customer and applies it |

`GET /admin/users/:id` also returns `payments` (newest first).

---

`license` on status, heartbeat, activate, replace, and reset-pc includes `status`, `eligible`, and `expiresAt` (ISO timestamp or `null` for lifetime). `modules` is always `{ core, image, pdf, document, music, video }`. `core` is true when Image, PDF, or Document is true. A module that is not purchased, refunded, or removed is `false`. Device counts stay on `devices.active` and `devices.max`.

## Website store (`/api/public`)

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| GET | `/public/products` | – | Catalog: Full pack ₹6,499, Core bundle ₹3,999, Image/PDF/Document/Music/Video ₹1,500 each, Music & Video bundle ₹2,499, 1 included device, extra device ₹500 |
| POST | `/public/checkout` | `{ name, phone, email, modules: ["core"\|"image"\|"pdf"\|"document"\|"music"\|"video"], extraDevices }` | Creates a pending order. `"core"` grants Image, PDF, and Document. Music and Video can be bought on their own. Extra devices require a Core suite in this checkout or already active |
| GET | `/public/checkout/:id` | – | Order status and the license modules after payment capture |
| POST | `/public/account/request-otp` | `{ email }` | Same license email used by desktop OTP sign-in |
| POST | `/public/account/verify-otp` | `{ email, otp }` | `{ accountToken, account }` with modules, license status, and devices |
| GET | `/public/account` | `Authorization: Bearer <accountToken>` | Current entitlements from the database |

A successful Razorpay webhook writes the purchased modules and extra-device allowance before the customer can use them. The website must refresh entitlements from these endpoints after payment.

## Public sign-up API (`/api/public`) — for the website form

### `POST /api/public/register`

No authentication. Accepts `application/json` or a plain HTML form post
(`application/x-www-form-urlencoded`). Blank fields are treated as not provided.

| Field | Required | Rules |
|---|---|---|
| `name` | yes | 2–120 characters |
| `phone` | yes | digits, optional leading `+`, spaces/dashes allowed (8–20 chars) |
| `email` | yes | valid email; stored lower-case; must not already be registered |
| `userType` | yes | `STUDENT` or `EMPLOYEE` |
| `educationLevel` | students only | `SCHOOL`, `UG` or `PG` |
| `profession` | employees only | up to 120 characters |
| `website` | no | honeypot: hide it in the form; if filled the request is accepted but nothing is stored |

Any other field (e.g. `paymentDone`, `paymentValue`, `licenseStatus`) is rejected with
`400`. A customer created here always starts **unpaid and SUSPENDED**; an admin records
payment and unsuspends them in the dashboard. The sign-up is audited as `USER_CREATED`
by `CUSTOMER` with `metadata.source = "public_form"`.

Responses:

- `201` → `{ ok: true, data: { name, email, userType, status: "PENDING_PAYMENT" } }`
- `400 VALIDATION_ERROR` → `error.details` lists the failing fields
- `409 EMAIL_IN_USE` → email already registered
- `429 RATE_LIMITED` → more than 10 sign-ups per IP per hour
- `403 FORBIDDEN` → `PUBLIC_REGISTRATION_ENABLED=false`

CORS: any origin by default (no cookies are used); restrict with `PUBLIC_FORM_ORIGINS`.

Example (browser):

```js
const res = await fetch("https://api.your-domain.com/api/public/register", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name, phone, email, userType: "STUDENT", educationLevel: "UG" }),
});
const body = await res.json();
if (!body.ok) showError(body.error.message, body.error.details);
```

---

## Customer licensing API (`/api/license`) — for the desktop app

No cookies; the desktop app holds tokens in memory / OS secure storage.

### Device identity (client responsibilities)

1. On first run, generate a random **device ID** (≥ 16 URL-safe chars, e.g. 24
   random bytes base64url) and a key pair: **Ed25519** (default) or **ECDSA P-256**
   (for TPM / Secure Enclave backed keys).
2. Keep the private key in OS-protected storage (Windows DPAPI / Credential
   Manager / TPM, macOS Keychain / Secure Enclave, Linux libsecret). It never
   leaves the device.
3. Send the public key as SPKI (PEM or base64 DER) during activation.
4. For every signed operation, fetch a one-time challenge and sign the UTF-8 string:

```
qbits-convert-v1\n{ACTION}\n{challengeId}\n{nonce}\n{deviceId}
```

Ed25519 signatures are raw 64 bytes; ECDSA signatures may be DER or raw `r||s`.
Send them base64-encoded. Challenges expire after 2 minutes, are single use and
bound to one action.

The server stores only `HMAC-SHA256(DEVICE_ID_PEPPER, deviceId)` and the public key.

### Endpoints

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| POST | `/license/request-otp` | `{ email, purpose?: "LOGIN"\|"RECOVERY" }` | License email or backup email: generic message + `expiresInSeconds`, `resendAfterSeconds`. The code is sent to the email in the request. Unknown email: `404 LICENSE_NOT_REGISTERED` and no code is sent |
| POST | `/license/verify-otp` | `{ email, otp }` | `{ authToken, expiresInSeconds (600), purpose, user, license, devices: { active, max }, modules }` |
| POST | `/license/challenge` | `{ action: "ACTIVATE"\|"REPLACE"\|"HEARTBEAT"\|"STATUS"\|"LOGOUT" }` | `201 { challengeId, nonce, action, expiresAt, signingFormat }` |
| POST | `/license/activate-device` | `{ authToken, deviceId, publicKey, deviceName, platform, challengeId, signature }` | `{ sessionToken, sessionExpiresAt, heartbeatIntervalSeconds, device, license, devices, modules }` |
| POST | `/license/heartbeat` | `{ sessionToken, deviceId, challengeId, signature }` | `{ sessionExpiresAt, nextHeartbeatInSeconds, license, device, devices, modules }` |
| POST | `/license/status` | same as heartbeat | `{ licensed, reason, license, user, device, devices, modules, sessionExpiresAt, heartbeatIntervalSeconds }` |
| POST | `/license/logout` | same as heartbeat | `{ loggedOut: true, devices }` — slot released immediately |
| POST | `/license/recover-device` | `{ authToken }` | `{ devices: [{ id, deviceName, platform, maskedDeviceId, activatedAt, lastSeenAt }], activeDevices, maxDevices, canActivateWithoutReplacement, replacementsRemaining, requiresSupport }` |
| POST | `/license/replace-device` | `{ authToken, replaceDeviceId, deviceId, publicKey, deviceName, platform, challengeId, signature }` | Same as activation + `replacedDevice` |
| POST | `/license/reset-pc` | `{ authToken, deviceId, publicKey, deviceName, platform, macAddress?, challengeId, signature }` | Signs this PC in only when `deviceId` or `macAddress` matches a stored device. Otherwise `403 PC_NOT_RECOGNIZED` |

### Flows

**Sign in / activate**

```
request-otp → (email) → verify-otp → authToken
challenge(ACTIVATE) → sign → activate-device → sessionToken
```

- Existing device (same device ID + same key): new session, no extra slot.
- New device: registered if fewer than 2 ACTIVE devices, otherwise
  `409 DEVICE_LIMIT_REACHED` listing the active devices (auth token is *not*
  spent, so the app can continue straight into recovery).
- Activation runs in a transaction holding a row lock on the user, and the DB
  enforces `UNIQUE(userId, slot)` with `slot ∈ {1,2}` for ACTIVE devices, so
  concurrent requests can never create a third active device.
- The auth token is single-use: it is consumed by a successful activation or replacement.

**Heartbeat / stale sessions**

- Send a heartbeat every `heartbeatIntervalSeconds` (default 900 s).
- Each heartbeat slides the session expiry to `now + DEVICE_STALE_AFTER_HOURS`
  (default 168 h). The stale window must be ≥ 3 heartbeat intervals, so a single
  missed heartbeat (crash, sleep, network loss) never frees a slot.
- A background sweeper (and every activation) marks devices with no contact for
  longer than the stale window as `LOGGED_OUT`, releasing the slot and revoking
  sessions. The device can sign in again later with OTP.
- `403 LICENSE_INACTIVE` on heartbeat means the license was suspended/expired or
  payment is pending: lock the app but keep the session (it resumes when the admin reactivates).

**This PC was reset**

```
request-otp {purpose: RECOVERY} → verify-otp → authToken
challenge(ACTIVATE) → sign → reset-pc { deviceId, macAddress }
```

- The desktop app sends the device id stored on this PC and the PC's MAC address.
- Sign-in succeeds only when one of those matches a device already stored for the account. The same device slot is used again.
- A different PC gets `403 PC_NOT_RECOGNIZED` and is not logged in.

**Replace a different PC (device limit)**

```
recover-device {authToken} → list of active devices with last-seen
user picks the old PC → challenge(REPLACE) → sign with NEW key → replace-device
```

- Only the selected device is revoked (`REVOKED`, reason `REPLACED`, linked via
  `replacedById`); the other PC keeps working. History is preserved.
- The owner receives an email notification; `ACCOUNT_RECOVERY_STARTED` and
  `DEVICE_REPLACED` are written to the audit log.
- If a free slot exists (`canActivateWithoutReplacement: true`), the same auth
  token can be used with `activate-device` instead.
- Self-service replacements are limited (`RECOVERY_MAX_REPLACEMENTS` per
  `RECOVERY_WINDOW_DAYS`, default 2 per 30 days). Beyond that the API returns
  `429 RECOVERY_LIMIT_REACHED`, logs `ACCOUNT_RECOVERY_BLOCKED`, and an admin
  must revoke the old device from the dashboard.

### OTP rules

- 6 digits from a CSPRNG, stored as `HMAC-SHA256(OTP_PEPPER, otpId:otp)`, never
  logged or returned.
- Expires after 5 minutes; requesting a new code invalidates the previous one.
- 60 s resend cooldown, max 5 codes per email per hour, IP rate limits on request and verify.
- Max 5 attempts per code (attempts are reserved atomically, so parallel guesses
  cannot exceed the limit); then `OTP_ATTEMPTS_EXCEEDED` until a new code is requested.
- Single use: the verify step atomically sets `verifiedAt`.
- Responses for unregistered emails are indistinguishable from registered ones.
