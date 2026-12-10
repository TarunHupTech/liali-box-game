// POST /mystery-box/verify-otp-and-claim
//
// Implements the numbered flow in docs/mystery-box-api.md ("Flow", steps 1-12)
// and "Creating the discount". Verify does NOT re-check the campaign window: a
// code sent before the end works for its 10 minutes.
import { config } from '../config.js';
import { ERROR, STATUS } from '../constants.js';
import { AppError } from '../lib/errors.js';
import { validateVerify } from '../lib/validate.js';
import { normalizeEmail, phoneE164 } from '../lib/identity.js';
import { campaignDay, secondsUntil } from '../lib/time.js';
import { requestLog, alert } from '../lib/logger.js';
import { sendError, sendOk } from '../lib/respond.js';

import { OtpRequest } from '../db/models/OtpRequest.js';
import { checkVerifyRateLimits } from '../services/rateLimits.js';
import { codeMatches } from '../services/otp.js';
import {
  reserveClaim,
  releaseClaim,
  markClaimWon,
  ConcurrentClaimError,
} from '../services/claim.js';
import {
  generateDiscountCode,
  lookupPrizeVariant,
  findOrCreateCustomer,
  createDiscount,
  lookupDiscountByCode,
} from '../services/shopify/discount.js';
import { ShopifyTransientError } from '../services/shopify/client.js';
import { processOutbox } from '../services/outbox.js';

const CAMPAIGN = config.campaign.id;
const VERIFIED_GRACE_MS = 30 * 60 * 1000;
const MISMATCH_REASONS = new Set(['product_mismatch', 'variant_mismatch', 'shop_mismatch', 'otp_length_mismatch']);

const lat = (ctx) => Date.now() - ctx.startedAt;

