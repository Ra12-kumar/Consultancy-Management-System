import { env } from '../config/env.js';
import type { User } from '../generated/prisma/client.js';

// Accounts: the "users" table (backend/prisma/schema.prisma). Counsellors work only on the enquiries assigned to them.
export const ROLES = ['student', 'admin', 'counsellor'] as const;
export type Role = (typeof ROLES)[number];

// Fine-grained admin permissions (least privilege). Students have none.
export const PERMISSIONS = [
  'students.read',
  'students.write',
  'admins.manage',
  'email.view',
  'audit.read',
  'catalog.manage',
  'pricing.manage',
  'enquiries.manage',
  'admissions.confirm',
  'scholarships.manage',
  'scholarships.approve',
  'reports.export',
  'feedback.manage',
  'privacy.manage',
  'content.manage',
  'payments.manage',
  'settings.manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export type UserRecord = User;

// Columns that are never sent anywhere: select only what is needed instead of these.
export const PUBLIC_USER_SELECT = { id: true, name: true, email: true, mobile: true, role: true, permissions: true, emailVerifiedAt: true, status: true, createdAt: true, lastLoginAt: true, photoFileId: true, mfaEnabled: true, mustChangePassword: true } as const;

// What the API ever returns about a user.
export function toPublicUser(u: { id: string; name: string; email: string; mobile?: string | null; role: string; permissions?: string[]; emailVerifiedAt?: Date | null; status: string; createdAt?: Date | null; lastLoginAt?: Date | null; photoFileId?: string | null; mfaEnabled?: boolean | null; mustChangePassword?: boolean | null }) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    mobile: u.mobile ?? null,
    role: u.role,
    permissions: u.role === 'admin' ? (u.permissions ?? []) : [],
    emailVerified: Boolean(u.emailVerifiedAt),
    status: u.status,
    createdAt: u.createdAt ?? null,
    lastLoginAt: u.lastLoginAt ?? null,
    // Served only to the owner and permitted admins (see files.service).
    mfaEnabled: u.role === 'admin' ? Boolean(u.mfaEnabled) : false,
    ...(env.ADMIN_MFA_REQUIRED && u.role === 'admin' && !u.mfaEnabled && { mfaSetupRequired: true }),
    ...(u.mustChangePassword && { mustChangePassword: true }),
    photoUrl: u.photoFileId ? `/api/files/${u.photoFileId}` : null,
  };
}
