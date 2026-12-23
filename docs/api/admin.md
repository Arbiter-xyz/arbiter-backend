# Admin API

This document describes every `/admin` route exposed by `src/server.js` (plus the
fault-injection routes mounted via `mountFaultRoutes`). These are operational /
support endpoints used by the ops console; they are **not** part of the public
API surface.

> **Out of scope:** this document describes existing behaviour only. It does
> not propose or describe any behaviour changes.

---

## Authentication

All `/admin` routes are gated by the `requireAdmin` middleware defined in
[`src/adminAuth.js`](../../src/adminAuth.js). The model is a **shared bearer
token**:

| Condition | Status | Body |
| --- | --- | --- |
| `ADMIN_TOKEN` env var is unset/empty | `503 Service Unavailable` | `{ "error": "admin disabled" }` |
| Missing or wrong `Authorization: Bearer <token>` | `401 Unauthorized` | `{ "error": "unauthorized" }` |
| Token valid but caller lacks required role | `403 Forbidden` | `{ "error": "forbidden" }` |

### Headers

| Header | Required | Purpose |
| --- | --- | --- |
| `Authorization: Bearer <ADMIN_TOKEN>` | Yes | Shared admin token. Compared in constant time. |
| `X-Admin-TOTP: <code>` | Optional | If `ADMIN_TOTP_SECRET` is configured, a valid TOTP code is required in addition to the bearer token. |
| `X-Admin-Role: <role>` | Optional | Selects the caller's role for role-gated routes (e.g. `ops`, `admin`). Defaults to the lowest privileged role when omitted. |

There is **no rate limit** on these routes: they do not spend a network fee, and
the bearer-token gate is the actual access control.

### State-changing routes

Routes that mutate state are marked **Mutating** below. Read-only routes are
marked **Read-only**. Callers should treat mutating routes as non-idempotent
unless otherwise noted.

---

## Common query parameters

Pagination is **not** shared across listing routes — each route that accepts
`limit`/`offset` says so in its own **Query** line, and routes that don't read
them document `Query: none`:

| Parameter | Type | Default | Clamp | Notes |
| --- | --- | --- | --- | --- |
| `limit` | integer | `50` (`100` on `/admin/collusion`) | max `200` (`500` on `/admin/collusion`) | Values `<= 0` or non-numeric fall back to the default. |
| `offset` | integer | `0` | — | Negative values are treated as `0`. Only `/admin/transactions`, `/admin/workers` and `/admin/payers` read it. |

Response shapes are also route-specific: each route below documents the exact
top-level keys its handler returns.

---

## Routes

### `GET /admin/transactions`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** `limit` (default `50`, max `200`), `offset` (default `0`)
- **Response:** `{ total: number, transactions: Transaction[] }` — `total` is
  the full index size, `transactions` the requested page of
  `{ questionId, ...job }` rows.

Lists recent transactions, newest first, via `listTransactions()`. With the
Postgres store (`DATABASE_URL`) filters run as one indexed SQL query over every
live job; with Redis or the in-memory store a filtered request scans the
bounded job-id index (the most recent 5,000 jobs) in memory.

---

### `GET /admin/workers`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** `limit` (default `50`, max `200`), `offset` (default `0`)
- **Response:** `{ workers: Worker[] }` — each row carries `workerId`,
  `totalAnswers`, `matched`, `matchRatio`, `established`, `stake`, `owed`.

Lists registered workers. Pagination via `limit`/`offset` query params (see above).

---

### `GET /admin/workers/:address/risk`

- **Auth:** `requireAdmin` (`503` when no admin token is configured, `401` on a
  missing/wrong token)
- **Mutating:** No
- **Path params:** `address` — worker id (normally a Stellar address)
- **Response:** `{ workerId, score, level, flagged, confidence, signals,
  informationalOnly: true, computedAt }`; `404` if the backend has no recorded
  outcome or session for the worker.

Informational risk score (0–100) for the manual review queue, combining match
ratio vs consensus, on-chain stake vs `WORKER_MIN_STAKE_STROOPS`, and answers
per hour in the worker's current SSE session. `level` is `low` / `medium`
(≥ 40) / `high` (≥ 70) / `insufficient_data`. A signal without a meaningful
sample (fewer answers than the reputation gate, stake gate disabled, session
under 10 minutes) is reported with `risk: null` and left out of the score;
`confidence` is the share of signal weight that was scorable, and a worker is
only `flagged` when it is `high` **and** `confidence ≥ 0.5`, so a new worker
cannot be flagged on velocity alone. The score never affects dispatch
eligibility. Backed by [`src/workerRisk.js`](../../src/workerRisk.js).

---

### `GET /admin/payers`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** `limit` (default `50`, max `200`), `offset` (default `0`)
- **Response:** `{ payers: Payer[] }` — each row carries `payerAddress`,
  `totalTracked`, `totalSpend`, `settled`, `successRate`, `loyaltyTier`.

Lists registered payers. Pagination via `limit`/`offset` query params (see above).

---

### `GET /admin/treasury`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** none
- **Response:** `{ configured: false }` when no platform address is set;
  otherwise `{ configured: true, platformAddress, xlmBalance, usdcBalance,
  fiatPool }` where `fiatPool` is `{ address, xlmBalance, usdcBalance }` or
  `{ address, error }` when the pool balance could not be read.

---

### `GET /admin/fees`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** none (full-index aggregate, cannot be paginated)
- **Response:** `{ resolvedCount: number, totalFeeRevenue: string }`

Sums the platform's fee cut across every settled+resolved job.

---

