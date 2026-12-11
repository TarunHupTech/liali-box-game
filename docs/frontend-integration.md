# Mystery Box — Frontend Integration Guide

How the Christmas Mystery Box popup talks to the backend. Two endpoints: one
sends a one-time code by email, the other verifies the code and returns a
discount code that makes the prize free for that winner.

> This is the practical integration guide (what the running API actually does).
> The formal contract lives in the theme repo at
> `docs/mystery-box-api.md` — if the two ever disagree, that file wins; tell the
> backend owner so both get fixed.

---

## 1. Basics

| | |
|---|---|
| **Base URL** | `{API_BASE_URL}` — provided after deploy. Local theme dev: `http://localhost:8080` |
| **Endpoints** | `POST {API_BASE_URL}/mystery-box/send-otp`<br>`POST {API_BASE_URL}/mystery-box/verify-otp-and-claim`<br>`POST {API_BASE_URL}/mystery-box/record-loss` (next-order reward, §11) |
| **Content-Type** | `application/json` (request and response) |
| **Auth / cookies** | None. Do **not** send credentials, cookies, or `Authorization`. |
| **CORS** | Exact-origin allow-list. Your page's origin must be on it. |

**Allowed origins** (requests from any other origin are blocked by the browser):

- Production: `https://lialijewellery.com`, `https://www.lialijewellery.com`, `https://lialijewellery.myshopify.com`
- Theme dev (non-prod only): `http://localhost:9292`, `http://127.0.0.1:9292`

If you test from another origin (e.g. a different port), ask backend to add it.

### ⚠️ Read `ok`, not the HTTP status

Almost everything comes back as **HTTP 200** with a JSON body — including
expected failures like a wrong code or rate limiting. Branch on the JSON, never
on the status code:

- Success → `{ "ok": true, ... }`
- Expected failure → `{ "ok": false, "error": "<code>", ... }` (still HTTP 200)
- **400** → malformed request body (a bug in the frontend payload): `{ "ok": false, "error": "invalid_payload" }`
  (a well-formed body with the wrong `product_id` / `variant_id` / `shop` is the same error with HTTP **200**)
- **500** → server crash: `{ "ok": false, "error": "server_error" }`

```js
const res = await fetch(`${API_BASE_URL}/mystery-box/send-otp`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
});
const data = await res.json();
if (data.ok) { /* success */ } else { handleError(data.error, data); }
```

---

## 2. The flow

```
popup opens
   └─ generate ONE play_token (UUID) and keep it for the whole session
   └─ user enters name + phone + email
        └─ POST /send-otp  ──────────────►  { ok, otp_id, expires_in }
   └─ user types the 6-digit code from their email
        └─ POST /verify-otp-and-claim  ──►  { ok, discount_code, expires_at, expires_in }
   └─ show the code + a "Redeem" button that applies it at checkout
```

Key rules the UI must follow:

1. **One `play_token` per popup session.** Generate a UUID when the popup opens
   and reuse it on every call. Don't regenerate it on resend or retry.
2. **Always use the newest `otp_id`.** Each `/send-otp` returns the `otp_id` to
   send to `/verify`. If the user edits their email and you call `/send-otp`
   again, use the new `otp_id` (the old one is retired).
3. **Code:** 6 digits, valid **10 minutes**, **5** verify attempts.
4. **Win:** the `discount_code` is valid **30 minutes** and is locked to the
   email the user entered — they **must check out with that same email**.

---

## 3. `POST /mystery-box/send-otp`

Emails a fresh code (or, if this person already won, replays their prize code).

### Request body

| Field | Type | Required | Notes |
|---|---|---|---|
| `name` | string | yes | 2–60 chars (after trim) |
| `country_code` | string | yes | Digits only, no `+`. e.g. `"971"` |
| `phone` | string | yes | Digits only, **no leading zero**. Pattern depends on country (see §6) |
| `email` | string | yes | Standard email. Disposable domains are rejected |
| `product_id` | string | yes | The prize product id — backend-provided constant (see §7) |
| `variant_id` | string | yes | The prize variant id — backend-provided constant |
| `shop` | string | yes | The shop domain — backend-provided constant |
| `play_token` | string | yes | UUID (`8-4-4-4-12` hex) **or** `mb-<...>` |
| `marketing_opt_in` | boolean | no | Defaults `false` |
| `resend` | boolean | no | `true` = force a brand-new code (use for a "Resend code" button) |

