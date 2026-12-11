// Shopify webhook signature check (pure: no config, no I/O). Shopify signs the
// RAW request body with HMAC-SHA256 and sends it base64 in
// X-Shopify-Hmac-Sha256. The key is the app's client secret for API-created
// subscriptions, or the store's webhook key for ones made under Settings ›
// Notifications; several keys are accepted so a rotation (or both kinds) works.
// Never throws: anything missing or malformed is simply "not verified".
import crypto from 'node:crypto';

const DIGEST_BYTES = 32; // SHA-256

export function verifyShopifyHmac(rawBuffer, headerValue, secrets) {
  try {
    if (!Buffer.isBuffer(rawBuffer)) return false;
    if (typeof headerValue !== 'string' || headerValue.trim() === '') return false;
    const got = Buffer.from(headerValue.trim(), 'base64');
    // timingSafeEqual needs equal lengths; a wrong length is a wrong signature.
    if (got.length !== DIGEST_BYTES) return false;

    const list = (Array.isArray(secrets) ? secrets : [secrets]).filter(
      (s) => typeof s === 'string' && s !== ''
    );
    return list.some((secret) => {
      const digest = crypto.createHmac('sha256', secret).update(rawBuffer).digest();
      return crypto.timingSafeEqual(got, digest);
    });
  } catch {
    return false;
  }
}
