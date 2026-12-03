# Monitoring, alerts and backups

Everything here is optional and off until you configure it. Nothing personal is sent anywhere.

## What the API exposes

| Endpoint | Purpose | Access |
|---|---|---|
| `GET /api/health` | Liveness: the process is up. Never checks dependencies, so a database outage can't cause restart loops. | Public |
| `GET /api/health/ready` | Readiness: 200 when MongoDB is connected, 503 otherwise. Reports states only, never hosts or credentials. | Public |
| `GET /api/metrics` | Prometheus metrics (process, event loop, request counts and latency by route pattern, `dependency_up` for MongoDB and Redis). | `Authorization: Bearer <METRICS_TOKEN>`; **404 when `METRICS_TOKEN` is unset** |

Metric labels use the matched route pattern (for example `/api/colleges/:slug`), never the raw URL, so identifiers and search terms can't create new series or leak. The bundled Nginx config returns 404 for `/api/metrics` from outside; scrape the service inside the cluster instead.

## Logs

Structured JSON (pino) with a request id on every line and in the `X-Request-Id` header and the `requestId` field of every error response, so a user's report matches a log entry. Authorization headers, cookies, passwords, tokens, secrets and connection URIs are redacted before writing. Stack traces never reach clients.

## Error tracking (Sentry)

Set `SENTRY_DSN` (and optionally `SENTRY_ENVIRONMENT`). Only 5xx and unhandled errors are sent, tagged with method, route pattern and request id. Request data, headers, cookies and user details are removed before sending. **You need to create the Sentry (or compatible) project yourself.**

## Alerts (Kubernetes)

`deploy/k8s/optional/monitoring.yaml` defines a `ServiceMonitor` and a `PrometheusRule`:

| Alert | Fires when |
|---|---|
| ApiDown (critical) | No API pod is scraped for 2 minutes |
| ApiHighErrorRate (critical) | More than 5% of requests are 5xx for 10 minutes |
| MongoDbUnreachable (critical) | Any pod can't reach MongoDB for 2 minutes |
| ApiSlowRequests (warning) | p95 latency above 1.5 s for 10 minutes |
| RedisUnreachable (warning) | Redis is down for 10 minutes (API keeps working, without cache) |
| ApiPodRestarting / ApiMemoryNearLimit (warning) | More than 2 restarts in 30 min / over 90% of the memory limit |

Prerequisites (**manual**): the Prometheus Operator (for example kube-prometheus-stack) with an Alertmanager route to your on-call channel, and the Secret `metrics-token`:

```bash
kubectl -n education-consultancy create secret generic metrics-token --from-literal=token="$METRICS_TOKEN"
kubectl apply -k deploy/k8s/optional
```

Also set up an external uptime check on `/api/health/ready` through your public domain.

## Database backups

- **MongoDB Atlas (recommended):** turn on continuous backup, restrict network access to your cluster's egress addresses (or use a private endpoint), and give the API a database user limited to its own database (`readWrite` on `education_consultancy`, nothing else).
- **Self-hosted MongoDB:** `deploy/k8s/optional/mongo-backup.yaml` runs a nightly `mongodump` (gzip archive, 14 days kept) on its own volume. Copy that volume off the cluster as well; a backup in the same failure domain is not enough.
- **Test a restore** before you rely on any of this, into a scratch database:

```bash
mongorestore --uri="mongodb://…/" --archive=backup.archive.gz --gzip --nsFrom='education_consultancy.*' --nsTo='restore_check.*'
```

## What needs you (cannot be done from the repository)

Sentry project and DSN · Prometheus/Alertmanager and the on-call route · uptime monitor · Atlas backup setting and network allow-list · off-cluster copy of self-hosted backups · the `KUBE_CONFIG` secret and a reviewer-protected `production` environment for `.github/workflows/deploy.yml`.
