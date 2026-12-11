// POST /mystery-box/record-loss
//
// A shopper lost the game. Store a Play (server time, campaign day, deadline
// = next midnight in the campaign timezone, optional keyed hash of the
// logged-in shopper's email) and return its play_id, which the popup writes
// into the cart attribute. An order placed before the deadline then earns the
// next-order reward (services/rewards). Checks run in this order, stopping at
// the first failure:
//   1. shape, then the per-IP rate limit
//   2. reward switched off            -> offer_unavailable
//   3. outside the campaign window    -> campaign_ended
//   4. this play token started a claim (only winners reach the claim form)
//                                     -> offer_unavailable
//   4b. a first record whose played_at (+ 15 minutes' grace) is on an earlier
//       campaign day (an honest popup retrying yesterday's game the next day)
//                                     -> offer_unavailable
//   5. upsert the play (replays return it unchanged), 6. reply, with
//      order_before_in = whole seconds left until order_before by the SERVER's
//      clock, so the popup can count down without trusting the device clock.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { ERROR } from '../constants.js';
import { AppError } from '../lib/errors.js';
import { validateRecordLoss } from '../lib/validate.js';
import { campaignDay, isWithinCampaign, nextDayStart, secondsUntil } from '../lib/time.js';
import { playEmailKey } from '../lib/hash.js';
import { requestLog } from '../lib/logger.js';
import { sendError, sendOk } from '../lib/respond.js';

import { OtpRequest } from '../db/models/OtpRequest.js';
import { Play } from '../db/models/Play.js';
import { checkRecordRateLimits } from '../services/rateLimits.js';

const CAMPAIGN = config.campaign.id;

const lat = (ctx) => Date.now() - ctx.startedAt;

const offerUnavailable = (internalReason) => new AppError(ERROR.OFFER_UNAVAILABLE, { internalReason });

// Check 4b's grace. The theme sends the time of the losing pick as played_at.
// A device clock may run a few minutes behind, and a game can end just after
// midnight (picked at 23:58, recorded at 00:02), so a first record is refused
// as stale only when played_at + 15 minutes is still on an earlier campaign
// day: a 23:50 game retried at 00:05 is accepted (it gets the new day's
// deadline), a 23:40 game retried the next morning is not.
export const STALE_PLAY_GRACE_MS = 15 * 60_000;

// played_at is never trusted for anything else: a missing, future or
// out-of-range value is never stale.
export function isStalePlay(playedAtMs, now = new Date()) {
  if (typeof playedAtMs !== 'number' || !Number.isFinite(playedAtMs)) return false;
  const shifted = new Date(playedAtMs + STALE_PLAY_GRACE_MS);
  if (Number.isNaN(shifted.getTime())) return false;
  return campaignDay(shifted) < campaignDay(now); // YYYY-MM-DD compares as text
}

export async function recordLoss(req, res, next) {
  const ctx = req.ctx;
  const log = { requestId: ctx.id, route: req.path, ip: ctx.ip, userAgent: ctx.userAgent };

  try {
    // ---- 1: shape, then rate limit ---------------------------------------
    const b = validateRecordLoss(req.body);
    log.play_token = b.play_token;
    checkRecordRateLimits({ ip: ctx.ip });

    // ---- 2-4: is there an offer for this play at all? ---------------------
    if (!config.reward.enabled) throw offerUnavailable('reward_disabled');
    if (!isWithinCampaign()) throw new AppError(ERROR.CAMPAIGN_ENDED);
    if (await OtpRequest.exists({ campaign_id: CAMPAIGN, play_token: b.play_token }))
      throw offerUnavailable('play_was_a_win');

    const emailKey = b.customer_email_hash ? playEmailKey(b.customer_email_hash) : null;

    // ---- 5: find or store the play ------------------------------------------
    let play = await Play.findOne({ campaign_id: CAMPAIGN, play_token: b.play_token }).lean();
    let outcome = 'loss_replay';
    if (!play) {
      const now = new Date();
      // 4b. a late first record of an earlier day's game (see isStalePlay)
      if (isStalePlay(b.played_at, now)) throw offerUnavailable('stale_play');

      ({ play, outcome } = await storePlay({ b, emailKey, now, day: campaignDay(now), ctx }));
    }

    // A shopper may log in after playing: remember the email for the match.
    if (emailKey && !play.email_key) {
      await Play.updateOne({ _id: play._id, email_key: null }, { $set: { email_key: emailKey } });
    }

    // ---- 6: reply -----------------------------------------------------------
    requestLog({ ...log, latencyMs: lat(ctx), outcome });
    const orderBefore = new Date(play.order_before);
    return sendOk(res, {
      play_id: play.play_id,
      percent: config.reward.percent,
      order_before: orderBefore.toISOString(),
      order_before_in: secondsUntil(orderBefore, new Date()), // floor, never below 0
      valid_days: config.reward.validDays,
      cart_attribute: config.reward.cartAttribute,
    });
  } catch (err) {
    if (err instanceof AppError) {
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

// Insert the play once per (campaign, play token). The deadline is fixed here
// and never moved by a later replay.
async function storePlay({ b, emailKey, now, day, ctx }) {
  const playId = 'mbp_' + crypto.randomBytes(16).toString('hex');
  try {
    const play = await Play.findOneAndUpdate(
      { campaign_id: CAMPAIGN, play_token: b.play_token },
      {
        $setOnInsert: {
          play_id: playId,
          day,
          played_at: now,
          order_before: nextDayStart(day),
          email_key: emailKey,
          ip: ctx.ip,
          user_agent: ctx.userAgent ? String(ctx.userAgent).slice(0, 255) : '',
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();
    return { play, outcome: play.play_id === playId ? 'loss_recorded' : 'loss_replay' };
  } catch (err) {
    // Two first records at once: the other one inserted it.
    if (err?.code !== 11000) throw err;
    const play = await Play.findOne({ campaign_id: CAMPAIGN, play_token: b.play_token }).lean();
    if (!play) throw err;
    return { play, outcome: 'loss_replay' };
  }
}
