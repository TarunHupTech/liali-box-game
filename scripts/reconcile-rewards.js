// Operator tool for the next-order reward: re-read orders updated in the last
// N hours from the Shopify Admin API (newest first), feed them through the same
// intake as the webhooks, then run the reward worker once. For catching up
// after a long outage (the server's own reconciliation only looks back
// MB_REWARD_RECONCILE_LOOKBACK_HOURS and reads at most 20 pages per run). Safe
// to repeat: stored orders are duplicates.
//
//   npm run reconcile-rewards                          look back MB_REWARD_RECONCILE_LOOKBACK_HOURS (48)
//   npm run reconcile-rewards -- --hours 72            look back 72 hours (max 1400: read_orders sees 60 days)
//   npm run reconcile-rewards -- --max-pages 500       read up to 500 pages of 100 orders (default 200)
//
// When the page cap is reached it says so and prints the updated_at range of
// the orders it did NOT read (the oldest of the window); run it again with a
// larger --max-pages to cover them.
//
// Touches the LIVE database and Shopify (creates codes, sends emails): only
// the operator runs it, on purpose.
import mongoose from 'mongoose';
import { assertConfig, config } from '../src/config.js';
import { connectMongo } from '../src/db/connect.js';
import { verifyIndexes } from '../src/db/syncIndexes.js';
import { reconcileRecentOrders } from '../src/services/rewards/reconcile.js';
import { runOnce } from '../src/services/rewards/worker.js';

const DEFAULT_MAX_PAGES = 200; // 20,000 orders
const OPTIONS = new Set(['--hours', '--max-pages']);

function parseArgs(argv) {
  const out = { hours: config.reward.reconcileLookbackHours, maxPages: DEFAULT_MAX_PAGES };
  for (let i = 0; i < argv.length; i += 2) {
    if (!OPTIONS.has(argv[i])) throw new Error(`Unknown option "${argv[i]}". Use --hours N and/or --max-pages N.`);
    const n = Number(argv[i + 1]);
    if (argv[i] === '--hours') {
      if (!(Number.isFinite(n) && n >= 1 && n <= 1400)) throw new Error('--hours must be a number from 1 to 1400');
      out.hours = n;
    } else {
      if (!(Number.isInteger(n) && n >= 1 && n <= 10000)) throw new Error('--max-pages must be a whole number from 1 to 10000');
      out.maxPages = n;
    }
  }
  return out;
}

async function main() {
  const { hours, maxPages } = parseArgs(process.argv.slice(2));
  assertConfig();
  if (!config.reward.enabled) throw new Error('MB_REWARD_ENABLED is not true: nothing to reconcile.');
  if (config.shopify.mode === 'mock') throw new Error('MB_SHOPIFY_MODE=mock: reconciliation needs the live Admin API.');

  await connectMongo();
  try {
    // The unique indexes are the one-reward rules: never write without them.
    const missing = await verifyIndexes();
    if (missing.length) throw new Error(`Missing unique indexes: ${missing.join(', ')}. Run "npm run sync-indexes" first.`);

    const summary = await reconcileRecentOrders({ hours, maxPages });
    await runOnce(); // also waits for a run the reconcile itself started
    console.log(JSON.stringify({ hours, max_pages: maxPages, ...summary }, null, 2));
    if (summary.capped) {
      console.warn(
        `\nWARNING: stopped at the page cap (${summary.pages} pages, ${summary.scanned} orders, newest first).\n` +
          `Orders last updated between ${summary.not_read_from} and ${summary.not_read_to} were NOT read.\n` +
          `Run again with a larger --max-pages (e.g. --max-pages ${maxPages * 2}) to cover them.`
      );
    }
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
