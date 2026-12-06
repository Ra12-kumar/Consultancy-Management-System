import type { Request, Response } from 'express';
import { env } from '../config/env.js';
import { isUniqueViolation, prisma, runAtomically } from '../config/database.js';
import type { QUALIFICATIONS } from '../models/StudentProfile.js';
import { toPublicUser } from '../models/User.js';
import { ApiError } from '../utils/ApiError.js';
import { assertEmailDomainAcceptsMail } from '../utils/emailDomain.js';
import { burnPasswordCheck, hashPassword, verifyPassword } from '../utils/password.js';
import { audit, actorFrom, SYSTEM_ACTOR } from './audit.service.js';
import { issueChallenge } from './mfa.service.js';
import { enqueueEmail } from './email.service.js';
import { recordFailedAttempt } from './lockout.service.js';
import { createSession, endAllSessions } from './session.service.js';
import { consumeOtp, issueOtp } from './otp.service.js';
import { cancelTokens, consumeToken, issueToken, peekToken } from './token.service.js';
import { checkInviteCode, redeemInviteCode } from './inviteCode.service.js';

const link = (path: string, token?: string) => `${env.FRONTEND_URL.replace(/\/+$/, '')}${path}${token ? `?token=${encodeURIComponent(token)}` : ''}`;
const ANONYMOUS = { user: null, role: 'anonymous', label: 'Anonymous' };
const badLogin = () => new ApiError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');

const invalidCode = () => new ApiError(400, 'INVALID_CODE', 'This code is incorrect or has expired. Check the latest email from us or request a new code.');

// Emails a 6-digit verification code (unless one was sent less than a minute ago or too many this hour).
export async function sendVerification(user: { id: string; name: string; email: string }, template: 'welcome_verify' | 'verify_email') {
  const code = await issueOtp(user.id, 'verify_email');
  if (!code) return false;
  const page = `${link('/verify-email')}?email=${encodeURIComponent(user.email)}`;
  await enqueueEmail({ to: user.email, template, params: { name: user.name }, secretParams: { code, link: page }, dedupeKey: `verify-otp:${user.id}:${Date.now()}`, related: { type: 'user', id: user.id } });
  return true;
}

type Qualification = (typeof QUALIFICATIONS)[number];
type Registration = { name: string; email: string; mobile: string; password: string; qualification?: Qualification; preferredCourse?: string; preferredLocation?: string; accountType?: 'student' | 'counsellor' | 'admin'; inviteCode?: string; acceptTerms?: true };

// Change this when the terms or privacy policy change in a way people must accept again.
export const TERMS_VERSION = '2026-12';
const consent = (input: Registration) => (input.acceptTerms ? { termsAcceptedAt: new Date(), termsVersion: TERMS_VERSION } : {});

// Public registration ALWAYS creates a student. An email that already has an account is refused with a clear
// message (and no email is sent), so the person can sign in instead.
const emailTaken = () => new ApiError(409, 'EMAIL_EXISTS', 'This email is already registered. Please sign in instead.', [{ field: 'email', message: 'This email is already registered. Please sign in instead.' }]);

