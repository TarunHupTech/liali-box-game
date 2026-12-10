// POST /mystery-box/send-otp
//
// Runs the checks in the contract's order, stopping at the first failure
// (docs: "Checks, in order"). The "One play_token, several sends" table is
// implemented in resolveAndSend().
import { ulid } from 'ulid';
import { config } from '../config.js';
import { ERROR, STATUS } from '../constants.js';
import { AppError } from '../lib/errors.js';
import { validateSendOtp } from '../lib/validate.js';
import { normalizeEmail, emailAsTyped, phoneE164 } from '../lib/identity.js';
import { isDisposable } from '../lib/disposableDomains.js';
import { campaignDay, isWithinCampaign, secondsUntil } from '../lib/time.js';
import { requestLog, alert } from '../lib/logger.js';
import { sendError, sendOk } from '../lib/respond.js';

import { OtpRequest } from '../db/models/OtpRequest.js';
import { Claim } from '../db/models/Claim.js';
import { CLAIM_STATUS } from '../constants.js';

import { checkSendRateLimits } from '../services/rateLimits.js';
import { peekEmailBudget, peekPrizeRoom, reserveEmailBudget, releaseEmailBudget } from '../services/counters.js';
import { isPrizeInStock } from '../services/shopify/discount.js';
import { generateCode, buildCodeFields } from '../services/otp.js';
import { sendOtpEmail } from '../services/email/index.js';

const CAMPAIGN = config.campaign.id;
const VERIFIED_GRACE_MS = 30 * 60 * 1000;
const RESEND_LOCKOUT_MS = config.campaign.resendLockoutSeconds * 1000;
const EXPIRES_IN = config.campaign.otpExpiryMinutes * 60;

const MISMATCH_REASONS = new Set(['product_mismatch', 'variant_mismatch', 'shop_mismatch', 'otp_length_mismatch']);

export async function sendOtp(req, res, next) {
  const ctx = req.ctx;
  const log = { requestId: ctx.id, route: req.path, ip: ctx.ip, userAgent: ctx.userAgent };

  try {
    // ---- check 1: shape / types / phone / config match, then e-mail --------
    const b = validateSendOtp(req.body);
    const emailNormalized = normalizeEmail(b.email);
    const emailTyped = emailAsTyped(b.email);
    const phone_e164 = phoneE164(b.country_code, b.phone);
    log.play_token = b.play_token;
    log.email = emailNormalized;
    log.phone_e164 = phone_e164;

    if (isDisposable(emailNormalized))
      throw new AppError(ERROR.INVALID_EMAIL, { internalReason: 'disposable_domain' });

    const day = campaignDay();

    // ---- check 2: rate limits + daily e-mail budget ------------------------
    checkSendRateLimits({ ip: ctx.ip, emailNormalized, day });
    if (!(await peekEmailBudget(day)))
      throw new AppError(ERROR.RATE_LIMITED, { internalReason: 'email_budget' });

    // ---- check 3: this play_token already has a WON row for this e-mail -----
    // (the shopper verified but the reply never reached the browser) — return
    // that row's discount again and send nothing.
    const wonRow = await OtpRequest.findOne({
      campaign_id: CAMPAIGN,
      play_token: b.play_token,
      email_normalized: emailNormalized,
      status: STATUS.WON,
      discount_code: { $ne: null },
    });
    if (wonRow?.discount_code && wonRow.discount_expires_at) {
      requestLog({ ...log, latencyMs: lat(ctx), outcome: 'won_replay' });
      return sendOk(res, {
        discount_code: wonRow.discount_code,
        expires_at: wonRow.discount_expires_at.toISOString(),
        expires_in: secondsUntil(wonRow.discount_expires_at),
      });
    }

    // ---- check 4: campaign window ------------------------------------------
    if (!isWithinCampaign()) throw new AppError(ERROR.CAMPAIGN_ENDED);

    // ---- check 5: prize caps (total + today) and stock ---------------------
    const room = await peekPrizeRoom(day);
    if (!room.totalRoom || !room.dayRoom)
      throw new AppError(ERROR.PRIZE_LIMIT_REACHED, { internalReason: 'cap_precheck' });
    if (!(await isPrizeInStock()))
      throw new AppError(ERROR.PRIZE_LIMIT_REACHED, { internalReason: 'out_of_stock' });

    // ---- check 6: this e-mail, then this phone, has already WON ------------
    // Only a WON claim is permanent, so only that is "true for good".
    if (await Claim.exists({ campaign_id: CAMPAIGN, email_normalized: emailNormalized, status: CLAIM_STATUS.WON }))
      throw new AppError(ERROR.EMAIL_ALREADY_CLAIMED);
    if (await Claim.exists({ campaign_id: CAMPAIGN, phone_e164, status: CLAIM_STATUS.WON }))
      throw new AppError(ERROR.PHONE_ALREADY_CLAIMED);

    // ---- checks 7-9: find/create the row, (re)send, return otp_id ----------
    const { otp_id, outcome } = await resolveAndSend({
      b,
      emailNormalized,
      emailTyped,
      phone_e164,
      day,
      ctx,
    });

    requestLog({ ...log, latencyMs: lat(ctx), outcome });
    return sendOk(res, { otp_id, expires_in: EXPIRES_IN });
  } catch (err) {
    if (err instanceof AppError) {
      if (MISMATCH_REASONS.has(err.internalReason))
        alert('winner_turned_away', { reason: err.internalReason, route: req.path });
      requestLog({
        ...log,
        errorCode: err.code,
        internalReason: err.internalReason,
        latencyMs: lat(ctx),
        outcome: 'error',
      });
      return sendError(res, err);
    }
    return next(err);
  }
}

