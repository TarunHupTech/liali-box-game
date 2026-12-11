# Liali Christmas Mystery Box — backend

Node + Express + Mongoose backend for the Shopify theme's Mystery Box popup.
It emails a one-time code, verifies it, and creates **one** Shopify discount
that makes the prize free for that winner only. The theme never sends email,
never sees the code, and never calls the Shopify Admin API.

Implements the contract in
[`../../liali data/liali-jewellery-dev-theme/docs/mystery-box-api.md`](../../liali%20data/liali-jewellery-dev-theme/docs/mystery-box-api.md).
Where that doc and this code ever disagree, the doc wins — tell both.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/mystery-box/send-otp` | Send / resend the OTP email, or return an existing winner's code. |
| `POST` | `/mystery-box/verify-otp-and-claim` | Verify the code and create the discount. |
| `POST` | `/mystery-box/record-loss` | Record a lost game; returns the `play_id` the theme puts in the cart (next-order reward). |
| `POST` | `/webhooks/shopify` | Shopify `orders/create` and `orders/cancelled` (HMAC-signed; next-order reward). |
| `GET` | `/health` | Liveness/readiness (DB up, transactions on/off). |

Every response is JSON with an `ok` boolean; failures add an `error` code from
the contract's error table. Business outcomes are `200`; only malformed input
(`400 invalid_payload`) and crashes (`500 server_error`) differ.

## Quick start (local, no Shopify/SMTP needed)

```bash
cd mystery-box-backend
npm install
cp .env.example .env
```

Fill in `.env`. For a fully local run with no external services:

```ini
NODE_ENV=development
MONGO_URI=mongodb://127.0.0.1:27017
MB_OTP_PEPPER=<64 hex chars>          # openssl rand -hex 32
MB_LOG_HASH_KEY=<different 64 hex>    # openssl rand -hex 32
MB_PRODUCT_ID=123
MB_VARIANT_ID=456
MB_PRODUCT_HANDLE=mystery-box-prize
MB_SHOP=lialijewellery.myshopify.com
MB_EMAIL_MODE=console                 # prints the code to stdout, sends nothing
MB_SHOPIFY_MODE=mock                  # fakes variant lookup + discount creation
```

```bash
npm run sync-indexes   # build the indexes (also auto-built at boot in dev)
npm start              # or: npm run dev   (node --watch)
```

A standalone `mongod` is fine for dev — the claim step detects there's no
replica set and runs without a transaction, compensating by hand. **Production
needs a replica set** (see below).

### Try the flow (console + mock modes)

```bash
# 1) send-otp — the code is printed to the server stdout in console mode
curl -s localhost:8080/mystery-box/send-otp -H 'Content-Type: application/json' -d '{
  "name":"Fatima Ali","country_code":"971","phone":"501234567",
  "email":"fatima@example.com","product_id":"123","variant_id":"456",
  "play_token":"b4c8c0a9-1111-4222-8333-444455556666",
  "shop":"lialijewellery.myshopify.com","marketing_opt_in":true,"resend":false
}'
# -> {"ok":true,"otp_id":"pending_...","expires_in":600}

