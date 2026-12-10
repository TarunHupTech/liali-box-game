// Coarse per-IP guard applied BEFORE validation/body parsing — a cheap abuse
// brake in front of everything. The finer per-IP/per-email limits live in the
// controllers (services/rateLimits.js). Replies with the JSON rate_limited body,
// never a plain-text 429. (docs: "Rate limits".)
import { config } from '../config.js';
import { ERROR } from '../constants.js';
import { hit } from '../lib/rateStore.js';
import { errorBody } from '../lib/respond.js';
import { requestLog } from '../lib/logger.js';

export function coarseRateLimit(req, res, next) {
  const limit = config.rateLimits.coarsePerIpMin;
  if (!limit || limit <= 0) return next();

  const ip = req.ctx?.ip || 'unknown';
  const count = hit(`coarse:${ip}`, 60_000);
  if (count > limit) {
    requestLog({
      requestId: req.ctx?.id,
      route: req.path,
      ip,
      userAgent: req.ctx?.userAgent,
      errorCode: ERROR.RATE_LIMITED,
      internalReason: 'coarse_ip',
      latencyMs: req.ctx ? Date.now() - req.ctx.startedAt : null,
      outcome: 'rejected',
    });
    return res.status(200).json(errorBody(ERROR.RATE_LIMITED));
  }
  next();
}
