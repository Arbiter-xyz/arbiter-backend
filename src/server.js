import { validatePayerCategory } from './categories.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';

import { config } from './config.js';
import { issueChallengeIdempotent, verifyPayment, startFulfillment, getJobStatus, cancelJob, fulfillmentDrain } from './oracle.js';
import {
  onlineWorkerCount,
  checkConnectionRateLimit,
  registerWorker,
  unregisterWorker,
  submitAnswer,
  getReputation,
} from './dispatch.js';
import { getStats } from './stats.js';
import { getVapidPublicKey, isPushConfigured, saveSubscription, removeSubscription, initPush } from './push.js';
import { getPayerQuestionIds, summarizePayerQuestions, bucketPayerSpend } from './payerIndex.js';
import { requiresAuth, verifySession, mountSessionRoutes, verifySessionToken } from './workerAuth.js';
import {
  buildSponsoredOnboardTx,
  finalizeSponsoredOnboardTx,
  feeBumpSubmitPayment,
  feeBumpStake,
  feeBumpWithdraw,
  feeBumpWithdrawTo,
  feeBumpWithdrawBalance,
} from './sponsor.js';
import { getStashedQuestion, nextQuestionId } from './pendingQuestions.js';
import { validateQuestion, validateAnswer } from './questionValidation.js';
import { getOwedOnChain, getStakeOnChain, getLatestLedgerSequence, isInsufficientBalanceError } from './stellarClient.js';
import { askMetered, getMeteredBalance, depositInstructions } from './metered.js';
import { getLeaderboard } from './leaderboard.js';
import { getWorkerDashboard } from './workerAnalytics.js';
import { getGamificationProfile, getXpLeaderboard, badgeCatalog } from './gamification.js';
import { stroopsToUsdc, resolveTier, MAX_SURGE_MULTIPLIER, parseStroops } from './pricing.js';
import { checkRateLimit, claudeBudgetSpent, claudeBudgetRemaining, rateLimitKey } from './rateLimit.js';
import { issueSandboxChallenge, startSandboxFulfillment } from './sandbox.js';
import { requireAdmin } from './adminAuth.js';
import {
  listTransactions,
  listWorkers,
  listPayers,
  getTreasury,
  getFeeRevenue,
  listAnchorPayouts,
  listAnchorKyc,
  listReferralEarnings,
  getReadReplicaStatus,
  getWorkerRisk,
  parseTransactionFilters,
  AdminQueryError,
  listCategories,
  createCategoryAdmin,
  deleteCategoryAdmin,
  listAllFlags,
  getFeatureFlag,
  setFeatureFlag,
  deleteFeatureFlag,
} from './admin.js';
import { mountWorkerRiskRoutes } from './workerRisk.js';
import { listPaymentReversals } from './paymentReversals.js';
import { getAnchorConfig, isAnchorConfigured } from './anchorClient.js';
import { recordAnchorTransaction, recordAnchorKyc } from './anchorRecords.js';
import { resolveApiKey, extractApiKey } from './apiKeyAuth.js';
import { parseConsensusRule } from './consensus.js';
import { submitApiKeyQuestion } from './apiKeyAsk.js';
import { getPrivatePool, addPoolWorkers, removePoolWorkers, PoolValidationError } from './privatePools.js';
import {
  isBillingConfigured,
  createCheckoutSession,
  handleStripeWebhook,
  rotateApiKey,
  getCreditBalanceStroops,
  reserveCredit,
  settleReservation,
  startPendingReservationSweeper,
} from './billing.js';
import { registerWebhook, listWebhooks, deleteWebhook, WebhookError } from './webhooks.js';
import { getDispatchPause, listUpcomingWindows, describePause, addWindow, removeWindow, listWindows, MaintenanceWindowError } from './maintenanceWindows.js';
import { logger, httpLogger } from './logger.js';
import { startTreasuryMonitor } from './alerting.js';
import { getProvenance } from './provenance.js';
import { verifyProvenance, extractContractCall, verifyPayout } from './provenanceVerify.js';
import { getTransactionEnvelope } from './stellarClient.js';
import { enforceSecurityPosture } from './securityPosture.js';
import { store, RedisStore } from './store.js';
import { createReadOnlyGate, deploymentFingerprint, INSTANCE_ID } from './canary.js';
import {
  getOrCreateReferralCode,
  lookupReferralCode,
  redeemReferralCode,
  getReferralSummary,
  listReferrers,
  ReferralError,
  normalizeCode,
} from './referrals.js';
import { recordWorkerIp, noteAnswerTiming, listFlaggedPairs, getWorkerCollusionReport, clearPairFlag } from './collusion.js';
import { getKnownJobIds, getJob } from './jobs.js';
import {
  metricsMiddleware,
  metricsHandler,
  buildInfo,
} from './metrics.js';
import { createFaultInjector, mountFaultRoutes } from './faultInjection.js';
import { securityHeadersMiddleware } from './securityHeaders.js';
import {
  TeamError,
  createTeam,
  listTeamsFor,
  requireTeamRole,
  renameTeam,
  deleteTeam,
  addMembers,
  setMemberRole,
  removeMember,
} from './teams.js';
import { recordWorkerWithdrawal } from './earnings.js';
import {
  AutoWithdrawError,
  getAutoWithdrawSettings,
  setAutoWithdrawSettings,
  deleteAutoWithdrawSettings,
  checkAutoWithdraw,
  submitAutoWithdraw,
  startAutoWithdrawSweep,
} from './autoWithdraw.js';
import {
  TaxReportError,
  parseTaxYear,
  getTaxProfile,
  saveTaxProfile,
  buildTaxSummary,
  listTaxYears,
  taxSummaryToCsv,
} from './taxReport.js';
import { runRecoverySweep, defaultRecoveryDeps, startRecoverySweeper } from './disasterRecovery.js';
import { startHealthProbes } from './healthProbes.js';
import { checkContractVersion } from './contractVersionCheck.js';
import { createChainReadCache } from './chainReadCache.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Log loudly about a real deployment that left a severe insecure default in
// place — see securityPosture.js. Local dev with every default untouched
// passes silently. No finding is fatal today, so this never blocks boot.
if (!enforceSecurityPosture(process.env, logger)) {
  console.error('[security-posture] refusing to start: fix the setting(s) named above.');
  await new Promise((resolve) => logger.flush(resolve));
  process.exit(1);
}

// Startup contract-version verification (#465): closes the gap left by
// #163, where compatibleContractWasmHash was computed but never actually
// checked against the deployed contract. A mismatch here means this
// backend's settlement logic (resolve/refund argument shapes, event
// decoding) was written against a different contract build than what's
// actually live — exactly the kind of drift that caused the
// resolve_batch/refund_batch mismatch in #233. Warn loudly rather than
// refuse to boot: unlike securityPosture's findings this depends on a
// live RPC call that can itself be flaky, so a transient RPC failure
// should not take the whole backend down.
const contractVersionResult = await checkContractVersion({
  contractId: config.contractId,
  compatibleContractWasmHash: config.compatibleContractWasmHash,
});
if (!contractVersionResult.ok) {
  logger.error({ contractVersionResult }, `[contract-version] ${contractVersionResult.reason}`);
} else if (!contractVersionResult.skipped) {
  logger.info({ contractVersionResult }, '[contract-version] deployed contract matches the configured compatible version');
}

const app = express();
// One structured log line per request (method/path/status/duration/request
// id), and req.log is available in every handler below for attaching
// further context (questionId, workerId, etc.) to that same request's
// trace. Placed before every other middleware so nothing is unlogged.
app.use(httpLogger);

// Request count/latency by matched route for GET /metrics (see metrics.js
// and ops/observability/). Before every route so nothing is uncounted —
// including requests failed by the fault injector just below.
app.use(metricsMiddleware);

// Alert drill only (scripts/alert-drill.js); securityPosture.js refuses to
// start a production deployment with this on.
const faultInjector = config.faultInjection ? createFaultInjector() : null;
if (faultInjector) {
  logger.warn('ARBITER_FAULT_INJECTION=true: /admin/faults can inject HTTP errors and latency');
  app.use(faultInjector.middleware);
}

// Security response headers on every response (API and static UI alike).
app.use(securityHeadersMiddleware());

// Wide open ('*') by default for local dev; set ALLOWED_ORIGINS to a
// comma-separated list to lock this down for a real deployment. Wide-open
// CORS combined with unlimited requests is what makes any-origin request
// flooding possible in the first place, so this is paired with the rate
// limiting below, not a substitute for it.
app.use(cors(config.allowedOrigins.includes('*') ? { origin: '*' } : { origin: config.allowedOrigins }));

// Canary instances (INSTANCE_ROLE=canary) serve only read-only paths; every
// other request gets a 503 the traffic splitter routes to the primary. A
// no-op on a primary. Before every route, including /billing/webhook. See
// canary.js and docs/runbooks/canary-deployment.md.
app.use(createReadOnlyGate({ role: config.canary.role, readPaths: config.canary.readPaths }));
if (config.canary.role === 'canary') {
  logger.warn({ readPaths: config.canary.readPaths }, 'INSTANCE_ROLE=canary: serving read-only paths, never signing as the platform key');
}

// Stripe webhook signature verification needs the RAW request body, and
// Express only hands raw bytes to whichever parser claims a request first
// — so this route (and only this one) must be registered with its own
// express.raw() BEFORE the global express.json() below, or the body would
// already be parsed/mangled by the time constructEvent() sees it.
app.post('/billing/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!isBillingConfigured()) return res.status(503).json({ error: 'billing not configured' });
  try {
    await handleStripeWebhook(req.body, req.get('stripe-signature'));
    res.json({ received: true });
  } catch (err) {
    req.log.warn({ err }, 'stripe webhook signature verification failed');
    res.status(400).json({ error: 'invalid webhook signature' });
  }
});

app.use(express.json());

/** Every /sponsor/* call spends a real network fee on the platform's behalf,
 * and POST /oracle writes unbounded state per call — both get a per-IP rate
 * limit, not just the SSE connection endpoint. */
