# Billing: Stuck API-Key Credit Reservations

## What is a reservation?

When an API key is used to pay for a job, the backend durably records a
*pending reservation* in the `pending-reservations` Redis hash before the job
is charged. This is money owed back to a customer if the job never completes,
so the hash has **no TTL** and is reconciled by the sweeper
(`reconcilePendingReservations()` in `src/billing.js`).

Each record carries an `accountId`, `questionId`, `amountStroops`, and a
`createdAt` timestamp.

## Why records get stuck

The sweeper reconciles records automatically, but it skips any record that is
malformed or has no usable `amountStroops`, logging
`... left for an operator`. Those records are kept forever until an operator
resolves them by hand.

## Inspecting and reconciling

The script loads `.env` (like `scripts/dr-sweep.js`):

```bash
# List all pending reservations (table: accountId, questionId,
# reservedStroops, age, jobExists, status)
node scripts/pending-reservations.js list

# Dry run (default): show what the sweeper would do, no writes
node scripts/pending-reservations.js reconcile

# Execute: run reconcilePendingReservations() once and print the summary
node scripts/pending-reservations.js reconcile --execute
```

`--execute` calls the same `reconcilePendingReservations()` used by the
sweeper, so it uses the same atomic `hdel` claim and cannot double-reconcile.

### Exit codes

| Code | Meaning |
|------|---------|
| `0`  | OK — no malformed/skipped records |
| `2`  | One or more records are malformed/skipped and left for an operator |
| `1`  | Unexpected error |

### Reading the output

- `status = ok` — the sweeper can reconcile this record automatically.
- `status = SKIP (...)` — the record is malformed or missing a valid
  `amountStroops`; it will not be reconciled and needs manual resolution.
- `jobExists` — whether the record references a job id.

## Resolving a skipped record by hand

1. Inspect the record in Redis (`HGET pending-reservations <key>`).
2. Decide the correct outcome:
   - **Restore credit** — the job never ran or failed before charging; credit
     the customer's balance by the intended amount.
   - **Charge** — the job did complete; ensure the charge was applied and do
     not restore credit.
3. Remove the record with `HDEL pending-reservations <key>` once resolved.
4. Re-run `node scripts/pending-reservations.js list` to confirm it is gone.

## Metric to watch

`arbiter_billing_reservations_reconciled_total` — a sustained gap between
reservations created and reconciled, or any `skipped > 0`, indicates records
are being left for an operator. (A Prometheus alert on `skipped > 0` is a
planned follow-up.)
