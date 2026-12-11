// POST /webhooks/shopify — Shopify's orders/create and orders/cancelled for the
// next-order reward. Mounted before the coarse rate limiter and the JSON body
// parser (see app.js): the signature is an HMAC of the RAW body bytes, and
// Shopify's deliveries and retries must never be rate limited.
//
// Shopify allows 1 s to connect and 5 s in total, treats any non-2xx (redirects
// included) as a failure, retries 8 times over ~4 hours, then deletes an
// API-created subscription (a hand-made Notifications webhook is deleted
// silently). So this only verifies, stores the row
// (services/rewards/intake.js) and answers; the worker does the slow part.
//
// While the reward is OFF every delivery gets 200 BEFORE the signature check:
// the webhooks are created before switching on (README, "Setup"), and a missing
// or wrong SHOPIFY_WEBHOOK_SECRET must not get them deleted in the meantime.
// Nothing is parsed or stored then; the log line still says whether the
// signature would have passed (`hmac`), so the key can be checked before
// switching on.
//   400 no body / not JSON · 401 bad signature (reward on) · 500 could not store (Shopify retries)
//   200 stored, duplicate, other shop, reward switched off, or a topic we ignore
// One log line per delivery; never the email (or anything else personal).
import { config } from '../config.js';
import { verifyShopifyHmac } from '../lib/webhookHmac.js';
import { logger } from '../lib/logger.js';
import { sendWebhookStatus } from '../lib/respond.js';
import { orderFacts, intakeOrderCreated, intakeOrderCancelled } from '../services/rewards/intake.js';
import { kickRewardWorker, redact } from '../services/rewards/worker.js';

// Header values only go to the logs: keep them short.
const header = (req, name) => String(req.get(name) || '').slice(0, 200);

export async function shopifyWebhook(req, res) {
  const startedAt = req.ctx?.startedAt ?? Date.now();
  const topic = header(req, 'x-shopify-topic').toLowerCase();
  const shop = header(req, 'x-shopify-shop-domain');
  const meta = {
    webhook_id: header(req, 'x-shopify-webhook-id') || null, // same across retries of one delivery
    event_id: header(req, 'x-shopify-event-id') || null,
    api_version: header(req, 'x-shopify-api-version') || null,
  };
  let orderId = null;
  const logLine = (level, outcome, extra = {}) =>
    logger[level]({
      kind: 'webhook',
      topic: topic || null,
      order_id: orderId,
      outcome,
      ...meta,
      latency_ms: Date.now() - startedAt,
      ...extra,
    });

  // 1. the raw body
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    logLine('warn', 'empty_body');
    return sendWebhookStatus(res, 400);
  }

  const signed = () => verifyShopifyHmac(req.body, req.get('x-shopify-hmac-sha256'), config.webhooks.secrets);

  // 2. switched off: 200 before the signature check, so subscriptions made
  // before switching on are never deleted for failing. Nothing is read from the
  // (unverified) body; `hmac` is only for the operator ("mismatch" = fix
  // SHOPIFY_WEBHOOK_SECRET before switching on).
  if (!config.reward.enabled) {
    const hmac = !config.webhooks.secrets.length ? 'no_secret' : signed() ? 'ok' : 'mismatch';
    logLine('info', 'ignored_disabled', { shop: shop || null, hmac });
    return sendWebhookStatus(res, 200);
  }

  // 3. the signature (no alert per request: anyone could flood this)
  if (!signed()) {
    logLine('warn', 'bad_hmac', { shop: shop || null });
    return sendWebhookStatus(res, 401);
  }

  // 4. our shop only
  if (shop.toLowerCase() !== config.campaign.shop.toLowerCase()) {
    logLine('warn', 'other_shop', { shop: shop || null });
    return sendWebhookStatus(res, 200);
  }

  // 5. the order
  let order;
  try {
    order = JSON.parse(req.body.toString('utf8'));
  } catch {
    logLine('warn', 'bad_json');
    return sendWebhookStatus(res, 400);
  }
  if (!order || typeof order !== 'object' || Array.isArray(order)) {
    logLine('warn', 'not_an_object');
    return sendWebhookStatus(res, 400);
  }

  // 6-8. store it (or ignore it), answer, then let the worker run
  const isOrderTopic = topic === 'orders/create' || topic === 'orders/cancelled';
  if (isOrderTopic) orderId = orderFacts(order).orderId;
  let outcome;
  try {
    if (topic === 'orders/create') outcome = await intakeOrderCreated(order, { source: 'webhook' });
    else if (topic === 'orders/cancelled') outcome = await intakeOrderCancelled(order, { source: 'webhook' });
    else outcome = 'ignored_topic';
  } catch (err) {
    // e.g. MongoDB down: a non-2xx makes Shopify deliver it again later.
    // A duplicate-key message can quote an email: redacted like the worker's errors.
    logLine('error', 'error', { message: redact(err?.message || err).slice(0, 200) });
    return sendWebhookStatus(res, 500);
  }

  logLine('info', outcome);
  sendWebhookStatus(res, 200);
  if (isOrderTopic) kickRewardWorker();
}