export async function register(input: Registration, req: Request) {
  await assertEmailDomainAcceptsMail(input.email);
  if (input.accountType === 'counsellor') throw new ApiError(403, 'COUNSELLOR_SIGNUP_DISABLED', 'Counsellor accounts are created by an administrator. Please ask your administrator for an account.');
  if (input.accountType === 'admin') return registerAdmin(input, req);
  if (await prisma.user.findUnique({ where: { email: input.email }, select: { id: true } })) throw emailTaken();
  const passwordHash = await hashPassword(input.password);
  let user;
  try {
    // The account and the optional profile from the sign-up form are saved together.
    user = await runAtomically(async (tx) => {
      const created = await tx.user.create({ data: { name: input.name, email: input.email, mobile: input.mobile, passwordHash, role: 'student', ...consent(input) } });
      if (input.qualification || input.preferredCourse || input.preferredLocation) {
        await tx.studentProfile.create({
          data: { userId: created.id, academic: { highestQualification: input.qualification ?? null }, preferences: { course: input.preferredCourse ?? '', location: input.preferredLocation ?? '' } },
        });
      }
      return created;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw emailTaken(); // registered a moment ago by a parallel request
    throw err;
  }
  await sendVerification(user, 'welcome_verify');
  for (const to of env.ADMIN_NOTIFY_EMAILS) {
    await enqueueEmail({ to, template: 'admin_new_student', params: { name: user.name }, secretParams: { link: link('/admin/students') }, dedupeKey: `admin-new-student:${user.id}:${to}` });
  }
  await audit({ user: user.id, role: 'student', label: user.email }, 'auth.register', { type: 'user', id: user.id }, req);
}

// Admin sign-up: only with a valid single-use invitation code. The role and permissions
// come from the code, never from the request; the email must still be verified with the emailed code.
async function registerAdmin(input: Registration, req: Request) {
  if (!input.inviteCode) throw new ApiError(403, 'INVITE_REQUIRED', 'An invitation code from an administrator is needed to register as an admin.');
  const invite = await checkInviteCode(input.inviteCode, 'admin', input.email);
  // The code is not used up when the email is taken.
  if (await prisma.user.findUnique({ where: { email: input.email }, select: { id: true } })) throw emailTaken();
  const passwordHash = await hashPassword(input.password);
  let user;
  try {
    // The account and the used invitation code are saved together, or neither is.
    user = await runAtomically(async (tx) => {
      const created = await tx.user.create({ data: { name: input.name, email: input.email, mobile: input.mobile, passwordHash, role: 'admin', permissions: invite.permissions, ...consent(input) } });
      await redeemInviteCode(tx, invite.id, created.id);
      return created;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw emailTaken();
    throw err;
  }
  await sendVerification(user, 'welcome_verify');
  await audit({ user: user.id, role: user.role, label: user.email }, 'auth.register_staff', { type: 'user', id: user.id }, req, { invite: invite.id, role: user.role });
}

export async function login({ email, password }: { email: string; password: string }, req: Request, res: Response) {
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    await burnPasswordCheck(password);
    await audit(ANONYMOUS, 'auth.login_failed', null, req, { reason: 'unknown_account' });
    throw badLogin();
  }
  // Sign-in attempts are recorded; the password itself never is.
  const refused = (reason: string) => audit({ ...ANONYMOUS, label: user.email }, 'auth.login_failed', { type: 'user', id: user.id }, req, { reason });
  if (user.lockedUntil && user.lockedUntil > new Date()) {
    await burnPasswordCheck(password);
    await refused('locked');
    throw new ApiError(429, 'ACCOUNT_LOCKED', 'Too many failed sign-ins. Please wait 15 minutes or reset your password.');
  }
  const ok = await verifyPassword(user.passwordHash, password);
  if (!ok || user.status !== 'active') {
    if (!ok) await recordFailedAttempt(user.id);
    await refused(ok ? 'inactive_account' : 'wrong_password');
    throw badLogin();
  }
  if (user.mustChangePassword && user.tempPasswordExpiresAt && user.tempPasswordExpiresAt <= new Date()) {
    await refused('temporary_password_expired');
    throw new ApiError(403, 'TEMP_PASSWORD_EXPIRED', 'Your temporary password has expired. Use "Forgot password?" to choose a new one.');
  }
  // Nobody signs in before verifying their email (invited admins verify through their set-password link).
  // Only someone with the right password learns this, and they get a fresh code (subject to the resend limits).
  if (!user.emailVerifiedAt) {
    await sendVerification(user, 'verify_email');
    throw new ApiError(403, 'EMAIL_NOT_VERIFIED', 'Please verify your email first. We have sent a 6-digit code to your inbox.');
  }
  // Admins with two-step sign-in get a short-lived challenge instead of a session (see mfa.service).
  if (user.role === 'admin' && user.mfaEnabled) return { mfaRequired: true as const, challenge: await issueChallenge(user.id) };
  await prisma.user.update({ where: { id: user.id }, data: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() } });
  await createSession(res, req, user.id);
  if (user.role !== 'student') await audit({ user: user.id, role: user.role, label: user.email }, user.role === 'admin' ? 'auth.admin_login' : 'auth.staff_login', { type: 'user', id: user.id }, req);
  return { user: toPublicUser(user) };
}

// Marks the email as verified (keeping the first verification time).
async function verifyEmailOf(userId: string, extra: { lastLoginAt?: Date } = {}) {
  const now = new Date();
  const current = await prisma.user.findUnique({ where: { id: userId }, select: { emailVerifiedAt: true } });
  if (!current) return null;
  return prisma.user.update({ where: { id: userId }, data: { emailVerifiedAt: current.emailVerifiedAt ?? now, ...extra } });
}

export async function verifyEmail(token: string, req: Request) {
  const userId = await consumeToken(token, 'verify_email');
  if (!userId) throw new ApiError(400, 'INVALID_TOKEN', 'This verification link is invalid or has expired. Request a new one.');
  const user = await verifyEmailOf(userId);
  if (!user) throw new ApiError(400, 'INVALID_TOKEN', 'This verification link is invalid or has expired. Request a new one.');
  await audit({ user: user.id, role: user.role, label: user.email }, 'auth.email_verified', { type: 'user', id: user.id }, req);
  return toPublicUser(user);
}

// Checks the emailed code; on success the email is verified and the student is signed in. Unknown emails,
// verified accounts, wrong, used and expired codes all get the same answer.
export async function verifyOtp({ email, code }: { email: string; code: string }, req: Request, res: Response) {
  const user = await prisma.user.findFirst({ where: { email, status: 'active' } });
  if (!user || user.emailVerifiedAt || !(await consumeOtp(user.id, 'verify_email', code))) throw invalidCode();
  const verified = await verifyEmailOf(user.id, { lastLoginAt: new Date() });
  await audit({ user: user.id, role: user.role, label: user.email }, 'auth.email_verified', { type: 'user', id: user.id }, req, { method: 'otp' });
  // Admins always sign in with their password (and second step), never with an email code alone.
  if (verified!.role !== 'student') return { user: toPublicUser(verified!), signedIn: false };
  await createSession(res, req, user.id);
  return { user: toPublicUser(verified!), signedIn: true };
}

// Always the same answer, whether or not the email has an account.
export async function resendVerification(email: string) {
  const user = await prisma.user.findFirst({ where: { email, status: 'active' } });
  if (user && !user.emailVerifiedAt) await sendVerification(user, 'verify_email');
}

export async function forgotPassword(email: string) {
  const user = await prisma.user.findFirst({ where: { email, status: 'active' } });
  if (!user) return;
  await audit({ ...ANONYMOUS, label: user.email }, 'auth.password_reset_requested', { type: 'user', id: user.id });
  const { token, id } = await issueToken(user.id, 'reset_password');
  await enqueueEmail({ to: user.email, template: 'reset_password', params: { name: user.name }, secretParams: { link: link('/reset-password', token) }, dedupeKey: `reset:${id}` });
}

// The same rule as at registration.
function refuseEmailAsPassword(password: string, email: string, field: 'password' | 'newPassword') {
  if (password.toLowerCase() !== email) return;
  const message = 'Your password must not be your email address';
  throw new ApiError(422, 'VALIDATION_ERROR', message, [{ field, message }]);
}

// Reset (forgotten password) and set (admin invitation) both end every session and confirm by email.
async function applyNewPassword(token: string, type: 'reset_password' | 'set_password', password: string, req: Request) {
  // Checked before the link is used up, so the person can try another password with it.
  const holder = await peekToken(token, type);
  const account = holder && (await prisma.user.findUnique({ where: { id: holder }, select: { email: true } }));
  if (account) refuseEmailAsPassword(password, account.email, 'password');
  const userId = await consumeToken(token, type);
  if (!userId) throw new ApiError(400, 'INVALID_TOKEN', 'This link is invalid or has expired. Please request a new one.');
  const passwordHash = await hashPassword(password);
  const now = new Date();
  // The link came to this mailbox, so it also proves the email address (the first verification time is kept).
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    UPDATE users SET "passwordHash" = ${passwordHash}, "passwordChangedAt" = ${now}, "mustChangePassword" = false, "tempPasswordExpiresAt" = NULL, "failedLogins" = 0, "lockedUntil" = NULL,
      "emailVerifiedAt" = COALESCE("emailVerifiedAt", ${now}), "updatedAt" = ${now}
    WHERE id = ${userId} AND status = 'active' RETURNING id`;
  const user = rows.length ? await prisma.user.findUnique({ where: { id: userId } }) : null;
  if (!user) throw new ApiError(400, 'INVALID_TOKEN', 'This link is invalid or has expired. Please request a new one.');
  // Any other password link still unused (e.g. the original invitation) stops working.
  await cancelTokens(user.id, ['reset_password', 'set_password']);
  await endAllSessions(user.id);
  await enqueueEmail({ to: user.email, template: 'password_changed', params: { name: user.name }, dedupeKey: `pwchanged:${user.id}:${Date.now()}` });
  await audit({ user: user.id, role: user.role, label: user.email }, type === 'set_password' ? 'auth.password_set' : 'auth.password_reset', { type: 'user', id: user.id }, req);
}

export const resetPassword = (token: string, password: string, req: Request) => applyNewPassword(token, 'reset_password', password, req);
export const setPassword = (token: string, password: string, req: Request) => applyNewPassword(token, 'set_password', password, req);

export async function changePassword(userId: string, { currentPassword, newPassword }: { currentPassword: string; newPassword: string }, req: Request, res: Response) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || !(await verifyPassword(user.passwordHash, currentPassword))) throw new ApiError(422, 'WRONG_PASSWORD', 'Your current password is not correct', [{ field: 'currentPassword', message: 'Your current password is not correct' }]);
  refuseEmailAsPassword(newPassword, user.email, 'newPassword');
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(newPassword), passwordChangedAt: new Date(), mustChangePassword: false, tempPasswordExpiresAt: null } });
  // A reset or set-password link sent earlier must not be able to replace the new password.
  await cancelTokens(user.id, ['reset_password', 'set_password']);
  // Every other device is signed out; this one gets a fresh session.
  await endAllSessions(user.id);
  await createSession(res, req, user.id);
  await enqueueEmail({ to: user.email, template: 'password_changed', params: { name: user.name }, dedupeKey: `pwchanged:${user.id}:${Date.now()}` });
  await audit(actorFrom(req), 'auth.password_changed', { type: 'user', id: user.id }, req);
}

export { SYSTEM_ACTOR };
