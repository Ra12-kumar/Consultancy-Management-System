// Single-use, expiring tokens sent by email ("auth_tokens" table). Only the hash is stored.
export const TOKEN_TYPES = ['verify_email', 'reset_password', 'set_password', 'mfa_challenge'] as const;
export type TokenType = (typeof TOKEN_TYPES)[number];
