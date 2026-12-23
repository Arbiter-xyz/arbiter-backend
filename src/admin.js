import { StrKey } from '@stellar/stellar-sdk';
import { getKnownJobIds } from './jobs.js';
import { getKnownWorkerIds, getReputation, getWorkerSession } from './dispatch.js';
import { computeWorkerRiskScore } from './workerRisk.js';
import { getKnownPayerAddresses, getPayerQuestionIds, summarizePayerQuestions, evaluateLoyaltyTier } from './payerIndex.js';
import { getKnownAnchorAddresses, getAnchorTransactions, getAnchorKyc } from './anchorRecords.js';
import { getStakeOnChain, getOwedOnChain } from './stellarClient.js';
import { getHorizon } from './sponsor.js';
import { config } from './config.js';
import { stroopsToUsdc } from './pricing.js';
import { getClient } from './reconcile.js';
import { store } from './store.js';
import { createAccount, unsuspendAccount } from './billing.js';
import { lookupReferralCode } from './referrals.js';
import { createPayerReferralLedger } from './payerReferrals.js';
import { getCategories, createCategory, deleteCategory } from './categories.js';
import { listFlags, getFlag, setFlag, deleteFlag } from './featureFlags.js';

const PLATFORM_FEE_BPS = 2000n; // mirrors contracts/oracle-escrow/src/lib.rs's PLATFORM_FEE_BPS
const BPS_DENOM = 10_000n;

// A dedicated admin read-replica connection (createReplicaReadStore) existed
// at one point but was lost from store.js along with everything that built
// on it; reconstructing a second Redis connection pool here without being
// able to verify it against the current store.js would be a bigger, riskier
// change than this fix. Read admin listings through the primary store for
// now — correct, just without the replica's load-isolation benefit.
const readStore = store;
const getJob = (id) => readStore.get('job:' + id);
const payerReferralLedger = createPayerReferralLedger({ store: readStore, lookupReferralCode });

// Page size for every paginated admin listing (listTransactions,
// listAnchorPayouts, etc.) when the caller doesn't specify one.
const DEFAULT_LIMIT = 50;

// Bound on concurrent per-item lookups in mapWithConcurrency — keeps a
// paginated listing from firing e.g. 200 simultaneous anchor API calls.
const MAX_CONCURRENCY = 5;

// A filtered listing on a KV store has to read every indexed job (see
// listTransactions); these are plain store reads, not network calls to a
// third party, so a wider fan-out than MAX_CONCURRENCY is fine.
const FILTER_SCAN_CONCURRENCY = 25;

/** Maps `items` through `fn`, running at most `limit` calls concurrently.
 * Preserves input order in the returned array. */
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Tool-forced Claude call, structurally modeled on reconcile.js's
 * REPORT_CONSENSUS_TOOL / reconcileWithClaude() pattern: a single tool whose
 * input_schema is the postmortem's structured shape, forced via tool_choice
 * so the model can only answer by filling that schema in. */
export const REPORT_POSTMORTEM_TOOL = {
  name: 'report_postmortem',
  description:
    'Draft a structured incident postmortem from a set of correlated log lines.',
  input_schema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'One-paragraph incident summary.' },
      timeline: {
        type: 'array',
        description: 'Ordered incident timeline derived from the log lines.',
        items: {
          type: 'object',
          properties: {
            at: { type: 'string', description: 'Timestamp or log position of the event.' },
            event: { type: 'string', description: 'What happened at this point.' },
          },
          required: ['at', 'event'],
        },
      },
      rootCause: { type: 'string', description: 'Best-supported root cause, or "unknown".' },
      affectedJobs: {
        type: 'array',
        description: 'Job ids implicated in the incident.',
        items: { type: 'string' },
      },
    },
    required: ['summary', 'timeline', 'rootCause', 'affectedJobs'],
  },
};

export class AdminQueryError extends Error {}


export const ADMIN_PAGE_MAX_LIMIT = 200;

/**
 * Pure: validates admin listing pagination into `{ limit, offset }`.
 * Absent values keep the historical defaults (limit 50, offset 0);
 * anything present must be a base-10 integer with
 * `1 <= limit <= 200` and `offset >= 0`. Negative, fractional, or
 * non-numeric values throw AdminQueryError (HTTP 400) instead of
 * reaching slice(), where limit=-1 returned almost the whole list
 * and a negative offset read from the end (#649).
 */
