// MongoDB connection + transaction support.
//
// The claim step wants a single transaction (insert claim + take counter slots,
// all-or-nothing). That needs a replica set. For dev-friendly local work we
// also support a standalone mongod: at boot we probe whether transactions work,
// and withTransaction() degrades to running the work WITHOUT a session when they
// don't. Uniqueness is still enforced by the unique indexes either way; the
// callers compensate by hand on failure when there is no transaction.
import mongoose from 'mongoose';
import { config } from '../config.js';
import { logger } from '../lib/logger.js';

let transactionsEnabled = false;

export function isTransactionsEnabled() {
  return transactionsEnabled;
}

async function probeTransactions() {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // A real read forces the transaction to actually start; on a standalone
      // mongod this throws "Transaction numbers are only allowed on a replica set".
      await mongoose.connection.db.collection('__mb_tx_probe').findOne({}, { session });
    });
    return true;
  } catch {
    return false;
  } finally {
    await session.endSession();
  }
}

export async function connectMongo() {
  mongoose.set('strictQuery', true);
  // autoIndex off: indexes are built explicitly in the deploy step
  // (scripts/sync-indexes.js), never implicitly at model registration.
  await mongoose.connect(config.mongo.uri, {
    dbName: config.mongo.dbName,
    autoIndex: false,
    serverSelectionTimeoutMS: 10_000,
  });

  if (config.mongo.useTransactions === true) {
    transactionsEnabled = true;
  } else if (config.mongo.useTransactions === false) {
    transactionsEnabled = false;
  } else {
    transactionsEnabled = await probeTransactions();
  }

  logger.info({
    kind: 'startup',
    msg: 'mongo connected',
    db: config.mongo.dbName,
    transactions: transactionsEnabled,
  });

  if (!transactionsEnabled && config.isProduction) {
    logger.warn({
      kind: 'startup',
      msg: 'transactions DISABLED in production — the claim step cannot be fully atomic. Use a replica set.',
    });
  }

  return mongoose.connection;
}

// Run `work(session)` inside a transaction when enabled, else `work(null)`.
export async function withTransaction(work) {
  if (!transactionsEnabled) return work(null);
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}
