// The claim transaction (verify step 9) and its helpers.
//
// With transactions enabled the insert + both counter takes are all-or-nothing;
// a thrown AppError rolls the whole thing back. Without a transaction (dev
// standalone mongo) we compensate by hand — delete the claim / release the
// slot — before throwing. The unique indexes enforce one-prize-per-email and
// one-prize-per-phone either way.
import { config } from '../config.js';
import { ERROR, CLAIM_STATUS } from '../constants.js';
import { AppError } from '../lib/errors.js';
import { Claim } from '../db/models/Claim.js';
import { withTransaction } from '../db/connect.js';
import {
  ensureTotal,
  ensureDay,
  takeTotalSlot,
  takeDaySlot,
  releaseTotalSlot,
  releaseDaySlot,
} from './counters.js';

const CAMPAIGN = config.campaign.id;

// Two verifies for one otp_id at once: the unique otp_id on mb_claims lets only
// one insert succeed. The loser gets this, and the controller waits briefly for
// the winning row to turn `won` and returns its code. (docs: verify "Two
// verifies for one otp_id at once".)
export class ConcurrentClaimError extends Error {
  constructor() {
    super('concurrent claim for otp_id');
    this.name = 'ConcurrentClaimError';
  }
}

export async function reserveClaim({ emailNormalized, phoneE164, otpId, playToken, day, discountCode }) {
  // Counters must exist before the guarded $inc (so null = cap reached, not
  // missing doc). Done outside the transaction.
  await ensureTotal();
  await ensureDay(day);

  return withTransaction(async (session) => {
    let claim;
    try {
      const docs = await Claim.create(
        [
          {
            campaign_id: CAMPAIGN,
            email_normalized: emailNormalized,
            phone_e164: phoneE164,
            otp_id: otpId,
            play_token: playToken,
            status: CLAIM_STATUS.RESERVED,
            day,
            discount_code: discountCode,
            reserved_at: new Date(),
          },
        ],
        { session }
      );
      claim = docs[0];
    } catch (e) {
      if (e?.code === 11000) {
        const kp = e.keyPattern || {};
        if (kp.email_normalized) throw new AppError(ERROR.EMAIL_ALREADY_CLAIMED);
        if (kp.phone_e164) throw new AppError(ERROR.PHONE_ALREADY_CLAIMED);
        if (kp.otp_id) throw new ConcurrentClaimError();
        // discount_code collision is astronomically unlikely → let it 500/retry
      }
      throw e;
    }

    // Take a total slot, then today's slot. On a full cap: with a transaction we
    // throw and everything rolls back; without one we undo by hand first.
    const gotTotal = await takeTotalSlot(session);
    if (!gotTotal) {
      if (!session) await Claim.deleteOne({ _id: claim._id });
      throw new AppError(ERROR.PRIZE_LIMIT_REACHED, { internalReason: 'total_cap' });
    }
    const gotDay = await takeDaySlot(day, session);
    if (!gotDay) {
      if (!session) {
        await releaseTotalSlot();
        await Claim.deleteOne({ _id: claim._id });
      }
      throw new AppError(ERROR.PRIZE_LIMIT_REACHED, { internalReason: 'day_cap' });
    }

    return claim;
  });
}

// Discount creation failed definitively → give the slot and claim back, keep the
// otp row otp_verified so "Try again" can retry. (docs: verify step 10.)
export async function releaseClaim(claim, day) {
  return withTransaction(async (session) => {
    await Claim.deleteOne({ _id: claim._id }, { session });
    await releaseTotalSlot(session);
    await releaseDaySlot(day, session);
  });
}

export async function markClaimWon(claim, { customerGid, discountNodeId, discountCode, expiresAt }) {
  claim.status = CLAIM_STATUS.WON;
  claim.customer_gid = customerGid;
  claim.discount_node_id = discountNodeId;
  claim.discount_code = discountCode;
  claim.discount_expires_at = expiresAt;
  claim.won_at = new Date();
  claim.confirmation_status = 'pending';
  claim.confirmation_next_attempt_at = new Date();
  await claim.save();
}

// Shopify's shareable discount link that applies the code at checkout. The
// theme builds its own for the on-screen button; the confirmation e-mail uses
// the same path with the storefront origin in front. (docs: verify success.)
export function redeemPath(code, handle, variantId) {
  const redirect = encodeURIComponent(`/products/${handle}?variant=${variantId}`);
  return `/discount/${code}?redirect=${redirect}`;
}

export function redeemUrl(code, handle, variantId) {
  return `${config.campaign.storefrontUrl}${redeemPath(code, handle, variantId)}`;
}