export function parsePage(query = {}) {
  const parse = (name, fallback) => {
    const value = query[name];
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'string' || !/^-?\d+$/.test(value)) {
      throw new AdminQueryError(`${name} must be an integer`);
    }
    return Number(value);
  };
  const limit = parse('limit', DEFAULT_LIMIT);
  const offset = parse('offset', 0);
  if (limit < 1 || limit > ADMIN_PAGE_MAX_LIMIT) {
    throw new AdminQueryError(`limit must be between 1 and ${ADMIN_PAGE_MAX_LIMIT}`);
  }
  if (offset < 0) throw new AdminQueryError('offset must be at least 0');
  return { limit, offset };
}

const TRANSACTION_FILTER_MAX_LENGTH = 128;

function parseFilterTime(value, name) {
  if (value === undefined || value === null || value === '') return null;
  const ms = /^\d+$/.test(String(value)) ? Number(value) : Date.parse(String(value));
  if (!Number.isFinite(ms)) throw new AdminQueryError(`${name} must be epoch milliseconds or an ISO-8601 timestamp`);
  return ms;
}

/**
 * Pure: validates /admin/transactions query filters into
 * `{ payer, status, outcome, from, to }` (each null when absent). `from` is
 * inclusive and `to` exclusive, both on the job's createdAt.
 */
export function parseTransactionFilters(query = {}) {
  const text = (name) => {
    const value = query[name];
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > TRANSACTION_FILTER_MAX_LENGTH) {
      throw new AdminQueryError(`${name} must be a string of at most ${TRANSACTION_FILTER_MAX_LENGTH} characters`);
    }
    return value;
  };
  const filters = {
    payer: text('payer'),
    status: text('status'),
    outcome: text('outcome'),
    from: parseFilterTime(query.from, 'from'),
    to: parseFilterTime(query.to, 'to'),
  };
  if (filters.from !== null && filters.to !== null && filters.to <= filters.from) {
    throw new AdminQueryError('to must be after from');
  }
  return filters;
}

/** Pure: whether a job record matches parseTransactionFilters() output —
 * the in-memory twin of PostgresStore.queryJobs()'s WHERE clause. */
export function jobMatchesFilters(job, { payer = null, status = null, outcome = null, from = null, to = null } = {}) {
  if (!job) return false;
  if (payer !== null && job.payer !== payer) return false;
  if (status !== null && job.status !== status) return false;
  if (outcome !== null && job.outcome !== outcome) return false;
  if (from !== null && !(job.createdAt >= from)) return false;
  if (to !== null && !(job.createdAt < to)) return false;
  return true;
}

const hasFilters = (f) => ['payer', 'status', 'outcome', 'from', 'to'].some((k) => f[k] !== null && f[k] !== undefined);

/** Most-recent-first page of every job this backend has ever created,
 * regardless of payer/worker — the admin analogue of the payer-scoped
 * /payers/:address/questions and worker-scoped leaderboard views.
 *
 * Optional filters (payer, status, outcome, from, to — see
 * parseTransactionFilters). With the Postgres store (#91) they run as one
 * indexed SQL query over every live job; with the KV stores there is no
 * index to query, so a filtered listing scans the bounded job-id index
 * (jobs.js keeps the most recent MAX_TRACKED_JOBS) and filters in memory. */
export async function listTransactions({ limit = DEFAULT_LIMIT, offset = 0, ...rawFilters } = {}) {
  const filters = { payer: null, status: null, outcome: null, from: null, to: null, ...rawFilters };

  if (typeof readStore.queryJobs === 'function') {
    const { total, jobs } = await readStore.queryJobs({ ...filters, limit, offset });
    return { total, transactions: jobs.filter((t) => t.status) };
  }

  const ids = await getKnownJobIds(readStore);
  if (!hasFilters(filters)) {
    const page = ids.slice(offset, offset + limit);
    const jobs = await Promise.all(page.map((id) => getJob(id)));
    return {
      total: ids.length,
      transactions: page.map((questionId, i) => ({ questionId, ...jobs[i] })).filter((t) => t.status),
    };
  }

  const jobs = await mapWithConcurrency(ids, FILTER_SCAN_CONCURRENCY, (id) => getJob(id));
  const matching = ids
    .map((questionId, i) => (jobs[i] && jobs[i].status && jobMatchesFilters(jobs[i], filters) ? { questionId, ...jobs[i] } : null))
    .filter(Boolean);
  return { total: matching.length, transactions: matching.slice(offset, offset + limit) };
}

/** Every worker this backend has ever recorded an outcome for, with
 * reputation (off-chain) and stake/owed (read live from the contract) —
 * unlike leaderboard.js's getLeaderboard(), this deliberately includes
 * non-established workers too, since an operator needs to see the whole
 * roster, not just the ones good enough to rank publicly. Paginated like
 * listTransactions(): the id list is sliced *before* any per-item work, so
 * a page of N workers only issues on-chain reads for those N. */
