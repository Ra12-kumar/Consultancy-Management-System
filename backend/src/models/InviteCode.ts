// Single-use invitation codes for staff sign-up ("invite_codes" table). Only an HMAC of the code is stored.
// Counsellors cannot sign themselves up: an admin creates their accounts (counsellor.service).
export const INVITE_ROLES = ['admin'] as const;
export type InviteRole = (typeof INVITE_ROLES)[number];
