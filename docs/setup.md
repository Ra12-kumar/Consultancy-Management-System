# Setup

## Requirements
- Node.js 20.19 or newer (developed with Node 24) and npm 10+.
- A PostgreSQL database: a Neon project (free plan), or the local one in `docker-compose.dev.yml`.

## 1. Install
```bash
npm install
```
This installs the root tools plus both workspaces (`backend`, `frontend`) into one `node_modules`.

## 2. Configure
The project uses one settings file, `.env`, in the project root. Both apps read it: the backend through `backend/src/config/env.ts`, and the frontend through `frontend/next.config.ts`, where only `NEXT_PUBLIC_*` values reach the browser.

```bash
cp .env.example .env    # only when .env does not exist; never overwrite a working one
```
Set `SESSION_SECRET` to a random value:
```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

| Variable | Used by | Notes |
|---|---|---|
| `DATABASE_URL` | backend | PostgreSQL connection string (Neon: the pooled one) |
| `DIRECT_URL` | backend | Direct connection string, used by migrations |
| `SESSION_SECRET` | backend | 32+ random characters |
| `BACKEND_PORT` | backend | 5100 |
| `FRONTEND_URL` | backend | Allowed CORS origin (http://localhost:3000) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM` | backend | Optional in development (emails are logged); required in production |
| `NEXT_PUBLIC_API_BASE_URL` | frontend (browser) | http://localhost:5100/api. Never put secrets in `NEXT_PUBLIC_` values |

| `UPLOAD_DIR` | backend | Private upload folder (default `storage/uploads`, git-ignored). Never a public folder. |
| `API_DOCS` | backend | Swagger UI at `/api/docs`; on by default outside production |
| `WEBSITE_CHECK` | backend | `true` (default) checks the college website links in the background; `false` turns it off (use on small hosts or hosts whose disk is wiped on restart) |
| `WEBSITE_CHECK_DELAY_SECONDS` | backend | Wait before the background check starts (default 0) |

The backend refuses to start with missing or invalid settings and lists the variable names (never their values).

## 3. Run
```bash
npm run dev            # both
npm run dev:backend    # API only   -> http://localhost:5100/api/health
npm run dev:frontend   # web only   -> http://localhost:3000
```

## 4. Database
```bash
npm run prisma:deploy        # creates or updates the tables
npm run db:check             # shows the database name and tables (read-only)
npm run seed:catalog         # locations, courses and labelled FICTIONAL sample colleges (adds only what is missing)
npm run seed:remove-samples  # removes every sample college and its fees, e.g. before going live
npm run migrate:stage2       # once, when upgrading a Stage 1 database (run after seed:catalog)
```
Tests use the separate `education_consultancy_test` database and refuse to run against any other.

## 5. Checks and builds
```bash
npm run lint && npm run typecheck && npm test && npm run build
```

## 6. Email through Brevo
Emails (verification, password reset, admin invitations, notices) go out through Brevo's SMTP relay.

1. In Brevo, open **Settings → SMTP & API → SMTP**. Copy the **SMTP login** (looks like `xxxx@smtp-brevo.com`) and an **SMTP key** (`xsmtpsib-…`).
2. In Brevo, open **Senders, domains & dedicated IPs** and verify the address you send from.
3. In the root `.env`, set:
   ```
   SMTP_HOST=smtp-relay.brevo.com
   SMTP_PORT=587
   SMTP_SECURE=false
   SMTP_USER=<your SMTP login>
   SMTP_PASS=<your SMTP key>
   EMAIL_FROM=<your verified sender>
   EMAIL_FROM_NAME=Udaan
   ```
4. Restart the backend. The log says `SMTP login accepted`, or explains why not. Admin → Email notifications shows the same.

Until all of these are set, emails are recorded as **Not sent (email not set up)**, never as sent. In development the action link (verification, reset, invitation) is printed in the backend log, so the flows can still be tested.

**How delivery works:**
- Emails are stored in the database (`email_delivery_logs`) and sent by a background worker straight away.
- On provider errors the worker retries after 1 min, 5 min, 15 min, 1 h and 6 h, then marks the email failed.
- The queue survives restarts. It is not BullMQ or Redis; see `docs/security.md`.
- Links containing tokens are stored encrypted.

## 7. Registration, verification and sign-in
- **Students register** at `/register` (name, email, mobile, password, and optional qualification, preferred course and location). Public registration always creates a student.
- **A 6-digit code is emailed** (valid 10 minutes, single use, 5 wrong guesses at most; a new code at most once a minute and 5 an hour). Only a keyed hash of the code is stored. The student enters it at `/verify-email`; a correct code verifies the email and signs them in.
- **Only verified students can sign in.** Signing in with an unverified email (correct password) sends a fresh code and opens the code page.
- **Forgotten password:** `/forgot-password` emails a single-use reset link (30 minutes) that signs out every device.
- **After sign-in**, the server-side role decides the dashboard: admins go to `/admin`, students to `/student`. Admin pages and APIs refuse students (403) and visitors (401) on the server, whatever the browser shows.
- Codes and links reach students only if SMTP is configured (section 6). Without it, emails are recorded as "not sent" and nobody can verify, so configure email before going live.

## 7a. Counsellor and admin accounts
- **Counsellors cannot sign up.** An admin with the Administrators permission creates, edits, activates, deactivates and deletes their accounts at Admin > Counsellors.
- Creating one shows a **temporary password once** (valid 72 hours; only its hash is stored) and emails a set-password link. A counsellor who signs in with the temporary password must choose their own before anything else works.
- Counsellors reset a forgotten password at `/forgot-password` (single-use link, 30 minutes; signs out every device).
- Deleting an account removes its sign-in and contact details, ends its sessions, unassigns open work and keeps the history.
- The sign-up page offers **Student** (default) and **Admin**. Admin needs a single-use invitation code.
- An admin with the Administrators permission makes codes at Admin > Administrators > Invitation codes (shown once; can be limited to one email; 1-30 days; revocable).
- For testing, someone with server access can run `npm run invite:create -- --role admin` (the admin gets every permission).
- Every new account verifies its email with the emailed 6-digit code. Counsellors land on /counsellor, admins on /admin, students on /student.

## 8. First administrator
Public registration only ever creates students. Create the first administrator once, from a terminal on the server:
```bash
npm run admin:bootstrap -- --email you@example.com --name "Your Name"
```
- The admin gets a single-use set-password link by email. The link is also printed once in the terminal and is valid for 72 hours.
- No password is ever created, shown or stored in code.
- The command refuses to run again once an admin exists.
- Further admins are invited from **Admin → Administrators**, with only the permissions they need.
