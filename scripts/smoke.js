// Offline self-check of the pure logic — no DB, no network, no SMTP. Sets safe
// test env first, then dynamically imports the modules (config reads env at
// import time). Importing the reward modules registers Mongoose models but
// never connects. Exits non-zero if anything failed.
import crypto from 'node:crypto';

process.env.NODE_ENV ||= 'development';
process.env.MB_OTP_PEPPER ||= 'a'.repeat(64); // 32 bytes hex
process.env.MB_LOG_HASH_KEY ||= 'b'.repeat(64);
process.env.MB_PRODUCT_ID ||= '123';
process.env.MB_VARIANT_ID ||= '456';
process.env.MB_PRODUCT_HANDLE ||= 'mystery-box-prize';
process.env.MB_SHOP ||= 'lialijewellery.myshopify.com';
process.env.MB_OTP_LENGTH ||= '6';
process.env.MB_CODE_PREFIX ||= 'LIALI-XMAS-';
process.env.MB_TIMEZONE ||= 'Asia/Dubai';
process.env.MB_REWARD_CODE_PREFIX ||= 'LIALI-THANKS-';
// Pinned so the redeem-url check does not depend on a local .env.
process.env.MB_STOREFRONT_URL ||= 'https://lialijewellery.com';

let failures = 0;
function ok(name, cond) {
  if (cond) {
    console.log(`  PASS  ${name}`);
  } else {
    failures++;
    console.error(`  FAIL  ${name}`);
  }
}
function throws(name, fn, code) {
  try {
    fn();
    failures++;
    console.error(`  FAIL  ${name} (expected throw ${code})`);
  } catch (e) {
    ok(`${name} -> ${e.code || e.name}`, !code || e.code === code);
  }
}

const { normalizeEmail, looksLikeEmail, phoneE164 } = await import('../src/lib/identity.js');
const { validateSendOtp, validateRecordLoss } = await import('../src/lib/validate.js');
const { generateCode } = await import('../src/services/otp.js');
const { generateDiscountCode } = await import('../src/services/shopify/discount.js');
const { redeemUrl } = await import('../src/services/claim.js');
const { otpHmac, timingSafeEqualHex, emailSha256, playEmailKey } = await import('../src/lib/hash.js');
const { campaignDay, nextDayStart } = await import('../src/lib/time.js');
const { verifyShopifyHmac } = await import('../src/lib/webhookHmac.js');
const { orderFacts } = await import('../src/services/rewards/intake.js');
const { orderNodeToPayload } = await import('../src/services/rewards/reconcile.js');
const { generateRewardCode } = await import('../src/services/shopify/rewardDiscount.js');
const { isStalePlay, STALE_PLAY_GRACE_MS } = await import('../src/controllers/recordLoss.js');
const { redact } = await import('../src/services/rewards/worker.js');

console.log('email normalization');
ok('gmail +tag + dots', normalizeEmail('Fa.ti.ma+promo@Gmail.com') === 'fatima@gmail.com');
ok('googlemail folds to gmail', normalizeEmail('fatima@googlemail.com') === 'fatima@gmail.com');
ok('non-gmail keeps dots', normalizeEmail('a.b+x@Example.com') === 'a.b@example.com');
ok('looksLikeEmail good', looksLikeEmail('x@y.com'));
ok('looksLikeEmail bad', !looksLikeEmail('nope'));

console.log('phone');
ok('e164', phoneE164('971', '501234567') === '+971501234567');

console.log('validation');
const base = {
  name: 'Fatima Ali',
  country_code: '971',
  phone: '501234567',
  email: 'fatima@example.com',
  product_id: '123',
  variant_id: '456',
  shop: 'lialijewellery.myshopify.com',
  play_token: 'b4c8c0a9-1111-4222-8333-444455556666',
};
ok('valid send-otp passes', !!validateSendOtp({ ...base }).otp_id === false && validateSendOtp({ ...base }).name === 'Fatima Ali');
throws('bad phone', () => validateSendOtp({ ...base, phone: '12345' }), 'invalid_phone');
throws('leading zero phone', () => validateSendOtp({ ...base, phone: '0501234567' }), 'invalid_phone');
throws('wrong product', () => validateSendOtp({ ...base, product_id: '999' }), 'invalid_payload');
throws('bad email', () => validateSendOtp({ ...base, email: 'nope' }), 'invalid_email');
ok('legacy play_token ok', validateSendOtp({ ...base, play_token: 'mb-1699999999-abc123' }).play_token === 'mb-1699999999-abc123');

