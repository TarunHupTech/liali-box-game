// Order intake for the next-order reward. The orders/create and
// orders/cancelled webhooks (and reconciliation, which replays recent orders
// in the same shape) land here. Intake only STORES: it finds the losing play
// the order belongs to and writes one mb_rewards row, so the webhook can answer
// Shopify at once; the worker (worker.js) decides eligibility and talks to
// Shopify later.
//
// Everything is idempotent: the unique order_id makes a repeated delivery a
// no-op, and Shopify may deliver orders/cancelled before orders/create.
import { config } from '../../config.js';
import { REWARD_STATUS } from '../../constants.js';
import { Play } from '../../db/models/Play.js';
import { Reward } from '../../db/models/Reward.js';
import { campaignDay } from '../../lib/time.js';
import { emailSha256, playEmailKey } from '../../lib/hash.js';

const CAMPAIGN = config.campaign.id;
const PLAY_ID_RE = /^mbp_[0-9a-f]{32}$/;
const CLOCK_SKEW_MS = 5 * 60_000; // an order stamped a little before the play still counts
const EMAIL_CANDIDATES = 5;

// The digits after gid://shopify/<type>/, or null. IDs come from the GID
// strings first: JSON.parse turns numbers above 2^53 into wrong values, the
// GID string is exact.
export function gidTail(gid, type) {
  if (typeof gid !== 'string') return null;
  const prefix = `gid://shopify/${type}/`;
  if (!gid.startsWith(prefix)) return null;
  const tail = gid.slice(prefix.length);
  return /^\d+$/.test(tail) ? tail : null;
}

// A REST id as a string, only when it is a plain number or digit string.
function plainId(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
    const s = String(v);
    return /^\d+$/.test(s) ? s : null; // 1e+21 and the like are not ids
  }
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return v.trim();
  return null;
}

