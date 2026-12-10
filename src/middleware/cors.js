// CORS, hand-rolled so we control it exactly (no credentials, exact-match
// origins). MUST be mounted before the body parser and the rate limiters so
// that 400/429/500 replies also carry the headers — otherwise the browser hides
// the reply and the theme shows "Network error". (docs: "Requests, responses
// and CORS".)
import { config } from '../config.js';

const allowed = new Set(
  config.isProduction
    ? config.cors.productionOrigins
    : [...config.cors.productionOrigins, ...config.cors.devOrigins]
);

export function cors(req, res, next) {
  const origin = req.headers.origin;

  // Vary on Origin regardless, so caches don't mix allowed/disallowed replies.
  res.setHeader('Vary', 'Origin');

  if (origin && allowed.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    // No Access-Control-Allow-Credentials — we never use cookies/auth headers.
  }

  // Preflight: answer and stop.
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  next();
}
