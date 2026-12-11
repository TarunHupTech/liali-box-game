// Shopify side of the next-order reward: create the 10% code, look it up by
// code, switch it off. Field names follow the pinned Admin API (2026-10).
//
// shopifyGraphQL only retries 5xx / network / THROTTLED and hands back
// {status, body} without judging it, so every function here checks the HTTP
// status, top-level `errors`, `data` and `userErrors` itself. Two kinds of
// failure matter to the worker:
//   - ShopifyTransientError: the outcome is unknown (timeout, 5xx, a top-level
//     error on a mutation, which Shopify says may still have saved). The worker
//     looks the code up before trying again, so a retry never makes a second
//     discount.
//   - ShopifyDefiniteError: Shopify answered and refused (4xx, userErrors).
// Unlike lookupDiscountByCode in discount.js, the lookup here never swallows
// an error: a wrong "not found" would create duplicates or skip a switch-off.
//
// Mock mode (dev only) never calls Shopify.
import crypto from 'node:crypto';
import { config } from '../../config.js';
import { shopifyGraphQL, ShopifyDefiniteError, ShopifyTransientError } from './client.js';

const UNAMBIGUOUS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0 O 1 I L

// The exact duplicate-code error is not documented, so be broad here and let
// the caller confirm by looking the code up.
const TAKEN_CODES = new Set(['TAKEN', 'DUPLICATE', 'IMPLICIT_DUPLICATE']);

const isMock = () => config.shopify.mode === 'mock';

const topErrors = (body) =>
  Array.isArray(body?.errors) ? body.errors : body?.errors ? [{ message: String(body.errors) }] : [];

const firstMessage = (errors) => String(errors[0]?.message || 'error').slice(0, 200);

export function generateRewardCode() {
  let s = '';
  for (let i = 0; i < 6; i++) s += UNAMBIGUOUS[crypto.randomInt(0, UNAMBIGUOUS.length)];
  return config.reward.codePrefix + s;
}

// Shown to staff (and possibly buyers), so no internal wording. Ending with the
// order name lets a retry recognise its own discount (see isOwnRewardDiscount).
export function rewardTitle(orderName) {
  return `${config.reward.titlePrefix} ${config.reward.percent}% · ${orderName}`;
}

export function isOwnRewardDiscount(discount, orderName) {
  return Boolean(
    discount && typeof discount.title === 'string' && orderName && discount.title.endsWith(`· ${orderName}`)
  );
}

// ---- create ----------------------------------------------------------------
const CREATE = `mutation RewardDiscountCreate($input: DiscountCodeBasicInput!) {
  discountCodeBasicCreate(basicCodeDiscount: $input) {
    codeDiscountNode { id }
    userErrors { field code message }
  }
}`;

function looksTaken(e) {
  if (TAKEN_CODES.has(String(e?.code || ''))) return true;
  const field = Array.isArray(e?.field) ? e.field : [];
  return field.length > 0 && field[field.length - 1] === 'code';
}

// Returns { discountNodeId }. Throws ShopifyTransientError when the outcome is
// unknown, ShopifyDefiniteError (with codeTaken) when Shopify refused.
export async function createRewardDiscount({ code, customerGid, orderName, endsAt }) {
  if (!customerGid) throw new Error('createRewardDiscount: customerGid is required (the code is locked to the customer)');
  if (isMock()) return { discountNodeId: `gid://shopify/DiscountCodeNode/mock-${code}` };

  const percent = config.reward.percent;
  const input = {
    title: rewardTitle(orderName),
    code,
    startsAt: new Date(Date.now() - 60_000).toISOString(), // in the past, so ACTIVE at once (clock drift)
    endsAt: new Date(endsAt).toISOString(),
    customerGets: { value: { percentage: percent / 100 }, items: { all: true } }, // whole order
    context: { customers: { add: [customerGid] } }, // @oneOf input: customers only
    appliesOncePerCustomer: true,
    usageLimit: 1,
    combinesWith: { productDiscounts: false, orderDiscounts: false, shippingDiscounts: false },
  };

  const { status, body, requestId } = await shopifyGraphQL(CREATE, { input }); // transient errors propagate
  if (status >= 400) throw new ShopifyDefiniteError(`discountCodeBasicCreate HTTP ${status}`, { requestId });

  const result = body?.data?.discountCodeBasicCreate;
  if (!result) {
    // A top-level error on a mutation can still have saved the discount.
    const errors = topErrors(body);
    throw new ShopifyTransientError(
      `discountCodeBasicCreate: ${errors.length ? firstMessage(errors) : 'no data'}`,
      requestId
    );
  }

  const userErrors = Array.isArray(result.userErrors) ? result.userErrors : [];
  if (userErrors.length) {
    const err = new ShopifyDefiniteError(
      `discountCodeBasicCreate userErrors: ${userErrors.map((e) => e?.code || e?.message).join(', ').slice(0, 200)}`,
      { requestId, userErrors }
    );
    err.codeTaken = userErrors.some(looksTaken);
    throw err;
  }

  const id = result.codeDiscountNode?.id;
  if (!id) throw new ShopifyTransientError('discountCodeBasicCreate: no id and no userErrors', requestId);
  return { discountNodeId: id };
}