function rateLimited(bucket, keyFn) {
  return async (req, res, next) => {
    const { max, windowMs } = config.rateLimits[bucket];
    const result = await checkRateLimit(`${bucket}:${keyFn(req)}`, max, windowMs);
    const allowed = typeof result === 'object' && result !== null ? result.allowed : Boolean(result);
    if (!allowed) {
      const retryAfterMs = typeof result === 'object' && result !== null ? result.retryAfterMs : undefined;
      const windowSeconds = Math.max(1, Math.ceil(windowMs / 1000));
      const retryAfterSeconds = Math.min(
        windowSeconds,
        Math.max(1, Math.ceil((Number(retryAfterMs) || windowMs) / 1000)),
      );
      res.set('Retry-After', String(retryAfterSeconds));
      res.set('RateLimit-Limit', String(max));
      res.set('RateLimit-Remaining', '0');
      return res.status(429).json({ error: `rate limit exceeded for ${bucket}, try again shortly` });
    }
    next();
  };
}
const byIp = (req) => rateLimitKey(req.ip);

/** Bounded-concurrency map: runs at most `limit` tasks at once, preserving
 * input order in the result. Used for fan-outs that would otherwise issue
 * one store read per item in parallel (see GET /teams/:teamId/questions). */
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Parses ?limit (default 50, max 200) and ?before (createdAt cursor) for
 * the paginated question-history routes. */
function parseHistoryPage(query) {
  const rawLimit = Number(query.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 200) : 50;
  const rawBefore = Number(query.before);
  const before = Number.isFinite(rawBefore) && rawBefore > 0 ? rawBefore : null;
  return { limit, before };
}

/** Sorts merged questions newest-first, applies the `before` cursor and
 * `limit`, and returns the page plus the cursor for the next page. */
function paginateQuestions(questions, { limit, before }) {
  const sorted = [...questions].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const filtered = before === null ? sorted : sorted.filter((q) => (q.createdAt || 0) < before);
  const page = filtered.slice(0, limit);
  const nextBefore = filtered.length > limit ? (page[page.length - 1]?.createdAt ?? null) : null;
  return { page, nextBefore };
}


/** Once SIGTERM starts a drain, new questions go elsewhere (the client
 * retries against whichever instance is live) while this one finishes the
 * fulfillments it already owns. */
function refuseWhileDraining(req, res, next) {
  if (!fulfillmentDrain.isDraining()) return next();
  res.set('Retry-After', '1');
  return res.status(503).json({ error: 'this instance is shutting down; retry shortly' });
}

app.get('/metrics', metricsHandler({ token: config.metrics.token }));

app.get('/health', async (req, res) => {
  // deploymentFingerprint() (#465/#163) was written for exactly this route
  // but never actually called from it, so canary.js's comparePreflight()
  // cross-instance check had no real data to compare. storeReachable is a
  // best-effort, time-bounded ping: a RedisStore failing it just means the
  // fingerprint reports it honestly, never that /health itself fails.
  const reachable = await storeReachable();
  const fingerprint = deploymentFingerprint({
    config,
    instanceId: INSTANCE_ID,
    storeKind: store instanceof RedisStore ? 'redis' : 'memory',
    storeReachable: reachable,
  });
  res.json({ ok: true, onlineWorkers: await onlineWorkerCount(), contractId: config.contractId, ...fingerprint });
});

// Public, like /health: the dispatch pause in effect (if any) and every
// scheduled maintenance/holiday window still ahead, so clients and workers
// can plan around them. See maintenanceWindows.js.
app.get('/maintenance', async (req, res) => {
  const now = Date.now();
  const [pause, upcoming] = await Promise.all([getDispatchPause(now), listUpcomingWindows(now)]);
  res.json({
    dispatchPaused: Boolean(pause),
    ...(pause ? { reason: pause.reason, resumesAt: new Date(pause.resumesAt).toISOString() } : {}),
    windows: upcoming.map(serializeWindow),
  });
});

function serializeWindow(w) {
  return { ...w, startsAt: new Date(w.startsAt).toISOString(), endsAt: new Date(w.endsAt).toISOString() };
}

/** 503 + Retry-After for a request that would create a question while
 * dispatch is paused. Returns true if it responded. */
async function rejectIfDispatchPaused(res) {
  const pause = await getDispatchPause();
  if (!pause) return false;
  res.set('Retry-After', String(Math.max(1, Math.ceil((pause.resumesAt - Date.now()) / 1000))));
  res.status(503).json({ error: describePause(pause), reason: pause.reason, resumesAt: new Date(pause.resumesAt).toISOString() });
  return true;
}

// Platform-wide, real-settlement-only counters — safe to surface publicly
// (e.g. a landing page trust strip) since sandbox traffic never counts
// toward these (see stats.js).
// Public, no auth, no wallet — worker reputation as a portable asset rather
// than a number this backend keeps behind a login. Match ratio is this
// backend's own record (stated plainly, not independently verifiable);
// stake is read live from the contract, so at least that part of every row
// is checkable by anyone without trusting this API at all.
app.get('/leaderboard', async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const leaderboard = await getLeaderboard(limit);
    res.json({ leaderboard });
  } catch (err) {
    req.log.error({ err }, 'failed to build leaderboard');
    res.status(500).json({ error: 'failed to build leaderboard' });
  }
});

// Gamification XP leaderboard — see gamification.js. Includes non-established
// workers, unlike /leaderboard, since XP is dominated by matched answers.
app.get('/leaderboard/xp', async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    res.json({ leaderboard: await getXpLeaderboard(limit) });
  } catch (err) {
    req.log.error({ err }, 'failed to build xp leaderboard');
    res.status(500).json({ error: 'failed to build xp leaderboard' });
  }
});

app.get('/gamification/badges', (req, res) => {
  res.json({ badges: badgeCatalog() });
});

app.get('/stats', async (req, res) => {
  const stats = await getStats();
  res.json({ onlineWorkers: await onlineWorkerCount(), ...stats });
});

// ---------------------------------------------------------------------
// POST /oracle — two-step HTTP 402 flow, now resolving asynchronously.
// Step 1 (no payment headers): issue a 402 challenge.
// Step 2 (X-Payment-Tx / X-Question-Id present): verify payment on-chain,
// then return 202 immediately and settle in the background. Poll
// GET /oracle/:jobId for the outcome.
// ---------------------------------------------------------------------

// Sandbox mode: zero payment, zero chain, zero LLM — a single call that
// returns a fully realistic job to poll. Rate-limited on its own (more
// generous than the paid flow, but not unlimited) since it's free to call.
app.post('/oracle/sandbox', refuseWhileDraining, rateLimited('sandbox', byIp), async (req, res) => {
  const { question, tier, simulate } = req.body || {};
  const questionError = validateQuestion(question);
  if (questionError) return res.status(400).json({ error: questionError });
  try {
    const questionId = (await nextQuestionId()).toString();
    const challenge = issueSandboxChallenge(questionId, question, tier);
    const { jobId } = await startSandboxFulfillment(questionId, question, { tierKey: tier, simulate });
    return res.status(202).json({ ...challenge, jobId, statusUrl: `/oracle/${jobId}` });
  } catch (err) {
    req.log.error({ err }, 'sandbox failed to start');
    return res.status(500).json({ error: 'failed to start sandbox request' });
  }
});

/**
 * ONE endpoint, two payment methods chosen transparently by what the
 * caller sends — not two parallel APIs to learn. Include `payerAddress` +
 * `token` (from POST /payers/:address/session) and a sufficient prepaid
 * balance, and this settles immediately with no 402 round trip and no
 * per-question signature at all. Send nothing extra, and it's the classic
 * flow: 402 with payment instructions, then retry with X-Payment-Tx after
 * a real submit(). Metered billing was originally a separate
 * /oracle/metered route; fusing it into /oracle itself is the point —
 * "how you pay" shouldn't be a different URL than "what you're asking."
 */
