# Money Flows

Every path in this backend that moves real USDC, who signs it, and what guards it.

Each flow below lists: trigger, funds source, destination, on-chain call, signer, off-chain ledger touched, idempotency guard, failure fallback, and the alert that fires.

---

## 1. Classic escrow (ask / resolve / refund)

- **Trigger:** `POST /ask` (question funded), `resolve` / `refund` settlement.
- **Implementing functions:** `issueChallengeIdempotent`, `verifyPayment`, `startFulfillment` in `src/oracle.js`; settlement via `src/stellarClient.js`.
- **Funds source:** payer's Stellar account (USDC).
- **Destination:** escrow contract (`config.contractId`), then worker on resolve or payer on refund.
- **On-chain call:** `create_escrow` / `resolve` / `refund` on the escrow contract.
- **Signer:** user key (payer signs the funding tx; worker signs the claim). Platform does not sign.
- **Off-chain ledger touched:** `jobs` store (`src/jobs.js`), payer index (`src/payerIndex.js`).
- **Idempotency guard:** `issueChallengeIdempotent` dedupes challenge issuance; job id is the natural key for settlement.
- **Failure fallback:** unresolved jobs remain in escrow; admin recovery sweep (flow 6) can refund.
- **Alert:** treasury monitor (`startTreasuryMonitor` in `src/alerting.js`).

## 2. Metered prepaid balance

- **Trigger:** `POST /ask` with a metered payer.
- **Implementing functions:** `askMetered`, `getMeteredBalance`, `depositInstructions` in `src/metered.js`; route in `src/server.js` (metered charge path).
- **Funds source:** payer's on-chain prepaid balance held by the metered contract.
- **Destination:** metered contract balance, debited per question.
- **On-chain call:** metered `charge` / balance debit.
- **Signer:** user key (payer authorizes the debit); platform does not sign.
- **Off-chain ledger touched:** metered balance cache in `src/metered.js`.
- **Idempotency guard:** question id / challenge id dedupe on charge.
- **Failure fallback:** insufficient balance returns an error; no partial debit.
- **Alert:** `isInsufficientBalanceError` surfaces to caller; treasury monitor.

## 3. API-key fiat pool (credit reserve / settle)

- **Trigger:** `POST /ask` authenticated with an API key.
- **Implementing functions:** `resolveApiKey`, `extractApiKey` in `src/apiKeyAuth.js`; `reserveCredit`, `settleReservation`, `getCreditBalanceStroops` in `src/billing.js`; route in `src/server.js`.
- **Funds source:** `config.billing.fiatPoolAddress` (platform fiat pool).
- **Destination:** escrow contract, then worker on resolve.
- **On-chain call:** platform-signed transfer from the fiat pool to escrow.
- **Signer:** platform admin key (`PLATFORM_SECRET`).
- **Off-chain ledger touched:** credit ledger in `src/billing.js` (reserve then settle).
- **Idempotency guard:** `reserveCredit` creates a pending reservation keyed by request; `startPendingReservationSweeper` expires stale reservations.
- **Failure fallback:** reservation is released if settlement fails; sweeper reclaims pending reservations.
- **Alert:** treasury monitor; billing errors logged via `logger`.

## 4. Sponsor fee-bumps

- **Trigger:** sponsor routes in `src/server.js` (onboard, submit payment, stake, withdraw, withdraw-to, withdraw-balance).
- **Implementing functions:** `buildSponsoredOnboardTx`, `finalizeSponsoredOnboardTx`, `feeBumpSubmitPayment`, `feeBumpStake`, `feeBumpWithdraw`, `feeBumpWithdrawTo`, `feeBumpWithdrawBalance` in `src/sponsor.js`.
- **Funds source:** platform sponsor account (fee-bump source).
- **Destination:** Stellar network fee pool; the inner transaction moves the user's own funds.
- **On-chain call:** fee-bump transaction wrapping a user-signed inner tx.
- **Signer:** user key signs the inner tx; platform admin key (`PLATFORM_SECRET`) signs the fee-bump envelope.
- **Off-chain ledger touched:** none (fees only).
- **Idempotency guard:** inner tx sequence number / hash; sponsor routes validate the inner tx before wrapping.
- **Failure fallback:** fee-bump rejected if inner tx invalid; no funds move.
- **Alert:** treasury monitor tracks sponsor account balance.

