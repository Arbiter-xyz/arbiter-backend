# Worker settings

These routes manage a worker's personal tax profile and auto-withdraw configuration. They are session-gated: every request must prove control of the worker address with a session token.

## Authentication

All nine routes below use `requireWorkerSession`. A session token may be supplied in any of three places:

1. `Authorization: Bearer <session token>` header
2. `token` field in the JSON request body
3. `token` query parameter

The worker address is taken from the route (`:address`) or, where accepted, from the request. If the address is not a valid Stellar address the route responds with `400` before any handler runs. Missing, expired, or invalid tokens respond with `401`.

See [`sessions.md`](./sessions.md) for how to obtain a token. Note: there is an open bug where revoked tokens may still authorize these routes; see the linked issue rather than relying on revocation here.

Errors raised by the handlers are mapped to their own status codes: `AutoWithdrawError` and `TaxReportError` carry a `status` that is returned to the client.

## Auto-withdraw

Auto-withdraw lets a worker configure a threshold and beneficiary address. When the worker's withdrawable balance crosses the threshold, the backend prepares a pending withdrawal transaction (XDR) that the worker signs and submits.

### Lifecycle

1. **Configure** with `PUT /workers/:address/auto-withdraw` and body `{ enabled, thresholdStroops, beneficiaryAddress }`. The PUT runs a best-effort immediate check, so a threshold that is already crossed may produce a pending XDR right away.
2. **Threshold crossed** — this can happen at settlement, during a background sweep, or when the worker calls `POST /workers/:address/auto-withdraw/check` manually.
3. **Fetch pending XDR** with `GET /workers/:address/auto-withdraw`. The response includes the pending transaction XDR when one is ready.
4. **Sign** the XDR with the worker key.
5. **Submit** the signed XDR with `POST /workers/:address/auto-withdraw/submit` and body `{ signedXdr }`.

### Routes

| Method | Path | Purpose |
| ------ | ---- | ------- |
| `GET` | `/workers/:address/auto-withdraw` | Read current configuration and any pending XDR. |
| `PUT` | `/workers/:address/auto-withdraw` | Create or update configuration. Body: `{ enabled, thresholdStroops, beneficiaryAddress }`. Runs a best-effort immediate check. |
| `DELETE` | `/workers/:address/auto-withdraw` | Disable/remove auto-withdraw configuration. |
| `POST` | `/workers/:address/auto-withdraw/check` | Manually run the threshold check. |
| `POST` | `/workers/:address/auto-withdraw/submit` | Submit a signed pending transaction. Body: `{ signedXdr }`. |

### Example exchange

```js
// Configure
await fetch(`/workers/${address}/auto-withdraw`, {
  method: 'PUT',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  },
  body: JSON.stringify({
    enabled: true,
    thresholdStroops: '1000000000',
    beneficiaryAddress: beneficiary,
  }),
});

// Fetch pending XDR
const pending = await fetch(`/workers/${address}/auto-withdraw`, {
  headers: { Authorization: `Bearer ${token}` },
}).then((r) => r.json());

// Sign pending.xdr with the worker key, then submit
await fetch(`/workers/${address}/auto-withdraw/submit`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  },
  body: JSON.stringify({ signedXdr }),
});
```

### Errors

| Status | Cause |
| ------ | ----- |
| `400` | Invalid address, invalid body fields, or missing `signedXdr`. |
| `401` | Missing, expired, or invalid session token. |
| `AutoWithdrawError.status` | Handler-level auto-withdraw errors (for example, no pending transaction to submit). |

## Tax profile and reports

### Routes

| Method | Path | Purpose |
| ------ | ---- | ------- |
| `GET` | `/workers/:address/tax-profile` | Read the stored tax profile. |
| `PUT` | `/workers/:address/tax-profile` | Save a tax profile via `saveTaxProfile`. |
| `GET` | `/workers/:address/tax-years` | List years with tax data. |
| `GET` | `/workers/:address/tax-summary?year=&format=csv` | Tax summary for a year, JSON by default or CSV when `format=csv`. |

### Profile fields

The `PUT` body is validated by `saveTaxProfile`. It accepts the worker's tax profile fields (for example legal name, address, and tax identifier fields as defined by the validator). Invalid or missing required fields respond with `400`.

### Year rules

`parseTaxYear` validates the `year` query parameter. It must be a valid tax year accepted by the parser; an invalid year responds with `400`.

### JSON vs CSV

`GET /workers/:address/tax-summary` returns JSON by default. With `format=csv` it returns CSV and sets a `Content-Disposition` header with a filename so browsers download it as a file.

### Privacy note

The tax profile is personal data. It is stored server-side for the worker address and used to generate tax summaries. Retention and deletion behaviour should be confirmed by a maintainer before this page is considered final.

### Errors

| Status | Cause |
| ------ | ----- |
| `400` | Invalid address, invalid profile fields, or invalid `year`. |
| `401` | Missing, expired, or invalid session token. |
| `TaxReportError.status` | Handler-level tax report errors (for example, no data for the requested year). |
