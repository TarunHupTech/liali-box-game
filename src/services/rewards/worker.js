// Background worker for the next-order reward. Moves the rows intake.js stored
// through REWARD_STATUS:
//   received -> granted -> code_created -> sent       an eligible order (can happen in one pass)
//   received -> ineligible                             see `reason`
//   granted / code_created / sent + order cancelled -> deactivated | used_before_cancel
//
// Why it is shaped like this:
//   - The webhook must answer Shopify within seconds, so Shopify and SMTP calls
//     happen here, after the row is safely stored.
//   - Every state change is a conditional findOneAndUpdate on {_id, status}, and
//     a row is locked (locked_until) before each step, so two runs (or two
//     instances) never apply a step twice. Steps are written so a crash between
//     a Shopify call and the database write is recovered on the next try (the
//     code is fixed when granted and looked up before creating again).
//   - "One reward per customer / per play" is decided by the unique partial
//     indexes of mb_rewards at the moment a row is granted.
//   - A failed step is retried with backoff and gives up after 10 tries
//     (status failed + alert). Only static model methods are used.
// Logs carry the order id, never the email or the code.
import { config } from '../../config.js';
import { CLAIM_STATUS, REWARD_STATUS as S } from '../../constants.js';
import { Reward } from '../../db/models/Reward.js';
import { Play } from '../../db/models/Play.js';
import { Claim } from '../../db/models/Claim.js';
import { normalizeEmail } from '../../lib/identity.js';
import { logger, alert } from '../../lib/logger.js';
import { findOrCreateCustomer } from '../shopify/discount.js';
import { ShopifyDefiniteError, ShopifyTransientError } from '../shopify/client.js';
import {
  generateRewardCode,
  createRewardDiscount,
  getRewardDiscount,
  deactivateDiscount,
  isOwnRewardDiscount,
} from '../shopify/rewardDiscount.js';
import { sendRewardEmail } from '../email/index.js';
import { reconcileSafe } from './reconcile.js';

const CAMPAIGN = config.campaign.id;
const BATCH = 20;
const MAX_BATCHES_PER_RUN = 10;
const LOCK_MS = 2 * 60_000;
const MAX_ATTEMPTS = 10;
const BACKOFF_MIN = [1, 2, 5, 10, 30, 60, 120, 240]; // minutes, indexed by attempts so far
const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE = [S.RECEIVED, S.GRANTED, S.CODE_CREATED];

const needsWork = (row) =>
  ACTIVE.includes(row.status) || (row.status === S.SENT && row.order_cancelled_at != null);

// ---- scheduling ---------------------------------------------------------------
let started = false;

// Called from src/index.js after listen. Does nothing while the reward is off.
export function startRewardWorker() {
  if (!config.reward.enabled || started) return;
  started = true;
  const every = setInterval(runOnce, 15_000);
  const first = setTimeout(runOnce, 2_000);
  every.unref?.();
  first.unref?.();

  // Safety net for missed webhooks (needs the live Admin API).
  const mins = config.reward.reconcileMinutes;
  const reconcileOn = mins > 0 && config.shopify.mode !== 'mock';
  if (reconcileOn) {
    const r = setInterval(reconcileSafe, mins * 60_000);
    const r1 = setTimeout(reconcileSafe, 60_000);
    r.unref?.();
    r1.unref?.();
  }
  logger.info({ kind: 'startup', msg: 'reward worker started', reconcile_minutes: reconcileOn ? mins : 0 });
}

// Process new work right away (after a webhook stored a row).
export function kickRewardWorker() {
  setImmediate(runOnce);
}

// Single-flight: a call while a run is in progress asks it to loop once more
// and returns the same promise. Never rejects.
let inflight = null;
let again = false;

