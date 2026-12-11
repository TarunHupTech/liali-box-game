// Reconciliation for the next-order reward. Shopify does not promise webhook
// delivery: retries stop after ~4 hours, and 8 failures in a row delete an
// API-created subscription (e.g. while the public URL is down). So every
// MB_REWARD_RECONCILE_MINUTES this re-reads recently UPDATED orders from the
// Admin API and feeds them through the same idempotent intake as the webhooks:
// a missed orders/create, orders/cancelled or a used reward code is caught
// within one interval, and orders already stored are duplicates (no-ops).
// Needs the read_orders scope. Only the last 60 days of orders are visible.
//
// Orders are read NEWEST first (sortKey UPDATED_AT, reverse): the most recent
// orders are the ones whose webhook is most likely still missing, so when a run
// hits its page cap it is the OLDEST orders of the window that are not read
// (logged as outcome "capped" with that updated_at range). The timer run reads
// at most 20 pages (2,000 orders); scripts/reconcile-rewards.js takes
// --max-pages for a bigger catch-up.
import { config } from '../../config.js';
import { shopifyGraphQL, ShopifyDefiniteError } from '../shopify/client.js';
import { logger } from '../../lib/logger.js';
import { gidTail, intakeOrderCreated, intakeOrderCancelled } from './intake.js';
import { kickRewardWorker } from './worker.js';

const PAGE_SIZE = 100;
export const DEFAULT_MAX_PAGES = 20; // per timer run: 2,000 orders
const MAX_PACE_MS = 10_000;

const QUERY = `query RewardReconcile($first: Int!, $after: String, $query: String!) {
  orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT, reverse: true) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name createdAt updatedAt cancelledAt test email
      totalPriceSet { shopMoney { amount currencyCode } }
      customer { id defaultEmailAddress { emailAddress } }
      customAttributes { key value }
      discountCodes
    }
  }
}`;

const short = (m) => String(m ?? '').slice(0, 200);

// Pure: a GraphQL Order node in the webhook (REST) shape that intake reads.
export function orderNodeToPayload(node) {
  const n = node && typeof node === 'object' ? node : {};
  return {
    id: gidTail(n.id, 'Order'),
    admin_graphql_api_id: n.id,
    name: n.name,
    created_at: n.createdAt,
    cancelled_at: n.cancelledAt,
    test: n.test,
    total_price: n.totalPriceSet?.shopMoney?.amount,
    currency: n.totalPriceSet?.shopMoney?.currencyCode,
    email: n.email,
    customer: n.customer
      ? {
          id: gidTail(n.customer.id, 'Customer'),
          admin_graphql_api_id: n.customer.id,
          email: n.customer.defaultEmailAddress?.emailAddress ?? null,
        }
      : null,
    note_attributes: (Array.isArray(n.customAttributes) ? n.customAttributes : [])
      .filter(Boolean)
      .map((a) => ({ name: a.key, value: a.value })),
    discount_codes: (Array.isArray(n.discountCodes) ? n.discountCodes : []).map((code) => ({ code })),
  };
}

// Shopify meters GraphQL by query cost. If the last reply says the bucket is
// lower than this query costs, wait for it to refill (bounded) instead of
// being throttled on the next page.
async function paceByCost(body) {
  const cost = body?.extensions?.cost;
  const status = cost?.throttleStatus;
  const need = Number(cost?.requestedQueryCost);
  const have = Number(status?.currentlyAvailable);
  const rate = Number(status?.restoreRate);
  if (!(need > 0) || !(rate > 0) || !Number.isFinite(have) || have >= need) return;
  const ms = Math.min(MAX_PACE_MS, Math.ceil(((need - have) / rate) * 1000));
  await new Promise((r) => setTimeout(r, ms));
}

// One pass over the orders updated in the last `hours`, newest first, at most
// `maxPages` pages. Returns the summary; when capped, `not_read_from` ..
// `not_read_to` is the updated_at range of the orders that were not read.
// Throws ShopifyDefiniteError when Shopify refuses (e.g. 403: read_orders
// missing or not approved yet) and ShopifyTransientError on timeouts/5xx.
export async function reconcileRecentOrders({
  hours = config.reward.reconcileLookbackHours,
  maxPages = DEFAULT_MAX_PAGES,
} = {}) {
  const startedAt = Date.now();
  const since = new Date(startedAt - hours * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const search = `updated_at:>='${since}'`;

  let after = null;
  let pages = 0;
  let scanned = 0;
  let queued = 0;
  let marked = 0;
  let capped = false;
  let warnedPartial = false;
  let oldestRead = null; // ms: the oldest updatedAt read so far (the last one, newest first)

  for (;;) {
    if (pages >= maxPages) {
      capped = true;
      break;
    }
    const { status, body, requestId } = await shopifyGraphQL(QUERY, { first: PAGE_SIZE, after, query: search });
    pages++;
    if (status >= 400) {
      throw new ShopifyDefiniteError(
        status === 403
          ? 'orders query refused (HTTP 403): read_orders scope missing or not approved yet'
          : `orders query failed (HTTP ${status})`,
        { requestId }
      );
    }
    const errors = Array.isArray(body?.errors) ? body.errors : body?.errors ? [{ message: String(body.errors) }] : [];
    const orders = body?.data?.orders;
    if (!orders) {
      throw new ShopifyDefiniteError(`orders query returned no data: ${short(errors[0]?.message || 'empty reply')}`, {
        requestId,
      });
    }
    // Without protected customer data the email fields come back null with an
    // error entry while the rest of the data is there: use it.
    if (errors.length && !warnedPartial) {
      warnedPartial = true;
      logger.warn({ kind: 'reward_reconcile', outcome: 'partial_data', message: short(errors[0]?.message) });
    }

    for (const node of Array.isArray(orders.nodes) ? orders.nodes : []) {
      if (!node) continue;
      scanned++;
      const updated = Date.parse(node.updatedAt);
      if (Number.isFinite(updated) && (oldestRead === null || updated < oldestRead)) oldestRead = updated;
      const payload = orderNodeToPayload(node);
      if ((await intakeOrderCreated(payload, { source: 'reconcile' })) === 'queued') queued++;
      if (payload.cancelled_at) {
        const r = await intakeOrderCancelled(payload, { source: 'reconcile' });
        if (r === 'marked' || r === 'stored_cancelled') marked++;
      }
    }

    if (!orders.pageInfo?.hasNextPage || !orders.pageInfo?.endCursor) break;
    after = orders.pageInfo.endCursor;
    await paceByCost(body);
  }

  const oldest = oldestRead === null ? null : new Date(oldestRead).toISOString();
  const summary = { scanned, queued, marked, pages, capped, since, oldest_read: oldest };
  if (capped) {
    // Newest first, so what is missing is the older end of the window: orders
    // last updated from `since` up to the oldest one read (same second included).
    summary.not_read_from = since;
    summary.not_read_to = oldest || new Date(startedAt).toISOString();
  }
  summary.latency_ms = Date.now() - startedAt;
  if (capped) logger.warn({ kind: 'reward_reconcile', outcome: 'capped', ...summary });
  else logger.info({ kind: 'reward_reconcile', outcome: 'ok', ...summary });
  if (queued || marked) kickRewardWorker();
  return summary;
}

// The timer entry point: single-flight, logs failures, never throws.
let running = null;

export function reconcileSafe() {
  if (running) return running;
  running = (async () => {
    try {
      return await reconcileRecentOrders();
    } catch (err) {
      logger.warn({ kind: 'reward_reconcile', outcome: 'failed', message: short(err?.message || err) });
      return null;
    } finally {
      running = null;
    }
  })();
  return running;
}
