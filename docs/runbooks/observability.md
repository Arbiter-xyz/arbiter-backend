# Observability Runbook

First response for every alert fired by
[`ops/observability/prometheus/alerts.yml`](../../ops/observability/prometheus/alerts.yml).
Each alert's `runbook_url` deep-links to one section below, so the anchor in
the alert always lands on the matching heading.

Shared first response, before any section below:

1. `GET /health` — returns `ok`, the online worker count, the contract id and
   a deployment fingerprint (including whether the store answered a ping).
2. `GET /metrics` — the Prometheus text format (Bearer `METRICS_TOKEN` if one
   is set). The alert expressions are the source of truth for every number
   referenced here.
3. Backend logs — the alert name and `instance` label narrow the window.

Severity split: `critical` alerts mean money or availability is at risk and
need an immediate human; `warning` alerts can wait for the next working
session unless they persist across two evaluation windows.

## ArbiterBackendDown

The scraper cannot reach `arbiter-backend` at all (`up{job="arbiter-backend"}
== 0`). Severity: critical.

Check whether the process is running and the port is listening, then look for
a crash loop in the logs. If the instance is healthy locally, check the
network path the scraper uses (security group, load balancer target health).
Restart the service; if it starts and dies again, capture the crash output
before touching anything else — a failing boot is usually a config or
migration problem, not a resource one.

## ArbiterHighErrorRate

More than 5% of requests in the last five minutes answered 5xx, and traffic is
non-trivial. Severity: critical.

Find the failing route first: the logs group errors by path, and
`arbiter_http_requests_total{status="5.."}` breaks the rate down by route. A
spike on one route usually means an upstream dependency (Redis, the Soroban
RPC, an oracle call) started failing — fix the dependency, not the route. If
errors are spread across all routes, check CPU/memory and the Redis connection
pool before anything else.

## ArbiterHighLatency

p95 request latency over the last five minutes is above 2 seconds. Severity:
warning.

Check `arbiter_store_up` and the chain RPC health first — both dependencies
sit on the hot path of most routes. Then look at in-flight job count
(`arbiter_jobs_inflight`): a burst of pending work with a small worker fleet
shows up here before it shows up as stuck questions. If latency tracks CPU,
scale the fleet; if it tracks Redis, check for a slow `KEYS`/large payload.

## ArbiterStoreDown

`arbiter_store_up == 0`: the backend cannot reach Redis. Severity: critical.

`GET /health` reports `storeReachable: false` in the fingerprint when this is
real. Check the Redis process/container and the `REDIS_URL` endpoint, then the
network between them. While the store is down the backend falls back to
in-memory state — restart the backend **after** Redis is back so it reattaches
to durable state rather than layering fresh in-memory writes on top.

## ArbiterStoreNotDurable

`arbiter_store_durable == 0`: the backend is running on the in-memory store,
so a restart will lose all state. Severity: critical.

This usually means `REDIS_URL` was blank or unreachable at boot and the
process silently degraded to memory. Verify `REDIS_URL` in the environment and
that the Redis instance is reachable from the host, then restart the backend
so it comes up on Redis. Do not let a job-settling window run on memory: paid
questions live in the store.

## ArbiterChainRpcDown

`arbiter_chain_rpc_up == 0`: the backend cannot reach the Soroban RPC at
`SOROBAN_RPC_URL`. Severity: critical.

Nothing can be paid for or settled while this lasts. Check the RPC endpoint's
status page and the host's outbound network. If the endpoint is a public RPC,
consider a failover URL. The backend retries on its own — once the probe
recovers, confirm settlement resumes by watching
`arbiter_settlements_total{outcome="resolved"}` tick up again.

## ArbiterChainLedgerStalled

The RPC answers but its latest ledger has not advanced for five minutes.
Severity: warning.

The endpoint is up but the network behind it is stuck (or the node is
lagging). Check the Stellar/Soroban network status for the configured network.
If only one RPC endpoint shows this, switch `SOROBAN_RPC_URL` to a healthy
one. Unlike `ArbiterChainRpcDown` the backend keeps retrying, so questions
delay but do not fail outright.