export function runOnce() {
  if (inflight) {
    again = true;
    return inflight;
  }
  inflight = (async () => {
    try {
      do {
        again = false;
        for (let b = 0; b < MAX_BATCHES_PER_RUN; b++) {
          if ((await processBatch()) < BATCH) break;
        }
      } while (again);
    } catch (err) {
      logger.error({ kind: 'reward_worker', outcome: 'error', message: redact(err?.message || err).slice(0, 200) });
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

async function processBatch() {
  const now = new Date();
  const due = await Reward.find({
    campaign_id: CAMPAIGN,
    next_attempt_at: { $lte: now },
    $and: [
      { $or: [{ status: { $in: ACTIVE } }, { status: S.SENT, order_cancelled_at: { $ne: null } }] },
      { $or: [{ locked_until: null }, { locked_until: { $lte: now } }] },
    ],
  })
    .sort({ next_attempt_at: 1 })
    .limit(BATCH)
    .lean();

  for (const row of due) {
    try {
      await processRow(row);
    } catch (err) {
      // e.g. the database went away mid-row: the lock expires and it is retried.
      logger.error({ kind: 'reward', order_id: row.order_id, outcome: 'error', message: redact(err?.message || err, row).slice(0, 200) });
    }
  }
  return due.length;
}

// ---- one row --------------------------------------------------------------------
async function lockRow(row) {
  const now = new Date();
  return Reward.findOneAndUpdate(
    {
      _id: row._id,
      status: row.status,
      next_attempt_at: { $lte: now },
      $or: [{ locked_until: null }, { locked_until: { $lte: now } }],
    },
    { $set: { locked_until: new Date(now.getTime() + LOCK_MS) } },
    { new: true }
  ).lean();
}

async function unlockRow(row) {
  await Reward.updateOne(
    { _id: row._id, status: row.status, locked_until: row.locked_until },
    { $set: { locked_until: null } }
  );
}

// Lock, run the step for the row's status, and keep going while the new
// status has more to do (received -> granted -> code_created -> sent).
async function processRow(listed) {
  let row = await lockRow(listed);
  let hops = 0;
  while (row) {
    if (++hops > 6) {
      await unlockRow(row);
      return;
    }
    let next;
    try {
      next = await runStep(row);
    } catch (err) {
      await recordFailure(row, err);
      return;
    }
    if (!next) {
      await unlockRow(row); // nothing changed (or someone else moved it)
      return;
    }
    if (!needsWork(next)) return;
    row = await lockRow(next);
  }
}

function runStep(row) {
  switch (row.status) {
    case S.RECEIVED:
      return stepReceived(row);
    case S.GRANTED:
      return stepGranted(row);
    case S.CODE_CREATED:
      return row.order_cancelled_at ? cancelPath(row) : stepSend(row);
    case S.SENT:
      return row.order_cancelled_at ? cancelPath(row) : null;
    default:
      return null;
  }
}

// Conditional state change: only from the status we read; always unlocks.
async function transition(row, set) {
  const next = await Reward.findOneAndUpdate(
    { _id: row._id, status: row.status },
    { $set: { ...set, locked_until: null } },
    { new: true }
  ).lean();
  if (next) {
    logger.info({
      kind: 'reward',
      order_id: row.order_id,
      from: row.status,
      to: next.status,
      reason: set.reason ?? null,
      source: row.source ?? null,
      match: row.match ?? null,
    });
  }
  return next;
}

// Final states drop the email: it is only kept until the code is sent.
const finish = (row, status, reason, extra = {}) => transition(row, { status, reason, email: null, ...extra });

// ---- received: eligibility, customer, reserve the one reward ----------------------
async function stepReceived(row) {
  if (row.order_cancelled_at) return finish(row, S.INELIGIBLE, 'order_cancelled');
  if (row.order_test && !config.reward.acceptTestOrders) return finish(row, S.INELIGIBLE, 'test_order');
  if (!(Number(row.order_total) > config.reward.minOrderTotal)) return finish(row, S.INELIGIBLE, 'order_total');
  if (!row.email) {
    // The payload had no customer email: phone-only checkout, or protected
    // customer data (level 2) not granted to the app.
    logger.warn({ kind: 'reward', order_id: row.order_id, outcome: 'no_email' });
    return finish(row, S.INELIGIBLE, 'no_email');
  }
  if (await isWinner(row)) return finish(row, S.INELIGIBLE, 'winner');

  let customerGid = row.customer_gid;
  let customerId = row.customer_id;
  if (!customerGid) {
    customerGid = await findOrCreateCustomer({ email: row.email, name: '' });
    customerId = lastSegment(customerGid);
  } else if (!customerId) {
    customerId = lastSegment(customerGid);
  }

  const now = new Date();
  const endsAt = new Date(now.getTime() + config.reward.validDays * DAY_MS);
  for (let tries = 0; ; tries++) {
    try {
      return await transition(row, {
        status: S.GRANTED,
        granted: true,
        customer_id: customerId,
        customer_gid: customerGid,
        discount_code: generateRewardCode(),
        discount_ends_at: endsAt,
        granted_at: now,
      });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      const key = duplicateKey(err);
      if (key === 'customer_id') return finish(row, S.INELIGIBLE, 'already_rewarded');
      if (key === 'play_id') return finish(row, S.INELIGIBLE, 'play_already_rewarded');
      if (key === 'discount_code' && tries === 0) continue; // astronomically rare: new code once
      throw err;
    }
  }
}

async function isWinner(row) {
  const who = [{ email_normalized: normalizeEmail(row.email) }];
  if (row.customer_gid) who.push({ customer_gid: row.customer_gid });
  if (await Claim.exists({ campaign_id: CAMPAIGN, status: CLAIM_STATUS.WON, $or: who })) return true;
  // The play's own token won (the result is decided in the browser).
  const play = row.play_id ? await Play.findOne({ play_id: row.play_id, campaign_id: CAMPAIGN }).lean() : null;
  if (play && (await Claim.exists({ campaign_id: CAMPAIGN, play_token: play.play_token, status: CLAIM_STATUS.WON })))
    return true;
  return false;
}

function duplicateKey(err) {
  const kp = err?.keyPattern;
  if (kp && typeof kp === 'object') {
    if (kp.customer_id) return 'customer_id';
    if (kp.play_id) return 'play_id';
    if (kp.discount_code) return 'discount_code';
    return null;
  }
  // Older servers: the index name is in the message.
  const index = /index: (\S+)/.exec(String(err?.message || ''))?.[1] || '';
  if (index.includes('customer_id')) return 'customer_id';
  if (index.includes('play_id')) return 'play_id';
  if (index.includes('discount_code')) return 'discount_code';
  return null;
}

const lastSegment = (gid) => String(gid || '').split('/').pop() || null;

// The order label in the discount title (always present on real orders).
const orderLabel = (row) => row.order_name || `order ${row.order_id}`;

// ---- granted: create the discount in Shopify ------------------------------------------
async function stepGranted(row) {
  if (row.order_cancelled_at) {
    // An earlier attempt may have created it and lost the reply.
    const d = await getRewardDiscount(row.discount_code);
    if (d && isOwnRewardDiscount(d, orderLabel(row))) return cancelPath(row, d);
    return finish(row, S.INELIGIBLE, 'order_cancelled', { granted: false });
  }

  let nodeId;
  try {
    ({ discountNodeId: nodeId } = await createRewardDiscount({
      code: row.discount_code,
      customerGid: row.customer_gid,
      orderName: orderLabel(row),
      endsAt: new Date(row.discount_ends_at),
    }));
  } catch (err) {
    const transient = err instanceof ShopifyTransientError;
    const taken = err instanceof ShopifyDefiniteError && err.codeTaken;
    if (!transient && !taken) throw err; // retried, then failed + alert
    // The mutation may have saved (transient) or the code exists (taken): look it up.
    const d = await getRewardDiscount(row.discount_code);
    if (d && isOwnRewardDiscount(d, orderLabel(row))) {
      nodeId = d.id; // ours, from an earlier attempt whose reply was lost
    } else if (transient && !d) {
      throw err; // not created: retry later with the same code
    } else {
      await swapCode(row); // the code belongs to another discount
    }
  }
  return transition(row, { status: S.CODE_CREATED, discount_node_id: nodeId, code_created_at: new Date() });
}

// Pick a new code (only if the row still has the old one) and retry later.
async function swapCode(row) {
  await Reward.updateOne(
    { _id: row._id, status: S.GRANTED, discount_code: row.discount_code },
    { $set: { discount_code: generateRewardCode() } }
  );
  throw new Error('reward code already used by another discount; retrying with a new code');
}

// ---- code_created: email it ------------------------------------------------------------
async function stepSend(row) {
  if (!row.email) throw new Error('no email address to send the reward to');
  await sendRewardEmail({
    to: row.email,
    code: row.discount_code,
    percent: config.reward.percent,
    endsAt: new Date(row.discount_ends_at),
    orderName: row.order_name || '',
  });
  return transition(row, { status: S.SENT, sent_at: new Date(), email: null });
}

// ---- the order was cancelled: switch the code off unless it was used ----------------------
// `prefetched` is the discount already looked up by the granted step.
async function cancelPath(row, prefetched) {
  if (row.used_at) return usedBeforeCancel(row); // a later order carried the code: no Shopify call

  const d = prefetched !== undefined ? prefetched : await getRewardDiscount(row.discount_code);
  const now = new Date();
  if (!d) return finish(row, S.DEACTIVATED, 'discount_missing', { granted: false, deactivated_at: now }); // deleted by staff
  if (d.usage > 0) return usedBeforeCancel(row);
  // Already off; deactivating an expired code is undocumented, so don't.
  if (d.status === 'EXPIRED') return finish(row, S.DEACTIVATED, 'discount_expired', { granted: false, deactivated_at: now });

  // asyncUsageCount can lag: a code redeemed seconds ago may be switched off
  // after use, which is harmless; a use after the switch-off is impossible.
  await deactivateDiscount(d.id);
  return finish(row, S.DEACTIVATED, 'order_cancelled', { granted: false, deactivated_at: new Date() });
}

async function usedBeforeCancel(row) {
  const next = await finish(row, S.USED_BEFORE_CANCEL, 'code_used');
  if (next) alert('reward_used_before_cancel', { order_id: row.order_id });
  return next;
}

// ---- failures ----------------------------------------------------------------------------
// Messages may echo request values (an SMTP server rejecting a recipient
// often prints the address, in its own letter case): never store or log the
// email or the code. The row's own values are removed case-insensitively, then
// anything shaped like an email address or a reward code, whatever it is.
const escapeRegExp = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const EMAIL_LIKE = /[^\s<>()[\]{}"'`,;:@]+@[^\s<>()[\]{}"'`,;:@]+/g;

export function redact(message, row = {}) {
  let s = String(message || 'error');
  for (const secret of [row?.email, row?.discount_code]) {
    if (secret) s = s.replace(new RegExp(escapeRegExp(secret), 'gi'), '[redacted]');
  }
  s = s.replace(EMAIL_LIKE, '[redacted]');
  const prefix = config.reward.codePrefix;
  if (prefix) s = s.replace(new RegExp(`${escapeRegExp(prefix)}[A-Z0-9]+`, 'gi'), '[redacted]');
  return s;
}

async function recordFailure(row, err) {
  const attempts = (row.attempts || 0) + 1;
  const message = redact(err?.message || err, row).slice(0, 300);

  if (attempts >= MAX_ATTEMPTS) {
    // Keeps `granted` as it is, so a customer who already holds the reward
    // cannot get a second code while staff look into it.
    const next = await Reward.findOneAndUpdate(
      { _id: row._id, status: row.status },
      {
        $inc: { attempts: 1 },
        $set: { status: S.FAILED, reason: 'gave_up', email: null, last_error: message, locked_until: null },
      },
      { new: true }
    ).lean();
    if (next) alert('reward_failed', { order_id: row.order_id, step: row.status, message: message.slice(0, 200) });
    return;
  }

  const mins = BACKOFF_MIN[Math.min(row.attempts || 0, BACKOFF_MIN.length - 1)];
  await Reward.updateOne(
    { _id: row._id, status: row.status },
    {
      $inc: { attempts: 1 },
      $set: { last_error: message, next_attempt_at: new Date(Date.now() + mins * 60_000), locked_until: null },
    }
  );
  logger.warn({
    kind: 'reward',
    order_id: row.order_id,
    step: row.status,
    outcome: 'retry',
    attempts,
    retry_in_min: mins,
    message: message.slice(0, 200),
  });
}
