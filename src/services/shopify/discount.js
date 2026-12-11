// Shopify discount creation (verify step 10 + "Creating the discount").
//
// The prize product always comes from the campaign config and Shopify, NEVER
// from the request. The code is 100% off the prize variant only (client
// decision, 2026-12-11). A fixed amount equal to the price left the prize short
// of free when the shopper's market shows a different currency or local price.
// Trade-off: a basic discount has no per-order quantity cap, so every unit of
// the prize in that one order is free. The code is still single-use and locked
// to the winner. (docs: "Creating the discount".)
//
// NOTE on customer targeting: the discount is locked to the winner's Shopify
// customer (`context: { customers: { add: [gid] } }` on API 2026-10). The
// customer is found by the winner's email, or created if the email isn't in
// Shopify yet (findOrCreateCustomer). Shopify applies a customer-locked code at
// checkout once that email is entered (or on the cart if that customer is logged
// in); the storefront tells the winner to check out with the same email. If a
// given API version rejects `context`, switch CUSTOMER_FIELD below to
// 'customerSelection' with the same shape.
import crypto from 'node:crypto';
import { config } from '../../config.js';
import {
  shopifyGraphQL,
  ShopifyDefiniteError,
  ShopifyTransientError,
} from './client.js';

const CUSTOMER_FIELD = 'context'; // or 'customerSelection' on older versions

const UNAMBIGUOUS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0 O 1 I L

const variantGid = () => `gid://shopify/ProductVariant/${config.campaign.variantId}`;
const productGid = () => `gid://shopify/Product/${config.campaign.productId}`;
const numericFromGid = (gid) => String(gid || '').split('/').pop();

export function generateDiscountCode() {
  let s = '';
  for (let i = 0; i < 6; i++) s += UNAMBIGUOUS[crypto.randomInt(0, UNAMBIGUOUS.length)];
  return config.campaign.codePrefix + s;
}

// ---- prize variant (cached a few minutes) ---------------------------------
let variantCache = null; // { value, at }
const VARIANT_TTL_MS = 3 * 60 * 1000;

export async function lookupPrizeVariant() {
  if (variantCache && Date.now() - variantCache.at < VARIANT_TTL_MS) return variantCache.value;

  let value;
  if (config.shopify.mode === 'mock') {
    value = {
      price: Number(config.shopify.mockVariantPrice),
      priceStr: String(config.shopify.mockVariantPrice),
      availableForSale: true,
      productGid: productGid(),
      handle: config.campaign.productHandle,
    };
  } else {
    const query = `query($id: ID!) {
      productVariant(id: $id) {
        id
        price
        availableForSale
        product { id handle }
      }
    }`;
    const { body, requestId } = await shopifyGraphQL(query, { id: variantGid() });
    const v = body?.data?.productVariant;
    if (!v) throw new ShopifyDefiniteError('prize variant not found', { requestId });
    const price = Number(v.price);
    if (!(price > 0)) throw new ShopifyDefiniteError('prize variant price is 0/invalid', { requestId });
    if (numericFromGid(v.product?.id) !== config.campaign.productId)
      throw new ShopifyDefiniteError('prize variant belongs to a different product', { requestId });
    value = {
      price,
      priceStr: String(v.price),
      availableForSale: Boolean(v.availableForSale),
      productGid: v.product.id,
      handle: v.product.handle,
    };
  }

  variantCache = { value, at: Date.now() };
  return value;
}

// send-otp check 5 stock gate. Fails OPEN on a transient Shopify error (don't
// block a real claim on a blip; the popup already hides a sold-out variant).
export async function isPrizeInStock() {
  try {
    const v = await lookupPrizeVariant();
    return v.availableForSale;
  } catch {
    return true;
  }
}

// ---- customer -------------------------------------------------------------
function splitName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  const firstName = parts.shift() || '';
  const lastName = parts.join(' ');
  return { firstName, lastName };
}

async function findCustomerByEmail(email) {
  const query = `query($id: CustomerIdentifierInput!) {
    customerByIdentifier(identifier: $id) { id }
  }`;
  const { body } = await shopifyGraphQL(query, { id: { emailAddress: email } });
  return body?.data?.customerByIdentifier?.id || null;
}

