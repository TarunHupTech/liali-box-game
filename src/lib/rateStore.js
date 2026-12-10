// Fixed-window rate-limit store. Default is in-memory (single instance only).
//
// Production note: to be correct across multiple instances this needs a SHARED
// store (Redis). The interface below (hit/reset) is deliberately tiny so it can
// be reimplemented against Redis INCR + EXPIRE without touching callers. When
// MB_REDIS_URL is set we warn that the shared store is not wired yet and fall
// back to in-memory so behaviour is never silently wrong.
import { config } from '../config.js';
import { logger } from './logger.js';

const buckets = new Map(); // key -> { count, resetAt }

if (config.rateLimits.redisUrl) {
  logger.warn({
    kind: 'startup',
    msg: 'MB_REDIS_URL is set but the Redis store is not wired — using in-memory (single instance). Do not run multiple instances like this.',
  });
}

// Increment the window for `key` and return the new count. Resets when the
// window has elapsed.
export function hit(key, windowMs) {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || now >= b.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return 1;
  }
  b.count += 1;
  return b.count;
}

// Periodic cleanup of expired buckets so the Map doesn't grow without bound.
const sweep = setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (now >= b.resetAt) buckets.delete(k);
}, 60_000);
sweep.unref?.();
