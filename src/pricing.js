'use strict';

/**
 * Pricing helpers.
 *
 * `surgeMultiplier()` is a pure function of an aggregate input (current load)
 * and is intentionally easy to unit-test in isolation.
 */

/**
 * Parse and validate an amount in stroops. Accepts a string matching /^[1-9]\d{0,30}$/
 * (canonical decimal form without leading zeros) or a safe integer number.
 * Returns a BigInt or throws on invalid input.
 */
export function parseStroops(value, field = 'amount') {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER) {
      throw new Error(`${field} must be a positive safe integer`);
    }
    return BigInt(value);
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[1-9]\d{0,30}$/.test(trimmed)) {
      throw new Error(`${field} must be a canonical decimal string (no leading zeros, 1-31 digits)`);
    }
    return BigInt(trimmed);
  }

  throw new Error(`${field} must be a string or safe integer`);
}

/**
 * Pricing helpers.
 *
 * `surgeMultiplier()` is a pure function of an aggregate input (current load)
 * and is intentionally easy to unit-test in isolation.
 */

// Base prices in stroops (1 USDC = 10_000_000 stroops, 7 decimals — matches
// the fiat onramp's documented conversion in billing.js). quorumSize is the
// number of worker answers required to settle; the instant tier has none —
// it's a single LLM draft, no human quorum at all.
//
// `instant` marks the tier as resolved via the LLM-draft path (no human
// quorum) — read by fulfillOracleCall(). `timeoutMs` is the quorum deadline
// read by dispatchAndCollect() (a positive value so quorums actually time
// out). `preferEstablished` biases worker selection toward established
// workers for that tier.
//
// Built on a null-prototype object (not just Object.freeze on a plain
// literal), so a "__proto__" tier key can never resolve to Object.prototype
// itself via a plain bracket lookup — PRICING_TIERS['__proto__'] is
// genuinely undefined, not truthy, so even a naive `|| PRICING_TIERS[default]`
// caller is safe, not just resolveTier()'s explicit hasOwnProperty check.
export const PRICING_TIERS = Object.freeze(
  Object.assign(Object.create(null), {
    // instant: no-quorum AI draft, fulfilled directly and never dispatched.
    instant: Object.freeze({ key: 'instant', instant: true, quorumSize: 0, timeoutMs: 0, priceStroops: 500_000n }),
    standard: Object.freeze({ key: 'standard', instant: false, quorumSize: 3, timeoutMs: 45_000, preferEstablished: false, priceStroops: 2_500_000n }),
    express: Object.freeze({ key: 'express', instant: false, quorumSize: 2, timeoutMs: 12_000, preferEstablished: false, priceStroops: 4_000_000n }),
    // Priority buys the highest-confidence consensus: route to proven workers first.
    priority: Object.freeze({ key: 'priority', instant: false, quorumSize: 5, timeoutMs: 30_000, preferEstablished: true, priceStroops: 6_000_000n }),
  }),
);

export const DEFAULT_TIER_KEY = 'standard';

/**
 * Resolve a caller-supplied tier key to its tier object, falling back to the
 * default tier for any unknown key. Uses hasOwnProperty explicitly (not a
 * plain bracket lookup) so a key of "__proto__" can't resolve
 * Object.prototype itself — a bracket lookup finds it on the prototype
 * chain, where it's truthy, so a `||` fallback never triggers and
 * priceForTier() would otherwise crash trying to BigInt() a NaN instead of
 * cleanly quoting the standard price.
 */
export function resolveTier(tierKey) {
  if (Object.prototype.hasOwnProperty.call(PRICING_TIERS, tierKey)) {
    return PRICING_TIERS[tierKey];
  }
  return PRICING_TIERS[DEFAULT_TIER_KEY];
}