function toDate(v) {
  if (v == null || v === '' || (typeof v !== 'string' && typeof v !== 'number')) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function firstNonBlank(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return null;
}

// Pure: the facts the reward needs from an order payload (webhook / REST
// shape). Tolerates missing or odd shapes; never throws.
export function orderFacts(order) {
  const o = order && typeof order === 'object' ? order : {};

  const orderId = gidTail(o.admin_graphql_api_id, 'Order') || plainId(o.id);
  const orderGid = orderId
    ? gidTail(o.admin_graphql_api_id, 'Order')
      ? o.admin_graphql_api_id
      : `gid://shopify/Order/${orderId}`
    : null;

  const customer = o.customer && typeof o.customer === 'object' ? o.customer : null;
  const customerId = gidTail(customer?.admin_graphql_api_id, 'Customer') || plainId(customer?.id);
  const customerGid = customerId
    ? gidTail(customer?.admin_graphql_api_id, 'Customer')
      ? customer.admin_graphql_api_id
      : `gid://shopify/Customer/${customerId}`
    : null;

  // Reward codes a shopper typed at checkout: marks a code as spent as soon as
  // an order uses it (Shopify's own usage count lags).
  const prefix = config.reward.codePrefix;
  const usedCodes = Array.isArray(o.discount_codes)
    ? [
        ...new Set(
          o.discount_codes
            .map((d) => (d && typeof d === 'object' ? d.code : d))
            .filter((c) => typeof c === 'string' || typeof c === 'number')
            .map((c) => String(c).trim().toUpperCase())
            .filter((c) => prefix && c.startsWith(prefix) && c.length > prefix.length)
        ),
      ]
    : [];

  // The cart attribute the theme set after the loss (play id), if any.
  let playId = null;
  if (Array.isArray(o.note_attributes)) {
    const attr = o.note_attributes.find(
      (a) => a && typeof a === 'object' && a.name === config.reward.cartAttribute
    );
    const v = typeof attr?.value === 'string' ? attr.value.trim() : '';
    playId = PLAY_ID_RE.test(v) ? v : null;
  }

  return {
    orderId,
    orderGid,
    name: o.name ? String(o.name) : '',
    createdAt: toDate(o.created_at),
    total: String(o.total_price ?? o.current_total_price ?? '0'),
    currency: typeof o.currency === 'string' ? o.currency : '',
    test: o.test === true,
    cancelledAt: toDate(o.cancelled_at),
    customerId,
    customerGid,
    email: firstNonBlank(o.email, o.contact_email, customer?.email),
    playId,
    usedCodes,
  };
}

// Find the losing play this order belongs to: the cart attribute first, then
// (for a shopper who played while logged in) the email, newest play first. A
// play is valid for the order when it is the same campaign day and the order
// came after it. A valid play that already holds a granted reward for ANOTHER
// order is passed over for the next valid one: on a shared or family device the
// cart can still carry someone else's used play while the buyer's own play
// (email match) is valid and unused. This is only a preference: "one reward per
// play" is still decided by the unique partial index {campaign_id, play_id}
// among granted rows when the worker grants (two orders that pick the same
// unused play at once: the second ends ineligible / play_already_rewarded).
// Returns { play, match, valid, reason }; play is null when nothing matched.
// When every valid play is taken, the first one is returned (the worker then
// records play_already_rewarded, as before).
export async function findPlayFor(facts) {
  const orderDay = facts.createdAt ? campaignDay(facts.createdAt) : null;
  const candidates = [];

  if (facts.playId) {
    const p = await Play.findOne({ play_id: facts.playId, campaign_id: CAMPAIGN }).lean();
    if (p) candidates.push({ play: p, match: 'attribute' });
  }
  if (facts.email && orderDay) {
    const list = await Play.find({
      campaign_id: CAMPAIGN,
      email_key: playEmailKey(emailSha256(facts.email)),
      day: orderDay,
    })
      .sort({ played_at: -1 })
      .limit(EMAIL_CANDIDATES)
      .lean();
    for (const p of list) {
      if (!candidates.some((c) => c.play.play_id === p.play_id)) candidates.push({ play: p, match: 'email' });
    }
  }

  let firstInvalid = null;
  let firstTaken = null;
  for (const c of candidates) {
    const sameDay = orderDay !== null && c.play.day === orderDay;
    const afterPlay =
      facts.createdAt && new Date(c.play.played_at).getTime() <= facts.createdAt.getTime() + CLOCK_SKEW_MS;
    if (sameDay && afterPlay) {
      const found = { play: c.play, match: c.match, valid: true, reason: null };
      if (!(await playTaken(c.play.play_id, facts.orderId))) return found;
      if (!firstTaken) firstTaken = found;
      continue;
    }
    if (!firstInvalid)
      firstInvalid = { play: c.play, match: c.match, valid: false, reason: sameDay ? 'order_before_play' : 'not_same_day' };
  }
  return firstTaken || firstInvalid || { play: null, match: null, valid: false, reason: null };
}

// Does this play already hold a granted reward for another order? (The order's
// own row is left out, so a repeated delivery picks the same play again.)
const playTaken = (playId, orderId) =>
  Reward.exists({ campaign_id: CAMPAIGN, play_id: playId, granted: true, order_id: { $ne: orderId } });

function baseRow(facts, found, source) {
  return {
    campaign_id: CAMPAIGN,
    order_id: facts.orderId,
    order_gid: facts.orderGid,
    order_name: facts.name,
    order_created_at: facts.createdAt,
    order_total: facts.total,
    currency: facts.currency,
    order_test: facts.test,
    customer_id: facts.customerId,
    customer_gid: facts.customerGid,
    play_id: found.play.play_id,
    match: found.match,
    source,
    granted: false,
    next_attempt_at: new Date(),
  };
}

// orders/create. Returns 'ignored' | 'duplicate' | 'queued' | 'stored_ineligible'.
export async function intakeOrderCreated(order, { source = 'webhook' } = {}) {
  const facts = orderFacts(order);
  if (!facts.orderId || !facts.createdAt) return 'ignored';

  for (const code of facts.usedCodes) {
    await Reward.updateOne(
      { campaign_id: CAMPAIGN, discount_code: code, used_at: null },
      { $set: { used_at: facts.createdAt, used_order_id: facts.orderId } }
    );
  }

  const found = await findPlayFor(facts);
  if (!found.play) return 'ignored'; // most orders have nothing to do with the game: store nothing

  try {
    await Reward.create({
      ...baseRow(facts, found, source),
      status: found.valid ? REWARD_STATUS.RECEIVED : REWARD_STATUS.INELIGIBLE,
      reason: found.valid ? null : found.reason,
      email: found.valid ? facts.email : null,
      order_cancelled_at: facts.cancelledAt,
    });
  } catch (err) {
    if (err?.code === 11000) return 'duplicate'; // a retry, or the cancel tombstone below
    throw err;
  }
  return found.valid ? 'queued' : 'stored_ineligible';
}

// orders/cancelled. Returns 'ignored' | 'marked' | 'already_marked' | 'stored_cancelled'.
export async function intakeOrderCancelled(order, { source = 'webhook' } = {}) {
  const facts = orderFacts(order);
  if (!facts.orderId) return 'ignored';
  const cancelledAt = facts.cancelledAt || new Date();

  const mark = () =>
    Reward.findOneAndUpdate(
      { order_id: facts.orderId, order_cancelled_at: null },
      { $set: { order_cancelled_at: cancelledAt, next_attempt_at: new Date() } },
      { new: true }
    ).lean();

  if (await mark()) return 'marked';
  if (await Reward.exists({ order_id: facts.orderId })) return 'already_marked';

  // No row yet: the create webhook may still be on its way (Shopify does not
  // promise order). Leave a tombstone so that create is stored as a duplicate.
  const found = await findPlayFor(facts);
  if (!found.play) return 'ignored';
  try {
    await Reward.create({
      ...baseRow(facts, found, source),
      status: REWARD_STATUS.INELIGIBLE,
      reason: 'order_cancelled',
      email: null,
      order_cancelled_at: cancelledAt,
    });
    return 'stored_cancelled';
  } catch (err) {
    if (err?.code !== 11000) throw err;
    return (await mark()) ? 'marked' : 'already_marked'; // the create won the race
  }
}
