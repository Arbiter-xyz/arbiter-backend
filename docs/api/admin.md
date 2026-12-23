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

Pagination is route-specific (see each route). Where `limit`/`offset` are
supported, handlers clamp `limit` with `Math.min(Number(limit) || <default>, <max>)`
and use `Number(offset) || 0` (no negative clamp and no `limit`/`offset` echo in
responses unless noted).

---

## Routes

### `GET /admin/transactions`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** `limit` (default `50`, max `200`), `offset` (default `0`), and
  optional filters `payer`, `status`, `outcome`, `from` (inclusive), `to`
  (exclusive) — times are epoch milliseconds or ISO-8601, on the job's
  `createdAt`. Invalid filters return `400`.
- **Response:** `{ total, transactions: Transaction[] }`

Lists recent transactions, newest first, via `listTransactions()`. With the
Postgres store (`DATABASE_URL`) filters run as one indexed SQL query over every
live job; with Redis or the in-memory store a filtered request scans the
bounded job-id index (the most recent 5,000 jobs) in memory.

---

### `GET /admin/workers`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** `limit` (default `50`, max `200`), `offset` (default `0`)
- **Response:** `{ workers: Worker[] }`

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
- **Response:** `{ payers: Payer[] }`

Lists registered payers. Pagination via `limit`/`offset` query params (see above).

---

### `GET /admin/treasury`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** none
- **Response:** `{ balance, ... }` — current treasury snapshot.

---

### `GET /admin/fees`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** none
- **Response:** Fee revenue object from `getFeeRevenue()`.

---

### `GET /admin/payouts`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** none
- **Response:** `{ payouts: Payout[] }` (array form; non-array results are wrapped as `{ payouts: result?.payouts || [] }`)

Lists anchor payout records.

---

### `GET /admin/kyc`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** none
- **Response:** `{ customers: KycRecord[] }` (array form; non-array results are wrapped as `{ customers: result?.kyc || result?.customers || [] }`)

Lists anchor KYC records.

---

### `GET /admin/referrals`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** none
- **Response:** `{ referrers: Referral[] }`

Lists referrers.

---

### `GET /admin/referral-earnings`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** none
- **Response:** `{ workers: WorkerReferralEarning[] }`

Lists informational referral credit per worker for the payers they brought in.
Bookkeeping only — nothing here is paid out.

---

### `GET /admin/read-replica`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** none
- **Response:** Read-replica status object from `getReadReplicaStatus()` (e.g. status/lag fields).

Where admin reads are coming from (replica or primary) and the replica's lag.

---

### `GET /admin/collusion`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Query:** `limit` (default `100`, max `500`); `offset` is not read by this route.
- **Response:** `{ pairs: CollusionFlag[] }`

Lists collusion flags. Flags are leads for review, not verdicts. See the
[collusion review runbook](../runbooks/collusion-review.md) for how to triage
and clear flagged pairs.

---

### `GET /admin/collusion/workers/:workerId`

- **Auth:** `requireAdmin`
- **Mutating:** No
- **Path params:** `workerId` — worker identifier
- **Query:** none
- **Response:** Collusion report object for the worker from `getWorkerCollusionReport()`.

Returns collusion details for a single worker.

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
- **Body:** `{ startsAt, endsAt, reason? }` — each timestamp is epoch
  milliseconds or an ISO-8601 string with an explicit offset
  (`2026-01-01T09:00:00Z`, `2026-01-01T10:00:00+01:00`) or a date
  (`2026-01-01`, read as UTC midnight). A date-time without an offset is
  rejected with `400`, since it would otherwise be read in the server's
  local timezone.
- **Response:** `201` with the created `MaintenanceWindow` object (not wrapped).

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
- **Mutating:** **Yes** — clears collusion flags.
- **Body:** `{ workers: [workerA, workerB], note? }` — exactly two worker ids.
- **Response:** the cleared flag record object (the value returned by `clearPairFlag()`); `404` with `{ error }` if no flag exists for the pair.

Clears a reviewed pair's routing suspension. Only a strictly worse score
re-suspends afterwards. See the [collusion review runbook](../runbooks/collusion-review.md)
for the review procedure and decision checklist.

---

### `POST /admin/recovery/sweep`

- **Auth:** `requireAdmin`
- **Mutating:** **Yes**, unless `dryRun` is truthy.
- **Query / Body:** `dryRun` — may be supplied as a query parameter or as a
  JSON body field. Parsing is strict and case-insensitive:
  - `true`, `1`, `yes` → dry run (reports what *would* be swept without
    mutating state).
  - `false`, `0`, `no` → live sweep.
  - Any other value, or a misspelled key (e.g. `dryrun`), returns
    `400 Bad Request` without sweeping.
- **Query / Body:** `confirm` — a live sweep requires the explicit
  `confirm=live` flag (query or JSON body). If `dryRun` is false/absent and
  `confirm=live` is not supplied, the route returns `400 Bad Request` without
  sweeping.
- **Response:** recovery sweep report object from `runRecoverySweep()` (includes sweep details); `409` if another sweep is already running.
- **Errors:** `400 Bad Request` for an unrecognised `dryRun` value, a
  misspelled key, or a live sweep without `confirm=live`.

Runs the recovery sweep. With a truthy `dryRun` this is effectively read-only.
Always run the dry run first, then repeat the request with `dryRun=false` and
`confirm=live` to perform the live sweep.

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
