# Observability Runbook

This runbook covers Prometheus/Alertmanager alerts for `arbiter-backend`.

## ArbiterBackendDown

The backend is not answering Prometheus scrapes.

- Check process/container health and recent deploys.
- Check `/metrics` and `/health` endpoints.
- Verify network/firewall and Prometheus target config.

## ArbiterHighErrorRate

More than 5% of requests are returning 5xx.

- Check logs for error spikes and recent deploys.
- Inspect failing routes and dependency health.
- Roll back or mitigate the triggering change.

## ArbiterHighLatency

p95 request latency is above 2s.

- Check DB/Redis/Soroban RPC latency.
- Check instance CPU/memory saturation and recent traffic.
- Identify slow routes from metrics/logs.

## ArbiterStoreDown

Backend cannot reach Redis.

- Verify Redis availability and credentials/network.
- Check `REDIS_URL` and Redis service health.
- Restore Redis; confirm `arbiter_store_up` returns to 1.

## ArbiterStoreNotDurable

Backend is running on in-memory store fallback.

- Ensure Redis is configured and reachable at boot.
- Restart after Redis is healthy to restore durable state.

## ArbiterChainRpcDown

Backend cannot reach Soroban RPC.

- Check RPC provider status and `SOROBAN_RPC_URL`.
- Verify network egress/DNS.
- Fail over to a healthy RPC endpoint.

## ArbiterChainLedgerStalled

RPC answers but latest ledger is not advancing.

- Check upstream RPC/provider status.
- Compare against public network ledger progress.
- Switch RPC endpoint if stalled.

## ArbiterAdminCallFailures

On-chain admin calls (`resolve`/`refund`/`charge`/`touch`) are failing.

- Inspect logs for contract/RPC errors.
- Check signer balance/sequence and contract state.
- Retry or intervene per settlement runbook.

## ArbiterSettlementFellBackToTimeout

A paid question could not be resolved or refunded; payer waits on timeout.

- Inspect the affected job/question IDs in logs/metrics.
- Check on-chain contract state and admin key.
- Follow recovery procedures; avoid double-settlement.

## ArbiterQuestionsStuckInFlight

A paid question has been in flight too long.

- Check worker availability/dispatch and job state.
- Inspect logs for stuck settlement/recovery paths.
- Run recovery sweep dry-run, then live if appropriate.

## ArbiterEscrowStranded

Paid questions are stranded in escrow and recovery is not refunding.

- Check recovery sweep logs and scheduler.
- Run `POST /admin/recovery/sweep?dryRun=true` then confirm live sweep.
- Verify on-chain pending questions and refund outcomes.

## ArbiterEscrowInconsistent

Local state says settled but chain shows Pending.

- Do not auto-refund blindly.
- Inspect local job state vs on-chain question state.
- Manually reconcile and document before taking action.