/** Stroops (BigInt or numeric string) to a USDC decimal string for display. */
export function stroopsToUsdc(stroops) {
  const s = BigInt(stroops);
  // BigInt division truncates toward zero and the remainder keeps the sign of
  // the dividend, so format the magnitude and re-apply the sign separately.
  // Otherwise a negative delta renders as garbage like "0.00000-5".
  const negative = s < 0n;
  const abs = negative ? -s : s;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

/**
 * Loyalty tiers, ordered from highest to lowest so the first match wins.
 *
 * A tier is crossed when the payer's lifetime spend (in stroops) reaches
 * `minSpendStroops` AND their success rate is at least `minSuccessRate`.
 * `bonusStroops` is the one-time credit granted for crossing the tier.
 */
const COMFORTABLE_SUPPLY_MULTIPLE = 3;
// Exported so callers that must reserve funds *before* the live price is
// known (billing.js's fiat-credit reservation, made ahead of askMetered()
// computing the real surge-adjusted price) can compute a safe ceiling —
// see reserveCredit()'s doc comment in billing.js.
export const MAX_SURGE_MULTIPLIER = 2;
const MIN_SURGE_MULTIPLIER = 1;

export function surgeMultiplier(tier, onlineWorkers) {
  const comfortable = tier.quorumSize * COMFORTABLE_SUPPLY_MULTIPLE;
  if (comfortable <= 0 || onlineWorkers >= comfortable) return MIN_SURGE_MULTIPLIER;
  const scarcity = 1 - onlineWorkers / comfortable; // 0 (comfortable supply) .. 1 (nobody online)
  const raw = MIN_SURGE_MULTIPLIER + scarcity * (MAX_SURGE_MULTIPLIER - MIN_SURGE_MULTIPLIER);
  return Math.round(raw * 100) / 100;
}

/**
 * Volume discount tiers (issue #107). Surge pricing above is about *when*
 * you ask (worker supply); this is about *who* is asking — a customer-specific
 * multiplier derived from an account's lifetime usage volume, so a payer who
 * has asked ten thousand questions doesn't pay the identical sticker price as
 * one asking their first. Deliberately a pure function of (volume) so it's
 * trivially testable and has no hidden state, mirroring surgeMultiplier().
 *
 * Thresholds are cumulative lifetime question counts; the multiplier is the
 * discount applied to the surge-adjusted price. A fresh/low-volume account
 * (volume below the first threshold) gets exactly 1 — zero discount is the
 * explicit default, not an accidental one. Discounts are prospective only:
 * the multiplier is computed from the volume *before* the current question is
 * counted, so crossing a threshold mid-stream never retroactively re-prices
 * questions already charged.
 */
export const VOLUME_DISCOUNT_TIERS = Object.freeze([
  Object.freeze({ minVolume: 0, multiplier: 1 }),
  Object.freeze({ minVolume: 1_000, multiplier: 0.9 }),
  Object.freeze({ minVolume: 10_000, multiplier: 0.8 }),
  Object.freeze({ minVolume: 100_000, multiplier: 0.7 }),
]);

// The floor of the discount schedule — the best multiplier any volume earns.
// Exported so callers reserving funds ahead of the real price (server.js's
// apiKeyAccountId branch, before askMetered() computes the discounted price)
// can compute a safe ceiling, the same way MAX_SURGE_MULTIPLIER caps the
// worst-case surge reservation.
export const MIN_VOLUME_DISCOUNT_MULTIPLIER = VOLUME_DISCOUNT_TIERS[VOLUME_DISCOUNT_TIERS.length - 1].multiplier;

export function volumeDiscountMultiplier(volume) {
  const v = Number(volume);
  if (!Number.isFinite(v) || v <= 0) return 1;
  let multiplier = 1;
  for (const tier of VOLUME_DISCOUNT_TIERS) {
    if (v >= tier.minVolume) multiplier = tier.multiplier;
  }
  return multiplier;
}

/**
 * Priority queue-jump surcharge (issue #81). A `priority`-tier question pays
 * this multiplier on top of its surge-adjusted price in exchange for being
 * ordered ahead of standard-tier questions in dispatch's per-worker queue.
 *
 * Deliberately a pure function of the tier key so it can be snapshotted at
 * quote time (see priceForTier) — the surcharge is baked into the quoted
 * priceStroops, so a payer can't observe live queue state and then decide to
 * pay for a jump after the fact. Non-priority tiers get exactly 1 (no
 * surcharge), so standard/express/instant pricing is unchanged.
 */
export const PRIORITY_QUEUE_JUMP_MULTIPLIER = 1.25;

export function priorityQueueJumpMultiplier(tierKey) {
  return resolveTier(tierKey).key === 'priority' ? PRIORITY_QUEUE_JUMP_MULTIPLIER : 1;
}

/**
 * Static per-tier timeout defaults (issue #120). These are the fallback used
 * when a category has too little time-to-quorum history to trust a tuned
 * value — see tunedTimeoutMs(). Kept here (not in dispatch.js) so the tuning
 * function stays a pure function of (tier, history) with no dispatch coupling.
 *
 * Derived from PRICING_TIERS[...].timeoutMs (issue #561) so there is a single
 * source of truth: changing a tier's timeoutMs above changes its tuning
 * fallback here too.
 */
// The instant tier is never dispatched, so its PRICING_TIERS.timeoutMs is 0
// ("no quorum deadline"). A 0 fallback would be a useless tuned timeout, so
// tunedTimeoutMs() falls back to the default (standard) tier's timeout for
// instant instead — the same 45s value this table has always used for it.
const TIER_TIMEOUT_OVERRIDES_MS = Object.freeze({
  instant: PRICING_TIERS[DEFAULT_TIER_KEY].timeoutMs,
});

export const TIER_TIMEOUT_MS = Object.freeze(
  Object.assign(
    Object.create(null),
    Object.fromEntries(Object.values(PRICING_TIERS).map((tier) => [tier.key, tier.timeoutMs])),
    TIER_TIMEOUT_OVERRIDES_MS,
  ),
);

// Minimum number of recorded time-to-quorum samples before a category's tuned
// timeout is trusted. Mirrors dispatch.js's "established" worker-reputation
// reasoning: a brand-new category with zero (or a handful of) samples falls
// back to the tier's static default rather than over-fitting noise.
export const MIN_TIMEOUT_SAMPLES = 5;

// Safety band around the observed median. A tuned timeout is clamped to
// [median * MIN, median * MAX] so a single pathological sample can't shrink
// the window to near-zero (which would fail-closed into refunds) or blow it
// up unboundedly. The upper boun

/* … truncated 4379 chars — edit only what you need near the top … */