app.post('/oracle', refuseWhileDraining, rateLimited('oracle', byIp), validatePayerCategory, async (req, res) => {
  const questionId = req.header('X-Question-Id');
  const paymentTx = req.header('X-Payment-Tx');
  const { question, tier, category, payerAddress, token, consensusMode, tolerance } = req.body || {};
  // Optional worker referral code (#99). Rejected here only if malformed;
  // whether it actually attributes the payer is decided once payment is
  // verified (first payment only, never self-referral — payerReferrals.js).
  let referralCode = null;
  if (req.body?.referralCode !== undefined && req.body.referralCode !== null && req.body.referralCode !== '') {
    referralCode = normalizeCode(req.body.referralCode);
    if (!referralCode) return res.status(400).json({ error: 'body.referralCode is not a valid referral code' });
  }
  // Only checked on the paths that create a question — step 2 of the
  // classic flow reuses the rule already stashed at step 1.
  const consensus = parseConsensusRule({ consensusMode, tolerance });

  // Third payment method: an `Authorization: Bearer ak_live_...` API key
  // (see apiKeyAuth.js/billing.js) — the wallet-free onramp. Checked first
  // since it needs neither payerAddress nor a session token; everything
  // downstream (dispatch, reconcile, settle) is the identical pipeline,
  // funded from the platform's own pooled balance instead of the caller's.
  const apiKeyAccountId = await resolveApiKey(req);

  // Maintenance windows: refuse to CREATE a question while dispatch is
  // paused, before anyone is charged. Step 2 of the classic flow is let
  // through on purpose — that payer has already paid, and startFulfillment
  // refunds it instead of dispatching (see maintenanceWindows.js).
  const createsQuestion = Boolean(apiKeyAccountId || payerAddress || !questionId || !paymentTx);
  if (createsQuestion && (await rejectIfDispatchPaused(res))) return;

  // Every question-creating branch below (API key, metered, classic step 1)
  // validates the question first; step 2 of the classic flow reuses the
  // question already stashed at step 1, so it is exempt.
  if (createsQuestion) {
    const questionError = validateQuestion(question);
    if (questionError) return res.status(400).json({ error: questionError });
  }

  if (apiKeyAccountId) {
    if (!consensus.ok) return res.status(400).json({ error: consensus.error });

    // Reserve the worst-case (surge-capped) price up front — askMetered()
    // only reveals the real, possibly-lower price it actually charged
    // after the on-chain charge has already happened, so the reservation
    // has to cover the ceiling, not the (not-yet-known) actual. See
    // reserveCredit()'s doc comment in billing.js.
    const resolvedTier = resolveTier(tier);
    const maxStroops = Number(resolvedTier.priceStroops * BigInt(MAX_SURGE_MULTIPLIER));
    // Allocated up front (rather than inside askMetered()) so the durable
    // pending-reservation record names this question: if the process dies
    // before settleReservation() below, the reservation sweep settles it
    // against this question's job, or refunds it in full if none exists.
    let reserved;
    let reservedQuestionId;
    try {
      reservedQuestionId = (await nextQuestionId()).toString();
      reserved = await reserveCredit(apiKeyAccountId, maxStroops, reservedQuestionId);
    } catch (err) {
      // An Express 4 async handler doesn't catch a throw on its own — left
      // unguarded, this would be an unhandled rejection that crashes the
      // whole process, not just fail this one request.
      req.log.error({ err, apiKeyAccountId }, 'credit reservation failed unexpectedly');
      return res.status(500).json({ error: 'failed to process request' });
    }
    if (!reserved) {
      return res.status(402).json({ error: 'insufficient credit balance — top up via POST /billing/checkout' });
    }

    // Two separate try blocks (#730): only an askMetered() failure may
    // refund and 503. Once the charge happened, the question is live — a
    // settleReservation() failure (e.g. a Redis error on hdel/incrBy) must
    // not refund, must not tell the client to retry (they would be charged
    // twice), and still answers 202 with the job.
    let result;
    try {
      result = await askMetered(config.billing.fiatPoolAddress, question, tier, category, {
        ownerAccountId: apiKeyAccountId, // routes this customer's settlement webhooks
        consensusRule: consensus.rule,
        questionId: reservedQuestionId,
      });
    } catch (err) {
      // Refund the reservation in full — this failure is the platform's
      // pooled float running low, never the customer's fault, so it should
      // never cost them credit. Never surfaced to the customer as "the
      // platform is low on funds" — that's an operator concern (see the
      // Treasury admin view), not something to leak externally.
      await settleReservation(apiKeyAccountId, maxStroops, 0, reservedQuestionId);
      req.log.error({ err, apiKeyAccountId }, 'fiat-pool charge failed — platform pooled balance may be low');
      return res.status(503).json({ error: 'temporarily unable to process — try again shortly' });
    }
    try {
      await settleReservation(apiKeyAccountId, maxStroops, Number(result.amountStroops), reservedQuestionId);
    } catch (err) {
      // The durable pending-reservation record stays in the store: once the
      // store recovers, reconcilePendingReservations() settles it against
      // this job's real amount (or refunds it if the job vanished), exactly
      // as this request would have.
      req.log.error(
        { err, apiKeyAccountId, questionId: reservedQuestionId, jobId: result.jobId },
        'settleReservation failed after a successful charge — leaving the pending reservation for the sweep',
      );
    }
    return res.status(202).json({ ...result, statusUrl: `/oracle/${result.jobId}` });
  }

  if (payerAddress) {
    if ((await verifySession(token)) !== payerAddress) {
      return res.status(401).json({ error: 'a valid session token for this address is required — see POST /payers/:address/session' });
    }
    if (!consensus.ok) return res.status(400).json({ error: consensus.error });
    try {
      const result = await askMetered(payerAddress, question, tier, category, { consensusRule: consensus.rule });
      return res.status(202).json({ ...result, statusUrl: `/oracle/${result.jobId}` });
    } catch (err) {
      // ContractError::InsufficientBalance (see stellarClient.js's CONTRACT_ERROR_CODES
      // and arbiter-contract's repo-root src/lib.rs / docs/versioning.md).
      if (isInsufficientBalanceError(err)) {
        return res.status(402).json({
          error: 'insufficient prepaid balance',
          ...depositInstructions(payerAddress),
        });
      }
      req.log.error({ err, payerAddress }, 'metered charge failed');
      return res.status(500).json({ error: 'failed to process metered request' });
    }
  }

  if (!questionId || !paymentTx) {
    if (!consensus.ok) return res.status(400).json({ error: consensus.error });
    try {
      const challenge = await issueChallengeIdempotent(question, tier, category, req.header('Idempotency-Key'), consensus.rule, { referralCode });
      return res.status(402).json(challenge);
    } catch (err) {
      req.log.error({ err }, 'failed to issue challenge');
      return res.status(500).json({ error: 'failed to issue payment challenge' });
    }
  }

  try {
    const verdict = await verifyPayment(questionId);
    if (!verdict.ok) {
      return res.status(verdict.status).json({ questionId, reason: verdict.reason });
    }

    const { jobId, cancellableUntil } = await startFulfillment(questionId, verdict.pending, verdict.tier, verdict.payerAddress, { referralCode });
    return res.status(202).json({
      jobId,
      questionId,
      question: verdict.pending.question,
      statusUrl: `/oracle/${jobId}`,
      ...(cancellableUntil ? { cancellableUntil, cancelUrl: `/oracle/${jobId}/cancel` } : {}),
      quorumSize: verdict.tier.quorumSize,
      timeoutMs: verdict.tier.timeoutMs,
    });
  } catch (err) {
    req.log.error({ err, questionId }, 'failed to process payment/fulfillment');
    return res.status(500).json({ error: 'failed to process payment' });
  }
});

// ---------------------------------------------------------------------
// Payer identity for metered billing (POST /oracle above) — deposit()
// once on-chain (a real payer signature, made out of band), then ask any
// number of questions with no further signing. Reuses workerAuth.js's
// challenge/response session mechanism to prove control of the payer
// address; the token itself doesn't distinguish "worker" from "payer"
// (both just prove control of a Stellar address), only the route naming
// does.
// ---------------------------------------------------------------------

mountSessionRoutes(app, '/payers', rateLimited('session', byIp));

app.get('/payers/:address/balance', async (req, res) => {
  if (requiresAuth(req.params.address) && (await verifySession(req.query.token)) !== req.params.address) {
    return res.status(401).json({ error: 'a valid session token for this address is required — see POST /payers/:address/session' });
  }
  try {
    const balance = await getMeteredBalance(req.params.address);
    res.json({ ...balance, ...depositInstructions(req.params.address) });
  } catch (err) {
    req.log.error({ err }, 'failed to read prepaid balance');
    res.status(500).json({ error: 'failed to read prepaid balance' });
  }
});

app.get('/oracle/:jobId', async (req, res) => {
  const job = await getJobStatus(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'unknown or expired jobId' });
  const httpStatus = job.status === 'settled' ? 200 : 202;
  return res.status(httpStatus).json({ jobId: req.params.jobId, ...job });
});

app.post('/oracle/:jobId/cancel', rateLimited('oracle', byIp), validatePayerCategory, async (req, res) => {
  const apiKeyAccountId = await resolveApiKey(req);
  const sessionToken = req.body?.token ?? req.body?.sessionToken ?? req.query?.token;
  const result = await cancelJob(req.params.jobId, { sessionToken, apiKeyAccountId });
  if (!result.ok) return res.status(result.status || 400).json({ error: result.error });
  return res.json({ jobId: req.params.jobId, ...result.job });
});

// Public, unauthenticated, same as GET /oracle/:jobId: the full committed
// reconciliation inputs for a settled question (raw worker submissions, the
// exact LLM request/response when one was used), the sha256 commitment, and
// the settlement tx hashes. See provenance.js for the format, and
// scripts/verify-provenance.js to re-derive the consensus independently.
app.get('/oracle/:jobId/provenance', async (req, res) => {
  const entry = await getProvenance(req.params.jobId);
  if (!entry) return res.status(404).json({ error: 'no provenance recorded for this jobId (not settled yet, or settled before provenance existed)' });
  return res.json({
    jobId: req.params.jobId,
    algorithm: 'sha256',
    canonicalization: 'RFC 8785 (JCS)',
    hash: entry.hash,
    record: entry.record,
    settlement: entry.settlement,
  });
});

// Closes #468/#170's unfinished half: actually RUNS the verification chain
// (provenanceVerify.js's verifyProvenance/extractContractCall/verifyPayout)
// instead of just storing a record nobody checks. Re-derives the consensus
// from the committed inputs alone, then — when the question has settled —
// fetches the real on-chain resolve()/refund() transaction and confirms it
// paid exactly who the record says it should. Public and unauthenticated,
// same trust level as GET /oracle/:jobId/provenance: this is what makes a
// record "independently verifiable" by anyone, not just this backend.
app.get('/oracle/:jobId/provenance/verify', async (req, res) => {
  const entry = await getProvenance(req.params.jobId);
  if (!entry) return res.status(404).json({ error: 'no provenance recorded for this jobId (not settled yet, or settled before provenance existed)' });

  const derivation = verifyProvenance(entry);
  let payout = null;
  const txHash = entry.settlement?.payoutTx || entry.settlement?.refundTx || null;
  if (txHash) {
    try {
      const envelope = await getTransactionEnvelope(txHash);
      if (envelope) {
        const call = extractContractCall(envelope);
        payout = { txHash, ...verifyPayout(entry.record, call) };
      } else {
        payout = { txHash, ok: false, checks: [{ name: 'on-chain transaction retrievable', ok: false, detail: 'RPC endpoint no longer has this transaction' }] };
      }
    } catch (err) {
      // Never surface the thrown error publicly: Soroban RPC / XDR decoder
      // errors can carry internal RPC URLs (including key-bearing provider
      // URLs) or upstream response bodies. Log the real error, return a
      // fixed public detail.
      const jobId = req.params.jobId;
      req.log.warn({ err, jobId }, 'provenance verify: failed to fetch/decode settlement transaction');
      const detail = /decode|xdr|envelope/i.test(String(err?.message || ''))
        ? 'transaction could not be decoded'
        : 'transaction could not be fetched';
      payout = { txHash, ok: false, checks: [{ name: 'on-chain transaction decodes', ok: false, detail }] };
    }
  }

  return res.json({
    jobId: req.params.jobId,
    hash: entry.hash,
    derivation,
    payout,
    ok: derivation.ok && (payout === null || payout.ok),
  });
});

// A payer's own question history — there's no account system, so this is
// keyed purely by the payer's on-chain address (recorded the moment their
// payment is verified, see oracle.js::verifyPayment). Job records expire
// after JOB_RESULT_TTL_MS same as everything else in jobs.js, so very old
// entries in the index may resolve to nothing — filtered out below rather
// than surfaced as broken rows.
app.get('/payers/:address/questions', rateLimited('teams', byIp), async (req, res) => {
  if (requiresAuth(req.params.address) && (await verifySession(req.query.token)) !== req.params.address) {
    return res.status(401).json({ error: 'a valid session token for this address is required — see POST /payers/:address/session' });
  }
  const { limit, before } = parseHistoryPage(req.query);
  const ids = await getPayerQuestionIds(req.params.address);
  const jobs = await mapWithConcurrency(ids, 16, (id) => getJobStatus(id));
  const summary = summarizePayerQuestions(ids, jobs);
  const { page, nextBefore } = paginateQuestions(summary.questions, { limit, before });
  const { spendByCategory, spendByDay } = bucketPayerSpend(page);

  res.json({
    questions: page,
    limit,
    before,
    nextBefore,
    totalTracked: summary.totalTracked,
    totalSpendStroops: summary.totalSpendStroops.toString(),
    totalSpend: stroopsToUsdc(summary.totalSpendStroops),
    successRate: summary.successRate,
    spendByCategory,
    spendByDay,
  });
});

