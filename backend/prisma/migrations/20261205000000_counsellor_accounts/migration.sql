-- Counsellor accounts are created only by an admin. They start with a temporary password that must be changed at the
-- first sign-in, and a deleted account is kept (without its sign-in details) because enquiry history refers to it.
ALTER TABLE "users" ADD COLUMN "mustChangePassword" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "users" ADD COLUMN "tempPasswordExpiresAt" TIMESTAMPTZ(3);

ALTER TABLE "users" DROP CONSTRAINT "users_status_check";
ALTER TABLE "users" ADD CONSTRAINT "users_status_check" CHECK ("status" IN ('active', 'disabled', 'deleted'));

-- Counsellor sign-up with an invitation code no longer exists: unused counsellor codes are revoked.
UPDATE "invite_codes" SET "revokedAt" = now(), "updatedAt" = now() WHERE "role" = 'counsellor' AND "usedAt" IS NULL AND "revokedAt" IS NULL;
