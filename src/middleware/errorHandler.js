// Safety-net error handling. Controllers normally format their own AppErrors;
// this catches body-parser failures, stray AppErrors and unexpected crashes,
// and ALWAYS replies with a JSON body (the theme turns any non-JSON reply into
// its own `bad_response`). (docs: "Requests, responses and CORS", "Error codes".)
import { ERROR } from '../constants.js';
import { AppError } from '../lib/errors.js';
import { errorBody } from '../lib/respond.js';
import { logger, requestLog } from '../lib/logger.js';

export function notFound(req, res) {
  res.status(404).json(errorBody(ERROR.INVALID_PAYLOAD));
}

// eslint-disable-next-line no-unused-vars  (Express needs the 4-arg signature)
export function errorHandler(err, req, res, next) {
  const latencyMs = req.ctx ? Date.now() - req.ctx.startedAt : null;

  // Malformed / oversized JSON body from express.json() → 400 invalid_payload.
  if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large')) {
    requestLog({
      requestId: req.ctx?.id,
      route: req.path,
      ip: req.ctx?.ip,
      userAgent: req.ctx?.userAgent,
      errorCode: ERROR.INVALID_PAYLOAD,
      internalReason: err.type,
      latencyMs,
      outcome: 'rejected',
    });
    return res.status(400).json(errorBody(ERROR.INVALID_PAYLOAD));
  }

  if (err instanceof AppError) {
    requestLog({
      requestId: req.ctx?.id,
      route: req.path,
      ip: req.ctx?.ip,
      userAgent: req.ctx?.userAgent,
      errorCode: err.code,
      internalReason: err.internalReason,
      latencyMs,
      outcome: 'error',
    });
    return res.status(err.httpStatus ?? 200).json(errorBody(err.code, err.extra));
  }

  // Unexpected crash → 500 server_error, JSON body.
  logger.error({
    kind: 'crash',
    request_id: req.ctx?.id,
    route: req.path,
    message: err?.message,
    stack: err?.stack,
    latency_ms: latencyMs,
  });
  return res.status(500).json(errorBody(ERROR.SERVER_ERROR));
}