function lat(ctx) {
  return Date.now() - ctx.startedAt;
}

// Implements the "One play_token, several sends" table.
async function resolveAndSend({ b, emailNormalized, emailTyped, phone_e164, day, ctx }) {
  const identity = {
    name: b.name,
    country_code: b.country_code,
    phone: b.phone,
    phone_e164,
    marketing_opt_in: b.marketing_opt_in,
  };

  let row = await OtpRequest.findOne({
    campaign_id: CAMPAIGN,
    play_token: b.play_token,
    active: true,
  });

  // No active row → create one and send.
  if (!row) {
    row = await createRow({ b, emailNormalized, emailTyped, phone_e164, ctx });
    await sendFreshCode(row, day);
    return { otp_id: row.otp_id, outcome: 'otp_sent_new' };
  }

  // Different e-mail (player tapped "Edit") → supersede the old row, create new.
  if (row.email_normalized !== emailNormalized) {
    row.active = false;
    row.status = STATUS.SUPERSEDED;
    await row.save();
    const fresh = await createRow({ b, emailNormalized, emailTyped, phone_e164, ctx });
    await sendFreshCode(fresh, day);
    return { otp_id: fresh.otp_id, outcome: 'otp_sent_superseded' };
  }

  // Same e-mail: always refresh the mutable identity fields from this request.
  Object.assign(row, identity);

  // Row already verified: the claim is retried through verify, so send nothing —
  // unless it's been more than 30 min, in which case issue a fresh code.
  if (row.status === STATUS.OTP_VERIFIED) {
    const verifiedAgeOk = row.verified_at && Date.now() - row.verified_at.getTime() <= VERIFIED_GRACE_MS;
    if (verifiedAgeOk) {
      await row.save();
      return { otp_id: row.otp_id, outcome: 'verified_reuse' };
    }
    row.status = STATUS.OTP_SENT;
    await sendFreshCode(row, day);
    return { otp_id: row.otp_id, outcome: 'otp_sent_after_verify_expiry' };
  }

  // Resend requested → fresh code, attempts reset, 10 min restart.
  if (b.resend) {
    await sendFreshCode(row, day);
    return { otp_id: row.otp_id, outcome: 'otp_resent' };
  }

  // resend:false, a working code sent < lockout ago → double submit: send
  // nothing, return the existing otp_id.
  const now = Date.now();
  const recentWorkingCode =
    row.last_send_ok === true &&
    row.last_sent_at &&
    now - row.last_sent_at.getTime() < RESEND_LOCKOUT_MS &&
    row.otp_expires_at &&
    row.otp_expires_at.getTime() > now;
  if (recentWorkingCode) {
    await row.save();
    return { otp_id: row.otp_id, outcome: 'double_submit_noop' };
  }

  // Any other same-email case (reload, Edit w/o change, last send failed, code
  // expired or attempts used up) → send a fresh code.
  await sendFreshCode(row, day);
  return { otp_id: row.otp_id, outcome: 'otp_sent_fresh' };
}

async function createRow({ b, emailNormalized, emailTyped, phone_e164, ctx }) {
  return OtpRequest.create({
    otp_id: `pending_${ulid()}`,
    campaign_id: CAMPAIGN,
    play_token: b.play_token,
    active: true,
    status: STATUS.OTP_SENT,
    name: b.name,
    email: emailTyped,
    email_normalized: emailNormalized,
    country_code: b.country_code,
    phone: b.phone,
    phone_e164,
    product_id: b.product_id,
    variant_id: b.variant_id,
    shop: b.shop,
    marketing_opt_in: b.marketing_opt_in,
    attempts: 0,
    send_count: 0,
    ip: ctx.ip,
    user_agent: ctx.userAgent ? String(ctx.userAgent).slice(0, 255) : '',
  });
}

// Generate, store (never the plain code) and e-mail a fresh code. Reserves an
// e-mail-budget slot first and releases it if the send fails. On a provider
// failure the row records last_send_ok:false so the next submit sends again.
async function sendFreshCode(row, day) {
  if (!(await reserveEmailBudget(day)))
    throw new AppError(ERROR.RATE_LIMITED, { internalReason: 'email_budget' });

  const code = generateCode();
  const fields = buildCodeFields(row.otp_id, code, row);
  Object.assign(row, fields);
  row.status = STATUS.OTP_SENT;
  row.attempts = 0; // a fresh code gets its own attempt budget
  row.send_count = (row.send_count || 0) + 1;
  row.last_sent_at = new Date();
  row.last_send_ok = false; // flips to true only after a successful send
  await row.save(); // persist the hash BEFORE sending, so a lost reply still verifies

  try {
    await sendOtpEmail({ to: row.email, code });
    row.last_send_ok = true;
    await row.save();
  } catch (err) {
    await releaseEmailBudget(day);
    row.last_send_ok = false;
    await row.save();
    alert('email_send_failed', { reason: String(err?.message || err).slice(0, 200) });
    throw new AppError(ERROR.EMAIL_SEND_FAILED, { internalReason: 'provider_failure' });
  }
}