`product_id`, `variant_id` and `shop` are only **checked** against the
backend's config; they never choose what gets discounted. If they don't match,
you get `invalid_payload`. Treat them as fixed constants injected into the theme.

### Success responses

Normal — a code was sent (or a double-submit was absorbed):

```json
{ "ok": true, "otp_id": "pending_01M9…", "expires_in": 600 }
```

`expires_in` is seconds until the code expires. Store `otp_id` for the verify call.

Already won (this person completed the claim earlier in this session) — no email
is sent; you get the prize code straight back, same shape as verify success:

```json
{ "ok": true, "discount_code": "LIALI-XMAS-ABC123", "expires_at": "2026-12-08T12:37:04.428Z", "expires_in": 1799 }
```

So: **if a `/send-otp` response contains `discount_code`, skip the code step and
show the win screen.**

### Resend / double-submit behavior (so you don't double-send)

- Submitting the form twice quickly (within ~30s) with `resend` not set →
  backend sends **nothing** and returns the same `otp_id`. Safe to ignore.
- A "Resend code" button → send `resend: true`. This issues a fresh code and
  resets the attempt counter.

### Example

```bash
curl -X POST "$API_BASE_URL/mystery-box/send-otp" \
  -H 'Content-Type: application/json' \
  -d '{
    "name": "Aisha K",
    "country_code": "971",
    "phone": "501234567",
    "email": "aisha@example.com",
    "product_id": "8681533833399",
    "variant_id": "48911084093623",
    "shop": "lialijewellery.myshopify.com",
    "play_token": "986442b4-f967-4d99-adaf-88319f44a5dd",
    "marketing_opt_in": true
  }'
```

---

## 4. `POST /mystery-box/verify-otp-and-claim`

Checks the code and, on success, creates the discount and returns the code.

### Request body

| Field | Type | Required | Notes |
|---|---|---|---|
| `otp_id` | string | yes | From the `/send-otp` response |
| `code` | string | yes | Exactly **6** digits |
| `play_token` | string | yes | Same token used for `/send-otp` |
| `country_code` | string | yes | Same as `/send-otp` |
| `phone` | string | yes | Same as `/send-otp` |
| `email` | string | yes | Same as `/send-otp` |
| `product_id` | string | yes | Same constant |
| `variant_id` | string | yes | Same constant |
| `shop` | string | yes | Same constant |

The identity fields must match the ones used when the code was sent, or you get
`invalid_otp`.

### Success response

```json
{
  "ok": true,
  "discount_code": "LIALI-XMAS-SGR4F7",
  "expires_at": "2026-12-08T12:37:04.428Z",
  "expires_in": 1799
}
```

- `discount_code` — show it; it makes the prize free.
- `expires_at` — ISO-8601 UTC. `expires_in` — seconds remaining. Use these to
  show a countdown; after it expires the code stops working.

The response does **not** include a redeem URL — build it yourself (see §5).

### Retrying

- Wrong code → `invalid_otp` with `attempts_left`:
  `{ "ok": false, "error": "invalid_otp", "attempts_left": 3 }`. Let them retry
  until `attempts_left` hits 0, then it's `too_many_attempts` (offer "Resend code").
- If the discount step fails (`discount_create_failed`), the code stays verified
  — calling `/verify` again with the same `otp_id` + `code` retries the claim.
  Show a "Try again" button.
- Calling `/verify` again after a win returns the same `discount_code` (safe).

### Example

```bash
curl -X POST "$API_BASE_URL/mystery-box/verify-otp-and-claim" \
  -H 'Content-Type: application/json' \
  -d '{
    "otp_id": "pending_01M9ARSP1FK07587SQAYN4G874",
    "code": "669571",
    "play_token": "986442b4-f967-4d99-adaf-88319f44a5dd",
    "country_code": "971",
    "phone": "501234567",
    "email": "aisha@example.com",
    "product_id": "8681533833399",
    "variant_id": "48911084093623",
    "shop": "lialijewellery.myshopify.com"
  }'
```

---

## 5. Building the "Redeem" link

The code is customer-locked and single-use. Build a Shopify discount link that
applies it and lands on the prize product:

```
{STOREFRONT_ORIGIN}/discount/{discount_code}?redirect={encoded /products/{handle}?variant={variant_id}}
```

Example:

```
https://lialijewellery.com/discount/LIALI-XMAS-SGR4F7?redirect=%2Fproducts%2Forphelia-heloise-zo-7509%3Fvariant%3D48911084093623
```

```js
const redirect = encodeURIComponent(`/products/${PRODUCT_HANDLE}?variant=${VARIANT_ID}`);
const redeemUrl = `${STOREFRONT_ORIGIN}/discount/${data.discount_code}?redirect=${redirect}`;
```

`PRODUCT_HANDLE` and `VARIANT_ID` are backend-provided constants (see §7). The
winner must check out with the **same email** they entered (also stated in the
confirmation email they receive).

---

## 6. Validation rules (match these client-side for nicer UX)

**Phone** — digits only, no leading zero. Pattern by country code:

| Country code | Pattern | Example |
|---|---|---|
| `971` UAE | `5XXXXXXXX` (starts with 5, 9 digits) | `501234567` |
| `968` Oman | starts `7` or `9`, 8 digits | `79123456` |
| `966` Saudi | `5XXXXXXXX`, 9 digits | `512345678` |
| `974` Qatar | starts `3/5/6/7`, 8 digits | `33123456` |
| `965` Kuwait | starts `5/6/9`, 8 digits | `51234567` |
| `973` Bahrain | starts `3/6`, 8 digits | `36123456` |
| `91` India | starts `6–9`, 10 digits | `9812345678` |
| `44` UK | starts `7`, 10 digits | `7400123456` |
| any other | 7–12 digits | — |

Bad phone → `invalid_phone`. Bad/disposable email → `invalid_email`.
`name` must be 2–60 chars.

**`play_token`** — a UUID is simplest: `crypto.randomUUID()`.

---

## 7. Backend-provided constants

These are injected into the theme by the backend/ops; the frontend treats them
as opaque constants and echoes them in every request.

| Theme constant | Field(s) it fills | Notes |
|---|---|---|
| API base URL | — | The deployed origin |
| Shop domain | `shop` | e.g. `lialijewellery.myshopify.com` |
| Product id | `product_id` | prize product |
| Variant id | `variant_id` | prize variant (also used in the redeem link) |
| Product handle | — | used to build the redeem link |
| Storefront origin | — | used to build the redeem link, e.g. `https://lialijewellery.com` |

(The values used in the examples above — product `8681533833399`, variant
`48911084093623`, handle `orphelia-heloise-zo-7509` — are from the current test
store and will change for production.)

---

## 8. Error codes

Each is returned as `{ "ok": false, "error": "<code>" }` (HTTP 200 unless noted).
Suggested UI handling:

| `error` | Endpoint | Meaning | Suggested UI |
|---|---|---|---|
| `invalid_payload` | all | **HTTP 400**: malformed body — a missing or wrong-type field, or one outside its format (`name` 2–60 chars, digits-only `country_code`, `play_token`, `customer_email_hash`, `played_at`). **HTTP 200**: a well-formed body whose `product_id` / `variant_id` / `shop` does not match the backend's config, or (verify) a code of the wrong length | Generic error; this is a frontend/config bug — log it. On record-loss: plain lose screen, no offer |
| `invalid_email` | send-otp | Email malformed or disposable domain | Inline: "Enter a valid email" |
| `invalid_phone` | both | Phone fails the country pattern | Inline on the phone field |
| `rate_limited` | all | Too many requests (see §9) | "Please wait a moment and try again" (record-loss: lose screen without the offer for now; it may retry later) |
| `campaign_ended` | send-otp | Outside the campaign window | Close/disable the popup with a message |
| `campaign_ended` | record-loss | Outside the campaign window | Plain lose screen ("better luck next time"), no offer |
| `prize_limit_reached` | both | All prizes (or today's) gone / out of stock | "All prizes claimed" |
| `email_already_claimed` | both | This email already won | "You've already claimed your prize" |
| `phone_already_claimed` | both | This phone already won | Same as above |
| `email_send_failed` | send-otp | The provider failed to send the email | "Couldn't send the code — try again". Re-submitting retries |
| `invalid_otp` | verify | Wrong code (includes `attempts_left`) | "Incorrect code, N attempts left" |
| `expired_otp` | verify | Code expired / session too old | "Code expired — resend a new one" |
| `too_many_attempts` | verify | Out of attempts for this code | Offer "Resend code" (new code resets attempts) |
| `discount_create_failed` | verify | Couldn't create the discount | "Something went wrong — try again" (retry same otp_id+code) |
| `offer_unavailable` | record-loss | No next-order offer for this play (reward switched off, the play token was a win, or the first record of an earlier day's game, see §11) | Show the plain "better luck next time" message, no offer |
| `server_error` | all | Unexpected crash (**HTTP 500**) | Generic error + retry |

---

## 9. Rate limits

In-memory limits (approximate; tune server-side). On a hit you get
`rate_limited` — back off and let the user retry.

| Scope | Limit |
|---|---|
| send-otp per IP | 5 / 10 min |
| send-otp per email | 3 / 10 min, 10 / day |
| verify per IP | 20 / 10 min |
| record-loss per IP | 20 / 10 min |
| Any request per IP (coarse) | 60 / min |

---

## 10. Quick test (console mode)

Backend can run with `MB_EMAIL_MODE=console`, where the code is printed to the
server log instead of emailed — handy for frontend testing without real inboxes.
Ask backend for a dev base URL + the constants above to wire up the popup.

---

## 11. `POST /mystery-box/record-loss` (next-order reward)

Call it once when the shopper **loses** (never on a win). If the shopper then
orders the same campaign day, they get an email with a code for
`percent`% off their next order. The backend decides everything else from the
order (Shopify webhook): the popup only records the loss and tags the cart.

### Request body

| Field | Type | Notes |
|---|---|---|
| `play_token` | string | Same token as for send-otp (same rules) |
| `product_id`, `variant_id`, `shop` | strings | Same values as the other endpoints |
| `customer_email_hash` | string, optional | Logged-in shopper only: lowercase hex SHA-256 of `email.trim().toLowerCase()` (64 chars). Omit, `null` or `""` when not logged in. Anything else → 400 |
| `played_at` | number, optional | `Date.now()` at the losing pick (ms). Omit or `null` if unknown. Anything but a number → 400. Only used for the stale check below |

### Success response

```json
{
  "ok": true,
  "play_id": "mbp_0123456789abcdef0123456789abcdef",
  "percent": 10,
  "order_before": "2026-12-11T20:00:00.000Z",
  "order_before_in": 41520,
  "valid_days": 30,
  "cart_attribute": "_mystery_box_play"
}
```

- `order_before` is the deadline: the next midnight in the campaign timezone
  (`MB_TIMEZONE`, e.g. Asia/Dubai) after the play was first recorded, by the
  server's clock. `order_before_in` is the same deadline as whole seconds from
  the server's current time (rounded down, never below 0): base a countdown or
  the "offer still open" check on it (`Date.now() + order_before_in * 1000`)
  rather than on the device clock, which may be wrong.
- Write `play_id` into the cart attribute named `cart_attribute` with
  `POST /cart/update.js {"attributes": {"_mystery_box_play": "<play_id>"}}`
  **before checkout opens**, and keep re-tagging new carts until the deadline.
  After that, stop. The attribute is not private (only keys starting with `__`
  are): the buyer may see it at checkout or on the order status page. Its value
  is an opaque id, never a code.
- Replays are safe: the same `play_token` always returns the same `play_id`
  and the same `order_before` (a retry the next day does not move the
  deadline); `order_before_in` is then 0 once the deadline has passed.
- **Stale first record**: a first call (no play stored yet for this
  `play_token`) is refused with `offer_unavailable` when `played_at` plus 15
  minutes is still on an earlier campaign day than the server's today. The 15
  minutes cover a device clock running a few minutes behind and a game that
  ends just after midnight: a 23:50 game recorded at 00:05 is accepted (and
  gets the new day's deadline); a 23:40 game retried the next morning is not.
  A missing or future `played_at` is never stale.
- **Logged in after playing**: call record-loss again, once, with the same
  `play_token` and `customer_email_hash` (same day, while the offer is open).
  The backend adds the hash to the stored play if it has none yet and returns
  the same play; nothing else changes. An order placed with that account's
  email then matches the play even without the cart attribute (another device,
  "Buy it now").

### Errors

`invalid_payload` (400 for a malformed body, 200 for a wrong product/variant/shop),
`rate_limited`, `campaign_ended`, `offer_unavailable`, `server_error` (see §8).
On any failure show the normal "no luck" lose screen without the offer
(`campaign_ended` included).

