# Glossary

Shared definitions for domain terms used across the code, docs, and API responses. Entries are alphabetical; each links to the defining module.

## amount / amountStroops

`amount` is a human-readable USDC string (e.g. `"12.50"`), while `amountStroops` is the same value as an integer number of stroops (1 USDC = 10^7 stroops). Both appear on oracle responses; see [`src/oracle.js`](../src/oracle.js).

## API key (`ak_live_`)

A long-lived credential prefixed `ak_live_` used by integrators to authenticate server-to-server requests. Keys are issued and validated in [`src/server.js`](../src/server.js).

## Consensus mode

Selects how oracle results are aggregated across workers (e.g. majority vs. weighted). Returned as `consensusMode` on oracle responses; see [`src/oracle.js`](../src/oracle.js) and [`src/server.js`](../src/server.js).

## Tolerance

Numeric threshold (in stroops) within which worker submissions are considered to agree during consensus. Exposed as `tolerance`; see [`src/server.js`](../src/server.js).

## Established worker

A worker that has completed enough jobs to qualify for the fast path in collusion checks. Established status is determined in [`src/collusion.js`](../src/collusion.js).

## Fiat pool

A pool of fiat-denominated funds backing payouts, tracked separately from on-chain balances. See [`src/server.js`](../src/server.js).

## Invoice-billed account

An account billed via periodic invoices rather than per-request metering. See [`src/server.js`](../src/server.js).

## Match ratio

Fraction (0–1) of a worker's submissions that agree with the consensus result, used to detect collusion. Computed in [`src/collusion.js`](../src/collusion.js).

## Metered / prepaid balance

Account balance in stroops that is either consumed per request (metered) or topped up in advance (prepaid). See [`src/server.js`](../src/server.js).

## Private pool

A pool visible only to its members, indicated by `privatePool` on oracle responses. See [`src/oracle.js`](../src/oracle.js).

## Provenance

Metadata recording the origin and history of a result or submission (worker, timestamp, inputs). See [`src/oracle.js`](../src/oracle.js).

## Quorum

Minimum number of agreeing worker submissions required to finalize a result, exposed as `quorumSize` (a count of workers). See [`src/oracle.js`](../src/oracle.js).

## Reservation

A hold placed against an account's balance to cover a pending request, sized as `tier.priceStroops * MAX_SURGE_MULTIPLIER`. See [`src/server.js`](../src/server.js).

## Session token

A short-lived credential issued after authentication and used for subsequent requests. See [`src/server.js`](../src/server.js).

## Stroop

The smallest unit of USDC on Stellar; 1 USDC = 10^7 stroops. Integer stroop amounts are used throughout [`src/oracle.js`](../src/oracle.js) and [`src/server.js`](../src/server.js).

## Surge multiplier

Factor applied to a tier's base price during high demand, bounded by `MAX_SURGE_MULTIPLIER`. See [`src/server.js`](../src/server.js).

## Tier

A pricing/limits level for an account, with a base price in stroops (`tier.priceStroops`). See [`src/server.js`](../src/server.js).

## Undo window

The period during which a submitted result can still be cancelled, exposed as `cancellableUntil` (a timestamp). See [`src/oracle.js`](../src/oracle.js).