export async function listWorkers({ limit = DEFAULT_LIMIT, offset = 0 } = {}) {
  const ids = await getKnownWorkerIds();
  const page = ids.slice(offset, offset + limit);
  return mapWithConcurrency(page, MAX_CONCURRENCY, async (workerId) => {
    const rep = await getReputation(workerId);
    const isAddress = StrKey.isValidEd25519PublicKey(workerId);
    const [stakeStroops, owedStroops] = isAddress
      ? await Promise.all([getStakeOnChain(workerId).catch(() => 0n), getOwedOnChain(workerId).catch(() => 0n)])
      : [0n, 0n];
    return {
      workerId,
      totalAnswers: rep.total,
      matched: rep.matched,
      matchRatio: rep.total > 0 ? rep.matched / rep.total : null,
      established: rep.total >= config.worker.minAnswersBeforeReputationGate,
      stake: stroopsToUsdc(stakeStroops),
      owed: stroopsToUsdc(owedStroops),
    };
  });
}

/**
 * Informational risk score for one worker (#122) — see workerRisk.js for
 * the signals and why it never gates dispatch. Resolves to null for a
 * worker with neither a recorded outcome nor a session on record, so the
 * route can 404 instead of scoring (and RPC-reading the stake of) an id
 * nobody has ever seen.
 */
export async function getWorkerRisk(workerId, { now = Date.now() } = {}) {
  const [reputation, session] = await Promise.all([getReputation(workerId, readStore), getWorkerSession(workerId, readStore)]);
  if (reputation.total === 0 && !session) return null;

  const isAddress = StrKey.isValidEd25519PublicKey(workerId);
  // A failed or impossible stake read is "unknown", not "zero stake" — the
  // scorer treats unknown as not applicable rather than as risky.
  const stakeStroops = isAddress ? await getStakeOnChain(workerId).catch(() => null) : null;

  const risk = computeWorkerRiskScore({
    reputation,
    stakeStroops,
    session,
    minAnswers: config.worker.minAnswersBeforeReputationGate,
    minMatchRatio: config.worker.minMatchRatio,
    minStakeStroops: config.worker.minStakeStroops,
    now,
  });
  return { workerId, ...risk, informationalOnly: true, computedAt: now };
}

/** Every payer address this backend has seen a verified on-chain payment
 * from, with the same spend/success aggregation the buyer dashboard shows
 * that payer about themselves (payerIndex.js's summarizePayerQuestions),
 * plus the loyalty tier that spend summary now qualifies them for. */
export async function listPayers({ limit = DEFAULT_LIMIT, offset = 0 } = {}) {
  const addresses = await getKnownPayerAddresses();
  const page = addresses.slice(offset, offset + limit);
  return mapWithConcurrency(page, MAX_CONCURRENCY, async (payerAddress) => {
    const ids = await getPayerQuestionIds(payerAddress);
    const jobs = await Promise.all(ids.map((id) => getJob(id)));
    const summary = summarizePayerQuestions(ids, jobs);
    const tier = evaluateLoyaltyTier(summary);
    return {
      payerAddress,
      totalTracked: summary.totalTracked,
      totalSpend: stroopsToUsdc(summary.totalSpendStroops),
      settled: summary.settled,
      successRate: summary.successRate,
      loyaltyTier: tier?.name ?? null,
    };
  });
}

/** Admin-only provisioning for enterprise customers who can't use a credit
 * card (issue #106): creates an account directly via createAccount(),
 * skipping createCheckoutSession() and any Stripe dependency entirely, then
 * credits its balance via store.incrBy() on the same credit:{accountId} key
 * handleStripeWebhook() uses — triggered here by an operator confirming a
 * wire/PO landed out-of-band rather than by a Stripe webhook firing.
 *
 * The raw API key is returned exactly once, in this response, mirroring
 * createCheckoutSession()'s one-time-reveal treatment (there it's embedded
 * in the checkout redirect URL; here there's no redirect to embed it in, so
 * it's returned directly). It is never persisted or logged in plaintext —
 * key recovery remains a deliberate v1 gap, same as the Stripe flow. */
export async function provisionAccount({ creditUsdc = 0 } = {}) {
  const account = await createAccount();
  const creditStroops = BigInt(Math.round(Number(creditUsdc) * 10_000_000));
  if (creditStroops > 0n) {
    await store.incrBy(`credit:${account.accountId}`, creditStroops);
  }
  return {
    accountId: account.accountId,
    apiKey: account.apiKey,
    credited: stroopsToUsdc(creditStroops),
  };
}