## ArbiterAdminCallFailures

On-chain admin calls (the `method` label) failed at least three times in
fifteen minutes on one instance. Severity: warning.

Pull the failing invocations from the logs — they carry the simulation error.
The usual causes are a stale contract id after a redeploy, insufficient
contract/auth state, or a fee bump that never landed. Confirm the contract id
in the environment matches the deployed contract before retrying; never retry
blindly more than once, a partially applied admin call can leave the contract
in a mixed state.

## ArbiterSettlementFellBackToTimeout

A paid question could be neither resolved nor refunded and fell back to
`refund_timeout()`; its payer is waiting on the timeout path. Severity:
warning.

Find the job id in the logs (`refund_pending_timeout`). Check why resolution
failed first — usually the oracle answer was rejected or the chain call errored
(`ArbiterAdminCallFailures` often fires alongside). The timeout refund
completes on its own once the chain allows it; verify with
`GET /oracle/:jobId` that the outcome flips to refunded, and only then close
the incident. If the timeout refund also fails, treat it as an escrow-stranded
case below.

## ArbiterQuestionsStuckInFlight

A paid question has been in flight for more than fifteen minutes
(`arbiter_job_oldest_inflight_age_seconds > 900`). Severity: warning.

In flight means claimed by a worker but not settled. Check worker liveness
(`onlineWorkers` in the `/health` payload) — a crashed worker mid-job is the
usual cause. The stale-inflight recovery path reclaims these automatically
(`ArbiterEscrowStranded` fires only if it does not); if jobs keep stacking up
with no worker online, restart the worker fleet and watch the oldest age go
back down.

## ArbiterEscrowStranded

Paid questions are sitting in escrow and the recovery sweep is not refunding
them. Severity: critical — payer money is stuck.

Inspect the actionable-pending gauge by `reason`
(`orphaned`, `stale_inflight`, `failed_settlement`; `inconsistent` is the
separate alert below). Run the sweep manually and read its classifications
first:

```
POST /admin/recovery/sweep?dryRun=true
```

If the dry run classifies the questions correctly, run the real sweep
(`POST /admin/recovery/sweep`). If it cannot classify them, the sweep itself
is failing — see `ArbiterRecoverySweepFailing`. Full detail is in the
[Disaster Recovery Runbook](disaster-recovery.md).

## ArbiterEscrowInconsistent

A question is settled locally but still `Pending` on-chain — the two views of
escrow disagree. Severity: critical.

This is the one reason the sweep never auto-refunds: refunding a question the
chain still holds open would double-spend the escrow. Compare the local record
(`GET /oracle/:jobId`) with the on-chain state for that question id. If the
chain is ahead, the settlement transaction never landed — resubmit it; if the
local record is wrong, correct it through the admin path before running any
sweep, then re-run the dry run to confirm the gauge clears.

## ArbiterRecoverySweepFailing

The recovery sweep failed at least three times in thirty minutes (it cannot
scan the chain). Severity: warning.

Stranded payers would not be refunded while this persists. Check the sweep
logs for the scan error — most often the same root cause as
`ArbiterChainRpcDown` or a contract-id mismatch. Fix the chain connectivity,
then trigger a manual sweep (`POST /admin/recovery/sweep?dryRun=true` first)
to confirm it scans again. `ArbiterEscrowStranded` firing together with this
alert means money is actively stuck: treat both as one incident.

## ArbiterClaudeBudgetNearlyExhausted

Less than 10% of the fleet-wide Claude budget remains in the current window
(`CLAUDE_FLEET_BUDGET_CENTS` / `CLAUDE_FLEET_WINDOW_MS`). Severity: warning.

Real-Claude answer paths fall back to the cheaper path when the budget runs
out, so quality degrades rather than the service going down. Check current
usage on the `arbiter_claude_budget_spent_cents` /
`arbiter_claude_budget_remaining_cents` gauges to see which instance is
spending. If the spend looks legitimate, raise `CLAUDE_FLEET_BUDGET_CENTS` for
the window; if it looks like a runaway loop in one path, fix that before
raising the budget.
