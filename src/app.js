// Express app factory. Middleware order matters:
//   cors -> requestContext -> [Shopify webhook] -> coarse rate limit -> body parser -> routes
// CORS is first (before the body parser and rate limiters) so every reply,
// including 400/429/500, carries the CORS headers. (docs: "Requests, responses
// and CORS".) The Shopify webhook sits before the rate limiter and the JSON
// parser: its signature covers the RAW body, and Shopify's deliveries must not
// be rate limited (it deletes a subscription that keeps failing).
import express from 'express';
import mongoose from 'mongoose';
import { config } from './config.js';
import { cors } from './middleware/cors.js';
import { requestContext } from './middleware/requestContext.js';
import { coarseRateLimit } from './middleware/coarseRateLimit.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';
import { isTransactionsEnabled } from './db/connect.js';
import mysteryBoxRoutes from './routes/mysteryBox.js';
import { shopifyWebhook } from './controllers/shopifyWebhook.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  // Correct client IP behind a proxy/CDN, or per-IP rate limits key on the wrong IP.
  app.set('trust proxy', config.server.trustProxy);

  app.use(cors);
  app.use(requestContext);
  app.post('/webhooks/shopify', express.raw({ type: () => true, limit: '2mb' }), shopifyWebhook);
  app.use(coarseRateLimit);
  app.use(express.json({ limit: '16kb' }));

  // Liveness/readiness. A failing /health is on the alert list.
  app.get('/health', (req, res) => {
    const dbUp = mongoose.connection.readyState === 1;
    res.status(dbUp ? 200 : 503).json({
      ok: dbUp,
      db: dbUp ? 'up' : 'down',
      transactions: isTransactionsEnabled(),
      campaign: config.campaign.id,
    });
  });

  app.use('/mystery-box', mysteryBoxRoutes);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
