# Question Lifecycle

This document describes the job statuses, outcomes, and transitions a question passes through in the oracle. It is intended for contributors and SDK authors who need to reason about job state without reverse-engineering `src/oracle.js`, `src/undoWindow.js`, `src/maintenanceWindows.js`, and `src/disasterRecovery.js`.

## Statuses

A job's `status` is one of:

- `holding` — created and waiting out the undo window before dispatch.
- `awaiting_workers` — dispatched to workers and waiting for responses.
- `reconciling` — settlement is in progress (e.g. after a dispatch pause or partial failure).
- `cancelling` — a cancel has been requested and is being processed.
- `settled` — terminal; the job has an `outcome`.

## Outcomes

A settled job's `outcome` is one of:

| Outcome | Who gets paid | On-chain call made |
| --- | --- | --- |
| `resolved` | Winning workers / question owner per settlement rules | Yes — settlement transaction |
| `refunded` | Question owner (refund) | Yes — refund transaction |
| `refund_pending_timeout` | Question owner (refund) | No — deferred to contract `refund_timeout()` |
| `lost_race_to_timeout_refund` | Question owner (refund) | Yes — refund already made by timeout path |

## State diagram

```mermaid
stateDiagram-v2
    [*] --> holding: startFulfillment (undo window enabled)
    [*] --> awaiting_workers: startFulfillment (dispatch directly)

    holding --> awaiting_workers: undo window expires, dispatch not paused
    holding --> reconciling: undo window expires, dispatch paused
    holding --> cancelling: cancel requested during hold

    awaiting_workers --> reconciling: dispatch paused / partial failure
    awaiting_workers --> settled: instant or quorum settlement
    awaiting_workers --> cancelling: cancel requested

    reconciling --> settled: refund (outcome refunded)
    reconciling --> settled: crash recovery (outcome refund_pending_timeout)

    cancelling --> settled: cancel processed (outcome refunded)

    settled --> [*]
```

## Transitions

### `startFulfillment` — create job

- **Trigger:** a question is submitted for fulfillment.
- **Function:** `startFulfillment` in `src/oracle.js`.
- **Store write:** creates the job with `status: 'holding'` when the undo window is enabled, otherwise dispatches directly and writes `status: 'awaiting_workers'`.
- **Side effects:** none beyond the job record until dispatch.

### Undo window expiry — `holding` → `awaiting_workers` / `reconciling`

- **Trigger:** the undo window elapses (`src/undoWindow.js`).
- **Function:** undo window completion handler in `src/oracle.js`.
- **Store write:** re-checks dispatch pause; writes `status: 'awaiting_workers'` if dispatch is allowed, or `status: 'reconciling'` if dispatch is paused.
- **Side effects:** dispatch to workers when allowed; otherwise proceeds to refund.

### Dispatch pause — `awaiting_workers` → `reconciling` → `settled`

- **Trigger:** dispatch is paused (maintenance window, `src/maintenanceWindows.js`).
- **Function:** pause handling in `src/oracle.js`.
- **Store write:** `status: 'reconciling'`, then `status: 'settled'` with `outcome: 'refunded'`.
- **Side effects:** refund transaction; webhook emitted; provenance and earnings updated for the refund.

### Crash recovery — `reconciling` → `settled`

- **Trigger:** a crash during reconciliation is detected by the recovery sweep (`src/disasterRecovery.js`).
- **Function:** recovery sweep in `src/oracle.js`.
- **Store write:** `status: 'settled'` with `outcome: 'refund_pending_timeout'`.
- **Side effects:** no on-chain call at this point; the contract's `refund_timeout()` is expected to complete the refund.

### Cancel — `holding` / `awaiting_workers` → `cancelling` → `settled`

- **Trigger:** a cancel is requested.
- **Function:** cancel handling in `src/oracle.js`.
- **Store write:** `status: 'cancelling'`, then `status: 'settled'` with `outcome: 'refunded'`.
- **Side effects:** refund transaction; webhook emitted; provenance and earnings updated.

### Instant / quorum settlement — `awaiting_workers` → `settled`

- **Trigger:** instant settlement or quorum reached.
- **Function:** settlement paths in `src/oracle.js`.
- **Store write:** `status: 'settled'` with `outcome: 'resolved'`, or `outcome: 'lost_race_to_timeout_refund'` when a timeout refund already won the race.
- **Side effects:** settlement or refund transaction; webhook emitted; provenance, reputation, collusion, and earnings updated.

## Failure fallbacks

- **Contract `refund_timeout()`:** completes refunds for jobs settled with `refund_pending_timeout`.
- **Recovery sweep (`src/disasterRecovery.js`):** detects crashed reconciliation and settles the job with `refund_pending_timeout`.
- **Reservation reconciliation:** reconciles worker reservations when dispatch is paused or cancelled.

## `GET /oracle/:jobId`

- `holding`: returns the job with `status: 'holding'` and no outcome.
- `awaiting_workers`: returns the job with `status: 'awaiting_workers'` and no outcome.
- `reconciling`: returns the job with `status: 'reconciling'` and no outcome.
- `cancelling`: returns the job with `status: 'cancelling'` and no outcome.
- `settled`: returns the job with `status: 'settled'` and its `outcome`.
