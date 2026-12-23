/**
 * Per-worker risk score for the admin console's manual review queue (#122).
 *
 * The anti-sybil signals this system already has are scattered: the
 * reputation gate in dispatch.js (isEligible / isEstablishedWorker), the
 * optional stake gate (stakeGateAllows), the per-IP SSE rate limit. An
 * operator looking at /admin/workers had to cross-reference match ratio,
 * stake and activity by hand. This folds three of them into one 0–100
 * number with the per-signal breakdown alongside it, so a reviewer can see
 * WHY a worker scored the way it did:
 *
 *   - match ratio   — rep:{workerId}'s matched/total (how often the worker
 *                     agrees with consensus).
 *   - stake         — on-chain stake vs config.worker.minStakeStroops.
 *   - answer velocity — answers accepted per hour in the worker's current
 *                     SSE session (dispatch.js's getWorkerSession()).
 *
 * INFORMATIONAL ONLY. Nothing here feeds dispatch.js's isEligible() or any
 * other routing/settlement decision: every existing anti-sybil guard fails
 * open by design, and a stricter automatic gate would be a separate,
 * materially riskier change. The score exists to sort a human review queue.
 *
 * False positives on honest new workers: a signal that has no meaningful
 * sample yet is reported as not applicable (risk: null) instead of as risky,
 * and the remaining weights are renormalised. A worker is only `flagged`
 * when the signals that were scorable carry at least
 * minConfidenceToFlag of the total weight — so a brand-new worker can never
 * be flagged on velocity alone, but can still show a high score that a
 * reviewer may choose to look at.
 */

export const DEFAULT_RISK_THRESHOLDS = Object.freeze({
  weights: Object.freeze({ matchRatio: 0.5, stake: 0.2, velocity: 0.3 }),
  // Match ratio at/above which the worker is treated as fully healthy. The
  // floor (risk 1.0) is config.worker.minMatchRatio, the same number
  // isEligible() routes on, passed in by the caller.
  healthyMatchRatio: 0.8,
  // Answers per hour at/below which velocity contributes no risk, and the
  // rate at which it saturates at 1.0.
  normalAnswersPerHour: 60,
  maxAnswersPerHour: 240,
  // Velocity is not judged until a session has run this long, so a worker
  // who answers twice in their first ten seconds isn't extrapolated to 720/h.
  minSessionMs: 10 * 60 * 1000,
  // Score bands.
  mediumScore: 40,
  highScore: 70,
  minConfidenceToFlag: 0.5,
});

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const round3 = (x) => Math.round(x * 1000) / 1000;

/**
 * Linear risk between a healthy and a bad value: 0 at/above `healthy`, 1
 * at/below `floor`. Works for "higher is better" signals.
 */
function belowHealthyRisk(value, healthy, floor) {
  if (value >= healthy) return 0;
  if (value <= floor || healthy <= floor) return 1;
  return clamp01((healthy - value) / (healthy - floor));
}

function scoreMatchRatio(reputation, { minAnswers, minMatchRatio }, t) {
  const total = Number(reputation?.total) || 0;
  const matched = Number(reputation?.matched) || 0;
  const ratio = total > 0 ? matched / total : null;
  if (total < minAnswers) {
    return { matched, total, ratio, risk: null, note: `fewer than ${minAnswers} answers: not yet scored` };
  }
  return { matched, total, ratio: round3(ratio), risk: round3(belowHealthyRisk(ratio, t.healthyMatchRatio, minMatchRatio)) };
}

function scoreStake(stakeStroops, minStakeStroops) {
  const min = BigInt(minStakeStroops ?? 0n);
  if (stakeStroops === null || stakeStroops === undefined) {
    return { stakeStroops: null, minStakeStroops: min.toString(), risk: null, note: 'stake unknown (not an on-chain address, or the read failed)' };
  }
  const stake = BigInt(stakeStroops);
  if (min <= 0n) {
    return { stakeStroops: stake.toString(), minStakeStroops: '0', risk: null, note: 'stake gate disabled (WORKER_MIN_STAKE_STROOPS=0)' };
  }
  // Ratio computed in BigInt basis points so huge stroop values can't lose
  // precision through Number.
  const bps = stake >= min ? 10_000n : (stake * 10_000n) / min;
  return { stakeStroops: stake.toString(), minStakeStroops: min.toString(), risk: round3(1 - Number(bps) / 10_000) };
}

