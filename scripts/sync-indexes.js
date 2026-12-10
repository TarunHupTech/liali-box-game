// Deploy step: build/refresh all indexes, then exit. Run once per deploy:
//   npm run sync-indexes
import mongoose from 'mongoose';
import { assertConfig } from '../src/config.js';
import { connectMongo } from '../src/db/connect.js';
import { syncIndexes, verifyIndexes } from '../src/db/syncIndexes.js';

async function main() {
  assertConfig();
  await connectMongo();
  const report = await syncIndexes();
  const missing = await verifyIndexes();
  console.log(JSON.stringify({ indexes: report, missing }, null, 2));
  await mongoose.disconnect();
  if (missing.length) {
    console.error('Some required unique indexes are missing:', missing);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
