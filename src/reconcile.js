import { config } from './config.js';
import { logger } from './logger.js';
import { numericToleranceVote } from './consensus.js';
import { llmProvider, buildReconcileRequest, buildDraftRequest } from './llmProvider.js';

export { buildReconcileRequest, buildDraftRequest, getClient } from './llmProvider.js';

function normalize(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Common filler words that carry no answer content. Stripped before
// similarity comparison so "the answer is 42" and "42" cluster together.
const STOPWORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'it', 'its', 'this', 'that', 'these', 'those', 'of', 'to', 'in', 'on',
  'at', 'by', 'for', 'with', 'and', 'or', 'as', 'so', 'answer', 'answers',
  'result', 'results', 'i', 'we', 'you', 'they', 'he', 'she', 'my', 'our',
  'your', 'their', 'think', 'believe', 'say', 'said', 'says', 'would', 'will',
]);

function tokenize(text) {
  return normalize(text)
    .split(' ')
    .filter((t) => t.length > 0 && !STOPWORDS.has(t));
}

/**
 * Cheap string-similarity heuristic used to cluster near-duplicate answers
 * before voting. We deliberately avoid an embedding call here: reconcile()
 * sits in the critical path of settling escrow with a fail-closed fallback
 * behind it, and a synchronous, dependency-free heuristic keeps that path
 * fast and deterministic. Token-set Jaccard similarity over content words
 * (stopwords stripped) captures the common paraphrase cases — "42" vs
 * "the answer is 42", casing/whitespace/punctuation differences — while
 * still separating genuinely different answers.
 */
function similarity(a, b) {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.length === 0 && tb.length === 0) return 1;
  if (ta.length === 0 || tb.length === 0) return 0;

  const setA = new Set(ta);
  const setB = new Set(tb);
  let intersection = 0;
  for (const t of setA) if (setB.has(t)) intersection += 1;
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

// Above this Jaccard threshold two answers are treated as the same cluster.
// Tuned conservatively: too low merges genuinely different answers (a
// correctness risk), too high fails to merge obvious paraphrases (the
// quality problem this issue targets).
const CLUSTER_THRESHOLD = 0.6;

/** Groups submissions by normalized answer text, in first-seen order. */
export function groupByNormalizedAnswer(submissions) {
  const groups = new Map(); // normalized -> { representative, workerIds }
  for (const { workerId, answer } of submissions) {
    const norm = normalize(answer);
    if (!groups.has(norm)) groups.set(norm, { representative: answer, workerIds: [] });
    groups.get(norm).workerIds.push(workerId);
  }
  return [...groups.values()];
}

export { exactMatchVote } from './vote.js';

// ---------------------------------------------------------------------------
// Crash recovery (issue #272)
//
// jobs.js persists job records with a `status` field (awaiting_workers ->
// reconciling -> settled, plus holding/cancelling/pending_review) and, once
// settled, an `outcome` of 'resolved' or 'refunded'. There is no `state`
// field — checking one meant every job looked in-flight, so recovery
// re-reconciled jobs that had already settled. These helpers read the real
// fields and mirror jobs.js's TERMINAL_STATUSES set.
// ---------------------------------------------------------------------------

// Keep in sync with jobs.js's TERMINAL_STATUSES.
export const TERMINAL_STATUSES = new Set(['settled']);

/** True when a persisted job record is terminal (no reconciliation needed). */
export function isTerminalJob(job) {
  if (!job) return false;
  return TERMINAL_STATUSES.has(job.status);
}

/**
 * Decides what crash recovery should do with one persisted job record.
 * Returns { action: 'skip' } for terminal jobs, { action: 'reconcile' } for
 * in-flight ones, and { action: 'drop' } for records that are missing or
 * carry no recognizable status (nothing to reconcile against).
 */
export function reconcileJob(job) {
  if (!job || typeof job.status !== 'string') return { action: 'drop' };
  if (isTerminalJob(job)) return { action: 'skip', outcome: job.outcome ?? null };
  return { action: 'reconcile', status: job.status };
}

/**
 * Walks the persisted job records and returns only the ones still in flight,
 * i.e. the jobs a restarted process must re-check against on-chain truth.
 * `getJob` is injected (jobs.js's getJob) so this stays pure and testable.
 */
export async function recoverInFlightJobs(jobIds, getJob) {
  const inFlight = [];
  for (const jobId of jobIds) {
    const job = await getJob(jobId);
    const decision = reconcileJob(job);
    if (decision.action === 'reconcile') inFlight.push({ jobId, job });
  }
  return inFlight;
}

/**
 * Cluster raw submissions by semantic similarity, then vote on clusters
 * rather than raw strings. A cluster's size (not any single string's exact
 * match count) is what counts toward quorum agreement, so "42" and "the
 * answer is 42" reinforce the same quorum instead of fracturing it.
 *
 * Clustering is greedy and order-dependent: each submission joins the
 * first existing cluster whose representative it is similar enough to,
 * otherwise it seeds a new cluster. The representative is the first
 * submission seen for that cluster. This is deterministic for a given
 * submission order and cheap (O(n^2) similarity checks over a small n).
 */
