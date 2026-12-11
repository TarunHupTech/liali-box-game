// Entry point: validate config, connect, ensure indexes, then listen. Fails
// fast on any misconfiguration. After listening it starts the next-order
// reward worker (a no-op while MB_REWARD_ENABLED is off).
import mongoose from 'mongoose';
import { assertConfig, config } from './config.js';
import { connectMongo } from './db/connect.js';
import { syncIndexes, verifyIndexes } from './db/syncIndexes.js';
import { loadDisposableDomains } from './lib/disposableDomains.js';
import { createApp } from './app.js';
import { logger } from './lib/logger.js';
import { startRewardWorker } from './services/rewards/worker.js';

async function main() {
  assertConfig();
  const disposableCount = loadDisposableDomains();
  await connectMongo();

  // Indexes: build them in dev for convenience; in production they must already
  // exist (run `npm run sync-indexes` in the deploy step). A missing unique
  // index silently removes the one-prize rule, so we refuse to serve without it.
  if (!config.isProduction) await syncIndexes();
  const missing = await verifyIndexes();
  if (missing.length) {
    if (config.isProduction) {
      throw new Error(
        `Missing required unique indexes: ${missing.join(', ')}. Run "npm run sync-indexes" before starting.`
      );
    }
    logger.warn({ kind: 'startup', msg: 'indexes still missing after sync', missing });
  }

  const app = createApp();
  const server = app.listen(config.server.port, () => {
    logger.info({
      kind: 'startup',
      msg: 'listening',
      port: config.server.port,
      env: config.env,
      shopify_mode: config.shopify.mode,
      email_mode: config.email.mode,
      disposable_domains: disposableCount,
      reward_enabled: config.reward.enabled,
    });
    startRewardWorker(); // logs only when the reward is switched on
  });

  async function shutdown(signal) {
    logger.info({ kind: 'shutdown', signal });
    server.close();
    await mongoose.disconnect().catch(() => {});
    process.exit(0);
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.error({ kind: 'startup_fatal', message: err?.message, stack: err?.stack });
  process.exit(1);
});
