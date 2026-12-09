# Qbits Convert – Licensing Backend

Express + TypeScript + Prisma (PostgreSQL / Supabase) service that powers:

- the **admin API** used by `admin_front` (customers, payments, licenses, devices), and
- the **customer licensing API** the Qbits Convert desktop app will call
  (email OTP sign-in, cryptographic device registration, 2-device limit,
  heartbeat, logout and PC-reset recovery).

Full endpoint reference: [docs/API.md](docs/API.md).

## Requirements

- Node.js 20+
- PostgreSQL 14+ (Supabase works) — or the bundled embedded Postgres for local dev

## Quick start (local)

```bash
cd admin_back
npm install
cp .env.example .env            # then set secrets + ADMIN_EMAIL / ADMIN_PASSWORD

npm run db:local                # terminal 1: local PostgreSQL on :5433 (skip if you use Supabase)
npm run db:deploy               # apply migrations
npm run db:seed                 # create the initial admin from ADMIN_EMAIL / ADMIN_PASSWORD
npm run dev                     # API on http://localhost:4000
```

> Recent npm versions (e.g. npm 12) block dependency install scripts by default. This project's
> `package.json#allowScripts` already allow-lists the ones it needs (Prisma,
> argon2, esbuild, embedded-postgres). If you see "install scripts blocked",
> run `npm install-scripts approve <package>` and `npm rebuild`.

Generate secrets with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

## Scripts

| Script | Purpose |
| --- | --- |
| `npm run dev` | Start API with auto-reload (tsx) |
| `npm run build` / `npm start` | Compile to `dist/` and run in production |
| `npm test` | Integration tests (spins up a throwaway PostgreSQL, applies migrations) |
| `npm run typecheck` | TypeScript check |
| `npm run db:local` | Persistent local PostgreSQL (embedded binaries) on port 5433 |
| `npm run db:migrate` | Create/apply a migration in development |
| `npm run db:deploy` | Apply migrations (CI / production) |
| `npm run db:seed` | Create the initial admin (no public registration exists) |

## Supabase

Set `DATABASE_URL` to the pooled connection string (port 6543, append
`?pgbouncer=true`) and `DIRECT_URL` to the direct connection (port 5432), then run
`npm run db:deploy` and `npm run db:seed`.

## Email

OTP generation and verification stay in this service. Outbound email is sent
by the standalone Vercel mailer (`POST {MAILER_URL}/api/send`). This process
does not open an SMTP connection when the remote mailer is configured.

Set these on Render:

```env
MAILER_URL=https://qbits-mailer.vercel.app
MAILER_API_KEY=<same value as the Vercel mailer project>
SUPPORT_EMAIL=support@qbitslabs.com
```

`MAILER_URL` and `MAILER_API_KEY` are required in production. `SMTP_*` is not.
`MAIL_FROM` is applied by the Vercel mailer, not by this service.
`SUPPORT_EMAIL` is still used in the templates built here.

On startup the server polls `GET {MAILER_URL}/api/health` every 10 minutes.
That check is monitoring only. It does not send mail and it does not warm SMTP.

Local development can keep using Gmail SMTP when `MAILER_URL` or
`MAILER_API_KEY` is unset:

| Variable | Example |
| --- | --- |
| `SMTP_HOST` | `smtp.gmail.com` |
| `SMTP_PORT` | `587` (STARTTLS) or `465` (TLS) |
| `SMTP_SECURE` | `false` for 587, `true` for 465 |
| `SMTP_USER` / `SMTP_PASS` | Gmail address and App Password |
| `MAIL_FROM` | `"Qbits Convert <info@qbitslabs.com>"` |
| `SUPPORT_EMAIL` | Shown in email footers |

In development with neither transport configured, the server logs that an
email was not sent. The subject, body, and OTP are never logged.

## Configuration highlights

| Variable | Default | Notes |
| --- | --- | --- |
| `ADMIN_SESSION_TTL_HOURS` | 8 | Admin cookie/session lifetime |
| `OTP_TTL_SECONDS` | 300 | 5-minute OTP |
| `OTP_RESEND_COOLDOWN_SECONDS` | 60 | |
| `OTP_MAX_ATTEMPTS` | 5 | |
| `OTP_MAX_PER_HOUR` | 5 | Per email address |
| `AUTH_TOKEN_TTL_SECONDS` | 600 | Post-OTP token for activation/recovery |
| `HEARTBEAT_INTERVAL_SECONDS` | 900 | Returned to the desktop app |
| `DEVICE_STALE_AFTER_HOURS` | 168 | Must be ≥ 3 × heartbeat interval |
| `STALE_SWEEP_INTERVAL_SECONDS` | 600 | Background release of stale devices (0 = off) |
| `RECOVERY_MAX_REPLACEMENTS` / `RECOVERY_WINDOW_DAYS` | 2 / 30 | Self-service device replacements |
| `CORS_ORIGINS` | `http://localhost:5173` | Admin dashboard origins |
| `TRUST_PROXY` | 0 | Set to 1 behind a reverse proxy / load balancer |

## Production checklist

- Terminate TLS at a reverse proxy and set `TRUST_PROXY=1`, `NODE_ENV=production`
  (the API then rejects non-HTTPS requests and marks cookies `Secure`).
- Serve the admin dashboard from the same site as the API (e.g. `admin.example.com`
  proxying `/api` to this service) so the `SameSite=Strict` cookie stays first-party.
- Use unique, random 32+ character secrets; rotate `ADMIN_JWT_SECRET` to force all admins out.
  Do **not** rotate `DEVICE_ID_PEPPER`/`OTP_PEPPER` casually: device hashes depend on it.
- Remove `ADMIN_PASSWORD` from the environment after seeding.
- Run `npm run db:deploy` on each release.

## Project layout

```
prisma/
  schema.prisma          data model
  migrations/            SQL migrations (incl. CHECK constraints)
  seed.ts                initial admin
scripts/local-db.ts      embedded PostgreSQL for development
src/
  app.ts, server.ts      Express app + entrypoint (stale-device sweeper)
  config.ts              validated environment
  routes/                admin.ts, license.ts
  services/              users.ts, otp.ts, devices.ts
  middleware/adminAuth.ts
  lib/                   crypto, device signature verification, audit, mailer, email templates, errors
tests/                   Vitest + Supertest integration tests
docs/API.md              API reference
```
