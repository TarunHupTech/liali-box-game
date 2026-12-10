// Index management. autoIndex is OFF, so indexes are built explicitly here
// (deploy step) and VERIFIED at boot. A missing unique index silently removes
// the one-prize-per-email/phone rule, so we refuse to run in production without
// the critical uniques. (docs: "Data model" — "check they exist".)
import { OtpRequest } from './models/OtpRequest.js';
import { Claim } from './models/Claim.js';
import { Counter } from './models/Counter.js';

const MODELS = [OtpRequest, Claim, Counter];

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
];

function sameKey(a, b) {
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  return ak.every((k) => String(a[k]) === String(b[k]));
}

// Returns a list of missing required unique indexes (empty = all present).
export async function verifyIndexes() {
  const missing = [];
  for (const { model, key } of REQUIRED_UNIQUE) {
    const existing = await model.listIndexes();
    const found = existing.some((idx) => idx.unique && sameKey(idx.key, key));
    if (!found) missing.push(`${model.collection.name} unique(${JSON.stringify(key)})`);
  }
  return missing;
}
