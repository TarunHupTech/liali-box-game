// Keyed HMAC helpers. We never store/log the plain OTP, e-mail or phone.
//  - otpHmac: at-rest OTP hash, keyed with MB_OTP_PEPPER, bound to the otp_id
//    so the same code under two rows hashes differently.
//  - logHmac: identifier hash for logs, keyed with the SEPARATE MB_LOG_HASH_KEY.
//    A keyed HMAC (not a plain SHA-256) so a phone number can't be reversed by
//    trying every number.
import crypto from 'node:crypto';
import { config } from '../config.js';

export function otpHmac(otpId, code) {
  return crypto
    .createHmac('sha256', config.secrets.otpPepper)
    .update(`${otpId}:${code}`)
    .digest('hex');
}

export function logHmac(value) {
  if (value == null || value === '') return null;
  return crypto
    .createHmac('sha256', config.secrets.logHashKey)
    .update(String(value))
    .digest('hex')
    .slice(0, 24); // short, non-reversible handle — enough to correlate
}

// Constant-time compare of two hex digests. Returns false on any length/shape
// mismatch instead of throwing.
export function timingSafeEqualHex(aHex, bHex) {
  if (typeof aHex !== 'string' || typeof bHex !== 'string') return false;
  if (aHex.length !== bHex.length || aHex.length === 0) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(aHex, 'hex'), Buffer.from(bHex, 'hex'));
  } catch {
    return false;
  }
}