## 5. Auto-withdraw

- **Trigger:** scheduled sweep (`startAutoWithdrawSweep`) or `POST` settings change.
- **Implementing functions:** `getAutoWithdrawSettings`, `setAutoWithdrawSettings`, `deleteAutoWithdrawSettings`, `checkAutoWithdraw`, `submitAutoWithdraw`, `startAutoWithdrawSweep` in `src/autoWithdraw.js`; `recordWorkerWithdrawal` in `src/earnings.js`.
- **Funds source:** worker's on-chain owed balance.
- **Destination:** worker's chosen withdrawal address.
- **On-chain call:** `withdraw` / `withdraw_to` on the escrow contract.
- **Signer:** platform admin key (`PLATFORM_SECRET`) submits on the worker's behalf after the worker opts in.
- **Off-chain ledger touched:** earnings ledger (`src/earnings.js`).
- **Idempotency guard:** `checkAutoWithdraw` gates on threshold and last-withdraw state; `submitAutoWithdraw` records the withdrawal.
- **Failure fallback:** failed withdrawal leaves balance intact; retried on next sweep.
- **Alert:** treasury monitor; `AutoWithdrawError` logged.

## 6. Refunds / recovery sweep

- **Trigger:** admin recovery sweep (`startRecoverySweeper`) or manual admin action.
- **Implementing functions:** `runRecoverySweep`, `defaultRecoveryDeps`, `startRecoverySweeper` in `src/disasterRecovery.js`; admin recovery route in `src/server.js`.
- **Funds source:** escrow contract (stuck/unresolved jobs).
- **Destination:** original payer.
- **On-chain call:** `refund` on the escrow contract.
- **Signer:** platform admin key (`PLATFORM_SECRET`).
- **Off-chain ledger touched:** `jobs` store; credit ledger restored on refund (see invariants).
- **Idempotency guard:** job id; sweep skips already-refunded jobs.
- **Failure fallback:** job remains in escrow for the next sweep.
- **Alert:** treasury monitor; recovery sweep logs via `logger`.

## 7. Stripe credit (off-chain)

- **Trigger:** Stripe webhook (`POST /billing/webhook`).
- **Implementing functions:** `createCheckoutSession`, `handleStripeWebhook`, `rotateApiKey` in `src/billing.js`.
- **Funds source:** Stripe payment (fiat).
- **Destination:** off-chain credit ledger (no on-chain movement at this step).
- **On-chain call:** none.
- **Signer:** none (Stripe signature verified by `handleStripeWebhook`).
- **Off-chain ledger touched:** credit ledger in `src/billing.js`.
- **Idempotency guard:** Stripe event id dedupe in `handleStripeWebhook`.
- **Failure fallback:** webhook returns non-2xx so Stripe retries.
- **Alert:** billing errors logged via `logger`.

---

## Keys and trust

- **`PLATFORM_SECRET`** — the platform admin key. Powers: API-key fiat pool transfers (flow 3), sponsor fee-bumps (flow 4), auto-withdraw submission (flow 5), and the admin recovery sweep (flow 6). A leak lets an attacker move funds from the fiat pool, sponsor arbitrary transactions, and trigger withdrawals/refunds.
- **API key** — authenticates a payer to the API-key fiat pool. A leaked API key can spend the associated account's credit and trigger fiat-pool charges up to the credit balance.
- **Session token** — authenticates a worker/payer session. A leaked session token can act as that user: submit answers, claim payouts, and change auto-withdraw settings (moving that user's own funds).
- **User key** — signs classic escrow funding and metered debits; never held by the platform.

---

## Invariants

- Payouts never exceed the escrow balance for a job.
- Credit never goes negative, except for invoice accounts explicitly allowed to carry a balance.
- Every on-chain movement is idempotent by job id, challenge id, or Stripe event id.
- Refunds restore any credit that was reserved for the refunded job.
- Sponsor fee-bumps only wrap user-signed inner transactions; the platform never signs the inner tx.
- Auto-withdraw only submits for workers who have opted in and met the threshold.
