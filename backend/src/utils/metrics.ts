import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import { env } from '../config/env.js';
import { databaseState } from '../config/database.js';
import { redisState } from '../config/redis.js';

// Prometheus metrics. Labels use the matched route pattern (never the raw URL), so ids and search terms can not
// create unbounded series or leak personal data.
export const registry = new Registry();
collectDefaultMetrics({ register: registry });

const requests = new Counter({ name: 'http_requests_total', help: 'HTTP requests', labelNames: ['method', 'route', 'status'], registers: [registry] });
const duration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration',
  labelNames: ['method', 'route'],
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});
new Gauge({
  name: 'dependency_up',
  help: '1 when the dependency is usable',
  labelNames: ['name'],
  registers: [registry],
  collect() {
    this.set({ name: 'postgresql' }, databaseState() === 'connected' ? 1 : 0);
    // Redis is optional: when it is not configured the series is simply absent.
    const redis = redisState();
    if (redis !== 'disabled') this.set({ name: 'redis' }, redis === 'connected' ? 1 : 0);
  },
});

export const metricsMiddleware: RequestHandler = (req, res, next) => {
  if (/^\/api(\/v1)?\/health/.test(req.path) || req.path === '/api/metrics') return next();
  const end = duration.startTimer();
  // Express resets req.baseUrl once the router returns, so the route is read at the moment the response ends.
  const originalEnd = res.end.bind(res) as (...args: unknown[]) => Response;
  res.end = ((...args: unknown[]) => {
    const route = req.route?.path ? `${req.baseUrl}${req.route.path}` : 'unmatched';
    end({ method: req.method, route });
    requests.inc({ method: req.method, route, status: String(res.statusCode) });
    return originalEnd(...args);
  }) as typeof res.end;
  next();
};

function tokenMatches(given: string, expected: string) {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// GET /api/metrics: 404 unless METRICS_TOKEN is set, 401 without the right bearer token.
export async function metricsHandler(req: Request, res: Response, next: NextFunction) {
  try {
    if (!env.METRICS_TOKEN) {
      res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
      return;
    }
    const match = /^Bearer (.+)$/.exec(req.get('authorization') ?? '');
    if (!match || !tokenMatches(match[1]!, env.METRICS_TOKEN)) {
      res.status(401).set('WWW-Authenticate', 'Bearer').json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
      return;
    }
    res.set('Content-Type', registry.contentType).set('Cache-Control', 'no-store').send(await registry.metrics());
  } catch (err) {
    next(err);
  }
}
