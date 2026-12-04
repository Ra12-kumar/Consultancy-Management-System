# Security audit and hardening report (4 December 2026)

Scope: backend (Express, Prisma, Neon PostgreSQL), frontend (Next.js), dependencies, git history, Docker and Kubernetes files. It builds on `SECURITY_AUDIT.md`. No feature, screen, API contract, business rule or database schema was changed.

**Verdict:** no open critical or high-severity issue was found in the application code or its production dependencies. Before go-live, finish the manual items below. In particular, the Docker images have not been built or scanned, and no independent penetration test has been done.

This was a code review with targeted tests. It cannot prove that no other vulnerability exists.

## 1. Found and fixed

| # | Severity | Problem | Fix |
|---|---|---|---|
| 1 | High | Server-side request forgery in the college website checker. Internal addresses written as IPv6 (`http://[::ffff:127.0.0.1]/`, NAT64 or 6to4 forms of the cloud metadata address) passed the "public address only" check. The links come from Wikidata, which anyone can edit. | Addresses are now compared by value with Node's `BlockList`. A regression test was added. |
| 2 | High | `effect` 3.20.0 (used by the Prisma CLI) had a published denial-of-service advisory (GHSA-7589-6fvf-x4pw). | Pinned to 3.22.6 or later through `overrides`. |
| 3 | Moderate | `uuid` 8.3.2 (used by the spreadsheet library) had a published advisory (GHSA-w5hq-g745-h8pq). | Pinned to 11.1.1 or later through `overrides`. |
| 4 | Low | Kubernetes pods received a cluster API credential they never use. | `automountServiceAccountToken: false` on the api, web and redis pods. |
| 5 | Documentation | The deployment guide still described MongoDB backups, and said shared rate limiting did not exist. | Updated for Neon and Redis. |

`npm ls` labels the two pinned packages `invalid`, because their parent packages ask for older versions. This is the effect of the override. A clean `npm ci` installs the patched versions.

### Files changed
- `backend/src/services/websiteHealth.service.ts`
- `backend/tests/websiteHealth.test.ts`
- `package.json`, `package-lock.json`
- `deploy/k8s/base/api.yaml`, `web.yaml`, `redis.yaml`
- `docs/deployment.md`, this report

## 2. Reviewed, no change needed

| Area | What is in place |
|---|---|
| Secrets | Only `.env.example` files were ever committed. A scan of all branches found only test values and placeholders. `.env` is ignored by git and Docker. The built browser files contain no connection string or key pattern. |
| Passwords | Argon2id. Strength rules. Password must differ from the email address. Hashes are not returned by the API. |
| Sessions | The app uses server-side sessions, not JWT, so refresh tokens do not apply. A new random id at each sign-in, only its hash stored, HttpOnly and SameSite=Lax cookie (Secure in production), sliding and absolute expiry, all sessions ended on password change or reset. |
| Reset, invite and email codes | Hashed, single-use, expiring. Older links are cancelled when the password changes. Codes allow 5 wrong guesses. |
| Brute force | Limits per IP and per account on sign-in, registration, codes and reset emails, plus account lockout. |
| Authorisation | Roles and per-permission checks on the server. Student records, payments, files and shortlists are filtered by the signed-in user. Counsellors see only their assigned work. |
| Injection and XSS | Parameterised queries, escaped search patterns, strict input validation, no `dangerouslySetInnerHTML`, CSV exports neutralise spreadsheet formulas. |
| CSRF, CORS, headers | Origin check on writes, CORS allowlist, Helmet on the API, CSP and frame, type and referrer headers on the web app, request size limits. |
| Uploads | Type read from file content, size limits, random names, private storage, permission check on download. |
| Payments | Razorpay signatures and webhook verified on the server. |
| Errors and logs | Generic server errors with a request id. Cookies, passwords, tokens and connection strings are redacted. |
| Containers | Non-root users, health checks. Kubernetes: read-only root filesystem (api), dropped capabilities, resource limits, ingress network policies. |

