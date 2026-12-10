// One structured JSON line per request. We NEVER log the code, the e-mail, the
// name or the raw request body. Identifiers are passed through logHmac() so a
// phone/e-mail cannot be reversed out of the logs.
import { logHmac } from './hash.js';

function emit(level, payload) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, ...payload });
  if (level === 'error' || level === 'alert') process.stderr.write(line + '\n');
  else process.stdout.write(line + '\n');
}

export const logger = {
  info: (payload) => emit('info', payload),
  warn: (payload) => emit('warn', payload),
  error: (payload) => emit('error', payload),
};

// Alert hook. In production wire this to e-mail/Slack/pager; for now it is an
// error-level line tagged alert:true so log-based alerting can match it.
// docs: "Alert on …" — product/shop/otp_length mismatch, rising failures, caps
// at 80%/100%, claims stuck in reserved, 5xx spikes.
export function alert(reason, meta = {}) {
  emit('alert', { alert: true, reason, ...meta });
}

// Build the per-request log record. Identifiers come in raw and are hashed here.
export function requestLog({
  requestId,
  route,
  play_token,
  email,
  phone_e164,
  ip,
  userAgent,
  errorCode = null,
  internalReason = null,
  latencyMs = null,
  shopifyRequestId = null,
  outcome = null,
}) {
  logger.info({
    kind: 'request',
    request_id: requestId,
    route,
    play_token: play_token ?? null,
    email_hmac: logHmac(email),
    phone_hmac: logHmac(phone_e164),
    ip: ip ?? null,
    ua: userAgent ? String(userAgent).slice(0, 120) : null,
    outcome,
    error: errorCode,
    reason: internalReason,
    latency_ms: latencyMs,
    shopify_request_id: shopifyRequestId,
  });
}
