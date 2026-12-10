// Minimal Shopify Admin GraphQL client (global fetch, Node 18+). Pinned API
// version from config. Each call has an ~8s timeout; THROTTLED and transient
// network/5xx errors are retried with backoff. A timeout or 5xx that survives
// retries throws ShopifyTransientError so the caller can recover by looking the
// discount up with codeDiscountNodeByCode (verify step 10).
import { config } from '../../config.js';

export class ShopifyTransientError extends Error {
  constructor(message, requestId = null) {
    super(message);
    this.name = 'ShopifyTransientError';
    this.requestId = requestId;
  }
}

export class ShopifyDefiniteError extends Error {
  constructor(message, { requestId = null, userErrors = null } = {}) {
    super(message);
    this.name = 'ShopifyDefiniteError';
    this.requestId = requestId;
    this.userErrors = userErrors;
  }
}

const ENDPOINT = () =>
  `https://${config.shopify.shop}/admin/api/${config.shopify.apiVersion}/graphql.json`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function shopifyGraphQL(query, variables = {}, { timeoutMs = 8000, retries = 3 } = {}) {
  let lastErr = null;

  for (let attempt = 0; attempt < retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(ENDPOINT(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Access-Token': config.shopify.adminToken,
        },
        body: JSON.stringify({ query, variables }),
        signal: controller.signal,
      });
      const requestId = res.headers.get('x-request-id');

      // 5xx → transient, retry.
      if (res.status >= 500) {
        lastErr = new ShopifyTransientError(`Shopify ${res.status}`, requestId);
        await sleep(400 * (attempt + 1));
        continue;
      }

      const body = await res.json().catch(() => null);
      if (!body) {
        lastErr = new ShopifyTransientError('Shopify non-JSON reply', requestId);
        await sleep(400 * (attempt + 1));
        continue;
      }

      // Top-level THROTTLED → retry with backoff.
      const throttled =
        Array.isArray(body.errors) &&
        body.errors.some((e) => e?.extensions?.code === 'THROTTLED');
      if (throttled && attempt < retries - 1) {
        await sleep(600 * (attempt + 1));
        continue;
      }

      return { status: res.status, body, requestId };
    } catch (err) {
      // Abort (timeout) or network error → transient.
      lastErr = new ShopifyTransientError(
        err?.name === 'AbortError' ? 'Shopify request timed out' : `Shopify fetch failed: ${err?.message}`
      );
      await sleep(400 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastErr ?? new ShopifyTransientError('Shopify request failed');
}
