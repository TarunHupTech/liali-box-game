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
rules, OTP, discount-code alphabet, redeem link) with no DB or network.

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
  The token needs `write_discounts`, `write_customers`, `read_products`.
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
