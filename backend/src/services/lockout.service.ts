import { prisma } from '../config/database.js';

export const MAX_FAILED_ATTEMPTS = 10;
export const LOCK_MS = 15 * 60_000;

// Counts a wrong password or second-factor code. One atomic UPDATE, so guesses sent in parallel are all counted
// and cannot slip past the lockout. The tenth failure locks the account and restarts the count.
export async function recordFailedAttempt(userId: string) {
  await prisma.$executeRaw`
    UPDATE users SET
      "lockedUntil" = CASE WHEN "failedLogins" + 1 >= ${MAX_FAILED_ATTEMPTS} THEN ${new Date(Date.now() + LOCK_MS)} ELSE "lockedUntil" END,
      "failedLogins" = CASE WHEN "failedLogins" + 1 >= ${MAX_FAILED_ATTEMPTS} THEN 0 ELSE "failedLogins" + 1 END
    WHERE id = ${userId}`;
}
