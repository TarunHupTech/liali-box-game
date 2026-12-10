// Prize caps (total + per day) and the per-campaign-day e-mail budget.
//
// Caps are enforced with a conditional $inc: findOneAndUpdate with a {$lt: cap}
// guard, which is atomic on the single counter document. We ensure the counter
// doc exists (outside any transaction) before taking a slot, so a null result
// from the guarded update means "cap reached", never "no document yet".
// A cap of 0 means unlimited.
import { config } from '../config.js';
import { Counter, totalKey, dayKey } from '../db/models/Counter.js';
import { alert } from '../lib/logger.js';

const { id: CAMPAIGN } = config.campaign;

export async function ensureTotal() {
  await Counter.updateOne(
    { key: totalKey(CAMPAIGN) },
    { $setOnInsert: { campaign_id: CAMPAIGN, scope: 'total', won: 0 } },
    { upsert: true }
  );
}

export async function ensureDay(day) {
  await Counter.updateOne(
    { key: dayKey(CAMPAIGN, day) },
    { $setOnInsert: { campaign_id: CAMPAIGN, scope: 'day', day, won: 0, emails_sent: 0 } },
    { upsert: true }
  );
}

// Read-only pre-check used at send-otp (check 5). Returns room booleans.
export async function peekPrizeRoom(day) {
  const { totalCap, dailyCap } = config.campaign;
  const [tot, d] = await Promise.all([
    Counter.findOne({ key: totalKey(CAMPAIGN) }).lean(),
    Counter.findOne({ key: dayKey(CAMPAIGN, day) }).lean(),
  ]);
  const totalWon = tot?.won ?? 0;
  const dayWon = d?.won ?? 0;
  return {
    totalRoom: totalCap <= 0 || totalWon < totalCap,
    dayRoom: dailyCap <= 0 || dayWon < dailyCap,
  };
}

// Read-only pre-check for the daily e-mail budget (send-otp check 2).
export async function peekEmailBudget(day) {
  const { dailyEmailBudget } = config.campaign;
  if (dailyEmailBudget <= 0) return true;
  const d = await Counter.findOne({ key: dayKey(CAMPAIGN, day) }).lean();
  return (d?.emails_sent ?? 0) < dailyEmailBudget;
}

// Authoritative reserve of one e-mail-budget slot, right before sending. Returns
// true if a slot was taken (or the budget is unlimited). Release it with
// releaseEmailBudget if the send then fails.
export async function reserveEmailBudget(day) {
  const { dailyEmailBudget } = config.campaign;
  await ensureDay(day);
  if (dailyEmailBudget <= 0) {
    await Counter.updateOne({ key: dayKey(CAMPAIGN, day) }, { $inc: { emails_sent: 1 } });
    return true;
  }
  const doc = await Counter.findOneAndUpdate(
    { key: dayKey(CAMPAIGN, day), emails_sent: { $lt: dailyEmailBudget } },
    { $inc: { emails_sent: 1 } },
    { new: true }
  );
  if (doc) maybeAlertBudget(day, doc.emails_sent, dailyEmailBudget);
  return Boolean(doc);
}

export async function releaseEmailBudget(day) {
  await Counter.updateOne(
    { key: dayKey(CAMPAIGN, day), emails_sent: { $gt: 0 } },
    { $inc: { emails_sent: -1 } }
  );
}

// Take one prize slot from the total counter (inside the claim transaction).
export async function takeTotalSlot(session) {
  const { totalCap } = config.campaign;
  const q = { key: totalKey(CAMPAIGN) };
  if (totalCap > 0) q.won = { $lt: totalCap };
  const doc = await Counter.findOneAndUpdate(q, { $inc: { won: 1 } }, { new: true, session });
  if (doc) maybeAlertCap('total', null, doc.won, totalCap);
  return Boolean(doc);
}

export async function takeDaySlot(day, session) {
  const { dailyCap } = config.campaign;
  const q = { key: dayKey(CAMPAIGN, day) };
  if (dailyCap > 0) q.won = { $lt: dailyCap };
  const doc = await Counter.findOneAndUpdate(q, { $inc: { won: 1 } }, { new: true, session });
  if (doc) maybeAlertCap('day', day, doc.won, dailyCap);
  return Boolean(doc);
}

export async function releaseTotalSlot(session) {
  await Counter.updateOne(
    { key: totalKey(CAMPAIGN), won: { $gt: 0 } },
    { $inc: { won: -1 } },
    { session }
  );
}

export async function releaseDaySlot(day, session) {
  await Counter.updateOne(
    { key: dayKey(CAMPAIGN, day), won: { $gt: 0 } },
    { $inc: { won: -1 } },
    { session }
  );
}

// ---- cap / budget threshold alerts (80% and 100%) -------------------------
const alerted = new Set();
function maybeAlertCap(scope, day, value, cap) {
  if (cap <= 0) return;
  for (const pct of [80, 100]) {
    if (value >= Math.ceil((cap * pct) / 100)) {
      const k = `cap:${scope}:${day ?? ''}:${pct}`;
      if (!alerted.has(k)) {
        alerted.add(k);
        alert('prize_cap_threshold', { scope, day, pct, value, cap });
      }
    }
  }
}
function maybeAlertBudget(day, value, budget) {
  for (const pct of [80, 100]) {
    if (value >= Math.ceil((budget * pct) / 100)) {
      const k = `budget:${day}:${pct}`;
      if (!alerted.has(k)) {
        alerted.add(k);
        alert('email_budget_threshold', { day, pct, value, budget });
      }
    }
  }
}