async function loadUsdcBalances(address) {
  const account = await getHorizon().loadAccount(address);
  const native = account.balances.find((b) => b.asset_type === 'native');
  const usdc = account.balances.find(
    (b) => b.asset_code === config.usdc.code && b.asset_issuer === config.usdc.issuer,
  );
  return { xlmBalance: native?.balance ?? '0', usdcBalance: usdc?.balance ?? '0' };
}

/** Live platform account balances via Horizon — the platform address is
 * where resolve() sends its PLATFORM_FEE_BPS cut directly (see lib.rs), so
 * this is a real, on-chain-verifiable treasury snapshot, not a number this
 * backend is asserting on its own authority. Also reports the separate
 * fiat-pool balance (billing.js's onramp), when configured — deliberately
 * a different address than platformAddress (see config.js's billing block
 * for why), so an operator needs both numbers to know the platform's full
 * on-chain position: this is the one place they're shown side by side. */
export async function getTreasury() {
  if (!config.platformAddress) return { configured: false };

  const platform = await loadUsdcBalances(config.platformAddress);
  let fiatPool = null;
  if (config.billing.fiatPoolAddress) {
    try {
      const balances = await loadUsdcBalances(config.billing.fiatPoolAddress);
      fiatPool = {
        address: config.billing.fiatPoolAddress,
        xlmBalance: balances.xlmBalance,
        usdcBalance: balances.usdcBalance,
      };
    } catch (err) {
      // Surface the failure instead of silently dropping the fiat-pool
      // balance: alerting.js needs to distinguish "unreadable" from
      // "not configured" so it can warn and raise an alert.
      fiatPool = {
        address: config.billing.fiatPoolAddress,
        error: err?.message ?? String(err),
      };
    }
  }

  return {
    configured: true,
    platformAddress: config.platformAddress,
    xlmBalance: platform.xlmBalance,
    usdcBalance: platform.usdcBalance,
    fiatPool,
  };
}

/** Sums the platform's PLATFORM_FEE_BPS cut across every settled+resolved
 * job this backend has recorded. A derived, historical figure (off-chain
 * bookkeeping over this backend's own job records) — the live treasury
 * balance above is the on-chain-verifiable ground truth; this is "how much
 * of that did settlement fees, specifically, account for."
 *
 * Deliberately a full-index aggregate: it must sum across every job to
 * report a total, so it can't be paginated. Its cost is bounded to
 * O(known jobs) *store* reads only — getJob() reads local job metadata and
 * makes no chain/RPC calls — so this stays cheap even at the 5,000-entry
 * index cap and needs no concurrency cap or memoization. */
export async function getFeeRevenue() {
  const ids = await getKnownJobIds();
  const jobs = await Promise.all(ids.map((id) => getJob(id)));

  let totalFeeStroops = 0n;
  let resolvedCount = 0;
  for (const job of jobs) {
    if (job?.status !== 'settled' || job.outcome !== 'resolved') continue;
    totalFeeStroops += (BigInt(job.amountStroops || 0) * PLATFORM_FEE_BPS) / BPS_DENOM;
    resolvedCount += 1;
  }

  return {
    resolvedCount,
    totalFeeRevenue: stroopsToUsdc(totalFeeStroops),
  };
}

/** Bank Payouts — self-reported SEP-24 withdrawal history (see
 * anchorRecords.js for why this is a self-reported cache, not a live
 * per-address anchor query: SEP-10 means only the account holder can pull
 * their own transaction history from the anchor). Paginated like
 * listTransactions(): slice before per-item work. */
export async function listAnchorPayouts({ limit = DEFAULT_LIMIT, offset = 0 } = {}) {
  const addresses = await getKnownAnchorAddresses();
  const page = addresses.slice(offset, offset + limit);
  const rows = await mapWithConcurrency(page, MAX_CONCURRENCY, async (address) => {
    const txs = await getAnchorTransactions(address);
    return txs.filter((t) => t.kind === 'withdrawal').map((t) => ({ address, ...t }));
  });
  return rows.flat().sort((a, b) => b.reportedAt - a.reportedAt);
}

/** KYC & Tiers — self-reported SEP-12 customer status per address, same
 * caveat as listAnchorPayouts(). Paginated like listTransactions(): slice
 * before per-item work. */
export async function listAnchorKyc({ limit = DEFAULT_LIMIT, offset = 0 } = {}) {
  const addresses = await getKnownAnchorAddresses();
  const page = addresses.slice(offset, offset + limit);
  const rows = await mapWithConcurrency(page, MAX_CONCURRENCY, async (address) => {
    const kyc = await getAnchorKyc(address);
    return kyc ? { address, ...kyc } : null;
  });
  return rows.filter(Boolean);
}

