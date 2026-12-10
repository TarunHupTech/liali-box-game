// Offline self-check of the pure logic — no DB, no network, no SMTP. Sets safe
// test env first, then dynamically imports the modules (config reads env at
// import time). Exits non-zero on the first failure.
process.env.NODE_ENV ||= 'development';
process.env.MB_OTP_PEPPER ||= 'a'.repeat(64); // 32 bytes hex
process.env.MB_LOG_HASH_KEY ||= 'b'.repeat(64);
process.env.MB_PRODUCT_ID ||= '123';
process.env.MB_VARIANT_ID ||= '456';
process.env.MB_PRODUCT_HANDLE ||= 'mystery-box-prize';
process.env.MB_SHOP ||= 'lialijewellery.myshopify.com';
process.env.MB_OTP_LENGTH ||= '6';
process.env.MB_CODE_PREFIX ||= 'LIALI-XMAS-';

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
const { validateSendOtp } = await import('../src/lib/validate.js');
const { generateCode } = await import('../src/services/otp.js');
const { generateDiscountCode } = await import('../src/services/shopify/discount.js');
const { redeemUrl } = await import('../src/services/claim.js');
const { otpHmac, timingSafeEqualHex } = await import('../src/lib/hash.js');
const { campaignDay } = await import('../src/lib/time.js');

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

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
