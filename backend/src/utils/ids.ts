import crypto from 'node:crypto';

// Record ids: 24 lowercase hex characters (4-byte time + 8 random bytes), the same format the records had in
// MongoDB, so URLs and links stay valid. The database makes them by itself (object_id()); the app makes one only
// when it needs the id before the insert.
export function newId() {
  return Math.floor(Date.now() / 1000).toString(16).padStart(8, '0') + crypto.randomBytes(8).toString('hex');
}

export const isObjectId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{24}$/i.test(v);