app.post('/payers/:address/questions/:questionId/cancel', rateLimited('oracle', byIp), validatePayerCategory, async (req, res) => {
  const sessionToken = req.body?.token ?? req.body?.sessionToken ?? req.query?.token;
  
  // Validate that the :address parameter matches the job's payer (for session-based auth)
  const job = await getJob(req.params.questionId);
  if (!job) return res.status(404).json({ error: 'unknown or expired jobId' });
  
  if (sessionToken) {
    const payerAddress = await verifySession(sessionToken);
    if (payerAddress !== req.params.address) {
      return res.status(403).json({ error: 'session token address does not match the URL address' });
    }
  }
  
  const result = await cancelJob(req.params.questionId, { sessionToken });
  if (!result.ok) return res.status(result.status || 400).json({ error: result.error });
  return res.json({ jobId: req.params.questionId, ...result.job });
});

// ---------------------------------------------------------------------
// Private worker pools — a payer's whitelist of worker addresses. When
// one exists, that payer's questions are only dispatched to (and only
// accept answers from) those workers; see privatePools.js for storage and
// oracle.js's fulfillOracleCall() for enforcement. Unlike the other
// per-address routes, a session token is ALWAYS required, even for a
// non-address id: a pool changes where a payer's questions go, so there's
// no test-string convenience to preserve here.
// ---------------------------------------------------------------------

async function requirePoolOwner(req, res, token) {
  if (!requiresAuth(req.params.address)) {
    res.status(400).json({ error: 'pool owner must be a valid Stellar address' });
    return false;
  }
  if ((await verifySession(token)) !== req.params.address) {
    res.status(401).json({ error: 'a valid session token for this address is required — see POST /payers/:address/session' });
    return false;
  }
  return true;
}

async function handlePoolWrite(req, res, mutate) {
  try {
    const workers = await mutate();
    res.json({ payerAddress: req.params.address, workers, size: workers.length });
  } catch (err) {
    if (err instanceof PoolValidationError) return res.status(400).json({ error: err.message });
    req.log.error({ err }, 'private pool update failed');
    res.status(500).json({ error: 'failed to update private pool' });
  }
}

app.get('/payers/:address/pool', async (req, res) => {
  if (!(await requirePoolOwner(req, res, req.query.token))) return;
  try {
    const workers = await getPrivatePool(req.params.address);
    res.json({ payerAddress: req.params.address, workers, size: workers.length });
  } catch (err) {
    req.log.error({ err }, 'private pool read failed');
    res.status(500).json({ error: 'failed to read private pool' });
  }
});

// body: { token, workers: [address, ...] }
app.post('/payers/:address/pool', rateLimited('teams', byIp), async (req, res) => {
  const { token, workers } = req.body || {};
  if (!(await requirePoolOwner(req, res, token))) return;
  await handlePoolWrite(req, res, () => addPoolWorkers(req.params.address, workers));
});

// Removes one worker. Token goes in the query string, same as the GET,
// since DELETE bodies aren't reliably passed through by proxies.
app.delete('/payers/:address/pool/:worker', rateLimited('teams', byIp), async (req, res) => {
  if (!(await requirePoolOwner(req, res, req.query.token))) return;
  await handlePoolWrite(req, res, () => removePoolWorkers(req.params.address, [req.params.worker]));
});

// ---------------------------------------------------------------------
// Team/organization accounts — see teams.js. The caller is always a
// Stellar address proven with a session token (POST /payers/:address/session),
// sent as `address` + `token` in the JSON body or the query string, same as
// the payer side of /webhooks. Role checks live in teams.js; these handlers
// only authenticate and map TeamError to its HTTP status.
// ---------------------------------------------------------------------

const TEAM_AUTH_ERROR = 'a Stellar `address` and its session `token` are required — see POST /payers/:address/session';

function resolveTeamActor(req) {
  const address = req.body?.address ?? req.query.address;
  const token = req.body?.token ?? req.query.token;
  if (typeof address === 'string' && requiresAuth(address) && verifySessionToken(token) === address) return address;
  return null;
}

function teamRoute(handler) {
  return async (req, res) => {
    const actor = resolveTeamActor(req);
    if (!actor) return res.status(401).json({ error: TEAM_AUTH_ERROR });
    try {
      await handler(req, res, actor);
    } catch (err) {
      if (err instanceof TeamError) return res.status(err.status).json({ error: err.message });
      req.log.error({ err }, 'team request failed');
      res.status(500).json({ error: 'failed to process team request' });
    }
  };
}

// body: { address, token, name }
app.post('/teams', rateLimited('teams', byIp), teamRoute(async (req, res, actor) => {
  res.status(201).json({ team: await createTeam(actor, req.body?.name) });
}));

app.get('/teams', teamRoute(async (req, res, actor) => {
  res.json({ teams: await listTeamsFor(actor) });
}));

app.get('/teams/:teamId', teamRoute(async (req, res, actor) => {
  res.json({ team: await requireTeamRole(req.params.teamId, actor, 'member') });
}));

// body: { address, token, name }
app.patch('/teams/:teamId', rateLimited('teams', byIp), teamRoute(async (req, res, actor) => {
  res.json({ team: await renameTeam(req.params.teamId, actor, req.body?.name) });
}));

app.delete('/teams/:teamId', rateLimited('teams', byIp), teamRoute(async (req, res, actor) => {
  await deleteTeam(req.params.teamId, actor);
  res.json({ ok: true, id: req.params.teamId });
}));

// body: { address, token, members: [address, ...], role?: 'member' | 'admin' }
app.post('/teams/:teamId/members', rateLimited('teams', byIp), teamRoute(async (req, res, actor) => {
  const { members, role } = req.body || {};
  res.json({ team: await addMembers(req.params.teamId, actor, members, role ?? 'member') });
}));

// body: { address, token, role: 'member' | 'admin' | 'owner' } — 'owner' transfers ownership.
app.patch('/teams/:teamId/members/:member', rateLimited('teams', byIp), teamRoute(async (req, res, actor) => {
  res.json({ team: await setMemberRole(req.params.teamId, actor, req.params.member, req.body?.role) });
}));

// Remove a member, or leave (member === address). Credentials go in the
// query string, same as DELETE /payers/:address/pool/:worker.
app.delete('/teams/:teamId/members/:member', rateLimited('teams', byIp), teamRoute(async (req, res, actor) => {
  res.json({ team: await removeMember(req.params.teamId, actor, req.params.member) });
}));

// The team's combined question history: every member's own payer history
// (GET /payers/:address/questions), merged, with the same spend buckets
// plus a per-member breakdown. Any member may read it — sharing that
// visibility is what a team is for.
app.get('/teams/:teamId/questions', rateLimited('teams', byIp), teamRoute(async (req, res, actor) => {
  const team = await requireTeamRole(req.params.teamId, actor, 'member');
  const { limit, before } = parseHistoryPage(req.query);

  // Bounded fan-out: at most 16 concurrent store reads at a time, instead of
  // members × history unbounded Promise.all (up to ~20,000 concurrent GETs).
  const perMember = await mapWithConcurrency(team.members, 16, async ({ address }) => {
    const ids = await getPayerQuestionIds(address);
    const jobs = await mapWithConcurrency(ids, 16, (id) => getJobStatus(id));
    return { address, summary: summarizePayerQuestions(ids, jobs) };
  });

  const allQuestions = perMember.flatMap(({ address, summary }) =>
    summary.questions.map((q) => ({ ...q, askedBy: address })),
  );
  const { page, nextBefore } = paginateQuestions(allQuestions, { limit, before });
  const totalSpendStroops = perMember.reduce((sum, m) => sum + m.summary.totalSpendStroops, 0n);
  const resolved = perMember.reduce((n, m) => n + m.summary.resolved, 0);
  const settled = perMember.reduce((n, m) => n + m.summary.settled, 0);
  const { spendByCategory, spendByDay } = bucketPayerSpend(page);

  res.json({
    teamId: team.id,
    questions: page,
    limit,
    before,
    nextBefore,
    totalTracked: perMember.reduce((n, m) => n + m.summary.totalTracked, 0),
    totalSpendStroops: totalSpendStroops.toString(),
    totalSpend: stroopsToUsdc(totalSpendStroops),
    successRate: settled > 0 ? resolved / settled : null,
    spendByCategory,
    spendByDay,
    spendByMember: perMember.map(({ address, summary }) => ({
      address,
      questions: summary.questions.length,
      spendStroops: summary.totalSpendStroops.toString(),
      spend: stroopsToUsdc(summary.totalSpendStroops),
    })),
  });
}));

// ---------------------------------------------------------------------
// Billing — the non-crypto onramp. /billing/webhook is registered above,
// before express.json(), since it needs the raw request body. Everything
// here is a no-op 503 when billing isn't configured (see
// isBillingConfigured in billing.js) rather than a crash, same
// fail-closed-if-unconfigured posture as /admin/* and /anchor/*.
// ---------------------------------------------------------------------

app.post('/billing/checkout', rateLimited('billing', byIp), async (req, res) => {
  if (!isBillingConfigured()) return res.status(503).json({ error: 'billing not configured' });
  const { amountUsd, successUrl, cancelUrl } = req.body || {};
  if (!successUrl || !cancelUrl) {
    return res.status(400).json({ error: 'successUrl and cancelUrl are required' });
  }
  try {
    const result = await createCheckoutSession(Number(amountUsd), successUrl, cancelUrl);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || 'failed to create checkout session' });
  }
});

app.get('/billing/account', async (req, res) => {
  const accountId = await resolveApiKey(req);
  if (!accountId) return res.status(401).json({ error: 'a valid API key is required' });
  const creditBalanceStroops = await getCreditBalanceStroops(accountId);
  res.json({ accountId, creditBalanceStroops: String(creditBalanceStroops), creditBalance: stroopsToUsdc(creditBalanceStroops) });
});

// Proactive key rotation with the current key in hand. The new raw key is
// returned exactly once; the old key stops working immediately.
app.post('/billing/account/rotate-key', rateLimited('billing', byIp), async (req, res) => {
  const accountId = await resolveApiKey(req);
  if (!accountId) return res.status(401).json({ error: 'a valid API key is required' });
  const apiKey = await rotateApiKey(accountId, extractApiKey(req));
  res.json({ accountId, apiKey });
});