export function clusterVote(submissions) {
  const clusters = []; // { representative, workerIds }

  for (const { workerId, answer } of submissions) {
    let joined = false;
    for (const cluster of clusters) {
      if (similarity(answer, cluster.representative) >= CLUSTER_THRESHOLD) {
        cluster.workerIds.push(workerId);
        joined = true;
        break;
      }
    }
    if (!joined) clusters.push({ representative: answer, workerIds: [workerId] });
  }

  let winner = null;
  for (const cluster of clusters) {
    if (!winner || cluster.workerIds.length > winner.workerIds.length) winner = cluster;
  }

  return {
    consensus: winner.representative,
    confidence: winner.workerIds.length / submissions.length,
    matchingWorkerIds: winner.workerIds,
    allAgree: winner.workerIds.length === submissions.length,
    clusterCount: clusters.length,
  };
}

// ---------------------------------------------------------------------------
// Predictive quorum sizing (issue #121)
//
// `quorumSize` used to be a fixed constant per tier. We now predict it from
// signals available at quote time (before any worker has looked at the
// question) so easy questions settle with less dispatch overhead while
// harder ones raise the bar. This is a documented heuristic, not trained ML:
// the codebase has no training/serving infra, and a pure, deterministic
// scoring function is independently testable like surgeMultiplier().
//
// The prediction is clamped to a configured min/max so a bad prediction can
// never produce quorumSize 0 (which would break dispatchAndCollect()'s
// `submissions.size >= quorumSize` finish condition) or an unreasonably
// large one. The clamp floor is always >= 1.
// ---------------------------------------------------------------------------

const QUORUM_PREDICTION_CONFIG = {
  min: 2,
  max: 7,
  // Baseline quorum before any difficulty signal is applied.
  base: 3,
  // Question-length thresholds (in tokens) that nudge difficulty up.
  longQuestionTokens: 40,
  veryLongQuestionTokens: 120,
};

/**
 * Pure function: predict a quorum size from quote-time signals.
 *
 * Available signals (all known before dispatch):
 *   - question: the raw question text (length is a difficulty proxy)
 *   - category: optional category label
 *   - categoryHistory: optional per-category stats, e.g.
 *       { reconciliationMethodDistribution: { claude: 0.6, vote: 0.4 } }
 *
 * Returns an integer clamped to [min, max].
 */
export function predictQuorumSize({ question = '', category = null, categoryHistory = null } = {}) {
  let size = QUORUM_PREDICTION_CONFIG.base;

  const tokens = tokenize(question);
  if (tokens.length >= QUORUM_PREDICTION_CONFIG.veryLongQuestionTokens) {
    size += 2;
  } else if (tokens.length >= QUORUM_PREDICTION_CONFIG.longQuestionTokens) {
    size += 1;
  }

  // If history shows this category frequently needs LLM adjudication, raise
  // the bar slightly so cheap consensus is more likely to be reached.
  const dist = categoryHistory?.reconciliationMethodDistribution;
  if (dist && typeof dist === 'object') {
    const claudeShare = (dist.claude ?? 0) + (dist['claude-fallback'] ?? 0);
    if (claudeShare >= 0.5) size += 1;
  }

  if (category && typeof category === 'string' && category.toLowerCase() === 'math') {
    // Math questions are usually exact-answer; keep quorum lean.
    size -= 1;
  }

  return Math.max(QUORUM_PREDICTION_CONFIG.min, Math.min(QUORUM_PREDICTION_CONFIG.max, size));
}

/**
 * Reconciles a set of worker submissions into a single outcome.
 *
 * Method precedence (the `reconciliationMethod` string is committed into
 * provenance records and is part of the public job shape):
 *   1. `exact-match-fastpath`  — all submissions normalize to the same answer
 *   2. `exact-match-fallback`  — clustered vote reaches unanimous agreement
 *   3. `numeric-tolerance`     — numeric answers agree within tolerance
 *   4. `claude`                — LLM adjudication (established workers only)
 *   5. `claude-fallback`       — LLM adjudication fallback
 */
export async function reconcile(submissions, options = {}) {
  if (!Array.isArray(submissions) || submissions.length === 0) {
    throw new Error('reconcile() requires at least one submission');
  }

  // 1. Exact-match fastpath: every submission normalizes identically.
  const normalized = submissions.map((s) => normalize(s.answer));
  const allExact = normalized.every((n) => n === normalized[0]);
  if (allExact) {
    return {
      consensus: submissions[0].answer,
      confidence: 1,
      matchingWorkerIds: submissions.map((s) => s.workerId),
      allAgree: true,
      reconciliationMethod: 'exact-match-fastpath',
    };
  }

  // 2. Clustered vote: near-duplicate answers reinforce each other.
  const clustered = clusterVote(submissions);
  if (clustered.allAgree) {
    return {
      ...clustered,
      reconciliationMethod: 'exact-match-fallback',
    };
  }

  // 3. Numeric tolerance vote.
  const numeric = numericToleranceVote(submissions);
  if (numeric && numeric.consensus !== null && numeric.consensus !== undefined) {
    return {
      ...numeric,
      reconciliationMethod: 'numeric-tolerance',
    };
  }

  // 4/5. LLM adjudication.
  const established = options.isEstablishedWorker
    ? submissions.every((s) => options.isEstablishedWorker(s.workerId))
    : false;

  if (established && llmProvider) {
    try {
      const request = buildReconcileRequest(submissions, options);
      const result = await llmProvider(request);
      return {
        consensus: result.answer,
        confidence: result.confidence ?? 0.5,
        matchingWorkerIds: submissions.map((s) => s.workerId),
        allAgree: false,
        reconciliationMethod: 'claude',
      };
    } catch (err) {
      logger.warn({ err }, 'reconcile: claude adjudication failed, falling back');
    }
  }

  // Fail-closed fallback: return the clustered plurality without LLM.
  return {
    ...clustered,
    reconciliationMethod: 'claude-fallback',
  };
}
