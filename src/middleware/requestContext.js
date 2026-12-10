// Attaches a request id, client IP and start time, and sets the request id on
// the response header so it can be correlated with the structured log line.
import crypto from 'node:crypto';

export function requestContext(req, res, next) {
  req.ctx = {
    id: crypto.randomUUID(),
    ip: req.ip || req.socket?.remoteAddress || 'unknown',
    userAgent: req.headers['user-agent'] || '',
    startedAt: Date.now(),
  };
  res.setHeader('X-Request-Id', req.ctx.id);
  next();
}
