// The specific per-IP / per-email rate limits (docs: send-otp check 2, verify
// step 1, record-loss). These run INSIDE the controller flow, after shape validation, in the
// order the contract lists. The campaign-wide daily e-mail budget lives in the
// counters collection, not here (see services/counters.js).
import { config } from '../config.js';
import { ERROR } from '../constants.js';
import { AppError } from '../lib/errors.js';
import { hit } from '../lib/rateStore.js';

const MIN = 60_000;
const TEN_MIN = 10 * MIN;
const DAY = 24 * 60 * MIN;

function enforce(key, windowMs, limit, reason) {
  if (!limit || limit <= 0) return; // 0 = disabled
  const count = hit(key, windowMs);
  if (count > limit) throw new AppError(ERROR.RATE_LIMITED, { internalReason: reason });
}

export function checkSendRateLimits({ ip, emailNormalized, day }) {
  const rl = config.rateLimits;
  enforce(`send:ip:${ip}`, TEN_MIN, rl.sendPerIp10min, 'send_ip_10min');
  enforce(`send:em10:${emailNormalized}`, TEN_MIN, rl.sendPerEmail10min, 'send_email_10min');
  enforce(`send:emday:${day}:${emailNormalized}`, DAY, rl.sendPerEmailDay, 'send_email_day');
}

export function checkVerifyRateLimits({ ip }) {
  const rl = config.rateLimits;
  enforce(`verify:ip:${ip}`, TEN_MIN, rl.verifyPerIp10min, 'verify_ip_10min');
}

// record-loss (next-order reward): one call per lost game, plus page-load retries.
export function checkRecordRateLimits({ ip }) {
  const rl = config.rateLimits;
  enforce(`record:ip:${ip}`, TEN_MIN, rl.recordPerIp10min, 'record_ip_10min');
}