## 3. Test results

| Check | Result |
|---|---|
| Backend tests (local PostgreSQL) | 225 passed, 3 skipped (Redis tests; Redis is stopped) |
| Frontend tests | 128 passed |
| Browser end-to-end tests | 16 passed |
| Type check | Clean |
| Lint | 0 errors, 2 existing warnings in the landing page |
| Production build (backend and frontend) | Succeeds |
| `npm audit --omit=dev` | 0 vulnerabilities |
| `npm audit` including development tools | 9 moderate, all from `minimatch` inside the lint tools. Not shipped to production. |
| Live checks on the local development server | Protected routes answer 401 without a session, a write from a foreign origin is refused (403), malformed JSON gets a safe 400, metrics are hidden without a token, `/admin` redirects to sign-in |

## 4. Remaining risks

No critical or high item is known. These are lower risks or deliberate product behaviour, left unchanged because changing them would alter how the app behaves.

| Risk | Note |
|---|---|
| Registration says when an email is already registered | Intentional message. It lets someone test whether an address has an account (limited per IP). |
| Lockout can be triggered by someone else | Wrong guesses can lock an account for 15 minutes. A password reset clears it. The lockout message also shows the account exists. |
| Password-reset response time | The answer is the same for every address, but an existing account takes slightly longer. |
| Admin two-step sign-in is optional by default | Recommended: `ADMIN_MFA_REQUIRED=true` in production, after each admin has an authenticator app ready. |
| CSP allows inline scripts | Removing `'unsafe-inline'` needs a nonce-based setup and testing of every page and the Razorpay checkout. |
| Website checker and DNS rebinding | The address is checked before the request, which resolves the name again. Egress firewall rules close this gap. |
| No outbound network policy in Kubernetes | Add egress rules for your cluster, and at least block `169.254.169.254`. |
| One database user for app and migrations | Recommended: a separate Neon role for the app with data access only (no schema changes). This is a database configuration change and needs your approval. |
| Not verified | Docker images (build, run, image scan), a Kubernetes deployment, Redis tests, load under production conditions, CI run on GitHub, independent penetration test. |

## 5. Manual actions and secret rotation

1. **Neon password:** a connection string was shown in a chat session during the migration. Confirm the password was reset after that, and that `.env` uses the new one.
2. No secret was found in git, so no other rotation is required by this audit. Rotate any key you have shared elsewhere (Brevo, Razorpay, CollegeDB).
3. Remove the unused `MONGODB_URI` line from `.env`.
4. Production needs its own `SESSION_SECRET`, `METRICS_TOKEN` and database credentials. Changing `SESSION_SECRET` later invalidates pending email codes and makes stored encrypted values (such as two-step sign-in secrets) unreadable, so set it once before launch.

## 6. Production deployment checklist

- [ ] HTTPS with redirect; `FRONTEND_URL` and `CORS_ORIGINS` set to the real domain; `TRUST_PROXY` matches the number of proxies.
- [ ] `NODE_ENV=production`; secrets in a secret manager or Kubernetes Secret, never in an image or git.
- [ ] `npm run prisma:deploy` against the production database before starting a new version.
- [ ] API hosted in the same region as the database (currently US East; each query from India takes about 300 ms).
- [ ] `REDIS_URL` set if more than one API instance runs.
- [ ] Docker images built, scanned (for example with Trivy) and started once in staging.
- [ ] CI passes on the pull request.
- [ ] Two-step sign-in on for every admin; admins have only the permissions they need.
- [ ] Email delivery and one real Razorpay payment and refund tested.
- [ ] Database and upload backups scheduled; one restore tested.
- [ ] Error tracking and alerts on (`SENTRY_DSN`, metrics, audit log review).
- [ ] Sample data removed; privacy and terms text approved by the business.