// Find the customer by the e-mail AS TYPED (trimmed, lowercased by the caller is
// NOT applied — the winner checks out with the address they typed). Create if
// missing; never overwrite an existing customer, never write the phone.
export async function findOrCreateCustomer({ email, name }) {
  if (config.shopify.mode === 'mock') {
    const h = crypto.createHash('sha1').update(email).digest('hex').slice(0, 10);
    return `gid://shopify/Customer/mock-${h}`;
  }

  const existing = await findCustomerByEmail(email);
  if (existing) return existing;

  const { firstName, lastName } = splitName(name);
  const mutation = `mutation($input: CustomerInput!) {
    customerCreate(input: $input) {
      customer { id }
      userErrors { field message }
    }
  }`;
  const { body, requestId } = await shopifyGraphQL(mutation, {
    input: { email, firstName, lastName },
  });
  const result = body?.data?.customerCreate;
  const userErrors = result?.userErrors || [];
  if (result?.customer?.id) return result.customer.id;

  // A parallel request may have just created this customer → look it up again.
  if (userErrors.some((e) => /taken|already/i.test(e.message || ''))) {
    const again = await findCustomerByEmail(email);
    if (again) return again;
  }
  throw new ShopifyDefiniteError('customerCreate failed', { requestId, userErrors });
}

// ---- discount -------------------------------------------------------------
async function createDiscountOnce({ code, customerGid }) {
  const now = new Date();
  const startsAt = new Date(now.getTime() - 60 * 1000).toISOString(); // -1 min for clock drift
  const endsAt = new Date(now.getTime() + config.campaign.discountMinutes * 60 * 1000).toISOString();

  if (config.shopify.mode === 'mock') {
    return { discountNodeId: `gid://shopify/DiscountCodeNode/mock-${code}`, endsAt };
  }

  const input = {
    title: `${config.campaign.discountTitlePrefix} ${code}`,
    code,
    startsAt,
    endsAt,
    customerGets: {
      // 100% off, on the prize variant only: free in every market and currency.
      items: { products: { productVariantsToAdd: [variantGid()] } },
      value: { percentage: 1.0 },
    },
    [CUSTOMER_FIELD]: { customers: { add: [customerGid] } }, // only the winner can use it
    appliesOncePerCustomer: true,
    usageLimit: 1,
    combinesWith: { productDiscounts: false, orderDiscounts: false, shippingDiscounts: false },
  };

  const mutation = `mutation($basicCodeDiscount: DiscountCodeBasicInput!) {
    discountCodeBasicCreate(basicCodeDiscount: $basicCodeDiscount) {
      codeDiscountNode { id }
      userErrors { field message code }
    }
  }`;
  let body, requestId;
  try {
    ({ body, requestId } = await shopifyGraphQL(mutation, { basicCodeDiscount: input }));
  } catch (err) {
    // On a timeout/5xx the discount MAY have been created — tell the caller which
    // code to recover with via codeDiscountNodeByCode.
    if (err instanceof ShopifyTransientError) err.attemptedCode = code;
    throw err;
  }
  const result = body?.data?.discountCodeBasicCreate;
  const userErrors = result?.userErrors || [];

  if (result?.codeDiscountNode?.id) {
    return { discountNodeId: result.codeDiscountNode.id, endsAt };
  }
  const taken = userErrors.some(
    (e) => /exist|taken|duplicate/i.test(e.message || '') || /TAKEN|EXISTS/i.test(e.code || '')
  );
  const err = new ShopifyDefiniteError('discountCodeBasicCreate failed', { requestId, userErrors });
  err.codeTaken = taken;
  throw err;
}

// Create the discount, regenerating the code ONCE if Shopify says it's taken.
// Returns { code, discountNodeId, endsAt }.
export async function createDiscount({ code, customerGid, variant }) {
  if (!customerGid) throw new Error('createDiscount: customerGid is required (the code is locked to the winner)');
  try {
    const r = await createDiscountOnce({ code, customerGid, variant });
    return { code, ...r };
  } catch (err) {
    if (err instanceof ShopifyDefiniteError && err.codeTaken) {
      const code2 = generateDiscountCode();
      const r = await createDiscountOnce({ code: code2, customerGid, variant });
      return { code: code2, ...r };
    }
    throw err;
  }
}

// Recovery after a timeout/5xx: did the discount actually get created?
export async function lookupDiscountByCode(code) {
  if (config.shopify.mode === 'mock') return null;
  const query = `query($code: String!) {
    codeDiscountNodeByCode(code: $code) { id }
  }`;
  try {
    const { body } = await shopifyGraphQL(query, { code });
    return body?.data?.codeDiscountNodeByCode?.id || null;
  } catch {
    return null;
  }
}
