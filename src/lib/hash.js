// Keyed HMAC helpers. We never store/log the plain OTP, e-mail or phone.
//  - otpHmac: at-rest OTP hash, keyed with MB_OTP_PEPPER, bound to the otp_id
//    so the same code under two rows hashes differently.
//  - logHmac: identifier hash for logs, keyed with the SEPARATE MB_LOG_HASH_KEY.
//    A keyed HMAC (not a plain SHA-256) so a phone number can't be reversed by
//    trying every number.
//  - emailSha256 / playEmailKey: match a logged-in player's play to their order
//    (next-order reward). The theme sends sha256(email); we store only a keyed
//    HMAC of it, for the same reason as logHmac.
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

// The same value as the theme's Liquid `customer.email | strip | downcase |
// sha256` (lowercase hex), so an order's email can be matched to a play.
export function emailSha256(email) {
  return crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');
}

// What a play stores instead of the browser's sha256: a plain sha256 of an
// email can be reversed by guessing addresses, a keyed HMAC cannot.
export function playEmailKey(sha256hex) {
  return crypto
    .createHmac('sha256', config.secrets.logHashKey)
    .update('mb-play-email:' + String(sha256hex).toLowerCase())
    .digest('hex');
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
