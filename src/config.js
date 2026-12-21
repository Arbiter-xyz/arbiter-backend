import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { productionSignals } from './securityPosture.js';

/**
 * Central runtime configuration.
 *
 * Design principle: this backend has no user-account system anywhere. Every
 * credential is either a per-customer API key (billing.js) or a small, fixed
 * set of operator credentials (admin) — never a general user/org model.
 */

/** Parse an env var as a number, falling back when unset or not a valid number. */
function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Parse an env var as a positive integer, falling back when unset or empty.
 * Throws an Error naming the variable for anything else (0, negatives,
 * fractions, NaN, non-numeric strings) so a misconfigured rate-limit window
 * or max fails at startup instead of silently disabling or permanently
 * locking the limit.
 */
export function positiveInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

/**
 * Parse an env var as a BigInt, accepting only non-negative integers
 * (`/^\d+$/`). Unset/empty falls back; anything else throws an Error naming
 * the variable, so a malformed value fails at startup with a clear message
 * instead of a bare `SyntaxError` from `BigInt()`.
 */
export function bigIntEnv(name, fallback = 0n) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return BigInt(raw);
}

function parseAdminCredentials(raw) {
  // ADMIN_CREDENTIALS is a comma-separated list of `role:hash` pairs, where
  // `hash` is apiKeyAuth.js's hashApiKey() output for the operator's secret.
  // Example: ADMIN_CREDENTIALS="readonly:<sha256hex>,full:<sha256hex>"
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf(':');
      if (idx === -1) return null;
      const role = entry.slice(0, idx).trim();
      const hash = entry.slice(idx + 1).trim();
      if (role !== 'readonly' && role !== 'full') return null;
      if (!hash) return null;
      return { role, hash };
    })
    .filter(Boolean);
}

// Falls back to a random per-process secret if unset — sessions won't
// survive a restart in that mode (consistent with every other piece of
// default in-memory state in this system), but it's still real HMAC
// protection, not a hardcoded/guessable value. Set SESSION_SECRET
// explicitly for anything beyond local dev.
let sessionSecretFallbackWarned = false;
function sessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (!sessionSecretFallbackWarned) {
    console.warn('[config] SESSION_SECRET not set — generating a random per-process secret (worker sessions will not survive a restart)');
    sessionSecretFallbackWarned = true;
  }
  return randomBytes(32).toString('hex');
}
const SESSION_SECRET = sessionSecret();

// Dedicated key for hashing worker IPs in collusion.js (#278). Kept separate
// from SESSION_SECRET so a session-signing secret is never reused as a
// pseudonymization key (and so rotating one doesn't silently break the
// other). Falls back to a random per-process key when unset — same posture
// as the session secret fallback above: IP hashes then don't survive a
// restart, which only weakens the sharedIp heuristic, never correctness.
let ipHashSecretFallbackWarned = false;
function ipHashSecret() {
  if (process.env.COLLUSION_IP_HASH_SECRET) return process.env.COLLUSION_IP_HASH_SECRET;
  if (!ipHashSecretFallbackWarned) {
    console.warn('[config] COLLUSION_IP_HASH_SECRET not set — generating a random per-process key (worker IP hashes will not survive a restart)');
    ipHashSecretFallbackWarned = true;
  }
  return randomBytes(32).toString('hex');
}
const COLLUSION_IP_HASH_SECRET = ipHashSecret();

// Graceful SESSION_SECRET rotation (#7): during a bounded grace window,
// session verification also accepts tokens signed by the immediately-prior
// secret (SESSION_SECRET_PREVIOUS). The window is measured from process
// start (i.e. from when the rotation was deployed) or an explicit
// SESSION_SECRET_ROTATED_AT timestamp. 0 disables it.
const SESSION_SECRET_PREVIOUS = process.env.SESSION_SECRET_PREVIOUS || '';
const SESSION_SECRET_ROTATION_GRACE_MS = num(
  process.env.SESSION_SECRET_ROTATION_GRACE_MS ?? process.env.SESSION_SECRET_GRACE_MS,
  0,
);
const SESSION_SECRET_ROTATION_STARTED_AT = num(process.env.SESSION_SECRET_ROTATED_AT, Date.now());

function activeSessionSecret() {
  const envVal = process.env.SESSION_SECRET;
  if (envVal && envVal !== 'undefined') return envVal;
  return SESSION_SECRET;
}

