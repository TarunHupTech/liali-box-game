// Operator tool: create or repair the two Shopify webhook subscriptions the
// next-order reward needs (orders/create, orders/cancelled), pointing at
// ${MB_PUBLIC_URL}/webhooks/shopify. Re-run it after the public URL changes, or
// after Shopify deleted a subscription that kept failing (8 failures in a row).
//
//   npm run register-webhooks                 create / repair, then print the result
//   npm run register-webhooks -- --dry-run    only print what it would do
//   npm run register-webhooks -- --delete     remove this app's subscriptions for these topics
//
// Subscriptions made here are signed with the app's client secret ("API secret
// key"), which goes into SHOPIFY_WEBHOOK_SECRET (never the shpat_ token); the
// script refuses to run while that is empty (--dry-run only warns). The
// payload's API version is the app's "Webhooks API version" setting, not the
// request URL, so a mismatch with SHOP_API_VERSION is reported. Talks to the
// LIVE Admin API; never touches MongoDB.
import { assertConfig, config } from '../src/config.js';
import { shopifyGraphQL } from '../src/services/shopify/client.js';

const TOPICS = [
  { topic: 'ORDERS_CREATE', name: 'mystery-box-orders-create' },
  { topic: 'ORDERS_CANCELLED', name: 'mystery-box-orders-cancelled' },
];

const LIST = `query {
  webhookSubscriptions(first: 50, topics: [ORDERS_CREATE, ORDERS_CANCELLED]) {
    nodes { id topic uri format name apiVersion { handle } }
  }
}`;
const CREATE = `mutation($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) {
    webhookSubscription { id topic uri name apiVersion { handle } }
    userErrors { field message }
  }
}`;
const UPDATE = `mutation($id: ID!, $sub: WebhookSubscriptionInput!) {
  webhookSubscriptionUpdate(id: $id, webhookSubscription: $sub) {
    webhookSubscription { id topic uri name apiVersion { handle } }
    userErrors { field message }
  }
}`;
const DELETE = `mutation($id: ID!) {
  webhookSubscriptionDelete(id: $id) { deletedWebhookSubscriptionId userErrors { field message } }
}`;
const PLAN = `query { shop { plan { publicDisplayName } } }`;

class AccessDenied extends Error {}

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function gql(query, variables = {}) {
  const { status, body } = await shopifyGraphQL(query, variables);
  const errors = Array.isArray(body?.errors) ? body.errors : body?.errors ? [{ message: String(body.errors) }] : [];
  if (status === 403 || errors.some((e) => e?.extensions?.code === 'ACCESS_DENIED'))
    throw new AccessDenied(errors[0]?.message || `HTTP ${status}`);
  if (status >= 400 || errors.length || !body?.data)
    throw new Error(`Shopify refused: ${errors[0]?.message || `HTTP ${status}`}`);
  return body.data;
}

function checkUserErrors(result, what) {
  const userErrors = result?.userErrors || [];
  if (userErrors.length) {
    throw new Error(`${what} failed: ${userErrors.map((e) => `${(e.field || []).join('.')} ${e.message}`.trim()).join('; ')}`);
  }
  return result;
}

// Best effort: which plan the store is on (order emails need protected customer data level 2).
async function printPlan() {
  let plan = '(could not read)';
  try {
    plan = (await gql(PLAN))?.shop?.plan?.publicDisplayName || plan;
  } catch {
    // ignored: informational only
  }
  console.log(`Store plan: ${plan}`);
  console.log(
    'Note: order emails only arrive in webhooks with protected customer data level 2. For an app created in the\n' +
      'Shopify admin that needs a store plan that includes it (e.g. Grow or higher); without it the code cannot be emailed.'
  );
}