// ---------------------------------------------------------------------
// Settlement webhooks — instead of polling GET /oracle/:jobId, an owner
// registers a URL that receives a signed POST when each of their questions
// settles (delivery/signing: webhookDelivery.js). An owner is either:
//   - an API-key customer: `Authorization: Bearer ak_live_...`, or
//   - a wallet payer: `address` + session `token` (from
//     POST /payers/:address/session), in the JSON body or query string,
//     the same proof every other payer-scoped route requires.
// Only real Stellar addresses qualify on the payer side (the test-string
// id convenience other routes allow doesn't apply). A webhook delivers
// data, so the owner must be proven.
// ---------------------------------------------------------------------

async function resolveWebhookOwner(req) {
  const accountId = await resolveApiKey(req);
  if (accountId) return `account:${accountId}`;
  const address = req.body?.address ?? req.query.address;
  const token = req.body?.token ?? req.query.token;
  if (typeof address === 'string' && requiresAuth(address) && (await verifySession(token)) === address) {
    return `payer:${address}`;
  }
  return null;
}

const WEBHOOK_AUTH_ERROR =
  'authenticate with an API key (Authorization: Bearer ak_live_...) or a payer address + session token — see POST /payers/:address/session';

app.post('/webhooks', rateLimited('webhooks', byIp), async (req, res) => {
  const owner = await resolveWebhookOwner(req);
  if (!owner) return res.status(401).json({ error: WEBHOOK_AUTH_ERROR });
  try {
    const { url, description } = req.body || {};
    const webhook = await registerWebhook(owner, url, { description });
    // The signing secret appears in this response and nowhere else, ever.
    res.status(201).json({
      ...webhook,
      note: 'Store `secret` now — it is never shown again. Verify each delivery\'s X-Arbiter-Signature with it (see README "Webhooks").',
    });
  } catch (err) {
    if (err instanceof WebhookError) return res.status(err.status).json({ error: err.message });
    req.log.error({ err }, 'failed to register webhook');
    res.status(500).json({ error: 'failed to register webhook' });
  }
});

app.get('/webhooks', rateLimited('webhooks', byIp), async (req, res) => {
  const owner = await resolveWebhookOwner(req);
  if (!owner) return res.status(401).json({ error: WEBHOOK_AUTH_ERROR });
  res.json({ webhooks: await listWebhooks(owner) });
});

app.delete('/webhooks/:id', rateLimited('webhooks', byIp), async (req, res) => {
  const owner = await resolveWebhookOwner(req);
  if (!owner) return res.status(401).json({ error: WEBHOOK_AUTH_ERROR });
  // 404 for someone else's webhook too, so ids can't be probed across owners.
  const deleted = await deleteWebhook(owner, req.params.id);
  if (!deleted) return res.status(404).json({ error: 'no such webhook' });
  res.json({ ok: true, id: req.params.id });
});

// ---------------------------------------------------------------------
// Gas sponsorship — payers and workers never need to hold XLM. Every route
// here costs the platform a real fee-bump, so all are rate-limited.
// ---------------------------------------------------------------------

app.post('/sponsor/onboard/build', rateLimited('sponsor', byIp), async (req, res) => {
  const { address } = req.body || {};
  if (!address) return res.status(400).json({ error: 'address is required' });
  try {
    const xdr = await buildSponsoredOnboardTx(address);
    res.json({ xdr });
  } catch (err) {
    req.log.error({ err }, 'sponsor onboard/build failed');
    res.status(500).json({ error: err.message });
  }
});

app.post('/sponsor/onboard/submit', rateLimited('sponsor', byIp), async (req, res) => {
  const { xdr } = req.body || {};
  if (!xdr) return res.status(400).json({ error: 'xdr is required' });
  try {
    const result = await finalizeSponsoredOnboardTx(xdr);
    res.json(result);
  } catch (err) {
    req.log.error({ err }, 'sponsor onboard/submit failed');
    res.status(500).json({ error: err.message });
  }
});

app.post('/sponsor/pay', rateLimited('sponsor', byIp), async (req, res) => {
  const { xdr, payerAddress, questionId } = req.body || {};
  if (!xdr || !payerAddress || !questionId) {
    return res.status(400).json({ error: 'xdr, payerAddress, and questionId are required' });
  }
  try {
    const pending = await getStashedQuestion(questionId);
    if (!pending) return res.status(400).json({ error: 'unknown or expired questionId' });
    // Use the price actually quoted (snapshotted at issueChallenge time under
    // surge pricing), not a freshly recomputed one.
    const result = await feeBumpSubmitPayment(xdr, payerAddress, questionId, pending.priceStroops);
    res.json(result);
  } catch (err) {
    // Deliberately 400, not 500 — a rejected fee-bump is almost always the
    // security check refusing a malformed/mismatched inner transaction.
    req.log.error({ err }, 'sponsor pay failed');
    res.status(400).json({ error: err.message });
  }
});

app.post('/sponsor/stake', rateLimited('sponsor', byIp), async (req, res) => {
  const { xdr, workerAddress, amountStroops } = req.body || {};
  if (!xdr || !workerAddress || !amountStroops) {
    return res.status(400).json({ error: 'xdr, workerAddress, and amountStroops are required' });
  }
  try {
    const parsed = parseStroops(amountStroops, 'amountStroops');
    const result = await feeBumpStake(xdr, workerAddress, parsed);
    res.json(result);
  } catch (err) {
    req.log.error({ err }, 'sponsor stake failed');
    res.status(400).json({ error: err.message });
  }
});

app.post('/sponsor/withdraw', rateLimited('sponsor', byIp), async (req, res) => {
  const { xdr, workerAddress, amountStroops, beneficiaryAddress } = req.body || {};
  if (!xdr || !workerAddress || !amountStroops) {
    return res.status(400).json({ error: 'xdr, workerAddress, and amountStroops are required' });
  }
  try {
    const parsed = parseStroops(amountStroops, 'amountStroops');
    // beneficiaryAddress is opt-in: present -> the worker signed a
    // withdraw_to() call routing the payout elsewhere; absent -> the
    // ordinary withdraw() call paying the worker's own address.
    const result = beneficiaryAddress
      ? await feeBumpWithdrawTo(xdr, workerAddress, beneficiaryAddress, parsed)
      : await feeBumpWithdraw(xdr, workerAddress, parsed);
    // The relay only lands a transaction the worker signed that matches
    // this exact withdraw call, so a success here is a real withdrawal.
    await recordWorkerWithdrawal(workerAddress, {
      amountStroops: parsed.toString(),
      txHash: result.hash,
      beneficiaryAddress: beneficiaryAddress || null,
    }).catch((err) => req.log.error({ err }, 'failed to record withdrawal in earnings ledger'));
    res.json(result);
  } catch (err) {
    req.log.error({ err }, 'sponsor withdraw failed');
    res.status(400).json({ error: err.message });
  }
});

