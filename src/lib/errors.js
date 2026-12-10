// A business error carries the public `code` (one of ERROR.*) that the theme
// reads, an optional `internalReason` for the logs (never shown to the player),
// and an optional `extra` object merged into the JSON body (e.g. attempts_left,
// or an existing discount for check 3 / step 4). httpStatus is 200 for every
// business outcome; 400/500 are reserved for malformed input and crashes.
import { ERROR } from '../constants.js';

export class AppError extends Error {
  constructor(code, { internalReason = '', extra = null, httpStatus = 200 } = {}) {
    super(code);
    this.name = 'AppError';
    this.code = code;
    this.internalReason = internalReason;
    this.extra = extra;
    this.httpStatus = httpStatus;
  }
}

export const fail = (code, opts) => new AppError(code, opts);

// Convenience: a 400 malformed-request error (still a JSON body downstream).
export const badRequest = (internalReason = '') =>
  new AppError(ERROR.INVALID_PAYLOAD, { internalReason, httpStatus: 400 });
