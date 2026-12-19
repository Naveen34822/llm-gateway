import crypto from 'node:crypto';

export function generateVirtualKey() {
  const secret = crypto.randomBytes(20).toString('hex'); // 160 bits of entropy
  const rawKey = `gw_${secret}`;
  const keyPrefix = rawKey.slice(0, 11); // e.g. "gw_a1b2c3d4" — safe for logs/UI
  const keyHash = hashKey(rawKey);
  return { rawKey, keyPrefix, keyHash };
}

export function hashKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey)).digest('hex');
}

export function generateRequestId() {
  return `req_${crypto.randomBytes(12).toString('hex')}`;
}

/**
 * Constant-time string comparison to reduce timing side-channels on admin/key checks.
 */
export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
