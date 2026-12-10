// OTP code generation and verification. The plain code is NEVER stored or
// logged — only HMAC-SHA256(pepper, otp_id + ":" + code). A fresh code replaces
// the old one, but the previous code keeps working until its own expiry, since
// e-mails can arrive out of order. (docs: "Generating and storing the code".)
import crypto from 'node:crypto';
import { config } from '../config.js';
import { otpHmac, timingSafeEqualHex } from '../lib/hash.js';
import { addMinutes } from '../lib/time.js';

export function generateCode() {
  const len = config.campaign.otpLength;
  const n = crypto.randomInt(0, 10 ** len); // cryptographic RNG
  return String(n).padStart(len, '0');
}

// Build the fields to store for a freshly generated code, rolling the current
// code into the "previous" slot so it stays valid until its own expiry.
export function buildCodeFields(otpId, code, currentRow = null) {
  const now = new Date();
  const fields = {
    otp_hash: otpHmac(otpId, code),
    otp_expires_at: addMinutes(now, config.campaign.otpExpiryMinutes),
    prev_otp_hash: null,
    prev_otp_expires_at: null,
  };
  // Carry the old live code forward as the previous code (accept-until-expiry).
  if (currentRow?.otp_hash && currentRow.otp_expires_at && currentRow.otp_expires_at > now) {
    fields.prev_otp_hash = currentRow.otp_hash;
    fields.prev_otp_expires_at = currentRow.otp_expires_at;
  }
  return fields;
}

// Does `code` match the row's current (or still-valid previous) hash? The caller
// has already checked the row is otp_sent and the current code is unexpired
// (verify step 6); here we also honour a not-yet-expired previous code.
export function codeMatches(row, otpId, code, now = new Date()) {
  const candidate = otpHmac(otpId, code);
  if (row.otp_hash && row.otp_expires_at && row.otp_expires_at > now) {
    if (timingSafeEqualHex(candidate, row.otp_hash)) return true;
  }
  if (row.prev_otp_hash && row.prev_otp_expires_at && row.prev_otp_expires_at > now) {
    if (timingSafeEqualHex(candidate, row.prev_otp_hash)) return true;
  }
  return false;
}
