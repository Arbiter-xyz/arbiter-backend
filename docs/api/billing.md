# Billing API

The wallet-free onramp lets integrators buy credit with a card via Stripe and receive an API key (`ak_live_...`) that is used to authenticate `POST /oracle`.

All `/billing/*` routes share the `billing` rate-limit bucket.

## End-to-end flow

1. `POST /billing/checkout` with `{ amountUsd, successUrl, cancelUrl }`.
2. The response contains a Stripe Checkout URL; redirect the user there.
3. After payment, Stripe redirects to `successUrl` with the raw API key appended as a query parameter:
   `https://your-app.example/thanks?apiKey=ak_live_...`
4. Store the key immediately — it is shown **exactly once**. Use it as `Authorization: Bearer ak_live_...` on `POST /oracle`.

### `successUrl` origin allowlist

The `successUrl` (and `cancelUrl`) origin must be in `config.allowedOrigins`. Requests with a disallowed origin are rejected with `400`. This prevents the one-time key from being redirected to an attacker-controlled host.

### One-time key reveal

The raw key is only ever delivered in the `successUrl` redirect. It is not recoverable afterwards — a lost key cannot be re-sent (a deliberate v1 gap). If a key is lost, rotate it (see below) or start a new checkout.

## Routes

### `POST /billing/checkout`

Auth: none (public).

Request body:

```json
{
  "amountUsd": 25,
  "successUrl": "https://your-app.example/thanks",
  "cancelUrl": "https://your-app.example/cancel"
}
```

Response `200`:

```json
{
  "url": "https://checkout.stripe.com/c/pay/cs_test_..."
}
```

Errors:

- `400` — invalid body, non-positive `amountUsd`, or `successUrl`/`cancelUrl` origin not in `config.allowedOrigins`.
- `503` — billing is not configured (missing `STRIPE_*` env vars).

> Note: checkout error mapping has open bug reports; this documents current behaviour.

### `GET /billing/account`

Auth: `Authorization: Bearer ak_live_...`.

Returns the account's balance and key metadata (never the raw key).

Response `200`:

```json
{
  "accountId": "acct_...",
  "balanceUsd": 24.5,
  "keyPrefix": "ak_live_ab12"
}
```

Errors:

- `401` — missing or invalid API key.
- `503` — billing is not configured.

### `POST /billing/account/rotate-key`

Auth: `Authorization: Bearer ak_live_...`.

Issues a new raw key and invalidates the old key immediately. The new raw key is returned **exactly once**; store it before responding to the user.

Response `200`:

```json
{
  "apiKey": "ak_live_..."
}
```

Errors:

- `401` — missing or invalid API key.
- `503` — billing is not configured.

### `POST /billing/webhook`

Auth: Stripe signature (`Stripe-Signature` header), verified against the **raw** request body. Do not parse or transform the body before verification.

Handled Stripe events:

- `checkout.session.completed` — provisions the account and credit, and appends the raw key to `successUrl`.
- `charge.refunded` — reverses the corresponding credit.
- `charge.dispute.created` — reverses the corresponding credit.

Events are deduplicated for 30 days by event id.

Response `200` on success. Errors:

- `400` — invalid signature or malformed payload.
- `503` — billing is not configured.

## Credit semantics

Each `POST /oracle` reserves the worst-case surge cost up front via `reserveCredit`, then refunds the difference between the reservation and the actual cost once the request completes. See `reserveCredit` in `src/billing.js`.

Refunds (`charge.refunded`) and disputes (`charge.dispute.created`) reverse the associated credit; a negative balance blocks further `POST /oracle` calls until topped up.

## Operator setup

Enable these Stripe webhook events on the dashboard and point the endpoint at `POST /billing/webhook`:

- `checkout.session.completed`
- `charge.refunded`
- `charge.dispute.created`

Required environment variables:

- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `STRIPE_PRICE_ID` (or equivalent price configuration used by checkout)
- `ALLOWED_ORIGINS` — comma-separated list of origins permitted for `successUrl`/`cancelUrl`

When the `STRIPE_*` variables are unset, all `/billing/*` routes return `503`.