# 2) verify-otp-and-claim — use the printed code
curl -s localhost:8080/mystery-box/verify-otp-and-claim -H 'Content-Type: application/json' -d '{
  "otp_id":"pending_...","code":"123456",
  "play_token":"b4c8c0a9-1111-4222-8333-444455556666",
  "country_code":"971","phone":"501234567","email":"fatima@example.com",
  "product_id":"123","variant_id":"456","shop":"lialijewellery.myshopify.com"
}'
# -> {"ok":true,"discount_code":"LIALI-XMAS-XXXXXX","expires_at":"...","expires_in":1800}
```

`npm run smoke` runs an offline self-check of the pure logic (email/phone
rules, OTP, discount-code alphabet, redeem link, and for the next-order reward:
webhook signatures, order parsing, the campaign-day boundary, record-loss
validation and its 15-minute stale grace, error-text redaction) with no DB or
network.

## Going to production

- **MongoDB replica set** — the claim step uses a transaction (insert claim +
  take the prize-counter slots atomically). Without one it degrades to manual
  compensation; set `MONGO_USE_TRANSACTIONS=true` once a replica set is in place.
- **Indexes** — run `npm run sync-indexes` in the deploy step. The server
  refuses to start in production if a required unique index is missing (a
  missing one silently removes the one-prize rule).
- **Secrets** — `MB_OTP_PEPPER` and `MB_LOG_HASH_KEY` must be 32+ random bytes
  and different from each other.
- **Email** — set `MB_EMAIL_MODE=smtp` and the `SMTP_*` values. The from address
  should be on the Liali sending subdomain (SPF/DKIM/DMARC). The OTP email
  carries the code only — never the submitted name or any typed text.
- **Shopify** — set `MB_SHOPIFY_MODE=live`, `SHOP_ADMIN_TOKEN`, `SHOP_API_VERSION`.
  The token (the store's existing admin-created custom app: never delete or
  re-create it, see "The store's Shopify app") needs `write_discounts`,
  `write_customers`, `read_products` (and `read_orders` when the next-order
  reward is on).
- **Rate-limit store** — the default is in-memory (single instance). For more
  than one instance wire a shared Redis store behind `src/lib/rateStore.js`
  (the `hit()` interface maps to Redis `INCR`/`EXPIRE`). `MB_REDIS_URL` is read
  but the Redis store is not wired yet — it warns and falls back to in-memory.
- **`trust proxy`** — set `TRUST_PROXY` to your proxy hop count so per-IP limits
  key on the real client IP.

## Data model (collections, prefixed `mb_`)

- **`mb_otp_requests`** — one row per `play_token` (+ email). TTL-purged after
  45 days.
- **`mb_claims`** — one row per reserved/won prize. The unique indexes
  (`campaign+email`, `campaign+phone`, `otp_id`, `discount_code`) enforce one
  prize per person; **no TTL** (kept for the whole campaign).
- **`mb_counters`** — total + per-day win counters and per-day email budget,
  enforced with conditional `$inc`.
- **`mb_plays`** — one row per lost game (`play_id`, campaign day, deadline,
  optional keyed hash of the logged-in shopper's email). TTL-purged after 60 days.
- **`mb_rewards`** — one row per order that matched a play (next-order reward),
  see below.

## Next-order reward for losers

Off until `MB_REWARD_ENABLED=true`. A shopper who **loses** the game and places
an order **the same campaign day** (midnight to midnight in `MB_TIMEZONE`) gets
an email with a one-use code for `MB_REWARD_PERCENT`% off their whole next order,
valid `MB_REWARD_VALID_DAYS` days, locked to their Shopify customer, not
combinable with other codes. One per customer and one per game for the campaign;
winners never get it.

### How it works

1. On a loss the popup calls `POST /mystery-box/record-loss`. The backend stores
   a play (server time, campaign day, deadline `order_before` = the next
   midnight in `MB_TIMEZONE`) and returns its `play_id`, the deadline and
   `order_before_in` (seconds left by the server's clock); the theme writes the
   `play_id` into the cart attribute `_mystery_box_play` until the deadline. A
   first record whose `played_at` (the time of the losing pick), plus 15
   minutes' grace for a slow device clock or a game that ends just after
   midnight, is on an earlier campaign day is refused (`offer_unavailable`).
2. **Logged-in shoppers**: when the shopper is logged in, the theme sends a
   SHA-256 of their account email with the record; only a keyed hash of it is
   stored on the play. If they log in only after playing, the theme re-sends
   record-loss once with the hash (same day, while the offer is open) and the
   backend adds it to the existing play (if the play has none yet; the play and
   its deadline are not changed). An order placed the same campaign day with
   that same email then matches the play even without the cart attribute
   (another device, "Buy it now", express checkouts).
3. Shopify sends `orders/create` to `POST /webhooks/shopify`. With the reward
   on, the backend checks the HMAC signature (a bad one gets `401`), finds the
   play (the cart attribute first, then the email match; a play that already
   earned a reward for another order is passed over for the buyer's next valid
   one) and stores a row in `mb_rewards`. Orders with nothing to do with the
   game store nothing. It answers within milliseconds; the work happens in a
   background worker. **With the reward off, every delivery gets `200` before
   any signature check and nothing is read or stored** (log
   `outcome: ignored_disabled`, plus `hmac: ok | mismatch | no_secret` to check
   the key before switching on).
4. The worker checks the rules (same day, not cancelled, not a test order,
   total above `MB_REWARD_MIN_ORDER_TOTAL`, not a prize winner, has an email),
   reserves the one reward (unique indexes decide races), creates the Shopify
   code and emails it. Failed steps are retried with backoff (1 min … 4 h) and
   give up after 10 tries with an alert (`reward_failed`). Error texts are
   stored and logged with any email address or reward code removed.
5. `orders/cancelled`: an unsent reward is dropped; a sent, unused code is
   switched off (`discountCodeDeactivate`, reversible in the admin) and the
   customer may earn one again the same day; a code already used is kept and
   raises the alert `reward_used_before_cancel`. A later order that carries the
   code (`discount_codes`) marks it used straight away.
6. **Reconciliation**: Shopify does not promise delivery (retries stop after
   ~4 hours, and 8 failures in a row delete a subscription). Every
   `MB_REWARD_RECONCILE_MINUTES` (default 30) the server re-reads the orders
   updated in the last `MB_REWARD_RECONCILE_LOOKBACK_HOURS` (48) through the
   Admin API, **newest first**, and runs them through the same intake, so a
   missed create, cancel or used code is caught within one interval. Replays
   are harmless. See "Reconciliation limits" below for the page cap.

The discount's title is `Mystery Box thank-you <percent>% · <order name>`
(e.g. `Mystery Box thank-you 10% · #1234`; never the code). The worker
recognises its own discount (after a lost reply or a cancel) by the ending
`· <order name>`, so don't rename these discounts.