function scoreVelocity(session, now, t) {
  if (!session || !Number.isFinite(session.connectedAt)) {
    return { connectedAt: null, sessionAnswers: null, answersPerHour: null, risk: null, note: 'no session on record' };
  }
  const elapsedMs = Math.max(0, now - session.connectedAt);
  const answers = Number(session.answers) || 0;
  const base = { connectedAt: session.connectedAt, sessionAnswers: answers };
  if (elapsedMs < t.minSessionMs) {
    return { ...base, answersPerHour: null, risk: null, note: 'session too short to judge velocity' };
  }
  const perHour = answers / (elapsedMs / 3_600_000);
  let risk = 0;
  if (perHour > t.normalAnswersPerHour) {
    risk = clamp01((perHour - t.normalAnswersPerHour) / Math.max(1, t.maxAnswersPerHour - t.normalAnswersPerHour));
  }
  return { ...base, answersPerHour: round3(perHour), risk: round3(risk) };
}

/**
 * Pure: combines the three signals into `{ score, level, flagged,
 * confidence, signals }`. No store, chain or clock access — everything is a
 * parameter — so it's unit-testable the same way stakeGateAllows() and
 * computeSmoothedCount() are.
 *
 * @param {object} input
 * @param {{matched:number,total:number}} input.reputation
 * @param {bigint|string|null} input.stakeStroops  null = unknown
 * @param {{connectedAt:number, answers:number}|null} input.session
 * @param {number} input.minAnswers       config.worker.minAnswersBeforeReputationGate
 * @param {number} input.minMatchRatio    config.worker.minMatchRatio
 * @param {bigint} input.minStakeStroops  config.worker.minStakeStroops
 * @param {number} input.now
 * @param {object} [thresholds] overrides for DEFAULT_RISK_THRESHOLDS
 */
export function computeWorkerRiskScore(
  { reputation, stakeStroops = null, session = null, minAnswers, minMatchRatio, minStakeStroops = 0n, now = Date.now() },
  thresholds = {},
) {
  const t = { ...DEFAULT_RISK_THRESHOLDS, ...thresholds, weights: { ...DEFAULT_RISK_THRESHOLDS.weights, ...thresholds.weights } };
  const signals = {
    matchRatio: scoreMatchRatio(reputation, { minAnswers, minMatchRatio }, t),
    stake: scoreStake(stakeStroops, minStakeStroops),
    velocity: scoreVelocity(session, now, t),
  };

  let weighted = 0;
  let usedWeight = 0;
  let totalWeight = 0;
  for (const [name, signal] of Object.entries(signals)) {
    const weight = t.weights[name] ?? 0;
    totalWeight += weight;
    if (signal.risk === null) continue;
    weighted += signal.risk * weight;
    usedWeight += weight;
  }

  if (usedWeight === 0) {
    return { score: null, level: 'insufficient_data', flagged: false, confidence: 0, signals };
  }
  const score = Math.round((weighted / usedWeight) * 100);
  const confidence = round3(totalWeight > 0 ? usedWeight / totalWeight : 0);
  const level = score >= t.highScore ? 'high' : score >= t.mediumScore ? 'medium' : 'low';
  const flagged = level === 'high' && confidence >= t.minConfidenceToFlag;
  return { score, level, flagged, confidence, signals };
}

// Worker ids are usually Stellar addresses, but dispatch.js accepts any
// non-empty id; bound the length so the route can't be used to push
// arbitrarily long keys at the store.
const MAX_WORKER_ID_LENGTH = 128;

/**
 * Mounts GET /admin/workers/:address/risk behind `requireAdmin`, the same
 * gate every /admin/* route uses (503 when no admin token is configured,
 * 401 on a missing/wrong token). Same mount-function shape as
 * faultInjection.js's mountFaultRoutes(), so the route is testable on a
 * bare Express app. `getWorkerRisk(workerId)` resolves to the risk report,
 * or null for a worker this backend has no record of.
 */
export function mountWorkerRiskRoutes(app, requireAdmin, { getWorkerRisk }) {
  app.get('/admin/workers/:address/risk', requireAdmin, async (req, res) => {
    const workerId = req.params.address;
    if (!workerId || workerId.length > MAX_WORKER_ID_LENGTH) {
      return res.status(400).json({ error: 'invalid worker address' });
    }
    try {
      const risk = await getWorkerRisk(workerId);
      if (!risk) return res.status(404).json({ error: 'no record of this worker' });
      res.json(risk);
    } catch (err) {
      req.log?.error({ err, workerId }, 'failed to compute worker risk');
      res.status(500).json({ error: 'failed to compute worker risk' });
    }
  });
}