### `GET /admin/payouts`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** none (handler uses the store's default page)
- **Response:** `{ payouts: Payout[] }` — self-reported SEP-24 withdrawal
  records, newest first.

---

### `GET /admin/kyc`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** none (handler uses the store's default page)
- **Response:** `{ customers: KycRecord[] }` — self-reported SEP-12 customer
  status per address.

---

### `GET /admin/referrals`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** none
- **Response:** `{ referrers: ReferrerSummary[] }` — each row carries
  `referrer`, `code`, `uses`, `totalReferees` and the referral counts.

Lists referrers.

---

### `GET /admin/referral-earnings`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** none
- **Response:** `{ workers: ReferralEarning[] }` — per-worker rows with
  `worker`, `referredPayers`, `earnedStroops`, `earned` and their `referrals`.

Lists informational referral credit per worker for the payers they brought in.
Bookkeeping only — nothing here is paid out.

---

### `GET /admin/read-replica`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** none
- **Response:** `{ mode: string, replicaConfigured: boolean }` — reports
  honestly where admin reads are served from (`{ mode: "primary",
  replicaConfigured: false }` today).

---

### `GET /admin/collusion`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** `limit` only (default `100`, max `500`) — no `offset`
- **Response:** `{ pairs: CollusionFlag[] }`

Lists collusion flags. Note the different pagination bounds from the other
listing routes, and that only `limit` is read.

---

### `GET /admin/collusion/workers/:workerId`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Path params:** `workerId` — worker identifier
- **Query:** none
- **Response:** `{ workerId, suspended, pairs: PairScore[] }`

Returns collusion details for a single worker: the tracked partner pairs
scored highest-first, plus any active routing suspension.

---

### `GET /admin/maintenance-windows`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** none
- **Response:** `{ windows: MaintenanceWindow[] }`

Lists scheduled maintenance windows. Backed by
[`src/maintenanceWindows.js`](../../src/maintenanceWindows.js).

---

### `POST /admin/maintenance-windows`

- **Auth:** `requireAdmin`
- **Mutating:** **Yes** — creates a maintenance window.
- **Body:** `{ startsAt, endsAt, reason? }` (ISO-8601 timestamps)
- **Response:** `201 Created` with the created `MaintenanceWindow` object
  (`{ id, startsAt, endsAt, reason?, createdAt, createdBy, ... }`) as the
  body — not wrapped in a `window` key. `400` with `{ error }` on invalid
  input; `503`/`401`/`403` as per the auth table.

Schedules a new maintenance window. Backed by
[`src/maintenanceWindows.js`](../../src/maintenanceWindows.js).

---

### `DELETE /admin/maintenance-windows/:id`

- **Auth:** `requireAdmin`
- **Mutating:** **Yes** — removes a maintenance window.
- **Path params:** `id` — maintenance window identifier
- **Response:** `{ ok: true }` on success; `404` with `{ error }` if not found.

---

### `POST /admin/collusion/clear`

- **Auth:** `requireAdmin`
- **Mutating:** **Yes** — clears the routing suspension for a reviewed pair.
- **Body:** `{ workers: [workerIdA, workerIdB], note? }` — exactly two worker
  ids; `note` is recorded on the flag.
- **Response:** the updated flag record itself (the `CollusionFlag` with
  `reviewedAt`, `reviewedScore` and optional `reviewNote` added) — not a
  `{ cleared: number }` count. `400` when `workers` is not exactly two ids;
  `404` when no flag exists for the pair.

---

### `POST /admin/recovery/sweep`

- **Auth:** `requireAdmin`
- **Mutating:** **Yes**, unless `dryRun=true`.
- **Query:** `dryRun` — when `true`, reports what *would* be swept without
  mutating state.
- **Response:** the sweep report: `{ dryRun, startedAt, durationMs,
  currentLedger, onChainPending, consistentSnapshot, items, summary }` where
  `summary` counts `refunded`, `alreadySettled`, `errors`, `deferred`,
  `skipped`, `flagged` and `byReason`. When the on-chain pending index cannot
  be read consistently the report is `{ startedAt, finishedAt, consistent:
  false, scanned, items: [], refundsAttempted: 0 }` instead. `409` when
  another sweep is running; `502` with `{ error }` on scan failure.

Runs the recovery sweep. With `dryRun=true` this is effectively read-only.

---

## Fault-injection routes

The fault-injection routes are mounted via `mountFaultRoutes` and are also
gated by `requireAdmin`. They exist to exercise failure paths in staging and
should not be used in production.

| Method | Path | Mutating | Description |
| --- | --- | --- | --- |
| `GET` | `/admin/faults` | No | Lists currently armed faults (`{ faults: [...] }`). |
| `POST` | `/admin/faults` | **Yes** | Arms a fault (body describes the fault to inject; returns `201` with `{ fault }`). |
| `DELETE` | `/admin/faults/:id` | **Yes** | Disarms a single fault by id (`204` if removed, `404` if not found). |
| `DELETE` | `/admin/faults` | **Yes** | Disarms all faults (`204`). |

All fault-injection routes share the same auth model as the rest of `/admin`
(`503` when `ADMIN_TOKEN` is unset, `401` unauthorized, `403` forbidden).

---

## See also

- [`src/adminAuth.js`](../../src/adminAuth.js) — `requireAdmin` middleware and
  token/role/TOTP checks.
- [`src/maintenanceWindows.js`](../../src/maintenanceWindows.js) — maintenance
  window storage and scheduling.
- [Collusion review runbook](../runbooks/collusion-review.md) — how operators
  triage and clear flagged pairs.
