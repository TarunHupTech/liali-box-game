// Single place that shapes every JSON reply, so success and failure always look
// the same to the theme: an `ok` boolean, and on failure an `error` code (plus
// any extra fields). Business outcomes are 200; only malformed input (400) and
// crashes (500) differ, and they still carry a JSON body.
export function okBody(data = {}) {
  return { ok: true, ...data };
}

export function errorBody(code, extra = null) {
  return { ok: false, error: code, ...(extra || {}) };
}

export function sendOk(res, data = {}) {
  return res.status(200).json(okBody(data));
}

export function sendError(res, appError) {
  const status = appError.httpStatus ?? 200;
  return res.status(status).json(errorBody(appError.code, appError.extra));
}

// Shopify webhooks: Shopify reads only the HTTP status (2xx = delivered,
// anything else = retry later), so the body is just {ok}.
export function sendWebhookStatus(res, status) {
  return res.status(status).json({ ok: status >= 200 && status < 300 });
}