function previousSessionSecret() {
  const envVal = process.env.SESSION_SECRET_PREVIOUS;
  if (envVal === 'undefined') return SESSION_SECRET;
  return envVal || SESSION_SECRET_PREVIOUS;
}

function rotationGraceMs() {
  return num(
    process.env.SESSION_SECRET_ROTATION_GRACE_MS ?? process.env.SESSION_SECRET_GRACE_MS,
    SESSION_SECRET_ROTATION_GRACE_MS,
  );
}

function rotatedAtMs() {
  return num(process.env.SESSION_SECRET_ROTATED_AT, SESSION_SECRET_ROTATION_STARTED_AT);
}

// The single implementation of the accepted session-secret list (#728).
// Computed per call so a rotation (or a test mutating process.env) takes
// effect immediately. Boundary semantics are inclusive: a token is accepted
// while `now <= rotatedAt + graceMs`, so the exact deadline is still valid
// and one millisecond past it is rejected.
function sessionSecrets(now = Date.now()) {
  const current = activeSessionSecret();
  const previous = previousSessionSecret();
  const graceMs = rotationGraceMs();
  const rotatedAt = rotatedAtMs();
  const secrets = [current];
  if (
    previous &&
    previous !== current &&
    graceMs > 0 &&
    now <= rotatedAt + graceMs
  ) {
    secrets.push(previous);
  }
  return secrets;
}

// Per-customer outbound webhook retry policy (#154). Shaped like retry.js's
// withRetry(fn, { attempts, baseDelayMs, ... }) options so the delivery
// worker from #56 reuses that exponential-backoff algorithm rather than a
// second one. These are the bounds a customer's policy is validated against
// at configuration time — out-of-range values are rejected, never silently
// clamped at delivery time.
export const WEBHOOK_RETRY_POLICY_BOUNDS = Object.freeze({
  minAttempts: 1,
  maxAttempts: 10,
  minBaseDelayMs: 100,
  // Caps the retry window so a customer can't configure an effectively
  // infinite loop that pins delivery-worker resources indefinitely.
  maxBaseDelayMs: 60_000,
});

// Baseline policy #56 ships with when a customer has no policy configured.
// Matches the existing bounded-retry posture in retry.js.
// NOTE (#321): retry.js defines a second DEFAULT_WEBHOOK_RETRY_POLICY /
// validateWebhookRetryPolicy with different values (default 3 attempts /
// 200ms; minBaseDelayMs 0 vs 100 here). Neither is imported outside its own
// module today; reconcile the two before wiring either into delivery.
export const DEFAULT_WEBHOOK_RETRY_POLICY = Object.freeze({
  attempts: 2,
  baseDelayMs: 1_000,
});

// Validates a customer-supplied retry policy at configuration time. Returns
// the normalized policy, or throws with a clear message for out-of-range
// values (negative attempts, absurdly large backoff, non-integers).
export function validateWebhookRetryPolicy(policy) {
  if (policy === undefined || policy === null) return { ...DEFAULT_WEBHOOK_RETRY_POLICY };
  const { attempts, baseDelayMs } = policy;
  const b = WEBHOOK_RETRY_POLICY_BOUNDS;
  if (!Number.isInteger(attempts) || attempts < b.minAttempts || attempts > b.maxAttempts) {
    throw new Error(`webhook retry policy: attempts must be an integer in [${b.minAttempts}, ${b.maxAttempts}], got ${attempts}`);
  }
  if (!Number.isInteger(baseDelayMs) || baseDelayMs < b.minBaseDelayMs || baseDelayMs > b.maxBaseDelayMs) {
    throw new Error(`webhook retry policy: baseDelayMs must be an integer in [${b.minBaseDelayMs}, ${b.maxBaseDelayMs}], got ${baseDelayMs}`);
  }
  return { attempts, baseDelayMs };
}

// Contract compatibility pin (#163). This backend is developed independently
// of `arbiter-contract`, so nothing at build time guarantees the two agree on
// argument shapes. COMPATIBLE_CONTRACT_VERSION names the tagged contract
// release this backend is built against, and COMPATIBLE_CONTRACT_WASM_HASH is
// that release's recorded WASM hash (from arbiter-contract's release notes).
// At startup (see contractVersionCheck.js) the deployed instance's hash is
// fetched on-chain and compared against this pin; a mismatch logs a loud,
// specific warning rather than surfacing later as an opaque Soroban error.
// Compatibility model: same major version = safe; different major = verify
// manually against arbiter-contract's breaking-change definition.
export const contractCompatibility = Object.freeze({
  version: process.env.COMPATIBLE_CONTRACT_VERSION || '',
  wasmHash: (process.env.COMPATIBLE_CONTRACT_WASM_HASH || '').toLowerCase(),
});

