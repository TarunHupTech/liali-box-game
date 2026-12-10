// Email is the verified identity. We keep two forms:
//   - "as typed" (trimmed): what we send to and what the winner checks out with
//   - "normalized": what uniqueness and rate limits key on
// Normalization: trim, lowercase, drop any +tag from the local part; for
// gmail.com / googlemail.com also strip dots from the local part and fold
// googlemail.com to gmail.com. (docs: "Shared conventions".)

export function emailAsTyped(raw) {
  return String(raw ?? '').trim();
}

export function normalizeEmail(raw) {
  const e = emailAsTyped(raw).toLowerCase();
  const at = e.lastIndexOf('@');
  if (at <= 0) return e; // not a valid shape; caller validates separately
  let local = e.slice(0, at);
  let domain = e.slice(at + 1);

  // strip +tag
  const plus = local.indexOf('+');
  if (plus >= 0) local = local.slice(0, plus);

  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');

  return `${local}@${domain}`;
}

// Very small, deliberately permissive shape check — real validity is proven by
// the OTP e-mail arriving, not by a regex. Rejects obvious garbage only.
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function looksLikeEmail(raw) {
  const e = emailAsTyped(raw);
  return e.length <= 254 && EMAIL_SHAPE.test(e);
}

// The mobile number is contact info only; it is NOT verified. It arrives as
// country_code (digits, no +) and phone (digits, no leading zero). The server
// key is phone_e164 = "+" + country_code + phone.
export function phoneE164(countryCode, phone) {
  const cc = String(countryCode ?? '').replace(/\D/g, '');
  const p = String(phone ?? '').replace(/\D/g, '');
  return `+${cc}${p}`;
}
