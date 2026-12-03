import { UserModel } from '../models/User.js';

export const MAX_FAILED_ATTEMPTS = 10;
export const LOCK_MS = 15 * 60_000;

// Counts a wrong password or second-factor code. One atomic update, so guesses sent in parallel are all counted
// and cannot slip past the lockout. The tenth failure locks the account and restarts the count.
export async function recordFailedAttempt(userId: unknown) {
  const next = { $add: [{ $ifNull: ['$failedLogins', 0] }, 1] };
  const reached = { $gte: [next, MAX_FAILED_ATTEMPTS] };
  await UserModel.updateOne({ _id: userId }, [{ $set: { failedLogins: { $cond: [reached, 0, next] }, lockedUntil: { $cond: [reached, new Date(Date.now() + LOCK_MS), '$lockedUntil'] } } }]);
}