/** Operator override for the anomaly auto-suspend (issue #153): clears the
 * suspension flag on an account so a wrongly-suspended key resumes
 * resolving. Gated behind requireAdmin at the route layer, same as every
 * other /admin/* handler. */
export async function unsuspendKey(accountId) {
  return unsuspendAccount(accountId);
}

/** Filters a slice of structured JSON log lines down to the ones correlated
 * with an incident: an optional [from, to] time range and/or a job id. Log
 * lines are the pino JSON objects logger.js already emits (request-id /
 * job-id correlation fields), so this is a pure, unit-testable filter over
 * a canned sample — no log-aggregator integration required. */
export function selectIncidentLogs(logs, { from, to, jobId } = {}) {
  return (logs || []).filter((line) => {
    if (jobId && line.jobId !== jobId && line['job-id'] !== jobId) return false;
    const at = line.time ?? line.timestamp;
    if (from && at != null && at < from) return false;
    if (to && at != null && at > to) return false;
    return true;
  });
}

/** Turns a set of correlated log lines into a structured postmortem draft
 * via a tool-forced Claude call, modeled on reconcile.js's
 * reconcileWithClaude(). Never throws: on any Claude failure (missing key,
 * timeout, malformed tool output) it resolves to a clearly-marked fallback
 * so an operator always gets a response and the process never sees an
 * unhandled rejection. */
export async function generatePostmortem(logs, { from, to, jobId } = {}) {
  const selected = selectIncidentLogs(logs, { from, to, jobId });
  const fallback = {
    generated: false,
    error: 'draft generation failed, see raw logs',
    logCount: selected.length,
    logs: selected,
  };

  let client;
  try {
    client = getClient();
  } catch {
    return fallback;
  }
  if (!client) return fallback;

  try {
    const message = await client.messages.create({
      model: config.anthropic.model,
      max_tokens: 2048,
      tools: [REPORT_POSTMORTEM_TOOL],
      tool_choice: { type: 'tool', name: REPORT_POSTMORTEM_TOOL.name },
      messages: [
        {
          role: 'user',
          content:
            'Draft an incident postmortem from these correlated log lines. ' +
            'Use only what the logs support; mark anything uncertain as unknown.\n\n' +
            JSON.stringify(selected),
        },
      ],
    });

    const toolUse = (message.content || []).find(
      (block) => block.type === 'tool_use' && block.name === REPORT_POSTMORTEM_TOOL.name,
    );
    if (!toolUse?.input) return fallback;

    return { generated: true, logCount: selected.length, ...toolUse.input };
  } catch {
    return fallback;
  }
}

/** Per-worker referral earnings, for the admin referrals view. */
export async function listReferralEarnings() {
  const rows = await payerReferralLedger.listReferralEarnings();
  return rows.map(({ worker, earnedStroops, referredPayers, referrals }) => ({
    worker,
    referredPayers,
    earnedStroops: earnedStroops.toString(),
    earned: stroopsToUsdc(earnedStroops),
    referrals: referrals.map((r) => ({
      payer: r.payer,
      code: r.code,
      questionId: r.questionId,
      firstPayment: stroopsToUsdc(BigInt(r.firstPaymentStroops || 0)),
      reward: stroopsToUsdc(BigInt(r.rewardStroops || 0)),
      attributedAt: r.attributedAt,
    })),
  }));
}

/** Reports honestly that admin reads are not currently served by a
 * dedicated replica connection (see the readStore comment above) rather
 * than fabricating replica health for a connection that doesn't exist. */
export async function getReadReplicaStatus() {
  return { mode: 'primary', replicaConfigured: false };
}

/** List all configured categories. */
export async function listCategories() {
  return { categories: await getCategories() };
}

/** Create a new category. */
export async function createCategoryAdmin(category) {
  await createCategory(category);
  return { categories: await getCategories() };
}

/** Delete a category. */
export async function deleteCategoryAdmin(category) {
  await deleteCategory(category);
  return { categories: await getCategories() };
}

/** List all configured feature flags. */
export async function listAllFlags() {
  return { flags: await listFlags() };
}

/** Get a specific feature flag. */
export async function getFeatureFlag(name) {
  const flag = await getFlag(name);
  if (!flag) throw new Error(`feature flag "${name}" not found`);
  return flag;
}

/** Create or update a feature flag. */
export async function setFeatureFlag(name, config = {}) {
  return await setFlag(name, config);
}

/** Delete a feature flag. */
export async function deleteFeatureFlag(name) {
  await deleteFlag(name);
  return { ok: true };
}
