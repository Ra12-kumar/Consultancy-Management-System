import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.js';
import type { Permission, Role } from '../models/User.js';
import { sessionUser } from '../services/session.service.js';
import { ApiError } from '../utils/ApiError.js';

export type AuthUser = {
  id: string;
  name: string;
  email: string;
  role: Role;
  permissions: Permission[];
  emailVerified: boolean;
  sessionId: string;
  // An admin who must turn on two-step sign-in first; until then they hold no permissions.
  mfaSetupRequired: boolean;
};

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
  }
}

// All that an account with a temporary password may do until it has chosen its own.
const BEFORE_PASSWORD_CHANGE = new Set(['/api/auth/me', '/api/auth/change-password', '/api/auth/logout', '/api/auth/logout-all']);

// Requires a valid session cookie. The user (and role) always come from the database, never the request.
export async function authenticate(req: Request, _res: Response, next: NextFunction) {
  const found = await sessionUser(req);
  if (!found) return next(ApiError.unauthorized('Please sign in to continue'));
  const u = found.user;
  if (u.mustChangePassword && !BEFORE_PASSWORD_CHANGE.has(`${req.baseUrl}${req.path}`)) return next(new ApiError(403, 'PASSWORD_CHANGE_REQUIRED', 'Choose your own password to continue.'));
  const mfaSetupRequired = env.ADMIN_MFA_REQUIRED && u.role === 'admin' && !u.mfaEnabled;
  req.user = {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role as Role,
    permissions: (u.role === 'admin' && !mfaSetupRequired ? u.permissions : []) as Permission[],
    mfaSetupRequired,
    emailVerified: Boolean(u.emailVerifiedAt),
    sessionId: found.sessionId,
  };
  return next();
}

export function requireRole(...roles: Role[]) {
  const mw = (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(ApiError.unauthorized());
    if (!roles.includes(req.user.role)) return next(ApiError.forbidden());
    return next();
  };
  return Object.assign(mw, { openapi: { roles } });
}

export function requireAdminMfa(req: Request, _res: Response, next: NextFunction) {
  if (req.user?.mfaSetupRequired) return next(new ApiError(403, 'MFA_SETUP_REQUIRED', 'Turn on two-step sign-in (Admin > Settings) to use admin functions.'));
  return next();
}

// Admin with a specific permission (least privilege).
export function requirePermission(...permissions: Permission[]) {
  const mw = (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(ApiError.unauthorized());
    if (req.user.role !== 'admin' || !permissions.every((p) => req.user!.permissions.includes(p))) return next(ApiError.forbidden());
    return next();
  };
  return Object.assign(mw, { openapi: { permissions, all: true } });
}

// Admin with at least one of the permissions (e.g. pricing admins reading the college they price).
export function requireAnyPermission(...permissions: Permission[]) {
  const mw = (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(ApiError.unauthorized());
    if (req.user.role !== 'admin' || !permissions.some((p) => req.user!.permissions.includes(p))) return next(ApiError.forbidden());
    return next();
  };
  return Object.assign(mw, { openapi: { permissions, all: false } });
}

// For sensitive student actions (enquiries, applications) from Stage 3 on.
export function requireVerifiedEmail(req: Request, _res: Response, next: NextFunction) {
  if (!req.user) return next(ApiError.unauthorized());
  if (!req.user.emailVerified) return next(new ApiError(403, 'EMAIL_NOT_VERIFIED', 'Please verify your email address first'));
  return next();
}

// Read by the OpenAPI generator (services/openapi.ts).
Object.assign(authenticate, { openapi: { auth: true } });
Object.assign(requireVerifiedEmail, { openapi: { verified: true } });