function printTable(rows) {
  const head = { topic: 'TOPIC', action: 'ACTION', uri: 'URI', version: 'API VERSION' };
  const all = [head, ...rows];
  const w = (k) => Math.max(...all.map((r) => String(r[k] ?? '').length));
  const line = (r) =>
    [r.topic, r.action, r.uri, r.version].map((v, i) => String(v ?? '').padEnd(w(['topic', 'action', 'uri', 'version'][i]))).join('  ');
  console.log('');
  for (const r of all) console.log(line(r));
  console.log('');
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const remove = args.includes('--delete');
  const unknown = args.filter((a) => a !== '--dry-run' && a !== '--delete');
  if (unknown.length) fail(`Unknown option(s): ${unknown.join(' ')}. Use --dry-run and/or --delete.`);

  assertConfig();
  if (config.shopify.mode === 'mock') fail('MB_SHOPIFY_MODE=mock: webhooks need the live Admin API. Refusing to run.');
  // The key must be in place (and deployed) BEFORE the subscriptions exist:
  // once the reward is on, every delivery the backend cannot verify gets 401,
  // and Shopify deletes a subscription after ~8 failures in a row (~4 hours).
  if (!config.webhooks.secrets.length) {
    const msg =
      'SHOPIFY_WEBHOOK_SECRET is empty. Set it to the app\'s client secret ("API secret key", never the shpat_\n' +
      'token) here AND on the deployed backend before creating the webhooks: once the reward is on, deliveries\n' +
      'the backend cannot verify get 401 and Shopify deletes the subscription after ~8 failures (~4 hours).';
    if (!dryRun) fail(`${msg}\nRefusing to run (--dry-run only warns).`);
    console.warn(`WARNING: ${msg}`);
  }
  const base = config.webhooks.publicUrl;
  if (!/^https:\/\/[^/\s]+/i.test(base))
    fail(
      'MB_PUBLIC_URL must be set to the backend\'s permanent public https origin (e.g. https://mb-api.example.com).\n' +
        'Shopify only delivers webhooks over HTTPS.'
    );
  const callback = `${base}/webhooks/shopify`;

  console.log(`Shop ${config.shopify.shop} · API ${config.shopify.apiVersion} · callback ${callback}${dryRun ? ' · DRY RUN' : ''}`);
  await printPlan();

  const subs = (await gql(LIST))?.webhookSubscriptions?.nodes || [];
  const rows = [];
  const warnings = [];

  if (remove) {
    for (const s of subs) {
      if (!dryRun) checkUserErrors((await gql(DELETE, { id: s.id })).webhookSubscriptionDelete, `delete ${s.topic}`);
      rows.push({ topic: s.topic, action: dryRun ? 'would delete' : 'deleted', uri: s.uri, version: s.apiVersion?.handle });
    }
    if (!subs.length) console.log('No subscriptions of this app for these topics.');
  } else {
    for (const { topic, name } of TOPICS) {
      const mine = subs.filter((s) => s.topic === topic);
      const primary = mine.find((s) => s.uri === callback) || mine[0] || null;
      const sub = { uri: callback, format: 'JSON', name };

      if (!primary) {
        if (dryRun) {
          rows.push({ topic, action: 'would create', uri: callback, version: '' });
        } else {
          const r = checkUserErrors((await gql(CREATE, { topic, sub })).webhookSubscriptionCreate, `create ${topic}`);
          const ws = r.webhookSubscription || {};
          rows.push({ topic, action: 'created', uri: ws.uri ?? callback, version: ws.apiVersion?.handle });
        }
      } else if (primary.uri === callback && primary.format === 'JSON') {
        rows.push({ topic, action: 'kept', uri: primary.uri, version: primary.apiVersion?.handle });
      } else {
        // Points elsewhere (old URL) or not JSON: repoint it instead of adding a second one.
        if (dryRun) {
          rows.push({ topic, action: `would update (was ${primary.uri}, ${primary.format})`, uri: callback, version: primary.apiVersion?.handle });
        } else {
          const r = checkUserErrors((await gql(UPDATE, { id: primary.id, sub })).webhookSubscriptionUpdate, `update ${topic}`);
          const ws = r.webhookSubscription || {};
          rows.push({ topic, action: 'updated', uri: ws.uri ?? callback, version: ws.apiVersion?.handle ?? primary.apiVersion?.handle });
        }
      }

      for (const extra of mine.filter((s) => s !== primary)) {
        rows.push({ topic, action: 'extra (left as is)', uri: extra.uri, version: extra.apiVersion?.handle });
        warnings.push(
          `${topic} has an extra subscription to ${extra.uri}: Shopify delivers to every one. ` +
            'Remove them all with --delete, then run again without it.'
        );
      }
    }
  }

  printTable(rows);
  const versions = new Set(rows.map((r) => r.version).filter((v) => v && v !== config.shopify.apiVersion));
  for (const v of versions) {
    warnings.push(
      `Some subscriptions deliver payloads in API version ${v}, but SHOP_API_VERSION is ${config.shopify.apiVersion}. ` +
        'Payloads follow the app\'s "Webhooks API version" setting, not the URL: set it to the same version in the ' +
        'Dev Dashboard / app configuration.'
    );
  }
  for (const w of warnings) console.warn(`WARNING: ${w}`);
  if (dryRun) console.log('Dry run: nothing was changed.');
}

main().catch((err) => {
  if (err instanceof AccessDenied) {
    console.error(
      `Shopify refused (403 / ACCESS_DENIED): ${String(err.message).slice(0, 200)}\n\n` +
        'Order webhooks need the read_orders scope:\n' +
        '  1. Add read_orders to the app\'s Admin API scopes and release a new app version.\n' +
        '  2. In the Shopify admin, approve "New access requested" for the app.\n' +
        '  The access token stays the same; then run this again.\n\n' +
        'Alternative: create the two webhooks (Order creation, Order cancellation; JSON; API version\n' +
        `${config.shopify.apiVersion}) in Settings › Notifications › Webhooks with the URL above, and put the signing key\n` +
        'shown on that page into SHOPIFY_WEBHOOK_SECRET. This script cannot see or repair those.\n' +
        'Reconciliation (MB_REWARD_RECONCILE_MINUTES) still needs read_orders; set it to 0 without it.'
    );
    process.exit(1);
  }
  console.error(err?.message || err);
  process.exit(1);
});