console.log('otp');
const code = generateCode();
ok('otp length 6', code.length === 6);
ok('otp all digits', /^\d{6}$/.test(code));

console.log('discount code');
const dc = generateDiscountCode();
ok('prefix', dc.startsWith('LIALI-XMAS-'));
ok('6 unambiguous chars', /^LIALI-XMAS-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/.test(dc));

console.log('redeem url');
ok(
  'redeem url shape',
  redeemUrl('LIALI-XMAS-AB4K2Q', 'mystery-box-prize', '456') ===
    'https://lialijewellery.com/discount/LIALI-XMAS-AB4K2Q?redirect=%2Fproducts%2Fmystery-box-prize%3Fvariant%3D456'
);

console.log('hmac');
const h1 = otpHmac('pending_X', '123456');
const h2 = otpHmac('pending_X', '123456');
const h3 = otpHmac('pending_Y', '123456');
ok('hmac deterministic', h1 === h2);
ok('hmac bound to otp_id', h1 !== h3);
ok('timingSafeEqual match', timingSafeEqualHex(h1, h2));
ok('timingSafeEqual mismatch', !timingSafeEqualHex(h1, h3));

console.log('time');
ok('campaignDay YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(campaignDay()));
ok('nextDayStart Dubai', nextDayStart('2026-12-10').toISOString() === '2026-12-10T20:00:00.000Z');
ok('nextDayStart over a year end', nextDayStart('2026-12-31').toISOString() === '2026-12-31T20:00:00.000Z');
ok('campaignDay 19:59:59Z is still the 10th', campaignDay(new Date('2026-12-10T19:59:59Z')) === '2026-12-10');
ok('campaignDay 20:00:00Z is the 11th', campaignDay(new Date('2026-12-10T20:00:00Z')) === '2026-12-11');
ok(
  'nextDayStart across a DST change (New York)',
  nextDayStart('2026-03-07', 'America/New_York').toISOString() === '2026-03-08T05:00:00.000Z' &&
    nextDayStart('2026-03-08', 'America/New_York').toISOString() === '2026-03-09T04:00:00.000Z'
);

// ---- next-order reward ------------------------------------------------------------
console.log('webhook hmac');
const rawBody = Buffer.from(JSON.stringify({ id: 1, note: 'ü' }));
const sign = (secret, body = rawBody) => crypto.createHmac('sha256', secret).update(body).digest('base64');
ok('good signature', verifyShopifyHmac(rawBody, sign('sec1'), ['sec1']));
ok('wrong secret', !verifyShopifyHmac(rawBody, sign('other'), ['sec1']));
ok('tampered body', !verifyShopifyHmac(Buffer.from(rawBody.toString() + ' '), sign('sec1'), ['sec1']));
ok('missing header', !verifyShopifyHmac(rawBody, undefined, ['sec1']) && !verifyShopifyHmac(rawBody, '', ['sec1']));
ok(
  'header of the wrong length',
  !verifyShopifyHmac(rawBody, Buffer.alloc(16).toString('base64'), ['sec1']) &&
    !verifyShopifyHmac(rawBody, 'not-a-signature', ['sec1'])
);
ok('second secret in the list', verifyShopifyHmac(rawBody, sign('sec2'), ['sec1', 'sec2']));
ok('no secrets configured', !verifyShopifyHmac(rawBody, sign('sec1'), []));
ok('body not a buffer', !verifyShopifyHmac('{"id":1}', sign('sec1', '{"id":1}'), ['sec1']));

console.log('order facts');
const PLAY = 'mbp_' + 'a1'.repeat(16);
const f = orderFacts({
  id: 9007199254740992, // what JSON.parse makes of ...993
  admin_graphql_api_id: 'gid://shopify/Order/9007199254740993',
  name: '#1001',
  created_at: '2026-12-10T21:15:00+04:00',
  cancelled_at: null,
  test: false,
  total_price: '250.00',
  currency: 'AED',
  email: '',
  contact_email: null,
  customer: { id: 9007199254740994, admin_graphql_api_id: 'gid://shopify/Customer/9007199254740995', email: ' Fatima@Example.com ' },
  note_attributes: [
    { name: 'gift_note', value: 'x' },
    { name: '_mystery_box_play', value: ` ${PLAY} ` },
  ],
  discount_codes: [{ code: 'liali-thanks-ab4k2q', amount: '25.00', type: 'percentage' }, { code: 'WELCOME10' }],
});
ok('ids from the GID, not the rounded number', f.orderId === '9007199254740993' && f.orderGid === 'gid://shopify/Order/9007199254740993');
ok('customer id from the GID', f.customerId === '9007199254740995' && f.customerGid === 'gid://shopify/Customer/9007199254740995');
ok('cart attribute found (trimmed)', f.playId === PLAY);
ok('email falls back to customer.email (trimmed)', f.email === 'Fatima@Example.com');
ok('used reward codes, case-insensitive, prefix only', JSON.stringify(f.usedCodes) === '["LIALI-THANKS-AB4K2Q"]');
ok('created_at with offset', f.createdAt.toISOString() === '2026-12-10T17:15:00.000Z');
ok('total / currency / test / cancelled', f.total === '250.00' && f.currency === 'AED' && f.test === false && f.cancelledAt === null);
const f2 = orderFacts({
  id: 42,
  created_at: 'nope',
  contact_email: 'c@x.com',
  customer: { id: 7 },
  note_attributes: [{ name: '_mystery_box_play', value: 'mbp_NOT_A_PLAY' }],
  discount_codes: 'odd',
});
ok('bad attribute ignored', f2.playId === null);
ok('order id falls back to id, GID built', f2.orderId === '42' && f2.orderGid === 'gid://shopify/Order/42');
ok('customer GID built from the id', f2.customerId === '7' && f2.customerGid === 'gid://shopify/Customer/7');
ok('email falls back to contact_email', f2.email === 'c@x.com');
ok('bad date and odd discount_codes tolerated', f2.createdAt === null && f2.usedCodes.length === 0);
ok('no customer (POS) and no email', orderFacts({ id: 1, customer: null }).customerGid === null && orderFacts({ id: 1 }).email === null);
ok('garbage order', orderFacts(null).orderId === null && orderFacts({ id: 'x1' }).orderId === null);

console.log('reconcile node -> payload -> facts');
const rf = orderFacts(
  orderNodeToPayload({
    id: 'gid://shopify/Order/9007199254740993',
    name: '#1001',
    createdAt: '2026-12-10T17:15:00Z',
    cancelledAt: '2026-12-10T18:00:00Z',
    test: true,
    email: null,
    totalPriceSet: { shopMoney: { amount: '250.0', currencyCode: 'AED' } },
    customer: { id: 'gid://shopify/Customer/9007199254740995', defaultEmailAddress: { emailAddress: 'f@example.com' } },
    customAttributes: [{ key: '_mystery_box_play', value: PLAY }],
    discountCodes: ['Liali-Thanks-AB4K2Q'],
  })
);
ok('ids', rf.orderId === '9007199254740993' && rf.customerId === '9007199254740995' && rf.name === '#1001');
ok('attribute, email, used code', rf.playId === PLAY && rf.email === 'f@example.com' && rf.usedCodes[0] === 'LIALI-THANKS-AB4K2Q');
ok(
  'cancelled / test / total',
  rf.cancelledAt?.toISOString() === '2026-12-10T18:00:00.000Z' && rf.test === true && rf.total === '250.0' && rf.currency === 'AED'
);
const bare = orderFacts(orderNodeToPayload({ id: 'gid://shopify/Order/5', createdAt: '2026-12-10T17:15:00Z', customer: null }));
ok('no customer, no attributes, no codes', bare.orderId === '5' && bare.customerGid === null && bare.playId === null && bare.usedCodes.length === 0);

console.log('reward code');
ok('reward code shape', /^LIALI-THANKS-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/.test(generateRewardCode()));

console.log('record-loss validation');
const lossBase = {
  play_token: base.play_token,
  product_id: '123',
  variant_id: '456',
  shop: 'lialijewellery.myshopify.com',
};
const httpStatusOf = (fn) => {
  try {
    fn();
    return 'no throw';
  } catch (e) {
    return e.httpStatus;
  }
};
const v = validateRecordLoss({ ...lossBase, customer_email_hash: 'AB'.repeat(32), played_at: 1765400000000 });
ok('good request', v.play_token === base.play_token && v.customer_email_hash === 'ab'.repeat(32) && v.played_at === 1765400000000);
ok(
  'empty hash / null played_at accepted',
  validateRecordLoss({ ...lossBase, customer_email_hash: '', played_at: null }).customer_email_hash === null &&
    validateRecordLoss({ ...lossBase }).played_at === null
);
throws('bad hash', () => validateRecordLoss({ ...lossBase, customer_email_hash: 'xyz' }), 'invalid_payload');
ok('bad hash is a 400', httpStatusOf(() => validateRecordLoss({ ...lossBase, customer_email_hash: 'xyz' })) === 400);
throws('bad played_at', () => validateRecordLoss({ ...lossBase, played_at: '2026-12-10' }), 'invalid_payload');
ok('bad played_at is a 400', httpStatusOf(() => validateRecordLoss({ ...lossBase, played_at: true })) === 400);
throws('mismatched product', () => validateRecordLoss({ ...lossBase, product_id: '999' }), 'invalid_payload');
ok('mismatched product is a 200 business error', httpStatusOf(() => validateRecordLoss({ ...lossBase, product_id: '999' })) === 200);

console.log('record-loss stale grace (Dubai = UTC+4)');
const at = (iso) => new Date(iso);
ok('grace is 15 minutes', STALE_PLAY_GRACE_MS === 15 * 60_000);
ok(
  '23:50 game recorded at 00:05 next day is accepted',
  !isStalePlay(Date.parse('2026-12-10T19:50:00Z'), at('2026-12-10T20:05:00Z'))
);
ok(
  '23:40 game recorded the next morning is refused',
  isStalePlay(Date.parse('2026-12-10T19:40:00Z'), at('2026-12-11T05:00:00Z'))
);
ok(
  'edge: 23:45:00.000 is inside the grace, 23:44:59.999 is not',
  !isStalePlay(Date.parse('2026-12-10T19:45:00.000Z'), at('2026-12-10T20:01:00Z')) &&
    isStalePlay(Date.parse('2026-12-10T19:44:59.999Z'), at('2026-12-10T20:01:00Z'))
);
ok('same-day game is never stale', !isStalePlay(Date.parse('2026-12-10T05:00:00Z'), at('2026-12-10T19:59:00Z')));
ok(
  'missing, future and out-of-range played_at are never stale',
  !isStalePlay(null, at('2026-12-11T05:00:00Z')) &&
    !isStalePlay(Date.parse('2026-12-20T00:00:00Z'), at('2026-12-11T05:00:00Z')) &&
    !isStalePlay(1e20, at('2026-12-11T05:00:00Z'))
);

console.log('worker error redaction');
const red = redact(
  "550 5.1.1 <mixed.case@example.com>: rejected; code liali-thanks-ab4k2q; ask postmaster@other.example",
  { email: 'Mixed.Case@Example.com', discount_code: 'LIALI-THANKS-AB4K2Q' }
);
ok('email removed whatever its case', !/mixed\.case/i.test(red));
ok('code removed whatever its case', !/ab4k2q/i.test(red));
ok('any other address removed', !/@/.test(red) && red.includes('[redacted]'));
ok('regex characters in a value are literal', redact('a+b(1)@x.io went wrong', { email: 'A+B(1)@X.io' }) === '[redacted] went wrong');
ok('no row: still generic', redact('to <x@y.z> failed') === 'to <[redacted]> failed');

console.log('email hash');
ok('emailSha256 trims and lowercases', emailSha256(' A@B.com ') === crypto.createHash('sha256').update('a@b.com').digest('hex'));
ok(
  'playEmailKey is keyed, not the raw hash',
  playEmailKey(emailSha256('a@b.com')) !== emailSha256('a@b.com') &&
    playEmailKey(emailSha256('a@b.com').toUpperCase()) === playEmailKey(emailSha256('a@b.com'))
);

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
