import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { env } from './env.js';
import { logger } from '../utils/logger.js';

// This project's PostgreSQL database (Neon) through Prisma. The app uses Neon's POOLED connection (DATABASE_URL);
// schema migrations use the direct one (DIRECT_URL, see prisma.config.ts). The connection string is never logged.
// Nothing here ever drops, resets or migrates data.

export type Db = PrismaClient;
export type Tx = Prisma.TransactionClient;
export { Prisma };

// Every interactive transaction may wait up to 10 s for a connection and run up to 15 s (Prisma's defaults, 2 s and
// 5 s, are too short for a remote Neon database: opening a TLS connection, or waking a suspended compute, can take
// longer, which would fail requests with P2028).
const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 15_000 };
const create = (url: string) =>
  new PrismaClient({
    adapter: new PrismaPg({ connectionString: url, max: env.DATABASE_POOL_SIZE, connectionTimeoutMillis: 10_000, idleTimeoutMillis: 30_000 }),
    transactionOptions: TRANSACTION_OPTIONS,
  });

// The client every service uses. Prisma connects lazily; connectDatabase() checks that the database answers.
export let prisma: PrismaClient = create(env.DATABASE_URL);
let state: DatabaseState = 'disconnected';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Checks the connection, retrying with growing waits (Neon's free compute may be waking up from idle).
export async function connectDatabase(url: string = env.DATABASE_URL, { attempts = 5 }: { attempts?: number } = {}) {
  if (url !== env.DATABASE_URL) {
    await prisma.$disconnect().catch(() => undefined);
    prisma = create(url);
  }
  state = 'connecting';
  for (let attempt = 1; ; attempt += 1) {
    try {
      const db = (await prisma.$queryRaw<Array<{ db: string }>>`SELECT current_database() AS db`)[0]?.db;
      state = 'connected';
      logger.info({ database: db }, 'PostgreSQL connected');
      return prisma;
    } catch (err) {
      const e = err as Error;
      const permanent = /password authentication failed|does not exist|invalid connection string/i.test(e.message);
      if (permanent || attempt >= attempts) {
        state = 'disconnected';
        throw err;
      }
      const delayMs = Math.min(15_000, 1000 * 2 ** (attempt - 1));
      logger.warn({ attempt, delayMs, err: { name: e.name, message: e.message.replace(/postgres(ql)?:\/\/\S+/g, '[url]') } }, 'PostgreSQL not reachable yet; retrying');
      await wait(delayMs);
    }
  }
}

// Runs related writes in one transaction: all of them happen, or none.
export async function runAtomically<T>(work: (tx: Tx) => Promise<T>, { timeoutMs = 15_000 }: { timeoutMs?: number } = {}): Promise<T> {
  return prisma.$transaction(work, { ...TRANSACTION_OPTIONS, timeout: timeoutMs });
}

export async function disconnectDatabase() {
  state = 'disconnecting';
  await prisma.$disconnect();
  state = 'disconnected';
}

export type DatabaseState = 'connected' | 'connecting' | 'disconnected' | 'disconnecting';
export function databaseState(): DatabaseState {
  return state;
}

// A unique-constraint violation (e.g. an email that is already registered), by constraint name when given.
export function isUniqueViolation(err: unknown, constraint?: string) {
  const e = err as { code?: string; meta?: { target?: unknown; constraint?: unknown; driverAdapterError?: { cause?: { constraint?: { index?: string } } } } };
  if (e?.code !== 'P2002') return false;
  if (!constraint) return true;
  return JSON.stringify(e.meta ?? {}).includes(constraint);
}
