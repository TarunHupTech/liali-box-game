// Request validation. Mirrors the theme's own rules (docs: "Request body" and
// the mobile-number pattern table) so the two never disagree.
//
// Status choices follow the contract: structurally malformed input (missing /
// wrong-type fields) is a 400 invalid_payload; a well-formed request that fails
// a semantic check (wrong phone/email, wrong product/variant/shop, wrong code
// length) is a 200 business outcome with the matching error code.
import { config } from '../config.js';
import { ERROR } from '../constants.js';
import { AppError, badRequest } from './errors.js';
import { looksLikeEmail } from './identity.js';

// Mobile patterns keyed by country code; fallback for any other code.
const PHONE_PATTERNS = {
  '971': /^5\d{8}$/, // UAE
  '968': /^[79]\d{7}$/, // Oman
  '966': /^5\d{8}$/, // Saudi Arabia
  '974': /^[3567]\d{7}$/, // Qatar
  '965': /^[569]\d{7}$/, // Kuwait
  '973': /^[36]\d{7}$/, // Bahrain
  '91': /^[6-9]\d{9}$/, // India
  '44': /^7\d{9}$/, // UK
};
const DEFAULT_PHONE_PATTERN = /^\d{7,12}$/;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEGACY_TOKEN_RE = /^mb-[A-Za-z0-9._-]{3,80}$/; // mb-<time>-<random>

const isStr = (v) => typeof v === 'string';
const isDigits = (v) => isStr(v) && /^\d+$/.test(v);

function validatePlayToken(v) {
  if (!isStr(v)) throw badRequest('play_token missing or not a string');
  const t = v.trim();
  if (!(UUID_RE.test(t) || LEGACY_TOKEN_RE.test(t)))
    throw badRequest('play_token not a UUID or mb-<time>-<random>');
  return t;
}

function validatePhone(countryCode, phone) {
  if (!isDigits(countryCode)) throw badRequest('country_code must be digits only');
  if (!isStr(phone)) throw badRequest('phone missing or not a string');
  const p = phone.trim();
  if (!/^\d+$/.test(p)) throw new AppError(ERROR.INVALID_PHONE, { internalReason: 'phone not digits' });
  if (/^0/.test(p)) throw new AppError(ERROR.INVALID_PHONE, { internalReason: 'phone has leading zero' });
  const re = PHONE_PATTERNS[countryCode] ?? DEFAULT_PHONE_PATTERN;
  if (!re.test(p))
    throw new AppError(ERROR.INVALID_PHONE, { internalReason: `phone fails pattern for +${countryCode}` });
  return p;
}

// product_id / variant_id / shop are only ever CHECKED against the config, never
// used to pick what gets discounted. A mismatch is invalid_payload.
function validateConfigMatch({ product_id, variant_id, shop }) {
  if (!isStr(product_id) || !isStr(variant_id) || !isStr(shop))
    throw badRequest('product_id, variant_id and shop must be strings');
  const c = config.campaign;
  if (product_id !== c.productId)
    throw new AppError(ERROR.INVALID_PAYLOAD, { internalReason: 'product_mismatch' });
  if (variant_id !== c.variantId)
    throw new AppError(ERROR.INVALID_PAYLOAD, { internalReason: 'variant_mismatch' });
  if (shop !== c.shop)
    throw new AppError(ERROR.INVALID_PAYLOAD, { internalReason: 'shop_mismatch' });
}

function validateEmailShape(email) {
  if (!isStr(email)) throw badRequest('email missing or not a string');
  if (!looksLikeEmail(email))
    throw new AppError(ERROR.INVALID_EMAIL, { internalReason: 'email malformed' });
}

// --- send-otp -------------------------------------------------------------
export function validateSendOtp(body) {
  if (!body || typeof body !== 'object') throw badRequest('body not an object');

  const name = body.name;
  if (!isStr(name)) throw badRequest('name missing or not a string');
  const trimmedName = name.trim();
  if (trimmedName.length < 2 || trimmedName.length > 60)
    throw badRequest('name must be 2-60 characters');

  // shape & types + phone pattern first (invalid_payload / invalid_phone)
  const phone = validatePhone(body.country_code, body.phone);
  validateConfigMatch(body);
  // then e-mail (invalid_email)
  validateEmailShape(body.email);
  const play_token = validatePlayToken(body.play_token);

  return {
    name: trimmedName,
    country_code: body.country_code,
    phone,
    email: body.email,
    product_id: body.product_id,
    variant_id: body.variant_id,
    shop: body.shop,
    play_token,
    marketing_opt_in: Boolean(body.marketing_opt_in),
    resend: body.resend === true,
  };
}

// --- verify-otp-and-claim --------------------------------------------------
export function validateVerify(body) {
  if (!body || typeof body !== 'object') throw badRequest('body not an object');

  if (!isStr(body.otp_id) || body.otp_id.trim() === '')
    throw badRequest('otp_id missing or not a string');

  // code must be exactly the configured number of digits; a different length
  // means the theme and server OTP-length settings differ.
  const code = body.code;
  if (!isStr(code) || !/^\d+$/.test(code))
    throw badRequest('code missing or not digits');
  if (code.length !== config.campaign.otpLength)
    throw new AppError(ERROR.INVALID_PAYLOAD, {
      internalReason: 'otp_length_mismatch',
      httpStatus: 200,
    });

  const phone = validatePhone(body.country_code, body.phone);
  validateConfigMatch(body);
  validateEmailShape(body.email);
  const play_token = validatePlayToken(body.play_token);

  return {
    otp_id: body.otp_id.trim(),
    code,
    play_token,
    country_code: body.country_code,
    phone,
    email: body.email,
    product_id: body.product_id,
    variant_id: body.variant_id,
    shop: body.shop,
  };
}

// --- record-loss (next-order reward) ---------------------------------------
// customer_email_hash is the theme's sha256 of a logged-in shopper's email
// (64 hex chars) or empty; played_at is the browser's ms epoch, used ONLY to
// refuse a late retry of yesterday's game (never trusted for anything else).
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export function validateRecordLoss(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('body not an object');

  const play_token = validatePlayToken(body.play_token);

  const h = body.customer_email_hash;
  let customer_email_hash = null;
  if (h !== undefined && h !== null && h !== '') {
    if (!isStr(h) || !SHA256_HEX_RE.test(h))
      throw badRequest('customer_email_hash must be empty or 64 hex characters');
    customer_email_hash = h.toLowerCase();
  }

  const p = body.played_at;
  let played_at = null;
  if (p !== undefined && p !== null) {
    if (typeof p !== 'number' || !Number.isFinite(p))
      throw badRequest('played_at must be a number (ms epoch) or null');
    played_at = p;
  }

  validateConfigMatch(body);

  return {
    play_token,
    product_id: body.product_id,
    variant_id: body.variant_id,
    shop: body.shop,
    customer_email_hash,
    played_at,
  };
}