### The store's Shopify app

The backend uses the store's **existing admin-created custom app** ("Develop
apps", now managed in the Dev Dashboard) with a static `shpat_` token
(`SHOP_ADMIN_TOKEN`; prize claims use it too). **Never delete or re-create
it**: deletion is permanent, new admin-created apps can no longer be made, and
a replacement app with client-credentials tokens (valid 24 h) would need code
changes.

- **`read_orders`** (order webhooks and reconciliation need it): in the Dev
  Dashboard, Create version → add `read_orders` → Release; then in the Shopify
  admin approve "New access requested" for the app (Review access → Update).
  The token stays the same. Until it is approved, calls fail with 403 "This
  action requires merchant approval for read_orders scope". It sees the last
  60 days of orders.
- **IP allowlist**: if one is enabled for the app in the Dev Dashboard, list
  the new host's outbound IPs there **before** switching over to it, or every
  Admin API call (prize claims included) fails.
- **Customer emails** reach the app only with protected customer data
  **level 2**. For an app created in the Shopify admin that needs a store plan
  that includes it (Grow or higher); otherwise the emails arrive empty and the
  rows end `ineligible` / `no_email` (logged as a warning). `register-webhooks`
  prints the store's plan.

### Setup (in this order)

1. **Public URL**: the backend needs a permanent public **https** URL (not a
   tunnel that changes). Set `MB_PUBLIC_URL` to its origin.
2. **Deploy this version with `MB_REWARD_ENABLED=false` and
   `SHOPIFY_WEBHOOK_SECRET` set** (the app's client secret, "API secret key",
   never the `shpat_` token; or the Notifications key, see 3b), plus the other
   `MB_REWARD_*` values (`.env.example`).