// Gasless relay for a metered/prepaid-balance payer reclaiming unused
// deposited funds (see metered.js's depositInstructions()). Closes the
// one withdrawal path in this backend that previously required the caller
// to hold XLM (#470).
app.post('/sponsor/withdraw-balance', rateLimited('sponsor', byIp), async (req, res) => {
  const { xdr, payerAddress, amountStroops } = req.body || {};
  if (!xdr || !payerAddress || !amountStroops) {
    return res.status(400).json({ error: 'xdr, payerAddress, and amountStroops are required' });
  }
  try {
    const parsed = parseStroops(amountStroops, 'amountStroops');
    const result = await feeBumpWithdrawBalance(xdr, payerAddress, parsed);
    res.json(result);
  } catch (err) {
    req.log.error({ err }, 'sponsor withdraw-balance failed');
    res.status(400).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------
// Worker on-chain balances — accrued earnings and staked bond.
// ---------------------------------------------------------------------

app.get('/workers/:address/owed', async (req, res) => {
  try {
    const owedStroops = await getOwedOnChain(req.params.address);
    res.json({ owedStroops: owedStroops.toString(), owed: stroopsToUsdc(owedStroops) });
  } catch (err) {
    req.log.error({ err }, 'worker owed lookup failed');
    res.status(500).json({ error: err.message });
  }
});

app.get('/workers/:address/stake', async (req, res) => {
  try {
    const stakeStroops = await getStakeOnChain(req.params.address);
    res.json({ stakeStroops: stakeStroops.toString(), stake: stroopsToUsdc(stakeStroops) });
  } catch (err) {
    req.log.error({ err }, 'worker stake lookup failed');
    res.status(500).json({ error: err.message });
  }
});

// A worker's own track record — this data already drove the reputation
// gate and the reconciliation fast path internally; it was never actually
// shown to the worker it's about. Surfacing it directly addresses "workers
// can't see their own progress," one of the retention gaps identified in
// the UX pass.
app.get('/workers/:address/reputation', async (req, res) => {
  const rep = await getReputation(req.params.address);
  const matchRatio = rep.total > 0 ? rep.matched / rep.total : null;
  res.json({ matched: rep.matched, total: rep.total, matchRatio });
});

// Worker performance analytics dashboard — daily answered/matched buckets
// over a trailing window, trend vs. the previous window, streaks, and rank.
// Public like /reputation: it's the same outcome data, just broken down by
// day (see workerAnalytics.js).
app.get('/workers/:address/analytics', async (req, res) => {
  try {
    res.json(await getWorkerDashboard(req.params.address, { window: req.query.days }));
  } catch (err) {
    req.log.error({ err }, 'worker analytics lookup failed');
    res.status(500).json({ error: 'failed to build worker analytics' });
  }
});

// XP, level, streaks and badges — derived from the same data as the
// analytics above, never a separate ledger (see gamification.js).
app.get('/workers/:address/gamification', async (req, res) => {
  try {
    const { newlyEarned, ...profile } = await getGamificationProfile(req.params.address);
    res.json(profile);
  } catch (err) {
    req.log.error({ err }, 'worker gamification lookup failed');
    res.status(500).json({ error: 'failed to build gamification profile' });
  }
});

// ---------------------------------------------------------------------
// Auto-withdraw and tax reporting. Every route here reads or changes a
// worker's own settings or personal details, so all of them need a session
// token for that address (POST /workers/:address/session), passed as
// `Authorization: Bearer <token>`, a `token` body field, or a `token`
// query param. Non-address worker ids are refused outright: they can't
// hold withdrawable earnings (see workerAuth.js).
// ---------------------------------------------------------------------

function requireWorkerSession(req, res, next) {
  const { address } = req.params;
  if (!requiresAuth(address)) {
    return res.status(400).json({ error: 'this endpoint needs a real Stellar worker address' });
  }
  const bearer = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const token = bearer || req.body?.token || req.query.token;
  if (verifySessionToken(token) !== address) {
    return res.status(401).json({ error: 'a valid session token for this address is required — see POST /workers/:address/session' });
  }
  next();
}

function sendDomainError(req, res, err, label) {
  if (err instanceof AutoWithdrawError || err instanceof TaxReportError) {
    return res.status(err.status).json({ error: err.message });
  }
  req.log.error({ err }, label);
  res.status(500).json({ error: label });
}

app.get('/workers/:address/auto-withdraw', requireWorkerSession, async (req, res) => {
  try {
    res.json(await getAutoWithdrawSettings(req.params.address));
  } catch (err) {
    sendDomainError(req, res, err, 'failed to load auto-withdraw settings');
  }
});

// PUT has merge semantics: any field omitted from the body (undefined) keeps
// its stored value. Clearing the beneficiary requires an explicit
// `beneficiaryAddress: null`; `enabled` defaults to the stored value (or true
// only when no settings exist yet). Omitted fields are forwarded as
// `undefined` so setAutoWithdrawSettings can apply that merge.
app.put('/workers/:address/auto-withdraw', rateLimited('push', byIp), requireWorkerSession, async (req, res) => {
  const { enabled, thresholdStroops, beneficiaryAddress } = req.body || {};
  try {
    const settings = await setAutoWithdrawSettings(req.params.address, { enabled, thresholdStroops, beneficiaryAddress });
    // Check straight away, so a worker already over their new threshold
    // doesn't wait for the next settlement or sweep. Best-effort only.
    const check = settings.enabled
      ? await checkAutoWithdraw(req.params.address).catch((err) => {
          req.log.warn({ err }, 'initial auto-withdraw check failed');
          return null;
        })
      : null;
    res.json({ ...settings, check });
  } catch (err) {
    sendDomainError(req, res, err, 'failed to save auto-withdraw settings');
  }
});

app.delete('/workers/:address/auto-withdraw', rateLimited('workerSettings', byIp), requireWorkerSession, async (req, res) => {
  try {
    await deleteAutoWithdrawSettings(req.params.address);
    res.json({ ok: true });
  } catch (err) {
    sendDomainError(req, res, err, 'failed to delete auto-withdraw settings');
  }
});

// Manual "check now" — the same check settlement and the sweep run. Costs
// an RPC simulation or two, hence the sponsor-bucket rate limit.
app.post('/workers/:address/auto-withdraw/check', rateLimited('sponsor', byIp), requireWorkerSession, async (req, res) => {
  try {
    res.json(await checkAutoWithdraw(req.params.address));
  } catch (err) {
    sendDomainError(req, res, err, 'auto-withdraw check failed');
  }
});

// The worker signs the pending transaction (GET .../auto-withdraw returns
// its XDR) and posts it here to be fee-bumped and submitted.
app.post('/workers/:address/auto-withdraw/submit', rateLimited('sponsor', byIp), requireWorkerSession, async (req, res) => {
  const { signedXdr } = req.body || {};
  if (!signedXdr) return res.status(400).json({ error: 'signedXdr is required' });
  try {
    res.json(await submitAutoWithdraw(req.params.address, signedXdr));
  } catch (err) {
    sendDomainError(req, res, err, 'auto-withdraw submit failed');
  }
});

app.get('/workers/:address/tax-profile', requireWorkerSession, async (req, res) => {
  const profile = await getTaxProfile(req.params.address);
  if (!profile) return res.status(404).json({ error: 'no tax profile saved for this address' });
  res.json(profile);
});

app.put('/workers/:address/tax-profile', rateLimited('workerSettings', byIp), requireWorkerSession, async (req, res) => {
  try {
    res.json(await saveTaxProfile(req.params.address, req.body || {}));
  } catch (err) {
    sendDomainError(req, res, err, 'failed to save tax profile');
  }
});

app.get('/workers/:address/tax-years', requireWorkerSession, async (req, res) => {
  res.json({ years: await listTaxYears(req.params.address) });
});

// ?year=2025 (defaults to last calendar year), ?format=csv for a download.
app.get('/workers/:address/tax-summary', requireWorkerSession, async (req, res) => {
  try {
    const year = parseTaxYear(req.query.year);
    const summary = await buildTaxSummary(req.params.address, year, { includeLines: true });
    if (req.query.format === 'csv') {
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', `attachment; filename="arbiter-earnings-${year}-${req.params.address}.csv"`);
      return res.send(taxSummaryToCsv(summary));
    }
    res.json(summary);
  } catch (err) {
    sendDomainError(req, res, err, 'failed to build tax summary');
  }
});

// ---------------------------------------------------------------------
// Web Push — lets a worker receive a system notification for a matching
// question even when the console tab isn't open. Supplements SSE dispatch,
// never replaces it (see push.js for why).
// ---------------------------------------------------------------------

app.get('/push/vapid-public-key', (req, res) => {
  const publicKey = getVapidPublicKey();
  if (!publicKey) return res.status(503).json({ error: 'push notifications are not configured on this server' });
  res.json({ publicKey, configured: isPushConfigured() });
});

app.post('/workers/:address/push-subscribe', rateLimited('push', byIp), async (req, res) => {
  const { subscription, categories, token } = req.body || {};
  if (requiresAuth(req.params.address) && (await verifySession(token)) !== req.params.address) {
    return res.status(401).json({ error: 'a valid session token for this address is required — see POST /workers/:address/session' });
  }
  if (!subscription || typeof subscription !== 'object' || !subscription.endpoint) {
    return res.status(400).json({ error: 'a valid PushSubscription object is required' });
  }
  await saveSubscription(req.params.address, subscription, Array.isArray(categories) ? categories : []);
  res.json({ ok: true });
});

app.post('/workers/:address/push-unsubscribe', rateLimited('push', byIp), async (req, res) => {
  const { token } = req.body || {};
  if (requiresAuth(req.params.address) && (await verifySession(token)) !== req.params.address) {
    return res.status(401).json({ error: 'a valid session token for this address is required — see POST /workers/:address/session' });
  }
  await removeSubscription(req.params.address);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------
// Worker session auth — proves control of a Stellar address via a signed
// throwaway challenge transaction before letting a caller act as it. Only
// required for syntactically valid addresses; the plain test-string
// workerId convenience remains open (see workerAuth.js for why that's safe).
// ---------------------------------------------------------------------

mountSessionRoutes(app, '/workers', rateLimited('session', byIp));

// ---------------------------------------------------------------------
// Referrals and automated onboarding — see referrals.js. Minting and
// viewing your own referrals always requires a session token (a code is
// tied to a real address; there's no test-string convenience here, same
// as private pools). Onboarding proves control of the NEW address the same
// way: the challenge is signed offline, so it works before the account
// exists on-chain.
// ---------------------------------------------------------------------

function checkWorkerSessionToken(req, res, token) {
  if (!requiresAuth(req.params.address)) {
    res.status(400).json({ error: 'a valid Stellar address is required' });
    return false;
  }
  if (verifySessionToken(token) !== req.params.address) {
    res.status(401).json({ error: 'a valid session token for this address is required — see POST /workers/:address/session' });
    return false;
  }
  return true;
}

function sendReferralError(req, res, err, fallback) {
  if (err instanceof ReferralError) return res.status(err.status).json({ error: err.message });
  req.log.error({ err }, fallback);
  return res.status(500).json({ error: fallback });
}

// Public: lets an onboarding UI validate a code before asking for a
// signature. Deliberately doesn't reveal the owner's address.
app.get('/referrals/:code', rateLimited('referrals', byIp), async (req, res) => {
  const record = await lookupReferralCode(req.params.code);
  if (!record || record.remaining <= 0) return res.status(404).json({ valid: false, error: 'unknown or exhausted referral code' });
  res.json({ valid: true, code: record.code, remaining: record.remaining });
});

// Returns the caller's code, minting it on first call. body: { token }
app.post('/workers/:address/referral-code', rateLimited('referrals', byIp), async (req, res) => {
  const { token } = req.body || {};
  if (!checkWorkerSessionToken(req, res, token)) return;
  try {
    res.json(await getOrCreateReferralCode(req.params.address));
  } catch (err) {
    sendReferralError(req, res, err, 'failed to create referral code');
  }
});

app.get('/workers/:address/referrals', async (req, res) => {
  if (!checkWorkerSessionToken(req, res, req.query.token)) return;
  try {
    res.json(await getReferralSummary(req.params.address));
  } catch (err) {
    sendReferralError(req, res, err, 'failed to load referrals');
  }
});

/**
 * One-call onboarding: redeem a referral code (optional unless
 * REFERRAL_REQUIRED_FOR_SPONSORED_ONBOARDING is set) and get back the
 * sponsored account + trustline transaction to co-sign, then submit it via
 * POST /sponsor/onboard/submit. Safe to retry: redeeming the same code
 * twice is a no-op, so a failed build can simply be called again.
 * body: { token, referralCode? }
 */
app.post('/workers/:address/onboard', rateLimited('referrals', byIp), async (req, res) => {
  const { token, referralCode } = req.body || {};
  if (!checkWorkerSessionToken(req, res, token)) return;

  if (!referralCode && config.referrals.requiredForSponsoredOnboarding) {
    return res.status(400).json({ error: 'a referral code is required to onboard on this server' });
  }

  let referral = null;
  if (referralCode) {
    try {
      referral = await redeemReferralCode(req.params.address, referralCode);
    } catch (err) {
      return sendReferralError(req, res, err, 'failed to redeem referral code');
    }
  }

  try {
    const xdr = await buildSponsoredOnboardTx(req.params.address);
    res.json({
      address: req.params.address,
      referral: referral && { code: referral.code, referrer: referral.referrer, redeemedAt: referral.redeemedAt },
      xdr,
      next: 'sign `xdr` with this address, then POST it to /sponsor/onboard/submit as { xdr }',
    });
  } catch (err) {
    req.log.error({ err }, 'onboarding: sponsored onboard build failed');
    res.status(502).json({
      error: 'referral recorded, but building the sponsored onboarding transaction failed — retry this call',
      referral: referral && { code: referral.code, referrer: referral.referrer },
    });
  }
});

// ---------------------------------------------------------------------
// Worker-facing SSE dispatch channel.
// ---------------------------------------------------------------------

app.get('/app/events', async (req, res) => {
  const workerId = req.query.worker;
  if (!workerId) return res.status(400).json({ error: 'worker query param is required' });

  if (requiresAuth(workerId) && (await verifySession(req.query.token)) !== workerId) {
    return res.status(401).json({ error: 'a valid session token for this address is required — see POST /workers/:address/session' });
  }

  const connLimit = await checkConnectionRateLimit(req.ip);
  const allowed = typeof connLimit === 'object' && connLimit !== null ? connLimit.allowed : Boolean(connLimit);
  if (!allowed) {
    const retryAfterMs = typeof connLimit === 'object' && connLimit !== null ? connLimit.retryAfterMs : undefined;
    const windowMs = config.rateLimits?.sse?.windowMs ?? 60_000;
    const windowSeconds = Math.max(1, Math.ceil(windowMs / 1000));
    const retryAfterSeconds = Math.min(
      windowSeconds,
      Math.max(1, Math.ceil((Number(retryAfterMs) || windowMs) / 1000)),
    );
    res.set('Retry-After', String(retryAfterSeconds));
    return res.status(429).json({ error: 'too many worker connections from this address, try again shortly' });
  }

  // Categories are normalized (trimmed + lowercased) again inside
  // dispatch.js at both registration and match time — this split is
  // trimmed here purely so the 'connected' echo below looks tidy.
  const categories = String(req.query.categories || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders();

  let keepAlive;
  let effective;
  req.once('close', () => {
    clearInterval(keepAlive);
    unregisterWorker(workerId, res).catch(err => req.log.warn({ err, workerId }, 'failed to remove presence'));
  });
  try {
    effective = await registerWorker(workerId, res, categories);
    if (!effective || res.destroyed) return;
  } catch (err) {
    req.log.warn({ err, workerId }, 'failed to register worker presence');
    return res.end();
  }
  // Shared-IP signal for collusion.js (stored only as an HMAC). Not awaited:
  // it's bookkeeping and must never delay the SSE handshake.
  recordWorkerIp(workerId, req.ip);
  res.write(`event: connected\ndata: ${JSON.stringify({ workerId, ...effective })}\n\n`);

  keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 15_000);

});

app.post('/app/answer', rateLimited('answer', byIp), async (req, res) => {
  const { questionId, workerId, answer, token } = req.body || {};
  if (!questionId || !workerId || typeof answer !== 'string') {
    return res.status(400).json({ error: 'questionId, workerId, and answer are required' });
  }
  const answerError = validateAnswer(answer);
  if (answerError) {
    // Blank answers never reach submitAnswer — an empty string must not be
    // able to fill a quorum slot (#738).
    return res.status(400).json({ error: answerError });
  }
  if (requiresAuth(workerId) && (await verifySession(token)) !== workerId) {
    return res.status(401).json({ error: 'a valid session token for this address is required — see POST /workers/:address/session' });
  }
  const accepted = await submitAnswer(questionId, workerId, answer);
  if (!accepted) {
    return res.status(409).json({ ok: false, error: 'question is closed, expired, or already answered by this worker' });
  }
  // Answer-timing signal for collusion.js; best-effort, never throws.
  await noteAnswerTiming(questionId, workerId);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------
// Admin/ops console — gated by requireAdmin (see adminAuth.js). Read-only
// except for scheduling maintenance windows. No rate limit: these calls
// don't spend a network fee, and the bearer-token gate is the actual
// access control.
// ---------------------------------------------------------------------

/** Thrown by parsePage() for an invalid ?limit / ?offset; routes map it to 400. */
class PageQueryError extends Error {}

/** Parses ?limit (default 50, 1..200) and ?offset (default 0, >= 0) for the
 * paginated admin listings. Integers only — a negative or non-numeric value
 * would otherwise reach slice() and return almost the whole list (or read
 * from the end), so it is rejected outright instead of silently coerced. */
function parsePage(query = {}) {
  const parseInteger = (raw, name, fallback) => {
    if (raw === undefined || raw === null || raw === '') return fallback;
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      throw new PageQueryError(`${name} must be an integer`);
    }
    const text = String(raw).trim();
    if (!/^-?\d+$/.test(text)) throw new PageQueryError(`${name} must be an integer`);
    const value = Number(text);
    if (!Number.isSafeInteger(value)) throw new PageQueryError(`${name} must be an integer`);
    return value;
  };

  const limit = parseInteger(query.limit, 'limit', 50);
  if (limit < 1 || limit > 200) throw new PageQueryError('limit must be between 1 and 200');
  const offset = parseInteger(query.offset, 'offset', 0);
  if (offset < 0) throw new PageQueryError('offset must be >= 0');
  return { limit, offset };
}

/** Wraps a paginated admin handler: invalid ?limit/?offset becomes a 400. */
function withAdminPage(handler) {
  return async (req, res) => {
    let page;
    try {
      page = parsePage(req.query);
    } catch (err) {
      if (err instanceof PageQueryError) return res.status(400).json({ error: err.message });
      throw err;
    }
    return handler(req, res, page);
  };
}

// Optional filters (#91): ?payer=&status=&outcome=&from=&to= (from
// inclusive, to exclusive; epoch ms or ISO-8601). See listTransactions().
app.get('/admin/transactions', requireAdmin, async (req, res) => {
  let page;
  let filters;
  try {
    page = parsePage(req.query);
    filters = parseTransactionFilters(req.query);
  } catch (err) {
    if (err instanceof AdminQueryError || err instanceof PageQueryError) {
      return res.status(400).json({ error: err.message });
    }
    throw err;
  }
  const { limit, offset } = page;
  res.json(await listTransactions({ limit, offset, ...filters }));
});

app.get('/admin/workers', requireAdmin, withAdminPage(async (req, res, page) => {
  res.json({ workers: await listWorkers(page) });
}));

// Informational per-worker risk score for the manual review queue (#122).
// Never feeds dispatch eligibility — see workerRisk.js.
mountWorkerRiskRoutes(app, requireAdmin, { getWorkerRisk });

app.get('/admin/payers', requireAdmin, withAdminPage(async (req, res, page) => {
  res.json({ payers: await listPayers(page) });
}));

app.get('/admin/treasury', requireAdmin, async (req, res) => {
  res.json(await getTreasury());
});

app.get('/admin/fees', requireAdmin, async (req, res) => {
  res.json(await getFeeRevenue());
});

app.get('/admin/payouts', requireAdmin, async (req, res) => {
  const result = await listAnchorPayouts();
  res.json({ payouts: Array.isArray(result) ? result : (result?.payouts || []) });
});

app.get('/admin/kyc', requireAdmin, async (req, res) => {
  const result = await listAnchorKyc();
  res.json({ customers: Array.isArray(result) ? result : (result?.kyc || result?.customers || []) });
});

app.get('/admin/referrals', requireAdmin, async (req, res) => {
  res.json({ referrers: await listReferrers() });
});

// Payer referrals (#99): informational referral credit per worker for the
// payers they brought in. Bookkeeping only — nothing here is paid out.
app.get('/admin/referral-earnings', requireAdmin, async (req, res) => {
  res.json({ workers: await listReferralEarnings() });
});

// Payment reversals recorded by billing (issue #654): chargebacks and other
// reversals are invisible to operators without this read-only listing.
app.get('/admin/reversals', requireAdmin, async (req, res) => {
  res.json({ reversals: await listPaymentReversals() });
});

// Where admin reads are coming from (replica or primary) and the replica's
// lag, so the console can flag possibly-stale numbers (#92).
app.get('/admin/read-replica', requireAdmin, async (req, res) => {
  res.json(await getReadReplicaStatus());
});

// Collusion heuristics (collusion.js). Flags are leads for review, not
// verdicts — see that module's header for what each signal means.
app.get('/admin/collusion', requireAdmin, async (req, res) => {
  const rawLimit = req.query.limit;
  let limit = 100;
  if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '') {
    const text = String(rawLimit).trim();
    if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) < 1) {
      return res.status(400).json({ error: 'limit must be a positive integer' });
    }
    limit = Math.min(Number(text), 500);
  }
  res.json({ pairs: await listFlaggedPairs({ limit }) });
});

app.get('/admin/collusion/workers/:workerId', requireAdmin, async (req, res) => {
  res.json(await getWorkerCollusionReport(req.params.workerId, getReputation));
});

// #461: the actual admin routes for scheduling/cancelling maintenance
// windows that this module's own docstring (maintenanceWindows.js) already
// named — POST /admin/maintenance-windows and DELETE
// /admin/maintenance-windows/:id — wired to the existing addWindow()/
// removeWindow() primitives, which previously had no caller at all.
// body: { startsAt, endsAt, reason? } (see parseWindowInput for format).
app.get('/admin/maintenance-windows', requireAdmin, async (req, res) => {
  res.json({ windows: await listWindows() });
});

app.post('/admin/maintenance-windows', requireAdmin, async (req, res) => {
  try {
    const window = await addWindow(req.body || {});
    res.status(201).json(window);
  } catch (err) {
    if (err instanceof MaintenanceWindowError) return res.status(400).json({ error: err.message });
    req.log.error({ err }, 'failed to schedule maintenance window');
    res.status(500).json({ error: 'failed to schedule maintenance window' });
  }
});

app.delete('/admin/maintenance-windows/:id', requireAdmin, async (req, res) => {
  const removed = await removeWindow(req.params.id);
  if (!removed) return res.status(404).json({ error: 'no maintenance window with that id' });
  res.json({ ok: true });
});

// The one admin write: an operator reviewed a pair and lifts its routing
// suspension. Only a strictly worse score re-suspends afterwards.
// body: { workers: [a, b], note? }
app.post('/admin/collusion/clear', requireAdmin, async (req, res) => {
  const { workers, note } = req.body || {};
  if (!Array.isArray(workers) || workers.length !== 2 || workers.some((w) => typeof w !== 'string' || !w)) {
    return res.status(400).json({ error: 'workers must be an array of exactly two worker ids' });
  }
  const cleared = await clearPairFlag(workers[0], workers[1], { note });
  if (!cleared) return res.status(404).json({ error: 'no flag recorded for this pair' });
  res.json(cleared);
});

// Category taxonomy management (#118): CRUD operations for the optional
// configurable category list. When empty, dispatch falls back to free-text
// categories (backward compatible). When configured, all worker-registered
// and payer-submitted categories are validated against this taxonomy.
app.get('/admin/categories', requireAdmin, async (req, res) => {
  res.json(await listCategories());
});

app.post('/admin/categories', requireAdmin, async (req, res) => {
  const { category } = req.body || {};
  if (!category || typeof category !== 'string' || !category.trim()) {
    return res.status(400).json({ error: 'category must be a non-empty string' });
  }
  try {
    res.status(201).json(await createCategoryAdmin(category));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

app.delete('/admin/categories/:category', requireAdmin, async (req, res) => {
  try {
    res.json(await deleteCategoryAdmin(req.params.category));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

// Feature flag management (#88): CRUD operations for gradual rollout of
// routing/pricing behavior changes. Flags use deterministic hash-based
// rollout (same targeting key always gets same treatment) with bounded
// evaluation timeout, ensuring no unbounded latency impact on request paths.
app.get('/admin/flags', requireAdmin, async (req, res) => {
  res.json(await listAllFlags());
});

app.get('/admin/flags/:name', requireAdmin, async (req, res) => {
  try {
    res.json(await getFeatureFlag(req.params.name));
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

app.post('/admin/flags', requireAdmin, async (req, res) => {
  const { name, enabled, default: defaultValue, rolloutPercentage } = req.body || {};
  if (!name || typeof name !== 'string') {
    return res.status(400).json({ error: 'name must be a non-empty string' });
  }
  try {
    const flag = await setFeatureFlag(name, { enabled, default: defaultValue, rolloutPercentage });
    res.status(201).json(flag);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/admin/flags/:name', requireAdmin, async (req, res) => {
  const { enabled, default: defaultValue, rolloutPercentage } = req.body || {};
  try {
    const flag = await setFeatureFlag(req.params.name, { enabled, default: defaultValue, rolloutPercentage });
    res.json(flag);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/admin/flags/:name', requireAdmin, async (req, res) => {
  try {
    res.json(await deleteFeatureFlag(req.params.name));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------
// Fiat rails — Arbiter is a CLIENT of one configured SEP-24/SEP-12 anchor
// (see anchorClient.js), never a money transmitter itself. The frontend
// drives SEP-10 auth and the SEP-24 interactive deposit/withdraw flow
// directly against the anchor using the config below (that's the only way
// it can work: the anchor's JWT is gated by the account holder's own
// signature, which this backend never has). /anchor/report is this
// backend's only write path — a self-authenticated user telling us what
// their own browser observed, purely so the admin console has something
// to show (see admin.js's listAnchorPayouts/listAnchorKyc for that caveat).
// ---------------------------------------------------------------------

app.get('/anchor/config', async (req, res) => {
  if (!isAnchorConfigured(config)) {
    return res.status(503).json({ error: 'no fiat anchor is configured on this server (ANCHOR_HOME_DOMAIN unset)' });
  }
  try {
    res.json(await getAnchorConfig());
  } catch (err) {
    req.log.error({ err }, 'failed to resolve anchor stellar.toml');
    res.status(502).json({ error: 'failed to resolve the configured anchor\'s stellar.toml' });
  }
});

// Session check, then validateAnchorReport() (#716): field-specific 400s,
// nothing written on bad input, and a generic 500 on store failure.
app.post('/anchor/report', rateLimited('anchor', byIp), createAnchorReportHandler({ verifySession }));

if (faultInjector) mountFaultRoutes(app, faultInjector, requireAdmin);

// Runs the chain-driven recovery sweep on demand (disasterRecovery.js;
// docs/runbooks/disaster-recovery.md). `?dryRun=true` (or 1/yes) classifies
// every on-chain Pending question without refunding anything. A live sweep
// additionally requires `confirm=live` so the destructive path is the one
// that needs exact spelling.
const RECOVERY_SWEEP_QUERY_KEYS = new Set(['dryRun', 'confirm']);
const RECOVERY_SWEEP_BODY_KEYS = new Set(['dryRun', 'confirm']);

function parseRecoverySweepFlags(req) {
  const query = req.query || {};
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  for (const key of Object.keys(query)) {
    if (!RECOVERY_SWEEP_QUERY_KEYS.has(key)) {
      return { error: `unknown query parameter: ${key}` };
    }
  }
  for (const key of Object.keys(body)) {
    if (!RECOVERY_SWEEP_BODY_KEYS.has(key)) {
      return { error: `unknown body field: ${key}` };
    }
  }

  const rawDryRun = query.dryRun !== undefined ? query.dryRun : body.dryRun;
  const rawConfirm = query.confirm !== undefined ? query.confirm : body.confirm;

  let dryRun = false;
  if (rawDryRun !== undefined) {
    if (typeof rawDryRun !== 'string' && typeof rawDryRun !== 'boolean' && typeof rawDryRun !== 'number') {
      return { error: 'dryRun must be true/1/yes or false/0/no' };
    }
    const normalized = String(rawDryRun).trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
      dryRun = true;
    } else if (normalized === 'false' || normalized === '0' || normalized === 'no') {
      dryRun = false;
    } else {
      return { error: 'dryRun must be true/1/yes or false/0/no' };
    }
  }

  if (!dryRun) {
    if (typeof rawConfirm !== 'string' || rawConfirm !== 'live') {
      return { error: 'a live sweep requires confirm=live' };
    }
  }

  return { dryRun };
}

app.post('/admin/recovery/sweep', requireAdmin, async (req, res) => {
  const parsed = parseRecoverySweepFlags(req);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const { dryRun } = parsed;
  try {
    const report = await runRecoverySweep({
      store,
      deps: await defaultRecoveryDeps(),
      options: { ...config.recovery, dryRun },
    });
    if (!report) return res.status(409).json({ error: 'another recovery sweep is already running' });
    res.json(report);
  } catch (err) {
    req.log.error({ err }, 'recovery sweep failed');
    res.status(502).json({ error: `recovery sweep failed: ${err.message}` });
  }
});

// Serve the built worker UI from the same Express app, unless a CDN fronts
// it (SERVE_STATIC_APP=false, see README).
if (config.serveStaticApp) app.use(express.static(path.join(__dirname, '../../app/dist')));

const isCanary = config.canary.role === 'canary';

const server = app.listen(config.port, () => {
  // A canary takes read traffic only: no background job that signs, sends
  // pushes or raises alerts, or the fleet would do each of them twice.
  if (!isCanary) {
    startAutoWithdrawSweep();
    startTreasuryMonitor();
  }
  // Rebuild the push subscribed-workers index from the durable store so
  // push subscriptions survive a restart instead of staying empty until
  // each worker happens to resubscribe (see push.js). Never throws.
  initPush().catch((err) => logger.error({ err }, 'initPush failed on startup'));
  logger.info(
    { port: config.port, contractId: config.contractId || null, network: config.networkPassphrase, allowedOrigins: config.allowedOrigins },
    `Arbiter backend listening on :${config.port}`,
  );

  buildInfo.set({ version: process.env.npm_package_version || 'unknown', network: config.networkPassphrase }, 1);
  startHealthProbes({
    store,
    getLatestLedgerSequence,
    getKnownJobIds,
    getJob,
    getOnlineWorkerCount: onlineWorkerCount,
    getClaudeBudgetSpent: claudeBudgetSpent,
    getClaudeBudgetRemaining: claudeBudgetRemaining,
    intervalMs: config.metrics.probeIntervalMs,
    jobScanIntervalMs: config.metrics.jobScanIntervalMs,
  });

  // After a total state loss this is what gets stranded payers refunded:
  // the first sweep runs immediately on boot, against an empty store.
  if (isCanary) {
    logger.info('recovery sweep not started on a canary instance');
  } else if (config.recovery.enabled && config.contractId && config.platformSecret) {
    startRecoverySweeper({ store, intervalMs: config.recovery.intervalMs, options: config.recovery });
  } else {
    logger.warn('recovery sweep disabled (RECOVERY_SWEEP_ENABLED=false, or ORACLE_CONTRACT_ID/PLATFORM_SECRET unset)');
  }

  // Settles fiat-credit reservations a crash left unsettled (#472): once on
  // boot, then periodically. Store-only (no chain, no keys), and each record
  // is claimed atomically, but like every background writer it stays off
  // canaries.
  if (!isCanary) {
    startPendingReservationSweeper({
      intervalMs: config.billing.reservationSweepIntervalMs,
      minAgeMs: config.billing.reservationMinAgeMs,
    });
  }
});

// Graceful drain (#89). On SIGTERM (a redeploy, a canary promotion or
// rollback) stop taking new questions, keep running until every fulfillment
// this instance owns has settled or DRAIN_TIMEOUT_MS passes, then exit. The
// minimum wait covers questions still in their undo-window hold, which
// start fulfillment only once the hold elapses. Anything still running at
// the deadline falls back to the existing paths: the recovery sweep and
// the contract's refund_timeout().
//
// drainServer() is shared by the signal path below and the crash path
// (#718); whichever starts first owns the drain and the other awaits it.
let drainPromise = null;
function drainServer(reason, { timeoutMs, minWaitMs }) {
  if (!drainPromise) {
    drainPromise = (async () => {
      fulfillmentDrain.beginDrain();
      logger.info({ reason, inFlight: fulfillmentDrain.inFlightCount() }, 'draining before shutdown');
      const result = await fulfillmentDrain.waitForIdle({ timeoutMs, minWaitMs });
      if (result.drained) logger.info('drain complete');
      else logger.warn({ inFlight: result.inFlight }, 'drain timed out with fulfillments still in flight');
      server.close();
    })();
  }
  return drainPromise;
}

async function drainAndExit(signal) {
  await drainServer(signal, {
    timeoutMs: config.canary.drainTimeoutMs,
    minWaitMs: isCanary ? 0 : Number(config.undoWindowMs) || 0,
  });
  await new Promise((resolve) => logger.flush(resolve));
  process.exit(0);
}
process.once('SIGTERM', () => drainAndExit('SIGTERM'));
process.once('SIGINT', () => drainAndExit('SIGINT'));

// Safety net for stray rejections/exceptions (#718): log once at fatal,
// drain with a shorter cap than SIGTERM (no undo-window minimum, since the
// process state is suspect), flush, exit 1. Installed only when this file is
// the process entry point. Tests and scripts/boot-smoke-test.js import it as
// a module, and there it would take over the test runner's own rejection
// reporting.
const isEntryPoint = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  installCrashHandlers({
    logger,
    // The outer cap gets a second over the drain's own timeout so a drain
    // that times out still reaches server.close() before exit.
    timeoutMs: config.canary.crashDrainTimeoutMs + 1_000,
    drain: (kind) => drainServer(kind, { timeoutMs: config.canary.crashDrainTimeoutMs, minWaitMs: 0 }),
  });
}
