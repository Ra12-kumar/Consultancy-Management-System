import * as Sentry from '@sentry/node';
import { env } from '../config/env.js';

// Optional error tracking. Does nothing unless SENTRY_DSN is set. Nothing personal leaves the server: no request
// bodies, cookies, headers, query strings or user details are attached, only the error, the method and the route.
let enabled = false;

export function initErrorTracking() {
  if (!env.SENTRY_DSN || enabled) return;
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT ?? env.NODE_ENV,
    tracesSampleRate: 0,
    beforeSend(event) {
      delete event.request;
      delete event.user;
      return event;
    },
  });
  enabled = true;
}

export function reportError(err: unknown, context: { requestId?: string; method: string; path: string }) {
  if (!enabled) return;
  Sentry.withScope((scope) => {
    scope.setTag('method', context.method);
    scope.setTag('route', context.path);
    if (context.requestId) scope.setTag('requestId', context.requestId);
    Sentry.captureException(err);
  });
}

export async function flushErrorTracking() {
  if (enabled) await Sentry.flush(2000).catch(() => undefined);
}