3. **Create the webhooks**, ONE of:
   - a. `npm run register-webhooks` (recommended): creates or repairs the two
     subscriptions (`mystery-box-orders-create`, `mystery-box-orders-cancelled`)
     pointing at `${MB_PUBLIC_URL}/webhooks/shopify`, and prints them. It
     refuses to run while `SHOPIFY_WEBHOOK_SECRET` is empty; `-- --dry-run`
     only shows what it would do (and only warns about the secret);
     `-- --delete` removes them. These are signed with the app's client secret.
     It also warns when the subscriptions' API version differs from
     `SHOP_API_VERSION` (payloads follow the app's "Webhooks API version"
     setting, not the URL: set it to the same version).
   - b. By hand: Settings › Notifications › Webhooks › "Order creation" and
     "Order cancellation", format JSON, the URL above, API version **2026-10**.
     They are signed with the store key shown on that page: put that in
     `SHOPIFY_WEBHOOK_SECRET`. `register-webhooks` cannot see or repair these,
     and Shopify deletes them **silently** after repeated failures: check that
     page after any outage. (Reconciliation still needs `read_orders`; set
     `MB_REWARD_RECONCILE_MINUTES=0` without it.)

   Use one path, not both (each order would arrive twice), or list both keys:
   `SHOPIFY_WEBHOOK_SECRET` takes a comma-separated list.
4. **Check one real order** (any order, while the reward is still off): the
   log shows a `webhook` line with `outcome: ignored_disabled` (not
   `bad_hmac`: that would be the previous version still running) and
   `hmac: ok`. `mismatch` or `no_secret` = fix `SHOPIFY_WEBHOOK_SECRET` now.
5. `npm run sync-indexes` (two new collections with unique indexes; the server
   refuses to start in production with the reward on without them).
6. Switch `MB_REWARD_ENABLED=true` and restart. From now on a wrong key means
   `401` for every delivery, and Shopify deletes an app subscription after ~8
   failures in a row (~4 h; an email goes to the app's emergency developer
   contact) and a hand-made one silently.
7. Run the go-live test below.

**After an outage** of the public URL (or a wrong key) lasting about 4 hours or
more, re-run `npm run register-webhooks` (it re-creates deleted subscriptions;
for hand-made ones check the Notifications page), then catch up with
`npm run reconcile-rewards -- --hours N` (live database and Shopify: it creates
codes and sends emails; safe to repeat).

### Rotating the webhook secret

Only when needed (e.g. it leaked). For this admin-created app the secret is not
webhook-only, it also replaces the token:

1. Generate a new client secret for the app in the Dev Dashboard.
2. Uninstall and reinstall the app in the store: this issues a new `shpat_`
   token. Prize claims use it too, so do it at a quiet hour.
3. On the backend set the new `SHOP_ADMIN_TOKEN` and
   `SHOPIFY_WEBHOOK_SECRET=new,old`, and restart.
4. `npm run register-webhooks` (re-creates or repairs both subscriptions).
5. Revoke the old secret; about 1 hour later (Shopify may sign with either
   for up to an hour) drop it from `SHOPIFY_WEBHOOK_SECRET` and restart.

The comma-separated list is also how both keys are accepted when app webhooks
and Notifications webhooks exist side by side.

### Go-live test

With the reward on:

1. Lose a game on the live theme with an email that has **never won** a prize,
   then place one real order (**not** a test order, total above 0) the same
   day, on the same device.
2. The log shows a `webhook` line for it with `outcome: queued`. (`bad_hmac` =
   wrong key in `SHOPIFY_WEBHOOK_SECRET`; `ignored` = no play matched, e.g. the
   cart attribute was missing.) The admin order page shows `_mystery_box_play`
   under Additional details.