// Multi-provider Soroban RPC failover (#139): comma-separated list of RPC
// endpoints, primary first. A single SOROBAN_RPC_URL (or none, which falls
// back to the public testnet endpoint) still works exactly as before.
const sorobanRpcUrls = (process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// Which deployment this process is (#150): 'demo' (disposable) or
// 'sandbox' (long-lived developer sandbox). Unrecognized values fall back
// to 'demo' rather than failing — this only affects display/labeling.
const deploymentProfile = process.env.DEPLOYMENT_PROFILE === 'sandbox' ? 'sandbox' : 'demo';

// Express `trust proxy` setting. false (default) = trust nothing, req.ip is
// the raw socket address — correct for local dev and any deployment with no
// reverse proxy in front. A bare `true` trusts every hop in X-Forwarded-For,
// which lets a client spoof req.ip by sending its own header when there's no
// proxy actually overwriting it; a specific hop count only trusts that many
// proxies closest to the server, which is what TRUST_PROXY=1 (one hop, e.g.
// Railway) asks for.
function trustProxy() {
  const n = Number(process.env.TRUST_PROXY);
  return Number.isInteger(n) && n > 0 ? n : false;
}

// Validates TAX_TIMEZONE as an IANA timezone name via Intl.DateTimeFormat.
// Unset/empty defaults to 'UTC'; an unrecognized zone throws at startup.
function taxTimezone() {
  const raw = (process.env.TAX_TIMEZONE || '').trim();
  const tz = raw || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new Error(`TAX_TIMEZONE must be a valid IANA timezone name, got ${JSON.stringify(raw)}`);
  }
  return tz;
}

// True when this process looks like a real deployment: NODE_ENV=production
// or any of securityPosture.js's production signals (e.g. a platform secret
// or contract id being configured). Used to pick production-safe defaults
// such as JSON logging.
function isProductionLike() {
  if (process.env.NODE_ENV === 'production') return true;
  try {
    return productionSignals(process.env).length > 0;
  } catch {
    return false;
  }
}

