// Confirmation-e-mail outbox (verify step 12). The verify response does NOT
// wait on this e-mail; the claim is marked won with confirmation_status
// 'pending' and this worker delivers it with retries, so a restart can't lose
// it. Also sweeps claims stuck in `reserved` (a crash between the commit and
// Shopify's reply) and alerts.
import { config } from '../config.js';
import { Claim } from '../db/models/Claim.js';
import { CLAIM_STATUS } from '../constants.js';
import { sendConfirmationEmail } from './email/index.js';
import { OtpRequest } from '../db/models/OtpRequest.js';
import { redeemUrl } from './claim.js';
import { logger, alert } from '../lib/logger.js';

const BATCH = 20;
const MAX_ATTEMPTS = 8;
// backoff in minutes, indexed by attempts-so-far
const BACKOFF_MIN = [1, 2, 5, 10, 30, 60, 120, 240];
const STUCK_RESERVED_MIN = 5;

let timer = null;

export function startOutbox() {
  if (timer) return;
  timer = setInterval(() => {
    tick().catch((err) => logger.error({ kind: 'outbox', message: err?.message }));
  }, 15_000);
  timer.unref?.();
}

export function stopOutbox() {
  if (timer) clearInterval(timer);
  timer = null;
}

async function tick() {
  await processOutbox();
  await sweepStuckReserved();
}

export async function processOutbox() {
  const now = new Date();
  const due = await Claim.find({
    status: CLAIM_STATUS.WON,
    confirmation_status: { $in: ['pending', 'failed'] },
    confirmation_attempts: { $lt: MAX_ATTEMPTS },
    $or: [{ confirmation_next_attempt_at: { $lte: now } }, { confirmation_next_attempt_at: null }],
  })
    .limit(BATCH)
    .exec();

  for (const claim of due) {
    // We need the e-mail to send to. The claim stores only the normalized form;
    // the OTP row holds the address as typed (what the winner checks out with).
    const row = await OtpRequest.findOne({ otp_id: claim.otp_id }).lean();
    const to = row?.email || null;
    try {
      if (!to) throw new Error('no e-mail address on the otp row');
      await sendConfirmationEmail({
        to,
        code: claim.discount_code,
        expiresAt: claim.discount_expires_at,
        redeemUrl: redeemUrl(claim.discount_code, config.campaign.productHandle, config.campaign.variantId),
      });
      claim.confirmation_status = 'sent';
      claim.confirmation_last_error = undefined;
      await claim.save();
    } catch (err) {
      claim.confirmation_attempts += 1;
      claim.confirmation_last_error = String(err?.message || err).slice(0, 300);
      if (claim.confirmation_attempts >= MAX_ATTEMPTS) {
        claim.confirmation_status = 'failed';
        alert('confirmation_giveup', { otp_id: claim.otp_id, attempts: claim.confirmation_attempts });
      } else {
        claim.confirmation_status = 'pending';
        const mins = BACKOFF_MIN[Math.min(claim.confirmation_attempts, BACKOFF_MIN.length - 1)];
        claim.confirmation_next_attempt_at = new Date(Date.now() + mins * 60_000);
      }
      await claim.save();
    }
  }
}

async function sweepStuckReserved() {
  const cutoff = new Date(Date.now() - STUCK_RESERVED_MIN * 60_000);
  const count = await Claim.countDocuments({
    status: CLAIM_STATUS.RESERVED,
    reserved_at: { $lt: cutoff },
  });
  if (count > 0) alert('claims_stuck_reserved', { count, olderThanMin: STUCK_RESERVED_MIN });
}