3. Check where `_mystery_box_play` is visible to the buyer: checkout,
   thank-you page, order status page and the order confirmation email. Only
   cart attributes whose key starts with `__` are private; this one is not, and
   a customised template that prints `order.attributes` shows it. Its value is
   an opaque play id, never a code.
4. Wait for the email; check the code in Discounts: title
   `Mystery Box thank-you <percent>% · <order name>` (e.g.
   `Mystery Box thank-you 10% · #1234`; leave it as it is, the worker
   recognises its own discount by the ending `· <order name>`), customer
   eligibility = that customer, one use.
5. Cancel the order and check the code shows as expired and the row is
   `deactivated`.

Shopify's "Send test" webhooks carry no play attribute and `test: true`, so
they only exercise the signature (a valid one logs `ignored`, or
`ignored_disabled` with `hmac: ok` while the reward is off).

### `mb_rewards`

One row per order that matched a play: order facts (id from the GID, name,
total, test flag, cancel time), `play_id` and how it matched (`attribute` /
`email`), `source` (`webhook` / `reconcile`), `status`
(`received → granted → code_created → sent`, or `ineligible` with a `reason`,
`deactivated`, `used_before_cancel`, `failed`), the code and its node id, retry
fields, and `granted` (true while the row holds the customer's one reward).
Unique: `order_id`; `campaign + customer_id` and `campaign + play_id` among
granted rows; `discount_code`. The email is kept only until the code is sent.
No TTL.

### Reconciliation limits

- Only orders from the last 60 days are visible (`read_orders`).
- Orders are read **newest first**, at most 20 pages of 100 (2,000 orders) per
  timer run, so a run still reads every order updated since the previous run
  unless more than 2,000 orders change in between. A run that hits the cap
  logs a warning `outcome: capped` with `not_read_from` … `not_read_to`: the
  OLDEST updated orders of the window, which that run did not read.
- To cover them (e.g. after a long outage): `npm run reconcile-rewards --
  --hours N --max-pages M` (default 200 pages = 20,000 orders). When it is
  capped too it prints the range it did not read; run it again with a larger
  `--max-pages`.
- If the timer run is capped regularly, shorten
  `MB_REWARD_RECONCILE_LOOKBACK_HOURS` so a run fits in 2,000 orders (and
  shorten `MB_REWARD_RECONCILE_MINUTES` if more than 2,000 orders change per
  interval).

### Known limits

- "Buy it now" and accelerated checkouts (Apple Pay, Shop Pay buttons…) skip
  cart attributes: those orders only match when the shopper's play carries
  their email hash (logged in, see "How it works" 2) and they order with that
  email.
- The cart attribute `_mystery_box_play` is not private: the buyer may see it
  (see the go-live test). It holds an opaque play id only.
- A cash-on-delivery order counts when it is placed; a refund without a
  cancellation keeps the code.
- The game result is decided in the browser (as for the prize).
- Phone-only checkouts have no email to send the code to.
- The code is tied to the customer and checked at checkout (account, or the
  email/phone typed there), so the cart may show it applied for anyone until
  checkout.
- Rotating `MB_LOG_HASH_KEY` breaks the email match for plays stored before.

## Notes / assumptions worth confirming

- **Discount customer targeting** — the code uses
  `context: { customers: { add: [gid] } }` as the contract specifies for API
  2026-10. If a pinned version rejects `context`, change `CUSTOMER_FIELD` in
  `src/services/shopify/discount.js` to `customerSelection` (same shape).
- **Dev-only modes** — `MB_EMAIL_MODE=console` and `MB_SHOPIFY_MODE=mock` are
  blocked in production by boot-time validation.
- **Confirmation email** — not sent inline; the claim is marked won and the
  outbox worker (`src/services/outbox.js`) delivers it with retries so a
  restart can't lose it.
- **`marketing_opt_in`** — stored on the row. Where it syncs to (Klaviyo/PushOwl
  etc.) is still open in the contract, so nothing is wired yet.
