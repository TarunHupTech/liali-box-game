// Index management. autoIndex is OFF, so indexes are built explicitly here
// (deploy step) and VERIFIED at boot. A missing unique index silently removes
// the one-prize-per-email/phone rule, so we refuse to run in production without
// the critical uniques. (docs: "Data model" — "check they exist".)
// mb_plays / mb_rewards (next-order reward) are always built, but only
// REQUIRED while the reward is switched on, so a deploy with it off can never
// refuse to start because of them.
import { config } from '../config.js';
import { OtpRequest } from './models/OtpRequest.js';
import { Claim } from './models/Claim.js';
import { Counter } from './models/Counter.js';
import { Play } from './models/Play.js';
import { Reward } from './models/Reward.js';

const MODELS = [OtpRequest, Claim, Counter, Play, Reward];

export async function syncIndexes() {
  const report = {};
  for (const Model of MODELS) {
    await Model.syncIndexes();
    report[Model.collection.name] = (await Model.listIndexes()).map((i) => i.name);
  }
  return report;
}

// The unique indexes that enforce correctness. Each entry: collection + the key
// spec that must exist as a unique index.
const REQUIRED_UNIQUE = [
  { model: OtpRequest, key: { otp_id: 1 } },
  { model: OtpRequest, key: { play_token: 1 } }, // partial unique (active:true)
  { model: Claim, key: { campaign_id: 1, email_normalized: 1 } },
  { model: Claim, key: { campaign_id: 1, phone_e164: 1 } },
  { model: Claim, key: { otp_id: 1 } },
  { model: Claim, key: { discount_code: 1 } },
  { model: Counter, key: { key: 1 } },
  ...(config.reward.enabled
    ? [
        { model: Play, key: { play_id: 1 } },
        { model: Play, key: { campaign_id: 1, play_token: 1 } },
        { model: Reward, key: { order_id: 1 } },
        { model: Reward, key: { campaign_id: 1, customer_id: 1 } }, // partial unique (granted:true)
        { model: Reward, key: { campaign_id: 1, play_id: 1 } }, // partial unique (granted:true)
      ]
    : []),
];

function sameKey(a, b) {
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  return ak.every((k) => String(a[k]) === String(b[k]));
}

// A collection that was never created (e.g. mb_rewards before the first
// sync-indexes) has no indexes: report them missing instead of crashing on
// MongoDB's "ns does not exist".
async function listIndexesOrNone(model) {
  try {
    return await model.listIndexes();
  } catch (err) {
    if (err?.code === 26 || err?.codeName === 'NamespaceNotFound') return [];
    throw err;
  }
}

// Returns a list of missing required unique indexes (empty = all present).
export async function verifyIndexes() {
  const missing = [];
  for (const { model, key } of REQUIRED_UNIQUE) {
    const existing = await listIndexesOrNone(model);
    const found = existing.some((idx) => idx.unique && sameKey(idx.key, key));
    if (!found) missing.push(`${model.collection.name} unique(${JSON.stringify(key)})`);
  }
  return missing;
}
