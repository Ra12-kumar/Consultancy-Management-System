import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

// Central, validated configuration. The backend reads the project's ROOT .env (one settings file for the
// whole project); variables already set in the real environment always win. On invalid settings the
// process stops before anything starts, printing variable names and rules only, never values.

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
// The project folder (where .env and storage/ live), for the database scripts.
export const PROJECT_ROOT = projectRoot;
dotenv.config({ path: path.join(projectRoot, '.env'), quiet: true });

const emptyToUndefined = (v: unknown) => (v === '' ? undefined : v);
const optionalString = z.preprocess(emptyToUndefined, z.string().optional());
const bool = z.preprocess(emptyToUndefined, z.enum(['true', 'false']).default('false')).transform((v) => v === 'true');
const csv = z.preprocess(emptyToUndefined, z.string().default('')).transform((v) =>
  v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    APP_NAME: z.string().default('UddanPath Consultancy'),
    BACKEND_PORT: z.coerce.number().int().min(1).max(65535).default(5100),
    FRONTEND_URL: z.string().url().default('http://localhost:3000'),
    // Browser origins allowed to call the API (CORS) and to send cookie-authenticated writes (CSRF check).
    CORS_ORIGINS: csv,
    // PostgreSQL (Neon): the POOLED connection string the app uses. DIRECT_URL (non-pooled) is used only by
    // Prisma migrations.
    DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgresql:// connection string'),
    DIRECT_URL: z.preprocess(emptyToUndefined, z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgresql:// connection string').optional()),
    // Connections per API instance. Neon's pooler multiplexes them; keep it small on the free plan.
    DATABASE_POOL_SIZE: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(100).default(10)),
    SESSION_SECRET: z.string().min(32, 'must be at least 32 characters'),
    SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(30).default(7),
    SESSION_MAX_DAYS: z.coerce.number().int().min(1).max(90).default(30),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
    API_RATE_LIMIT: z.coerce.number().int().positive().default(300),
    LOGIN_RATE_LIMIT: z.coerce.number().int().positive().default(10),
    AUTH_RATE_LIMIT: z.coerce.number().int().positive().default(5),
    // Per signed-in student: messages, enquiries, feedback and requests per hour; file uploads per 15 minutes.
    SUBMIT_RATE_LIMIT: z.coerce.number().int().positive().default(60),
    UPLOAD_RATE_LIMIT: z.coerce.number().int().positive().default(30),
    // true: administrators must turn on two-step sign-in before they can use any admin function.
    ADMIN_MFA_REQUIRED: bool,
    SMTP_HOST: optionalString,
    SMTP_PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().optional()),
    SMTP_SECURE: bool,
    SMTP_USER: optionalString,
    SMTP_PASS: optionalString,
    EMAIL_FROM: z.preprocess(emptyToUndefined, z.string().email('must be an email address').optional()),
    EMAIL_FROM_NAME: z.string().default('UddanPath Consultancy'),
    // Registration refuses email domains that cannot receive mail (DNS check). Set to false to turn it off.
    EMAIL_DOMAIN_CHECK: z.preprocess(emptyToUndefined, z.enum(['true', 'false']).optional()),
    // Brevo transactional email API key (xkeysib-…). With EMAIL_FROM (a Brevo-verified sender) it is used
    // instead of SMTP, so the SMTP settings are then not needed.
    BREVO_API_KEY: z.preprocess(emptyToUndefined, z.string().regex(/^xkeysib-[A-Za-z0-9-]+$/, 'must be a Brevo API key (xkeysib-…)').optional()),
    // Team addresses told about new registrations (comma separated). Optional.
    ADMIN_NOTIFY_EMAILS: csv.pipe(z.array(z.string().email('each must be an email address'))),
    // Private file storage (photos, documents). Relative paths are resolved from the project root; keep it
    // outside any public web folder.
    UPLOAD_DIR: z.preprocess(emptyToUndefined, z.string().default('storage/uploads')),
    // College website check (14,000+ links, runs in the background after the server is listening). On by default.
    // Set WEBSITE_CHECK=false on hosts with little CPU or a disk that is wiped on restart (the saved results would be
    // lost and every restart would start the whole check again); WEBSITE_CHECK_DELAY_SECONDS waits before it starts.
    WEBSITE_CHECK: z.preprocess(emptyToUndefined, z.enum(["true", "false"]).default("true")),
    WEBSITE_CHECK_DELAY_SECONDS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(3600).default(0)),
    // Swagger UI at /api/docs: on by default outside production.
    API_DOCS: z.preprocess(emptyToUndefined, z.enum(['true', 'false']).optional()),
    // Razorpay (online payment of the consultancy service charge). Payments stay off until all are set.
    RAZORPAY_KEY_ID: optionalString,
    RAZORPAY_KEY_SECRET: optionalString,
    RAZORPAY_WEBHOOK_SECRET: optionalString,
    // CollegeDB (https://docs.collegedb.in): third-party college-name search. Server-side only; optional.
    COLLEGEDB_API_KEY: z.preprocess(emptyToUndefined, z.string().regex(/^cdb_[a-f0-9]{32,64}$/, 'must look like cdb_ followed by hex characters').optional()),
    // Redis (optional): shared cache for public catalogue data and rate-limit counters shared by every API
    // instance. Without it the API caches nothing and counts rate limits per process.
    REDIS_URL: z.preprocess(emptyToUndefined, z.string().regex(/^rediss?:\/\//, 'must be a redis:// or rediss:// URL').optional()),
    // Prefix for every Redis key, so several environments can share one Redis safely.
    REDIS_PREFIX: z.preprocess(emptyToUndefined, z.string().regex(/^[a-z0-9:_-]{1,40}$/).default('consultancy')),
    // How long public catalogue answers stay cached (seconds). Admin changes clear the cache at once.
    CACHE_TTL_SECONDS: z.coerce.number().int().min(5).max(86_400).default(300),
    // Prometheus metrics at /api/metrics need a bearer token of at least 24 characters; without one the route does not exist.
    METRICS_TOKEN: z.preprocess(emptyToUndefined, z.string().min(24, 'must be at least 24 characters').optional()),
    // Error tracking (Sentry or compatible). Off when empty. Only server errors are sent, with request bodies, cookies and headers removed.
    SENTRY_DSN: z.preprocess(emptyToUndefined, z.string().url('must be a DSN URL').optional()),
    SENTRY_ENVIRONMENT: z.preprocess(emptyToUndefined, z.string().max(40).optional()),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production') {
      if (!env.FRONTEND_URL.startsWith('https://')) ctx.addIssue({ code: 'custom', path: ['FRONTEND_URL'], message: 'must be https in production' });
      if (env.SESSION_SECRET.startsWith('replace_with')) ctx.addIssue({ code: 'custom', path: ['SESSION_SECRET'], message: 'must be a real secret in production' });
      const keys = env.BREVO_API_KEY ? (['EMAIL_FROM'] as const) : (['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'EMAIL_FROM'] as const);
      for (const key of keys) {
        if (!env[key]) ctx.addIssue({ code: 'custom', path: [key], message: 'email (Brevo API or SMTP) must be fully configured in production' });
      }
    }
  });

function load() {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(env)'}: ${i.message}`);
    console.error(`Invalid environment configuration:\n${problems.join('\n')}`);
    process.exit(1);
  }
  const data = parsed.data;
  const brevoApi = Boolean(data.BREVO_API_KEY && data.EMAIL_FROM);
  const missingSmtp = brevoApi ? [] : (['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'EMAIL_FROM'] as const).filter((k) => !data[k]);
  return Object.freeze({
    ...data,
    CORS_ORIGINS: data.CORS_ORIGINS.length ? data.CORS_ORIGINS : [data.FRONTEND_URL],
    isProduction: data.NODE_ENV === 'production',
    isTest: data.NODE_ENV === 'test',
    // Email is sent through the Brevo API (key + sender) or SMTP (every setting present); otherwise it is logged
    // (and shown as not sent). `smtpConfigured` means "email can be sent" either way.
    brevoApi,
    smtpConfigured: missingSmtp.length === 0,
    smtpMissing: missingSmtp,
    uploadDir: path.resolve(projectRoot, data.UPLOAD_DIR),
    websiteCheck: data.WEBSITE_CHECK === "true",
    paymentsConfigured: Boolean(data.RAZORPAY_KEY_ID && data.RAZORPAY_KEY_SECRET),
    collegeDbConfigured: Boolean(data.COLLEGEDB_API_KEY),
    apiDocs: data.API_DOCS ? data.API_DOCS === 'true' : data.NODE_ENV !== 'production',
  });
}

export const env = load();
export type Env = typeof env;
