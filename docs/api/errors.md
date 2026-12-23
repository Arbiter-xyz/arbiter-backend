# API Errors

Every route in this API returns errors as a JSON object with a single required
field, `error`, containing a human-readable message:

```json
{ "error": "rate limit exceeded for auth" }
```

Some routes add extra fields alongside `error` to help clients react without
parsing the message string:

| Extra field | Where it appears | Meaning |
| --- | --- | --- |
| `reason` | Dispatch pause responses (`503`) | Machine-readable reason the dispatch loop is paused. |
| `resumesAt` | Dispatch pause responses (`503`) | ISO-8601 timestamp when dispatch is expected to resume. |
| Deposit instructions | `402` responses on deposit-gated routes | Address/amount details the client needs to fund the account. |

Clients should always branch on the HTTP status code (and, where present, the
`reason` field) rather than on the `error` message text.

## Status codes

| Status | Meaning in this API | Retryable? | Recommended client action |
| --- | --- | --- | --- |
| `400` | Bad request. Also used deliberately for sponsor failures (e.g. `POST /sponsor`), where the upstream sponsor rejected the request. | No | Fix the request payload; surface the `error` message to the caller. |
| `401` | Missing or invalid authentication credentials. | No | Re-authenticate and retry once with fresh credentials. |
| `402` | Payment required. Two body shapes exist: a plain `{ "error": "..." }` and a body that also carries deposit instructions. | No | Inspect the body for deposit instructions; fund the account, then retry. |
| `403` | Authenticated but not permitted (e.g. admin-only routes). | No | Do not retry; the caller lacks permission. |
| `404` | The requested resource does not exist. | No | Do not retry; verify the identifier. |
| `409` | Conflict with current state (e.g. duplicate resource or invalid state transition). | No | Re-read the resource, reconcile state, then decide whether to retry. |
| `429` | Rate limit exceeded for a bucket (`rate limit exceeded for <bucket>`). No `Retry-After` header is sent. | Yes | Back off exponentially and retry; respect the bucket named in the message. |
| `500` | Unexpected server error. | Yes (bounded) | Retry with backoff a limited number of times; report if it persists. |
| `502` | Upstream failure, e.g. anchor failures on anchor-backed routes. | Yes | Retry with backoff; the upstream dependency may recover. |
| `503` | Service unavailable. Returned while the server is draining (`Retry-After: 1`) and during a dispatch pause (computed `Retry-After`, plus `reason`/`resumesAt`). | Yes | Honor the `Retry-After` header before retrying. |

## Retryable vs not (for SDK authors)

- **Retryable:** `429`, `500` (bounded), `502`, `503`. For `503`, always honor
  `Retry-After` when present. For `429`, back off exponentially — there is no
  `Retry-After` header.
- **Not retryable:** `400`, `401`, `402`, `403`, `404`, `409`. Retrying without
  changing the request or credentials will not succeed.
- Domain error classes (`TeamError`, `AutoWithdrawError`, `TaxReportError`) carry
  their own status codes and should be mapped to the same retryability rules
  above based on the status they expose.

The TypeScript SDK (`sdk/typescript/src/errors.ts`) and Python SDK
(`sdk/python/src/arbiter_sdk/errors.py`) error mappings should agree with this
guide. Any discrepancies found while checking them should be filed as
follow-ups rather than changed here.
