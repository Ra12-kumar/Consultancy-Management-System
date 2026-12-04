import { prisma } from '../../backend/src/config/database.js';

// Adds permissions to every owner admin (an admin who can manage administrators) that lacks them. Idempotent: an
// admin who already has a permission is left unchanged. Returns how many admins changed.
export async function grantToOwnerAdmins(permissions: string[]) {
  return prisma.$executeRaw`
    UPDATE users SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ${permissions}::text[]) ORDER BY 1), "updatedAt" = now()
    WHERE role = 'admin' AND 'admins.manage' = ANY(permissions) AND NOT (permissions @> ${permissions}::text[])`;
}
