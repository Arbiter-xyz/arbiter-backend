import { store } from './store.js';
import { config } from './config.js';

/**
 * Per-worker earnings and withdrawal ledger, bucketed by calendar year in the
 * configured tax timezone (config.tax.timezone, IANA name, default UTC).
 * The contract only keeps a running Owed balance per worker, not a history
 * of what was credited when, so an annual summary (taxReport.js) has to be
 * built from this backend's own record of every settlement it drove.
 *
 * Same caveat as admin.js's getFeeRevenue(): this is off-chain bookkeeping
 * over settlements this backend performed. Each credit carries the payout
 * transaction hash, so any line can be checked against the chain.
 *
 * Durable, no TTL: tax records have to outlive a job record's TTL by years.
 * Bucketing by year keeps each key bounded to one year's activity instead
 * of one list that grows forever. The storage key format
 * `earnings-credits:<worker>:<year>` is unchanged; the year is derived in
 * the configured tax timezone at write time.
 */

const CREDIT_PREFIX = 'earnings-credit:';
const CREDIT_INDEX_PREFIX = 'earnings-credits:';
const WITHDRAWAL_PREFIX = 'earnings-withdrawal:';
const WITHDRAWAL_INDEX_PREFIX = 'earnings-withdrawals:';
const WORKER_YEARS_PREFIX = 'earnings-years:';
const EARNER_INDEX_PREFIX = 'earnings-workers:';

// Mirrors contracts/oracle-escrow/src/lib.rs's PLATFORM_FEE_BPS (same
// constant admin.js uses): resolve() sends this cut to the platform and
// splits the rest evenly across the matching workers.
const PLATFORM_FEE_BPS = 2000n;
const BPS_DENOM = 10_000n;

const yearFormatters = new Map();

function formatterFor(timeZone) {
  let fmt = yearFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' });
    yearFormatters.set(timeZone, fmt);
  }
  return fmt;
}

/** Calendar year of `ts` in the configured tax timezone (default UTC). */
export function yearOf(ts, timeZone = config.tax.timezone) {
  const parts = formatterFor(timeZone).formatToParts(new Date(ts));
  const yearPart = parts.find((p) => p.type === 'year');
  return Number(yearPart.value);
}

/** Each matching worker's share of a resolved question, with integer
 * division matching the contract's own i128 arithmetic (any remainder
 * stroop stays in the contract, never credited to a worker). */
export function workerShareStroops(amountStroops, matchingCount) {
  if (!matchingCount || matchingCount <= 0) return 0n;
  const gross = BigInt(amountStroops);
  if (gross <= 0n) return 0n;
  const net = gross - (gross * PLATFORM_FEE_BPS) / BPS_DENOM;
  return net / BigInt(matchingCount);
}

/** Writes one record under its own key (setNX gives idempotency for free)
 * and, only if it was newly written, adds its id to the enumeration set.
 * No read-modify-write on shared lists, so concurrent settlements for
 * different questions can't drop each other's entries. */
async function appendUnique(entryKey, indexKey, id, record) {
  const added = await store.setNX(entryKey, record);
  if (!added) return false;
  await store.sadd(indexKey, id);
  return true;
}

async function indexWorkerYear(workerId, year) {
  await store.sadd(WORKER_YEARS_PREFIX + workerId, String(year));
  await store.sadd(EARNER_INDEX_PREFIX + year, workerId);
}

async function readEntries(indexKey, entryKeyFor) {
  const ids = await store.smembers(indexKey);
  const entries = await Promise.all(ids.map((id) => store.get(entryKeyFor(id))));
  return entries.filter(Boolean);
}

/** Records one credit per matching worker for a resolved question.
 * Idempotent per (worker, questionId), so a re-driven settlement can't
 * double-count. Can throw on a store failure; settlement callers must
 * .catch() it, since bookkeeping must never be what fails settlement. */
export async function recordWorkerCredits(questionId, matchingWorkerIds, amountStroops, payoutTx, creditedAt = Date.now()) {
  const share = workerShareStroops(amountStroops, matchingWorkerIds.length);
  if (share <= 0n) return;
  const year = yearOf(creditedAt);
  for (const workerId of matchingWorkerIds) {
    const qid = String(questionId);
    const added = await appendUnique(
      `${CREDIT_PREFIX}${workerId}:${year}:${qid}`,
      `${CREDIT_INDEX_PREFIX}${workerId}:${year}`,
      qid,
      {
        questionId: qid,
        amountStroops: share.toString(),
        grossQuestionStroops: String(amountStroops),
        matchingWorkers: matchingWorkerIds.length,
        payoutTx: payoutTx || null,
        creditedAt,
      },
    );
    if (added) await indexWorkerYear(workerId, year);
  }
}

/** Records a withdrawal the backend relayed. Not income (the income was
 * the credit), but a summary still shows it so a worker can reconcile
 * Owed against what actually reached their wallet. */
export async function recordWorkerWithdrawal(workerId, { amountStroops, txHash, beneficiaryAddress = null, auto = false }, withdrawnAt = Date.now()) {
  const year = yearOf(withdrawnAt);
  const added = await appendUnique(
    `${WITHDRAWAL_PREFIX}${workerId}:${year}:${txHash}`,
    `${WITHDRAWAL_INDEX_PREFIX}${workerId}:${year}`,
    txHash,
    {
      txHash,
      amountStroops: String(amountStroops),
      beneficiaryAddress,
      auto,
      withdrawnAt,
    },
  );
  if (added) await indexWorkerYear(workerId, year);
}

export async function getWorkerCredits(workerId, year) {
  return readEntries(
    `${CREDIT_INDEX_PREFIX}${workerId}:${year}`,
    (qid) => `${CREDIT_PREFIX}${workerId}:${year}:${qid}`,
  );
}

export async function getWorkerWithdrawals(workerId, year) {
  return readEntries(
    `${WITHDRAWAL_INDEX_PREFIX}${workerId}:${year}`,
    (txHash) => `${WITHDRAWAL_PREFIX}${workerId}:${year}:${txHash}`,
  );
}

export async function getWorkerEarningYears(workerId) {
  const years = await store.smembers(WORKER_YEARS_PREFIX + workerId);
  return years.map(Number).sort((a, b) => a - b);
}

/** Every worker with any credit or withdrawal recorded in `year` — what
 * the admin bulk export walks. */
export async function getEarnersForYear(year) {
  return store.smembers(EARNER_INDEX_PREFIX + year);
}