export async function verifyAndClaim(req, res, next) {
  const ctx = req.ctx;
  const log = { requestId: ctx.id, route: req.path, ip: ctx.ip, userAgent: ctx.userAgent };

  try {
    // ---- step 1: shape + verify rate limit --------------------------------
    const p = validateVerify(req.body);
    checkVerifyRateLimits({ ip: ctx.ip });
    const emailNormalized = normalizeEmail(p.email);
    const phone_e164 = phoneE164(p.country_code, p.phone);
    log.play_token = p.play_token;
    log.email = emailNormalized;
    log.phone_e164 = phone_e164;

    // ---- step 2: find the row by otp_id -----------------------------------
    const row = await OtpRequest.findOne({ otp_id: p.otp_id });
    if (!row || row.status === STATUS.SUPERSEDED)
      throw new AppError(ERROR.INVALID_OTP, { internalReason: 'row_missing_or_superseded' });

    // ---- step 3: identity/product fields must match the row ---------------
    if (
      row.play_token !== p.play_token ||
      row.email_normalized !== emailNormalized ||
      row.phone_e164 !== phone_e164 ||
      row.product_id !== p.product_id ||
      row.variant_id !== p.variant_id
    ) {
      throw new AppError(ERROR.INVALID_OTP, { internalReason: 'row_field_mismatch' });
    }

    // ---- step 4: already won → return the same discount again -------------
    if (row.status === STATUS.WON) {
      return successFromRow(res, row, ctx, log, 'won_replay');
    }

    // ---- step 5: already verified (an earlier discount call failed) -------
    if (row.status === STATUS.OTP_VERIFIED) {
      const ageOk = row.verified_at && Date.now() - row.verified_at.getTime() <= VERIFIED_GRACE_MS;
      if (!ageOk) throw new AppError(ERROR.EXPIRED_OTP, { internalReason: 'verified_grace_expired' });
      return await claimAndRespond({ row, p, emailNormalized, phone_e164, ctx, res, log });
    }

    // ---- step 6: must be otp_sent and unexpired ---------------------------
    const now = Date.now();
    if (row.status !== STATUS.OTP_SENT || !(row.otp_expires_at && row.otp_expires_at.getTime() > now))
      throw new AppError(ERROR.EXPIRED_OTP, { internalReason: 'code_expired_or_bad_status' });

    // ---- step 7: count the attempt atomically -----------------------------
    const max = config.campaign.maxAttempts;
    const counted = await OtpRequest.findOneAndUpdate(
      { otp_id: p.otp_id, status: STATUS.OTP_SENT, attempts: { $lt: max } },
      { $inc: { attempts: 1 } },
      { new: true }
    );
    if (!counted) throw new AppError(ERROR.TOO_MANY_ATTEMPTS);

    // ---- step 8: constant-time compare ------------------------------------
    if (!codeMatches(counted, p.otp_id, p.code)) {
      const attempts_left = Math.max(0, max - counted.attempts);
      throw new AppError(ERROR.INVALID_OTP, {
        internalReason: 'code_mismatch',
        extra: { attempts_left },
      });
    }

    // Match → conditional transition otp_sent -> otp_verified, deleting hashes.
    const verified = await OtpRequest.findOneAndUpdate(
      { otp_id: p.otp_id, status: STATUS.OTP_SENT },
      {
        $set: {
          status: STATUS.OTP_VERIFIED,
          verified_at: new Date(),
          otp_hash: null,
          otp_expires_at: null,
          prev_otp_hash: null,
          prev_otp_expires_at: null,
        },
      },
      { new: true }
    );
    const rowForClaim = verified || (await OtpRequest.findOne({ otp_id: p.otp_id }));
    return await claimAndRespond({ row: rowForClaim, p, emailNormalized, phone_e164, ctx, res, log });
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

// Steps 9-12: reserve the claim, create the Shopify discount, mark won, queue
// the confirmation e-mail.
async function claimAndRespond({ row, p, emailNormalized, phone_e164, ctx, res, log }) {
  const day = campaignDay();

  // ---- step 9: reserve the claim with a freshly generated code -----------
  let discountCode = generateDiscountCode();
  let claim;
  try {
    claim = await reserveClaim({
      emailNormalized,
      phoneE164: phone_e164,
      otpId: row.otp_id,
      playToken: row.play_token,
      day,
      discountCode,
    });
  } catch (err) {
    if (err instanceof ConcurrentClaimError) {
      // Another verify for this otp_id is creating the discount. Wait briefly
      // for its row to turn `won` and return that code.
      const winner = await waitForWon(row.otp_id);
      if (winner?.discount_code && winner.discount_expires_at)
        return successFromRow(res, winner, ctx, log, 'concurrent_won');
      throw new AppError(ERROR.DISCOUNT_CREATE_FAILED, { internalReason: 'concurrent_timeout' });
    }
    throw err; // email/phone_already_claimed, prize_limit_reached
  }

  // ---- step 10: create the discount (customer + discountCodeBasicCreate) --
  let variant, customerGid, created;
  try {
    variant = await lookupPrizeVariant();
    customerGid = await findOrCreateCustomer({ email: row.email, name: row.name });
    created = await createDiscount({ code: discountCode, customerGid, variant });
  } catch (err) {
    // Timeout / 5xx: the discount MAY have been created — look it up first.
    if (err instanceof ShopifyTransientError) {
      const codeToCheck = err.attemptedCode || discountCode;
      const nodeId = await lookupDiscountByCode(codeToCheck);
      if (nodeId) {
        const endsAt = new Date(Date.now() + config.campaign.discountMinutes * 60_000);
        await finishWin({ row, claim, customerGid, discountNodeId: nodeId, code: codeToCheck, endsAt });
        return successValues(res, codeToCheck, endsAt, ctx, log, 'won_recovered');
      }
    }
    // Definite failure (userErrors / 4xx) or a transient with no discount found:
    // release the claim + slot, keep the row otp_verified for "Try again".
    await releaseClaim(claim, day);
    alert('discount_create_failed', { reason: err?.name || 'error', otp_id: row.otp_id });
    throw new AppError(ERROR.DISCOUNT_CREATE_FAILED, {
      internalReason: err?.name === 'ShopifyDefiniteError' ? 'shopify_user_errors' : 'shopify_transient',
    });
  }

  // ---- steps 11-12: mark won, queue confirmation ------------------------
  const endsAt = new Date(created.endsAt);
  await finishWin({ row, claim, customerGid, discountNodeId: created.discountNodeId, code: created.code, endsAt });
  return successValues(res, created.code, endsAt, ctx, log, 'won');
}

async function finishWin({ row, claim, customerGid, discountNodeId, code, endsAt }) {
  await markClaimWon(claim, { customerGid, discountNodeId, discountCode: code, expiresAt: endsAt });
  row.status = STATUS.WON;
  row.discount_code = code;
  row.discount_expires_at = endsAt;
  await row.save();
  // step 12: don't block the response on the confirmation e-mail — the outbox
  // worker is the durable retry path.
  processOutbox().catch(() => {});
}

// Poll for a concurrent winner's row to turn `won`.
async function waitForWon(otpId, { tries = 8, everyMs = 500 } = {}) {
  for (let i = 0; i < tries; i++) {
    const r = await OtpRequest.findOne({ otp_id: otpId });
    if (r?.status === STATUS.WON && r.discount_code) return r;
    await new Promise((res) => setTimeout(res, everyMs));
  }
  return null;
}

function successValues(res, code, expiresAt, ctx, log, outcome) {
  requestLog({ ...log, latencyMs: lat(ctx), outcome });
  return sendOk(res, {
    discount_code: code,
    expires_at: new Date(expiresAt).toISOString(),
    expires_in: secondsUntil(new Date(expiresAt)),
  });
}

function successFromRow(res, row, ctx, log, outcome) {
  return successValues(res, row.discount_code, row.discount_expires_at, ctx, log, outcome);
}
