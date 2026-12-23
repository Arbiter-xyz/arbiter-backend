# Oracle

`POST /oracle` is the core endpoint. It accepts three payment methods, chosen implicitly by what the caller sends: an API key, a metered session (`payerAddress` + `token`), or a classic 402 challenge flow. The same endpoint also supports a second step for the 402 flow, and there are companion routes for polling and cancellation.

## Decision table

| What you send | Path | What you get back |
| --- | --- | --- |
| `Authorization: Bearer ak_live_...` | API key | `202` with `{ jobId, statusUrl, cancellableUntil?, cancelUrl? }` |
| `payerAddress` + session `token` in body or query | Metered session | `202` with `{ jobId, statusUrl, cancellableUntil?, cancelUrl? }` |
| No auth headers and no session | Classic 402 challenge | `402` with challenge body (see below) |
| `X-Question-Id` + `X-Payment-Tx` headers | 402 step 2 | `202` with `{ jobId, statusUrl, cancellableUntil?, cancelUrl? }` |

## Request body

All paths accept the same question payload. Optional fields:

- `tier`
- `category`
- `consensusMode`
- `tolerance`
- `referralCode`

On the 402 path, an `Idempotency-Key` header may be supplied to make retries safe.

## Path 1: API key

```http
POST /oracle
Authorization: Bearer ak_live_...
Content-Type: application/json

{ "question": "..." }
```

Response:

```json
{
  "jobId": "...",
  "statusUrl": "/oracle/...",
  "cancellableUntil": "2024-01-01T12:00:00.000Z",
  "cancelUrl": "/oracle/.../cancel"
}
```

## Path 2: Metered session

Send `payerAddress` and the session `token` in the JSON body or query string (see [`sessions.md`](./sessions.md)).

```http
POST /oracle
Content-Type: application/json

{ "question": "...", "payerAddress": "G...", "token": "..." }
```

The response is the same `202` shape as the API key path.

## Path 3: Classic 402 challenge

With no auth headers and no session, the endpoint returns `402` with a challenge body:

```json
{
  "error": "payment_required",
  "questionId": "...",
  "amount": "...",
  "asset": "...",
  "payTo": "G...",
  "memo": "..."
}
```

Pay the challenge, then submit step 2 with the `X-Question-Id` and `X-Payment-Tx` headers:

```http
POST /oracle
X-Question-Id: ...
X-Payment-Tx: ...
Content-Type: application/json

{ "question": "..." }
```

On success this returns `202` with the same `{ jobId, statusUrl, cancellableUntil?, cancelUrl? }` body. Include `Idempotency-Key` on retries.

## Polling

```http
GET /oracle/:jobId
```

Returns `200` when `status === 'settled'`, otherwise `202`. Poll until `settled`; stop polling once settled. Prefer webhooks over polling where available.

Status values:

- `holding`
- `awaiting_workers`
- `reconciling`
- `cancelling`
- `settled`

## Cancellation

```http
POST /oracle/:jobId/cancel
```

Accepts a session token or an API key. Cancellation is only allowed until `cancellableUntil`; after that the job can no longer be cancelled. Errors include `401` for missing/invalid credentials, `403`/`409` when the job is not cancellable, and `400` for malformed requests.

## Status codes

| Status | Meaning |
| --- | --- |
| `202` | Job accepted; poll `statusUrl`. |
| `400` | Malformed request or missing required fields. |
| `401` | Missing or invalid API key / session token. |
| `402` | Payment required. Two bodies: the initial challenge, or a payment verification failure on step 2. |
| `403` / `409` | Rejected via `verdict.status` (for example, not cancellable or conflicting state). |
| `500` | Internal error. |
| `503` | Service draining or dispatch paused. Respect `Retry-After` before retrying. |

## Sandbox

```http
POST /oracle/sandbox
```

Runs the oracle flow in sandbox mode without real payment.
