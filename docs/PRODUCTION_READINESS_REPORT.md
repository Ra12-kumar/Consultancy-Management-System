# Production readiness report (3 December 2026)

Second production-readiness pass over the Udaan consultancy system. It builds on the November work (SECURITY_AUDIT.md, SYSTEM_AUDIT.md, PERFORMANCE_REPORT.md) and covers what has changed since, plus the gaps found now.

**Verdict:** all local quality gates pass. The system is **not yet cleared for go-live**: the Docker images have never been built or run, and the items under "Before go-live" are still open.

## Verification

| Check | Result |
|---|---|
| Lint and type checks | Pass. 2 lint warnings (unused `light` in `UdanChrome.tsx` and `UdanLanding.tsx`, part of in-progress work) |
| Backend tests | 208 passed, 3 skipped (Redis suite: no Redis on this machine), 0 failed. 88.3% line coverage |
| Frontend tests | 117 passed, 0 failed. 47.4% line coverage |
| Browser end-to-end tests | 16 of 16 passed |
| Production build (API and web) | Pass |
| Fee publishing on a MongoDB replica set | Pass (temporary local replica set) |
| Production builds smoke test | Health, `/api/v1`, security headers, `robots.txt`, `sitemap.xml` answered as expected |
| Reset token in logs (production build) | Not present |
| Memory soak | 48,000 public GET requests with the heap capped at 320 MB: memory flat at about 315 MB, p95 59–81 ms |
| Dependency audit | Production: 0 critical, 0 high, 2 moderate. Including development tools: 11 moderate |
| Compose and Kubernetes files | `docker compose config` and `kubectl kustomize` succeed. Nothing was deployed |

## Vulnerabilities fixed

| Severity | Problem | Fix |
|---|---|---|
| Critical (advisory) | `cross-spawn` 7.0.6: Windows command injection (GHSA-ghv9-86vm-4v8m and a follow-up bypass) | Updated to 7.1.2 (lockfile only). The 7.1.x releases are only days old |
| High | CI used `aquasecurity/trivy-action@0.28.0`, in the version range whose tags were hijacked in March 2026 (CVE-2026-33634). These workflow files were not yet committed | Pinned to the v0.35.0 commit SHA |
| High | Password-reset and set-password tokens were written to API logs through the `Referer` header | Tokens and email addresses are removed from logged URLs, queries and referrers. The Nginx access log no longer records query strings |
| Medium | Wrong passwords or two-step codes sent in parallel were undercounted, weakening the lockout | One atomic update |
| Medium | No dedicated limit on current-password checks (change password, turn off two-step sign-in) | Per-account limit |

## Defects fixed

| Problem | Fix |
|---|---|
| The web Docker image forwarded `/api` to `localhost`: Next.js fixes the target at build time and the image was built without it (confirmed with a production build) | `API_INTERNAL_URL` is now a build argument, default `http://api:5100` |
| A crash on a transactional database during fee publishing could leave no published fee | Runs in a transaction on a replica set; unchanged behaviour on a standalone server |
| Memory reached about 520 MB under load against a 512 MB limit | `NODE_OPTIONS=--max-old-space-size=320` in Compose and Kubernetes |

## Improvements

- API versioning: `/api/v1`, with `/api` kept as an alias, so nothing existing breaks.
- Search: five admin search boxes now wait for a pause in typing before calling the API.
- SEO: `robots.txt` and a sitemap of public pages, published colleges and scholarships (sample records excluded).
- Database: connection pool size configurable (`MONGODB_MAX_POOL_SIZE`, default 100, as before).
- Local development: `docker-compose.dev.yml` (MongoDB replica set and Redis). Validated, not started.
- Documentation: corrected outdated statements in `security.md`, `api.md` and `deployment.md`.

## Remaining risks

| Risk | Note |
|---|---|
| Registration reveals whether an email is registered (409 `EMAIL_EXISTS`) | A deliberate change in the current code, left as is. Limited per network. Returning the same answer for all emails would remove it |
| The "account locked" answer also reveals that an account exists, and anyone can lock a known account for 15 minutes | Accepted trade-off of account lockout |
| Two-step sign-in is optional | Consider requiring it for administrators |
| `exceljs` brings 2 moderate advisories (`uuid`) | The only automatic fix is a breaking downgrade; the affected function is not used |
| Content Security Policy for web pages allows inline scripts | Needed by Next.js as configured; a nonce-based policy would be stricter |
| Account anonymisation and other multi-step writes are not transactional | Only fee publishing was changed |
| College and scholarship pages have generic titles | Per-record metadata would improve search ranking |
| Core Web Vitals | Not measured in this pass |
| Memory soak | Covered public read requests only, not sign-in, uploads or imports |
| Older local logs (`dev.log`, `frontend/.next/dev/logs`) | May contain tokens logged before the fix. Delete them, and treat any copied production logs the same way |

## Before go-live

1. Build and run the Docker images (the Docker engine was not running here).
2. Commit the work and confirm the GitHub Actions runs pass, including the Redis tests and image scans.
3. Use a managed MongoDB replica set with backups, and test one restore.
4. Set production secrets, domain, HTTPS and `FRONTEND_URL` for both API and web (`deploy/k8s/base/config.yaml` has it twice).
5. Configure email (SPF, DKIM, DMARC), monitoring and an uptime check.
6. Deploy to staging, run the browser tests and a load test there, and arrange a penetration test.

See PRODUCTION_CHECKLIST.md for the full checklist.
