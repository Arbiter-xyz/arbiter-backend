# Observability Runbook

What to do when one of the Prometheus alerts in `ops/observability/prometheus/alerts.yml` fires. Each section below is linked from the alert's `runbook_url` annotation.

General first steps for any alert:

- Check `GET /health` for the current process status and dependency fields.
- Check the alert's metric in Prometheus (or `curl -s localhost:9090/metrics | grep <metric>` on the instance).
- Check recent logs for the service (`docker logs` / your log aggregator) around the alert's `for:` window.

---

## ArbiterBackendDown

**Metric:** `arbiter_up` (or the scrape target's `up` series) — the backend process is not being scraped or is not responding.

**User impact:** All API traffic fails; clients see connection errors or 5xx.

**Diagnose:**
1. `curl -sS http://<host>:<port>/health` — confirm the process is reachable and inspect the JSON status.
2. Check the process/container state (`docker ps`, `systemctl status arbiter-backend`, or your orchestrator) and recent crash logs.
3. Check Prometheus target health for the `arbiter-backend` job (Targets page) to distinguish a scrape/network issue from a dead process.

**Mitigation:** Restart the service if it crashed. If the host is unreachable, fail over per `docs/runbooks/disaster-recovery.md`.

**Escalate:** If the process will not stay up after a restart, or if the failure is host/network-wide.

---

## ArbiterHighErrorRate

**Metric:** `arbiter_http_requests_total` (5xx ratio over total requests).

**User impact:** A growing share of API requests are failing; clients see 5xx responses.

**Diagnose:**
1. `GET /health` — check dependency fields (store, chain RPC) for degraded status.
2. Inspect recent error logs for the dominant error message/route.
3. Break down `arbiter_http_requests_total` by route/status in Prometheus to find the failing endpoint.

**Mitigation:** If a single dependency is failing, follow the matching dependency alert section below. If a bad deploy is suspected, roll back.

**Escalate:** If the error rate stays elevated after dependency checks and no obvious bad deploy is found.

---

## ArbiterHighLatency

**Metric:** `arbiter_http_request_duration_seconds` (p95/p99 latency).

**User impact:** Requests are slow; clients may time out.

**Diagnose:**
1. `GET /health` — check store and chain RPC latency/status fields.
2. Check Prometheus for which route dominates the latency histogram.
3. Check for slow queries or a saturated store/chain RPC in logs.

**Mitigation:** If the store or chain RPC is slow, follow `ArbiterStoreDown` / `ArbiterChainRpcDown`. Otherwise scale or shed load.

**Escalate:** If latency remains high with healthy dependencies.

---

## ArbiterStoreDown

**Metric:** `arbiter_store_up` (store connectivity/health).

**User impact:** Reads/writes fail; the API cannot persist or load state.

**Diagnose:**
1. `GET /health` — inspect the store field.
2. Check store process/connection logs for connection refused, auth, or disk errors.
3. Verify network reachability from the backend host to the store.

**Mitigation:** Restore the store (restart, fix credentials/network). If data loss is possible, follow `docs/runbooks/disaster-recovery.md`.

**Escalate:** If the store cannot be restored or data integrity is in question.

---

## ArbiterStoreNotDurable

**Metric:** `arbiter_store_durable` (store durability/fsync mode).

**User impact:** Writes may be acknowledged but not durable; risk of data loss on crash.

**Diagnose:**
1. `GET /health` — inspect the store durability field.
2. Check store configuration/logs for a fallback to non-durable mode (e.g. missing disk, read-only volume).
3. Verify disk space and mount health on the store host.

**Mitigation:** Fix the underlying disk/mount/config issue and restart the store in durable mode.

**Escalate:** If durability cannot be restored without downtime or data loss.

---

## ArbiterChainRpcDown

**Metric:** `arbiter_chain_rpc_up` (chain RPC reachability).

**User impact:** On-chain reads/writes fail; settlement and chain-dependent features degrade.

**Diagnose:**
1. `GET /health` — inspect the chain RPC field.
2. Check RPC endpoint reachability and credentials from the backend host.
3. Check logs for RPC errors (timeouts, rate limits, auth).

**Mitigation:** Fail over to a backup RPC endpoint or restore connectivity.

**Escalate:** If no healthy RPC endpoint is available.

---

## ArbiterChainLedgerStalled

**Metric:** `arbiter_chain_ledger_height` (ledger/block height progress).

**User impact:** The backend is not observing new chain state; settlements and confirmations stall.

**Diagnose:**
1. `GET /health` — inspect chain height/ledger fields.
2. Compare the backend's observed height with the RPC's current height.
3. Check logs for RPC errors or a stuck indexer/worker.

**Mitigation:** Restart the chain worker/indexer; if the RPC is behind, follow `ArbiterChainRpcDown`.

**Escalate:** If the ledger remains stalled with a healthy RPC.

---

## ArbiterAdminCallFailures

**Metric:** `arbiter_admin_calls_total` (failed admin calls).

**User impact:** Admin operations (config, sweeps, manual actions) are failing.

**Diagnose:**
1. Check admin route logs for the failing call and error.
2. `GET /health` — confirm dependencies the admin call relies on.
3. Check auth/permission errors in logs.

**Mitigation:** Fix the underlying dependency or credentials; retry the admin action.

**Escalate:** If admin calls fail due to an unknown internal error.

---

## ArbiterSettlementFellBackToTimeout

**Metric:** `arbiter_settlement_fallbacks_total` (settlement timeout fallbacks).

**User impact:** Settlements are timing out and falling back, delaying finality.

**Diagnose:**
1. Check settlement logs for timeout errors and the affected settlement IDs.
2. `GET /health` — inspect chain RPC status.
3. Check chain RPC latency/errors in Prometheus.

**Mitigation:** Restore chain RPC health (`ArbiterChainRpcDown`); retry affected settlements.

**Escalate:** If fallbacks continue with a healthy RPC.

---

## ArbiterQuestionsStuckInFlight

**Metric:** `arbiter_questions_in_flight` (in-flight question count/age).

**User impact:** Questions are not completing; users wait indefinitely.

**Diagnose:**
1. Check question worker logs for stuck/retrying jobs.
2. `GET /health` — inspect worker/dependency fields.
3. Inspect the store for in-flight question records and their timestamps.

**Mitigation:** Restart the question worker; clear or retry stuck records if safe.

**Escalate:** If questions remain stuck after a worker restart.

---

## ArbiterEscrowStranded

**Metric:** `arbiter_escrow_stranded_total` (escrowed funds stranded).

**User impact:** User funds are held in escrow without a path to release/refund.

**Diagnose:**
1. Identify the stranded escrow IDs from logs/metrics.
2. `GET /health` — confirm chain RPC and store health.
3. Review the escrow state in the store.

**Mitigation:** Follow `docs/runbooks/disaster-recovery.md` and use `scripts/dr-sweep.js` to reconcile stranded escrow rather than handling manually.

**Escalate:** If `scripts/dr-sweep.js` cannot reconcile the stranded escrow.

---

## ArbiterEscrowInconsistent

**Metric:** `arbiter_escrow_inconsistent_total` (store vs chain escrow mismatch).

**User impact:** Escrow state disagrees between store and chain; releases/refunds may fail or double-apply.

**Diagnose:**
1. Identify mismatched escrow IDs from logs/metrics.
2. `GET /health` — confirm chain RPC and store health.
3. Compare store escrow records with on-chain state.

**Mitigation:** Follow `docs/runbooks/disaster-recovery.md` and run `scripts/dr-sweep.js` to reconcile store and chain state.

**Escalate:** If reconciliation via `scripts/dr-sweep.js` does not resolve the mismatch.

---

## ArbiterRecoverySweepFailing

**Metric:** `arbiter_recovery_sweep_failures_total` (recovery sweep failures).

**User impact:** Automated recovery/reconciliation is not completing; inconsistencies may accumulate.

**Diagnose:**
1. Check recovery sweep logs for the failure reason.
2. `GET /health` — confirm store and chain RPC health.
3. Run `scripts/dr-sweep.js` manually to reproduce and inspect the error.

**Mitigation:** Fix the underlying dependency; re-run `scripts/dr-sweep.js` per `docs/runbooks/disaster-recovery.md`.

**Escalate:** If the sweep keeps failing after dependency fixes.

---

## ArbiterClaudeBudgetNearlyExhausted

**Metric:** `arbiter_claude_budget_remaining` (remaining Claude API budget).

**User impact:** Claude-backed features will start failing once the budget is exhausted.

**Diagnose:**
1. Check the budget metric in Prometheus for the remaining amount and burn rate.
2. Check logs for recent Claude API usage spikes or errors.
3. Confirm the configured budget/limit in the service config.

**Mitigation:** Top up or raise the budget, or throttle Claude-backed features until the budget is replenished.

**Escalate:** If the budget is exhausted or burn rate is unexpectedly high.