// ---- look up by code ----------------------------------------------------------
const LOOKUP = `query RewardDiscount($code: String!) {
  codeDiscountNodeByCode(code: $code) {
    id
    codeDiscount {
      __typename
      ... on DiscountCodeBasic { title status endsAt asyncUsageCount }
    }
  }
}`;

// { id, title, status, endsAt, usage } or null when no basic code discount has
// this code (codes are case-insensitive). usage = asyncUsageCount, which can lag.
export async function getRewardDiscount(code) {
  if (isMock()) return null;

  const { status, body, requestId } = await shopifyGraphQL(LOOKUP, { code });
  if (status >= 400) throw new ShopifyDefiniteError(`codeDiscountNodeByCode HTTP ${status}`, { requestId });
  const errors = topErrors(body);
  if (errors.length) throw new ShopifyDefiniteError(`codeDiscountNodeByCode: ${firstMessage(errors)}`, { requestId });
  if (!body?.data || !('codeDiscountNodeByCode' in body.data))
    throw new ShopifyTransientError('codeDiscountNodeByCode: no data', requestId);

  const node = body.data.codeDiscountNodeByCode;
  if (!node || node.codeDiscount?.__typename !== 'DiscountCodeBasic') return null;
  const d = node.codeDiscount;
  return {
    id: node.id,
    title: d.title ?? '',
    status: d.status ?? null,
    endsAt: d.endsAt ?? null,
    usage: Number(d.asyncUsageCount) || 0,
  };
}

// ---- switch off -----------------------------------------------------------------
const DEACTIVATE = `mutation RewardDiscountDeactivate($id: ID!) {
  discountCodeDeactivate(id: $id) {
    codeDiscountNode { id codeDiscount { ... on DiscountCodeBasic { status endsAt } } }
    userErrors { field code message }
  }
}`;

// Sets the code's endsAt to now (status EXPIRED); reversible in the admin.
export async function deactivateDiscount(nodeId) {
  if (isMock()) return { status: 'EXPIRED' };

  const { status, body, requestId } = await shopifyGraphQL(DEACTIVATE, { id: nodeId });
  if (status >= 400) throw new ShopifyDefiniteError(`discountCodeDeactivate HTTP ${status}`, { requestId });
  const errors = topErrors(body);
  if (errors.length) throw new ShopifyDefiniteError(`discountCodeDeactivate: ${firstMessage(errors)}`, { requestId });
  const result = body?.data?.discountCodeDeactivate;
  if (!result) throw new ShopifyDefiniteError('discountCodeDeactivate: no data', { requestId });
  const userErrors = Array.isArray(result.userErrors) ? result.userErrors : [];
  if (userErrors.length)
    throw new ShopifyDefiniteError(
      `discountCodeDeactivate userErrors: ${userErrors.map((e) => e?.code || e?.message).join(', ').slice(0, 200)}`,
      { requestId, userErrors }
    );
  return { status: result.codeDiscountNode?.codeDiscount?.status ?? null };
}