export const config = Object.freeze({
  port: num(process.env.PORT, 4000),
  // Serve the built frontend (app/dist) from this process (#94). false when
  // a CDN/Vercel deployment fronts the app build, so static-asset traffic
  // never enters this process's middleware chain.
  serveStaticApp: process.env.SERVE_STATIC_APP !== 'false',
  horizonUrl: process.env.HORIZON_URL || 'https://horizon-testnet.stellar.org',
  // Primary RPC URL — kept for backward compatibility with existing callers
  // that read config.sorobanRpcUrl directly. Equals sorobanRpcUrls[0].
  sorobanRpcUrl: sorobanRpcUrls[0],
  // Full ordered list of configured RPC endpoints (primary first).
  sorobanRpcUrls: Object.freeze(sorobanRpcUrls),
  networkPassphrase: process.env.NETWORK_PASSPHRASE || 'Test SDF Network ; September 2015',
  // Fee (in stroops) for admin-signed contract calls and read simulations
  // (#563). Default 1000000 = 0.1 XLM; raise it during network fee spikes.
  adminTxFeeStroops: String(Math.max(100, Math.trunc(num(process.env.ADMIN_TX_FEE_STROOPS, 1_000_000)))),

  // Which deployment this process is (#150): 'demo' (disposable) or
  // 'sandbox' (long-lived developer sandbox). Surfaced so /health and the
  // README can distinguish the two environments unambiguously.
  deploymentProfile,

  // LLM provider behind reconcile()/draftAnswer() (see llmProvider.js).
  // 'anthropic' is the only implementation today; unknown values fail at startup.
  llmProvider: process.env.LLM_PROVIDER || 'anthropic',
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  anthropicModel: process.env.CLAUDE_MODEL || 'claude-sonnet-5-5',
  // OpenAI fallback (#68): tried only when the primary provider above is
  // unconfigured or fails. No key means it's skipped, never an error.
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  openaiModel: process.env.OPENAI_MODEL || 'gpt-4o',

  usdc: Object.freeze({
    sacId: process.env.USDC_SAC_ID || '',
    code: process.env.USDC_ASSET_CODE || 'USDC',
    issuer: process.env.USDC_ASSET_ISSUER || 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  }),

  contractId: process.env.ORACLE_CONTRACT_ID || '',
  platformSecret: process.env.PLATFORM_SECRET || '',
  // Public address of the platform account. Deliberately independent of
  // platformSecret: read-only/canary deployments (no PLATFORM_SECRET) still
  // need a valid G-address to build simulation transactions for
  // simulateRead() (#509). Empty means "unset" — callers fall back to a
  // constant dummy account.
  platformAddress: process.env.PLATFORM_ADDRESS || '',
  // Multi-signer settlement pool (#466/#161/#164): a comma-separated list of
  // additional admin-authorized secret keys. When set, admin-signed calls
  // (resolve/refund/charge/touch) are routed across ALL of PLATFORM_SECRET
  // plus these, round-robin, instead of serializing through one keypair.
  // Each key needs its own serial queue + signer-lock role to stay safe
  // under Stellar's per-account sequence-number rule; see stellarClient.js.
  // Unset (default) behaves exactly as before: a pool of size 1.
  platformSecretsExtra: (process.env.PLATFORM_SECRETS_EXTRA || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  // Pinned arbiter-contract release this backend expects (see
  // contractCompatibility above and contractVersionCheck.js).
  compatibleContractVersion: contractCompatibility.version,
  compatibleContractWasmHash: contractCompatibility.wasmHash,

  // Must match the timeout_ledgers the contract was actually initialize()'d
  // with — this copy is for display/UX only (e.g. "auto-refund available
  // after ledger N"); the contract enforces its own stored value regardless.
  timeoutLedgers: num(process.env.TIMEOUT_LEDGERS, 100),

  // Shared state (store.js). Unset = in-memory store: single instance, and
  // every piece of state is lost on restart.
  redisUrl: process.env.REDIS_URL || '',

  // Postgres store backend (#91, postgresStore.js). When set, durable state
  // lives in Postgres instead of Redis/in-memory; REDIS_URL, if also set, is
  // then used only for live-dispatch coordination (presence, pub/sub). Boot
  // fails if the database is unreachable or not fully migrated
  // (`npm run db:migrate`) rather than falling back to the in-memory store.
  databaseUrl: process.env.DATABASE_URL || '',
  databasePoolMax: num(process.env.DATABASE_POOL_MAX, 10),
  // How often expired rows are deleted (they're already invisible to reads).
  databaseExpirySweepMs: num(process.env.DATABASE_EXPIRY_SWEEP_MS, 10 * 60 * 1000),

  // Read replica for the admin console's heavy read endpoints (#92, see
  // replicaStore.js). Only admin.js's list/summary reads use it; dispatch,
  // jobs and settlement always read the primary, since they need
  // read-your-writes. Unset = admin reads hit the primary, as before.
  readReplica: Object.freeze({
    url: process.env.REDIS_REPLICA_URL || '',
    // After a replica read fails, admin reads go to the primary for this
    // long before the replica is tried again.
    retryAfterMs: num(process.env.REDIS_REPLICA_RETRY_AFTER_MS, 30_000),
  }),

  // Input bounds on free-form request fields. Category and worker ids are
  // written into indexes and broadcast to workers, so an unbounded value
  // inflates storage and every SSE payload.
  maxQuestionLength: num(process.env.MAX_QUESTION_LENGTH, 2000),
  maxAnswerLength: num(process.env.MAX_ANSWER_LENGTH, 2000),
  maxCategoryLength: num(process.env.MAX_CATEGORY_LENGTH, 64),
  maxWorkerIdLength: num(process.env.MAX_WORKER_ID_LENGTH, 128),

  // Profanity/spam screening of worker answers (answerFilter.js).
  answerFilter: Object.freeze({
    enabled: process.env.ANSWER_FILTER_ENABLED === 'true',
    blocklist: Object.freeze(
      (process.env.ANSWER_FILTER_BLOCKLIST || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
    maxLinks: num(process.env.ANSWER_FILTER_MAX_LINKS, 2),
    maxRepeatedChars: num(process.env.ANSWER_FILTER_MAX_REPEATED_CHARS, 10),
    maxUppercaseRatio: num(process.env.ANSWER_FILTER_MAX_UPPERCASE_RATIO, 0.8),
    // Short answers ("YES", "NO", "USA") are legitimately all-caps, so the
    // uppercase-ratio check only applies once an answer has this many letters.
    minLettersForCaseCheck: num(process.env.ANSWER_FILTER_MIN_LETTERS_FOR_CASE_CHECK, 20),
  }),

  // Home domain of the SEP-24/SEP-12 anchor Arbiter integrates with for
  // fiat rails (bank deposit/withdraw, KYC status). Arbiter is a CLIENT of
  // this anchor's stellar.toml — it never stores PII or bank details
  // itself. Unset disables the /anchor/* routes entirely.
  anchor: Object.freeze({
    homeDomain: process.env.ANCHOR_HOME_DOMAIN || '',
  }),

  // The non-crypto onramp (see billing.js): API-key customers pay in fiat
  // via Stripe and are settled on-chain from ONE pooled balance under this
  // dedicated identity — deliberately separate from platformSecret/
  // platformAddress above (which already collects platform fee revenue via
  // resolve()/refund()), so customer float and fee revenue never commingle
  // in one account. Unset disables the /billing/* routes and the API-key
  // branch of POST /oracle entirely.
  billing: Object.freeze({
    stripeSecretKey: process.env.STRIPE_SECRET_KEY || '',
    stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
    fiatPoolSecret: process.env.FIAT_POOL_SECRET || '',
    fiatPoolAddress: process.env.FIAT_POOL_ADDRESS || '',
    // 1 USD = 1 USDC face value, at USDC's 7-decimal stroop convention.
    usdToStroops: 10_000_000n,
    minTopupUsd: num(process.env.MIN_TOPUP_USD, 10),
    // Pending-reservation sweep (billing.js, #472): credits back fiat
    // reservations a crash left unsettled. A reservation is only touched once
    // it is older than reservationMinAgeMs, far longer than a live
    // askMetered() call takes, so the sweep never races a request in flight.
    reservationSweepIntervalMs: num(process.env.BILLING_RESERVATION_SWEEP_INTERVAL_MS, 5 * 60 * 1000),
    reservationMinAgeMs: num(process.env.BILLING_RESERVATION_MIN_AGE_MS, 15 * 60 * 1000),
  }),

  // Auto-withdraw (autoWithdraw.js): a worker opts in to having their full
  // Owed balance prepared for withdrawal once it crosses a threshold.
  autoWithdraw: Object.freeze({
    // Floor on the threshold a worker can set, so the sweep can't be
    // configured to fire on dust amounts not worth a network fee.
    minThresholdStroops: num(process.env.AUTO_WITHDRAW_MIN_THRESHOLD_STROOPS, 10_000_000),
    // How long a built-but-unsigned withdraw transaction stays valid before
    // the worker must request a fresh one.
    pendingTtlMs: num(process.env.AUTO_WITHDRAW_PENDING_TTL_MS, 10 * 60 * 1000),
    // How often the sweep checks every opted-in worker's Owed balance.
    sweepIntervalMs: num(process.env.AUTO_WITHDRAW_SWEEP_INTERVAL_MS, 60 * 60 * 1000),
  }),

  // Payer referrals (#99, see payerReferrals.js): a worker's referral code
  // (the same one referrals.js mints for worker onboarding) passed on a
  // payer's first verified payment attributes that payer to the worker.
  // Bookkeeping only — the credit is informational, nothing is paid out.
  payerReferrals: Object.freeze({
    enabled: process.env.PAYER_REFERRALS_ENABLED !== 'false',
    // One-time referral credit, as basis points of the referred payer's
    // first payment. 500 = 5%. 0 records attribution with no credit.
    rewardBps: num(process.env.PAYER_REFERRAL_REWARD_BPS, 500),
  }),

  // Canary deployments (#89, see canary.js and
  // docs/runbooks/canary-deployment.md).
  canary: Object.freeze({
    // 'primary' (default) serves everything. 'canary' serves only the
    // read-only paths below and never signs as the platform key, so it can
    // take a slice of real traffic with no sequence-number risk.
    role: process.env.INSTANCE_ROLE === 'canary' ? 'canary' : 'primary',
    // Comma-separated GET paths a canary serves. Everything else gets a 503
    // the traffic splitter (or the client's retry) sends to the primary.
    readPaths: Object.freeze(
      (process.env.CANARY_READ_PATHS || '/health,/leaderboard,/leaderboard/xp,/stats,/maintenance,/gamification/badges')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
    // Cross-instance mutex around every platform-key transaction, so two
    // primaries sharing PLATFORM_SECRET (e.g. during a cutover) never race
    // the account's sequence number. TTL must outlast one admin call's full
    // build/sign/submit/poll cycle including retries.
    signerLockTtlMs: num(process.env.SIGNER_LOCK_TTL_MS, 60_000),
    // How long an admin call waits for another instance's lock before failing.
    signerLockWaitMs: num(process.env.SIGNER_LOCK_WAIT_MS, 90_000),
    // On SIGTERM, how long to keep running so in-flight quorums can settle.
    drainTimeoutMs: num(process.env.DRAIN_TIMEOUT_MS, 120_000),
  }),

  // Cross-instance quorum collection (#160). When more than one backend
  // instance is running, a question's collector lives in the memory of
  // whichever instance dispatched it, but an answer for that question can
  // arrive at any instance a worker happens to be connected to. Answers are
  // therefore routed over Redis pub/sub: the owning instance subscribes to
  // `quorum:answers:<questionId>` and any instance that receives an answer
  // for a question it does not own publishes it there instead of dropping
  // it. Pub/sub (not Streams) is deliberate: answers are only useful while
  // the collector is still open, so replay/ordering guarantees buy nothing
  // here, and the simpler transport keeps the failure modes small. The
  // channel prefix is configurable so tests can namespace channels against a
  // shared fake Redis without colliding with a real deployment.
  quorum: Object.freeze({
    channelPrefix: process.env.QUORUM_CHANNEL_PREFIX || 'quorum:answers:',
    // How long an owning instance waits for a cross-instance answer before
    // treating the question as orphaned and letting the existing TTL/timeout
    // path refund it. Bounded by pendingQuestionTtlMs so a dead dispatcher
    // can never hold a question open longer than the normal pending TTL.
    answerTimeoutMs: num(process.env.QUORUM_ANSWER_TIMEOUT_MS, 30_000),
  }),

  // Comma-separated list of allowed CORS origins, e.g.
  // "https://app.example.com,https://demo.example.com". Defaults to '*'
  // (wide open) for local dev — lock this down for any real deployment.
  allowedOrigins: (process.env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean),

  // Express `trust proxy` value, applied in server.js before any rate-limited
  // route registers. false (default) = trust nothing, req.ip is the raw
  // socket address (unchanged local-dev behavior). Behind Railway set
  // TRUST_PROXY=1 (exactly one proxy hop). See trustProxy() above for why
  // `true` is dangerous here.
  trustProxy: trustProxy(),

  // 'json' for real deployments (log aggregators parse JSON lines
  // directly); anything else pretty-prints for local dev readability.
  // Defaults to 'json' in production-like environments (NODE_ENV=production
  // or any productionSignals()) so a deployment that forgets LOG_FORMAT
  // still emits parseable logs; 'pretty' everywhere else. An explicit
  // LOG_FORMAT always wins.
  logFormat: process.env.LOG_FORMAT || (isProductionLike() ? 'json' : 'pretty'),
  logLevel: process.env.LOG_LEVEL || 'info',

  // Prometheus scrape endpoint (metrics.js) and the probes behind its gauges
  // (healthProbes.js). METRICS_TOKEN unset = /metrics is open, which is the
  // usual setup for a scrape target on a private network.
  metrics: Object.freeze({
    token: process.env.METRICS_TOKEN || '',
    probeIntervalMs: num(process.env.METRICS_PROBE_INTERVAL_MS, 15_000),
    jobScanIntervalMs: num(process.env.METRICS_JOB_SCAN_INTERVAL_MS, 60_000),
  }),

  // Chain-driven recovery sweep (disasterRecovery.js): refunds on-chain
  // Pending questions that no local state can still settle, e.g. after the
  // store was lost. Needs contract v0.3.0+ (list_pending) and PLATFORM_SECRET.
  recovery: Object.freeze({
    enabled: process.env.RECOVERY_SWEEP_ENABLED !== 'false',
    intervalMs: num(process.env.RECOVERY_SWEEP_INTERVAL_MS, 5 * 60 * 1000),
    minAgeLedgers: num(process.env.RECOVERY_MIN_AGE_LEDGERS, 12),
    staleInflightMs: num(process.env.RECOVERY_STALE_INFLIGHT_MS, 30 * 60 * 1000),
    maxRefundsPerSweep: num(process.env.RECOVERY_MAX_REFUNDS_PER_SWEEP, 50),
  }),

  // Auto-withdraw (autoWithdraw.js): lets a worker opt in to a sweep that
  // withdraws their Owed balance automatically once it crosses a threshold,
  // instead of a manual withdraw() every time.
  autoWithdraw: Object.freeze({
    // Floor on the threshold a worker can set, so the sweep can't be
    // configured to fire on dust amounts not worth a network fee.
    minThresholdStroops: num(process.env.AUTO_WITHDRAW_MIN_THRESHOLD_STROOPS, 10_000_000),
    // How long a built-but-unsigned withdraw transaction stays valid before
    // the worker must request a fresh one.
    pendingTtlMs: num(process.env.AUTO_WITHDRAW_PENDING_TTL_MS, 10 * 60 * 1000),
    // How often the sweep checks every opted-in worker's Owed balance.
    sweepIntervalMs: num(process.env.AUTO_WITHDRAW_SWEEP_INTERVAL_MS, 60 * 60 * 1000),
  }),

  // Tax reporting (#722). Tax years and monthly buckets are computed in this
  // IANA timezone (e.g. 'America/Los_Angeles') rather than UTC. Validated at
  // startup so a malformed value fails fast instead of silently bucketing
  // credits into the wrong tax year.
  tax: Object.freeze({
    timezone: taxTimezone(),
  }),

  // /health Redis ping timeout (#725). Bounds how long /health waits on
  // store.client.ping() before reporting storeReachable: false, so a wedged
  // Redis can't hang the probe.
  healthStorePingTimeoutMs: num(process.env.HEALTH_STORE_PING_TIMEOUT_MS, 1_000),

  // Alert drill only (faultInjection.js). Refused in production by
  // securityPosture.js.
  faultInjection: process.env.ARBITER_FAULT_INJECTION === 'true',

  // Response security headers (see securityHeaders.js). CSP_CONNECT_SRC is a
  // comma-separated list of extra origins the frontend may fetch()/stream
  // from — only needed when the UI is hosted on a different origin than
  // this API. HSTS_ENABLED=false turns off Strict-Transport-Security.
  securityHeaders: Object.freeze({
    connectSrc: (process.env.CSP_CONNECT_SRC || '').split(',').map((s) => s.trim()).filter(Boolean),
    hsts: process.env.HSTS_ENABLED !== 'false',
  }),

  // Sharded multi-contract dispatch (#162). Empty unless CONTRACT_IDS is
  // set, in which case pendingQuestions.js's roundRobinContract() routes
  // across the listed instances instead of the single legacy contractId.
  contracts: (process.env.CONTRACT_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((id, i) => ({
      id,
      adminKey: process.env.ADMIN_SECRET_KEY || null,
      label: `contract-${i}`,
    })),

  worker: Object.freeze({
    rateLimitMaxConnections: positiveInt('WORKER_RATE_LIMIT_MAX_CONNECTIONS', 5),
    rateLimitWindowMs: positiveInt('WORKER_RATE_LIMIT_WINDOW_MS', 60_000),
    minAnswersBeforeReputationGate: num(process.env.WORKER_MIN_ANSWERS_BEFORE_REPUTATION_GATE, 5),
    minMatchRatio: num(process.env.WORKER_MIN_MATCH_RATIO, 0.2),
    // Once a worker crosses minAnswersBeforeReputationGate (has real accrued
    // earnings/reputation on the line), they must maintain at least this much
    // on-chain stake to keep receiving new questions — closes the "unstake to
    // zero, then misbehave for free" gap found pressure-testing the netting
    // engine. Past Owed earnings are never touched by this; it only gates
    // future dispatch eligibility. 0 (default) preserves today's behavior.
    minStakeStroops: bigIntEnv('WORKER_MIN_STAKE_STROOPS', 0n),
  }),

  // Every one of these endpoints either costs the platform a real network
  // fee per call (/sponsor/*) or writes unbounded state (/oracle), so all
  // get a per-IP rate limit, not just the SSE connection endpoint.
  //
  // #729: the old single `push` bucket (10/min) was shared by ~20 unrelated
  // routes, so a normal worker console session (challenge, session,
  // push-subscribe, auto-withdraw PUT, tax-profile PUT) burned half the
  // budget and any office NAT or team admin got 429s on sign-in. Each route
  // family now has its own bucket and env vars; `push` is subscribe and
  // unsubscribe only. Defaults keep the same per-family protection while
  // letting a normal sign-in plus settings flow pass.
  rateLimits: Object.freeze({
    oracle: Object.freeze({
      max: positiveInt('ORACLE_RATE_LIMIT_MAX', 20),
      windowMs: positiveInt('ORACLE_RATE_LIMIT_WINDOW_MS', 60_000),
    }),
    sponsor: Object.freeze({
      max: positiveInt('SPONSOR_RATE_LIMIT_MAX', 10),
      windowMs: positiveInt('SPONSOR_RATE_LIMIT_WINDOW_MS', 60_000),
    }),
    answer: Object.freeze({
      max: positiveInt('ANSWER_RATE_LIMIT_MAX', 60),
      windowMs: positiveInt('ANSWER_RATE_LIMIT_WINDOW_MS', 60_000),
    }),
    // Sandbox mode is free (no real payment), so it needs its own — more
    // generous, but still real — limit rather than sharing the paid-flow
    // 'oracle' bucket, and rather than being unlimited.
    sandbox: Object.freeze({
      max: positiveInt('SANDBOX_RATE_LIMIT_MAX', 30),
      windowMs: positiveInt('SANDBOX_RATE_LIMIT_WINDOW_MS', 60_000),
    }),
    // Push subscribe/unsubscribe only (#729).
    push: Object.freeze({
      max: positiveInt('PUSH_RATE_LIMIT_MAX', 10),
      windowMs: positiveInt('PUSH_RATE_LIMIT_WINDOW_MS', 60_000),
    }),
    // Worker/payer session challenge, exchange and revoke (#729). A normal
    // sign-in is challenge + exchange (2 calls), so 20/min leaves room for a
    // couple of re-auths behind one NAT without opening a brute-force door.
    session: Object.freeze({
      max: num(process.env.SESSION_RATE_LIMIT_MAX, 20),
      windowMs: num(process.env.SESSION_RATE_LIMIT_WINDOW_MS, 60_000),
    }),
    // Team writes (#729): adding/removing members, role changes, etc.
    teams: Object.freeze({
      max: num(process.env.TEAMS_RATE_LIMIT_MAX, 30),
      windowMs: num(process.env.TEAMS_RATE_LIMIT_WINDOW_MS, 60_000),
    }),
    // Worker settings writes (#729): auto-withdraw PUT/DELETE and tax-profile
    // PUT. Separate from `push` so a settings save never eats the push budget.
    workerSettings: Object.freeze({
      max: num(process.env.WORKER_SETTINGS_RATE_LIMIT_MAX, 20),
      windowMs: num(process.env.WORKER_SETTINGS_RATE_LIMIT_WINDOW_MS, 60_000),
    }),
    // /anchor/report (#729).
    anchor: Object.freeze({
      max: num(process.env.ANCHOR_RATE_LIMIT_MAX, 10),
      windowMs: num(process.env.ANCHOR_RATE_LIMIT_WINDOW_MS, 60_000),
    }),
    billing: Object.freeze({
      max: positiveInt('BILLING_RATE_LIMIT_MAX', 10),
      windowMs: positiveInt('BILLING_RATE_LIMIT_WINDOW_MS', 60_000),
    }),
    webhooks: Object.freeze({
      max: positiveInt('WEBHOOKS_RATE_LIMIT_MAX', 20),
      windowMs: positiveInt('WEBHOOKS_RATE_LIMIT_WINDOW_MS', 60_000),
    }),
  }),

  // On-call alerting (alerting.js, #639). Unset ALERT_WEBHOOK_URL disables
  // every alert. alertCooldownMs throttles repeated alerts sharing one key
  // to one per key per window, with the suppressed count folded into the
  // next delivered alert. Deliberately not Object.freeze()d, unlike the
  // blocks above: the alerting tests (and only they) re-point webhookUrl /
  // thresholds / cooldown per test, which a frozen block made impossible.
  alerting: {
    webhookUrl: process.env.ALERT_WEBHOOK_URL || '',
    treasuryMinUsdc: num(process.env.ALERT_TREASURY_MIN_USDC, null),
    treasuryMinXlm: num(process.env.ALERT_TREASURY_MIN_XLM, null),
    treasuryIntervalMs: num(process.env.ALERT_TREASURY_INTERVAL_MS, 5 * 60 * 1000),
    alertCooldownMs: num(process.env.ALERT_COOLDOWN_MS, 5 * 60 * 1000),
  },
});

export default config;
