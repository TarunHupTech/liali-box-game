// Central config: loads .env and exposes a single `config` object, plus
// assertConfig() which fails fast at boot if anything required is missing or
// still a placeholder. The campaign block here is the SOURCE OF TRUTH — the
// request body is only ever checked against it, never used to decide what gets
// discounted (see docs/mystery-box-api.md, "Shared conventions").
import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');

const bool = (v, d = false) =>
  v == null || String(v).trim() === '' ? d : /^(1|true|yes|on)$/i.test(String(v).trim());
const num = (v, d) => {
  if (v == null || String(v).trim() === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const str = (v, d = '') => (v == null ? d : String(v).trim());

const NODE_ENV = str(process.env.NODE_ENV, 'development');
const IS_PROD = NODE_ENV === 'production';

// A full date, time AND UTC offset, e.g. 2026-12-01T00:00:00+04:00 or ...Z.
// Anything else is treated as "not a valid moment" so the theme and server
// always read the same instant (a bare local date-time is rejected).
const OFFSET_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
function parseCampaignDate(v) {
  const s = str(v);
  if (!s) return { value: null, raw: '', ok: true }; // blank = open-ended
  if (!OFFSET_ISO.test(s)) return { value: null, raw: s, ok: false };
  const d = new Date(s);
  return Number.isNaN(d.getTime())
    ? { value: null, raw: s, ok: false }
    : { value: d, raw: s, ok: true };
}

const startAt = parseCampaignDate(process.env.MB_CAMPAIGN_START);
const endAt = parseCampaignDate(process.env.MB_CAMPAIGN_END);

const txMode = str(process.env.MONGO_USE_TRANSACTIONS, 'auto').toLowerCase();

export const config = {
  env: NODE_ENV,
  isProduction: IS_PROD,

  server: {
    port: num(process.env.PORT, 8080),
    // Express trust-proxy: numeric hop count, or false when 0.
    trustProxy: (() => {
      const raw = str(process.env.TRUST_PROXY, '1');
      if (/^(false|0)$/i.test(raw)) return false;
      if (/^true$/i.test(raw)) return true;
      const n = Number(raw);
      return Number.isFinite(n) ? n : raw; // allow 'loopback' etc.
    })(),
  },

  mongo: {
    uri: str(process.env.MONGO_URI, 'mongodb://127.0.0.1:27017'),
    dbName: str(process.env.MONGO_DB, 'liali_mystery_box'),
    // 'auto' | true | false — whether to use multi-document transactions.
    useTransactions: txMode === 'true' ? true : txMode === 'false' ? false : 'auto',
  },

  secrets: {
    otpPepper: str(process.env.MB_OTP_PEPPER),
    logHashKey: str(process.env.MB_LOG_HASH_KEY),
  },

  cors: {
    // Exact-match allow-list. Production serves only these; non-prod also adds
    // the Shopify CLI theme-dev origins.
    productionOrigins: [
      'https://lialijewellery.com',
      'https://www.lialijewellery.com',
      'https://lialijewellery.myshopify.com',
    ],
    devOrigins: ['http://127.0.0.1:9292', 'http://localhost:9292'],
  },

  campaign: {
    id: str(process.env.MB_CAMPAIGN_ID, 'xmas-2026'),
    productId: str(process.env.MB_PRODUCT_ID),
    variantId: str(process.env.MB_VARIANT_ID),
    productHandle: str(process.env.MB_PRODUCT_HANDLE),
    shop: str(process.env.MB_SHOP),
    storefrontUrl: str(process.env.MB_STOREFRONT_URL, 'https://lialijewellery.com').replace(/\/+$/, ''),
    timezone: str(process.env.MB_TIMEZONE, 'Asia/Dubai'),
    startAt: startAt.value,
    endAt: endAt.value,
    _startRaw: startAt.raw,
    _endRaw: endAt.raw,
    _startOk: startAt.ok,
    _endOk: endAt.ok,
    totalCap: num(process.env.MB_TOTAL_PRIZE_CAP, 0), // 0 = unlimited
    dailyCap: num(process.env.MB_DAILY_PRIZE_CAP, 0),
    dailyEmailBudget: num(process.env.MB_DAILY_EMAIL_BUDGET, 0),
    discountMinutes: num(process.env.MB_DISCOUNT_MINUTES, 30),
    otpLength: num(process.env.MB_OTP_LENGTH, 6),
    otpExpiryMinutes: num(process.env.MB_OTP_EXPIRY_MINUTES, 10),
    maxAttempts: num(process.env.MB_MAX_ATTEMPTS, 5),
    resendLockoutSeconds: num(process.env.MB_RESEND_LOCKOUT_SECONDS, 30),
    codePrefix: str(process.env.MB_CODE_PREFIX, 'LIALI-XMAS-'),
    discountTitlePrefix: 'Mystery Box XMAS 2026 -',
  },

  rateLimits: {
    sendPerIp10min: num(process.env.MB_RL_SEND_PER_IP_10MIN, 5),
    sendPerEmail10min: num(process.env.MB_RL_SEND_PER_EMAIL_10MIN, 3),
    sendPerEmailDay: num(process.env.MB_RL_SEND_PER_EMAIL_DAY, 10),
    verifyPerIp10min: num(process.env.MB_RL_VERIFY_PER_IP_10MIN, 20),
    recordPerIp10min: num(process.env.MB_RL_RECORD_PER_IP_10MIN, 20),
    coarsePerIpMin: num(process.env.MB_RL_COARSE_PER_IP_MIN, 60),
    redisUrl: str(process.env.MB_REDIS_URL),
  },

  email: {
    mode: str(process.env.MB_EMAIL_MODE, 'smtp').toLowerCase(), // smtp | console
    smtp: {
      host: str(process.env.SMTP_HOST),
      port: num(process.env.SMTP_PORT, 587),
      secure: bool(process.env.SMTP_SECURE, false),
      user: str(process.env.SMTP_USER),
      pass: str(process.env.SMTP_PASS),
    },
    fromName: str(process.env.MB_MAIL_FROM_NAME, 'Liali Jewellery'),
    fromAddress: str(process.env.MB_MAIL_FROM_ADDRESS),
    otpSubject: str(process.env.MB_MAIL_OTP_SUBJECT, 'Your Liali Mystery Box code'),
  },

  shopify: {
    mode: str(process.env.MB_SHOPIFY_MODE, 'live').toLowerCase(), // live | mock
    shop: str(process.env.MB_SHOP),
    adminToken: str(process.env.SHOP_ADMIN_TOKEN),
    apiVersion: str(process.env.SHOP_API_VERSION, '2026-10'),
    mockVariantPrice: str(process.env.MB_MOCK_VARIANT_PRICE, '499.00'),
  },

  // Next-order reward for players who lose: a 10% code for their next order,
  // earned by placing an order the same campaign day (README, "Next-order
  // reward for losers").
  reward: {
    enabled: bool(process.env.MB_REWARD_ENABLED, false), // off by default: deploying this changes nothing until switched on
    percent: num(process.env.MB_REWARD_PERCENT, 10), // whole-order percentage
    validDays: num(process.env.MB_REWARD_VALID_DAYS, 30),
    codePrefix: str(process.env.MB_REWARD_CODE_PREFIX, 'LIALI-THANKS-'),
    minOrderTotal: num(process.env.MB_REWARD_MIN_ORDER_TOTAL, 0), // order total must be GREATER than this (shop currency)
    acceptTestOrders: bool(process.env.MB_REWARD_ACCEPT_TEST_ORDERS, false),
    cartAttribute: '_mystery_box_play', // must equal the theme's attribute name
    titlePrefix: 'Mystery Box thank-you',
    emailSubject: str(process.env.MB_MAIL_REWARD_SUBJECT, ''), // blank = "Thank you — here's 10% off your next Liali order"
    // Safety net for missed/late webhooks: re-read recently updated orders from the Admin API
    // (needs read_orders, like the webhooks). 0 turns it off.
    reconcileMinutes: num(process.env.MB_REWARD_RECONCILE_MINUTES, 30),
    reconcileLookbackHours: num(process.env.MB_REWARD_RECONCILE_LOOKBACK_HOURS, 48),
  },

  webhooks: {
    // Comma-separated list, so a rotated key or both signing keys (app secret + admin webhook key) can be accepted.
    secrets: str(process.env.SHOPIFY_WEBHOOK_SECRET).split(',').map((s) => s.trim()).filter(Boolean),
    publicUrl: str(process.env.MB_PUBLIC_URL).replace(/\/+$/, ''), // used only by scripts/register-webhooks.js
  },
};

// Hex or base64; require the DECODED length to be >= 32 bytes.
function secretBytes(s) {
  if (!s) return 0;
  if (/^[0-9a-fA-F]+$/.test(s) && s.length % 2 === 0) return s.length / 2;
  try {
    return Buffer.from(s, 'base64').length;
  } catch {
    return Buffer.byteLength(s, 'utf8');
  }
}

// Fail fast, before accepting any request, if config is missing/placeholder.
export function assertConfig() {
  const errors = [];
  const isPlaceholder = (v) => !v || /^(your[-_]|xxxx|changeme|replace)/i.test(v);

  if (secretBytes(config.secrets.otpPepper) < 32)
    errors.push('MB_OTP_PEPPER must be set to 32+ random bytes (hex or base64)');
  if (secretBytes(config.secrets.logHashKey) < 32)
    errors.push('MB_LOG_HASH_KEY must be set to 32+ random bytes (hex or base64)');
  if (config.secrets.otpPepper && config.secrets.otpPepper === config.secrets.logHashKey)
    errors.push('MB_LOG_HASH_KEY must be different from MB_OTP_PEPPER');

  const c = config.campaign;
  if (!c.id) errors.push('MB_CAMPAIGN_ID is required');
  if (isPlaceholder(c.productId)) errors.push('MB_PRODUCT_ID is required (and not a placeholder)');
  if (isPlaceholder(c.variantId)) errors.push('MB_VARIANT_ID is required (and not a placeholder)');
  if (!c.productHandle) errors.push('MB_PRODUCT_HANDLE is required');
  if (!c.shop) errors.push('MB_SHOP is required');
  if (!c._startOk) errors.push(`MB_CAMPAIGN_START is not a full ISO date-time with offset: "${c._startRaw}"`);
  if (!c._endOk) errors.push(`MB_CAMPAIGN_END is not a full ISO date-time with offset: "${c._endRaw}"`);
  if (c.startAt && c.endAt && c.startAt >= c.endAt)
    errors.push('MB_CAMPAIGN_START must be before MB_CAMPAIGN_END');
  if (!(c.otpLength >= 4 && c.otpLength <= 8))
    errors.push(`MB_OTP_LENGTH must be 4-8 (got ${c.otpLength})`);
  if (!(c.otpExpiryMinutes > 0)) errors.push('MB_OTP_EXPIRY_MINUTES must be > 0');
  if (!(c.maxAttempts > 0)) errors.push('MB_MAX_ATTEMPTS must be > 0');
  if (!(c.discountMinutes > 0)) errors.push('MB_DISCOUNT_MINUTES must be > 0');
  if (c.totalCap < 0 || c.dailyCap < 0) errors.push('prize caps cannot be negative');

  if (config.email.mode === 'smtp') {
    if (!config.email.smtp.host) errors.push('SMTP_HOST is required when MB_EMAIL_MODE=smtp');
    if (!config.email.fromAddress) errors.push('MB_MAIL_FROM_ADDRESS is required when MB_EMAIL_MODE=smtp');
  } else if (config.email.mode === 'console') {
    if (config.isProduction) errors.push('MB_EMAIL_MODE=console is not allowed in production');
  } else {
    errors.push(`MB_EMAIL_MODE must be "smtp" or "console" (got "${config.email.mode}")`);
  }

  if (config.shopify.mode === 'live') {
    if (isPlaceholder(config.shopify.adminToken))
      errors.push('SHOP_ADMIN_TOKEN is required when MB_SHOPIFY_MODE=live');
  } else if (config.shopify.mode === 'mock') {
    if (config.isProduction) errors.push('MB_SHOPIFY_MODE=mock is not allowed in production');
  } else {
    errors.push(`MB_SHOPIFY_MODE must be "live" or "mock" (got "${config.shopify.mode}")`);
  }

  // Only checked when switched on, so a deploy with the reward off never
  // refuses to start because of it.
  const r = config.reward;
  if (r.enabled) {
    if (!config.webhooks.secrets.length)
      errors.push('SHOPIFY_WEBHOOK_SECRET is required when MB_REWARD_ENABLED=true');
    if (!(r.percent > 0 && r.percent <= 100))
      errors.push(`MB_REWARD_PERCENT must be > 0 and <= 100 (got ${r.percent})`);
    if (!(Number.isInteger(r.validDays) && r.validDays >= 1))
      errors.push(`MB_REWARD_VALID_DAYS must be a whole number >= 1 (got ${r.validDays})`);
    if (!/^[A-Z0-9-]{1,20}$/.test(r.codePrefix))
      errors.push(`MB_REWARD_CODE_PREFIX must be 1-20 of A-Z, 0-9 and "-" (uppercase) (got "${r.codePrefix}")`);
    if (!(r.minOrderTotal >= 0))
      errors.push(`MB_REWARD_MIN_ORDER_TOTAL must be >= 0 (got ${r.minOrderTotal})`);
    if (!(r.reconcileMinutes === 0 || r.reconcileMinutes >= 5))
      errors.push(`MB_REWARD_RECONCILE_MINUTES must be 0 (off) or >= 5 (got ${r.reconcileMinutes})`);
    // read_orders only sees the last 60 days of orders.
    if (!(r.reconcileLookbackHours >= 1 && r.reconcileLookbackHours <= 1400))
      errors.push(`MB_REWARD_RECONCILE_LOOKBACK_HOURS must be 1-1400 (got ${r.reconcileLookbackHours})`);
  }

  if (errors.length) {
    throw new Error(
      'Config incomplete — refusing to start:\n  - ' + errors.join('\n  - ') +
        '\nSee .env.example for every setting.'
    );
  }
}
