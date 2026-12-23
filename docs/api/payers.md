# Payer API

Payer-scoped routes for balance, question history, cancellation, and private pools.

## Authentication

Most payer routes accept either:

- a valid session token for the payer address, or
- a non-address test string id (the `requiresAuth()` exception used by some routes).

**Private pool routes are different:** a session token is **always** required. The test-string-id exception does not apply to pools.

## `GET /payers/:address/balance`

Returns the payer's balance plus deposit instructions.

- **Auth:** session token for `:address`, or the test-string-id exception.
- **Params:** `address` — payer address.

Example response:

```json
{
  "address": "0xabc...",
  "balance": "12.50",
  "depositInstructions": {
    "chain": "base",
    "token": "USDC",
    "address": "0xdef..."
  }
}
```

Errors: `401` unauthorized, `404` payer not found.

## `GET /payers/:address/questions`

Returns question history with spend breakdowns by category and day, plus success rate.

- **Auth:** session token for `:address`, or the test-string-id exception.
- **Params:** `address` — payer address.

Example response:

```json
{
  "address": "0xabc...",
  "successRate": 0.92,
  "spendByCategory": { "research": "4.20", "code": "1.10" },
  "spendByDay": { "2025-01-01": "2.00", "2025-01-02": "3.30" },
  "questions": [
    { "id": "q_123", "status": "completed", "cost": "0.50" }
  ]
}
```

Errors: `401` unauthorized, `404` payer not found.

## `POST /payers/:address/questions/:questionId/cancel`

Cancels an in-flight question for the payer.

- **Auth:** session token for `:address`, or the test-string-id exception.
- **Params:** `address`, `questionId`.

Example response:

```json
{ "id": "q_123", "status": "cancelled" }
```

Errors: `401` unauthorized, `404` question not found, `409` question not cancellable.

## Private pools

### `GET /payers/:address/pools`

Lists the payer's private pools.

- **Auth:** session token **always required** (no test-string-id exception).
- **Params:** `address`.

Example response:

```json
{
  "pools": [
    { "token": "0xpool...", "workers": ["w_1", "w_2"] }
  ]
}
```

Errors: `401` unauthorized.

### `POST /payers/:address/pools`

Creates or updates a private pool.

- **Auth:** session token **always required**.
- **Params:** `address`.
- **Body:** `{ "token": "0xpool...", "workers": ["w_1", "w_2"] }`.

Example response:

```json
{ "token": "0xpool...", "workers": ["w_1", "w_2"] }
```

Errors: `400` invalid body, `401` unauthorized.

### `DELETE /payers/:address/pools/:worker?token=...`

Removes a worker from a private pool.

- **Auth:** session token **always required** (passed as `?token=`).
- **Params:** `address`, `worker`; query `token`.

Example response:

```json
{ "token": "0xpool...", "workers": ["w_2"] }
```

Errors: `401` unauthorized, `404` pool or worker not found.

## How private pools change dispatch

Private pools are implemented in [`src/privatePools.js`](../../src/privatePools.js). When a payer has a non-empty pool, dispatch is restricted to the workers in that pool. An **empty pool means open network** — dispatch falls back to the normal open-network behavior.
