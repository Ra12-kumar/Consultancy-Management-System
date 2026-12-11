import { pino } from 'pino';
import { env } from '../config/env.js';

// Query parameters that carry a credential or personal address (emailed links, the verify-email page).
const SECRET_PARAMS = /([?&](?:token|code|challenge|email)=)[^&#]*/gi;
export const scrubUrl = (url: string) => url.replace(SECRET_PARAMS, '$1[REDACTED]');

type LoggedRequest = { url?: string; query?: Record<string, unknown>; headers?: Record<string, unknown> };
// Applied to every logged request. The Referer is reduced to its path: on the password-reset and set-password
// pages the browser sends the full page address, which contains the single-use token.
export function scrubRequest<T extends LoggedRequest>(req: T): T {
  const headers = req.headers && { ...req.headers };
  if (headers && typeof headers.referer === 'string') headers.referer = headers.referer.split(/[?#]/)[0];
  const query = req.query && Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, /^(token|code|challenge|email)$/i.test(k) ? '[REDACTED]' : v]));
  return { ...req, ...(req.url && { url: scrubUrl(req.url) }), ...(headers && { headers }), ...(query && { query }) };
}

// Structured JSON logs. Anything that could carry a credential is censored before it is written.
export const logger = pino({
  level: env.isTest ? 'silent' : env.LOG_LEVEL,
  redact: {
    paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]', '*.password', '*.token', '*.secret', '*.uri'],
    censor: '[REDACTED]',
  },
});
