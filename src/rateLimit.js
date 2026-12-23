import { store } from './store.js';

/**
 * Rate limit key for an IP address. For IPv4 (including ::ffff:a.b.c.d),
 * returns the address unchanged. For IPv6, returns the /<prefix> prefix
 * (default /64, configurable via RATE_LIMIT_IPV6_PREFIX environment variable)
 * in canonical form, so multiple addresses in the same prefix share a bucket.
 *
 * This prevents a single client on a residential or cloud IPv6 /64 or larger
 * from rotating source addresses to bypass per-IP rate limits.
 */
export function rateLimitKey(ip) {
  if (!ip || typeof ip !== 'string') return ip;

  // IPv4 or IPv4-mapped IPv6: return unchanged
  if (!ip.includes(':')) return ip;
  if (ip.startsWith('::ffff:') && !ip.includes(':', 7)) return ip; // ::ffff:a.b.c.d

  // IPv6: extract prefix
  const prefixLength = Number(process.env.RATE_LIMIT_IPV6_PREFIX) || 64;
  if (!Number.isFinite(prefixLength) || prefixLength < 1 || prefixLength > 128) {
    return ip;
  }

  try {
    // Parse IPv6 address and extract the prefix
    const parts = ip.split(':').filter(Boolean);
    if (parts.length === 0) return ip;

    // Convert hex parts to binary and extract prefix bits
    let bits = '';
    for (const part of parts) {
      const val = parseInt(part || '0', 16);
      bits += val.toString(2).padStart(16, '0');
    }

    // Extract only the prefix bits
    const prefixBits = bits.substring(0, prefixLength);
    // Pad to multiple of 4 for hex representation
    const paddedBits = prefixBits.padEnd(Math.ceil(prefixLength / 4) * 4, '0');

    // Convert back to IPv6 groups
    const groups = [];
    for (let i = 0; i < paddedBits.length; i += 16) {
      const groupBits = paddedBits.substring(i, i + 16);
      const hex = parseInt(groupBits, 2).toString(16);
      groups.push(hex.padStart(4, '0'));
    }

    // Pad to 8 groups for full IPv6
    while (groups.length < 8) {
      groups.push('0000');
    }

    // Format as canonical IPv6
    const canonical = groups.join(':');
    // Remove leading zeros from each group and collapse :: if present
    const condensed = canonical
      .split(':')
      .map((g) => g.replace(/^0+/, '') || '0')
      .join(':')
      .replace(/(^|:)0(:0)+(?::0)*(:)?$/, '::'); // Collapse longest run of zeros

    return condensed;
  } catch {
    return ip;
  }
}

/**
 * Generic fixed-window rate limiter backed by the shared store — atomic and
 * globally-shared when Redis is configured, per-process-only when it isn't
 * (same tradeoff as everything else routed through store.js).
 *
 * Applied to every endpoint that either costs the platform money to serve
 * (the /sponsor/* fee-bump relays each spend a real network fee) or writes
 * unbounded state (POST /oracle stashes a new pending question per call).
 */
export async function checkRateLimit(key, max, windowMs) {
  const storeKey = `ratelimit:${key}`;
  const count = await store.incr(storeKey, windowMs);
  if (count <= max) return { allowed: true, retryAfterMs: 0 };

  // The fixed window's remaining TTL tells clients exactly how long to wait
  // before retrying, so they don't hammer the bucket while it's still tripped.
  let retryAfterMs = windowMs;
  try {
    const pttl = await store.pttl(storeKey);
    if (Number.isFinite(pttl) && pttl > 0) retryAfterMs = pttl;
  } catch {
    // Fall back to the full window when the TTL can't be read.
  }
  if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) retryAfterMs = windowMs;
  retryAfterMs = Math.min(retryAfterMs, windowMs);

  return { allowed: false, retryAfterMs };
}

/**
 * Fleet-wide rolling cost cap on real Claude API spend.
 *
 * Per-IP rate limits (SANDBOX_RATE_LIMIT_MAX, ORACLE_RATE_LIMIT_MAX) bound how
 * often a single client can hit the real-Claude path, but a distributed
 * attacker with many IPs can still multiply Anthropic spend arbitrarily. This
 * tracker adds a single, globally-shared rolling budget across *all*
 * Claude-calling paths, so the fleet as a whole can never exceed it.
 *
 * Backed by the same shared store as checkRateLimit, so it is atomic and
 * correctly synchronized across backend instances when Redis is configured
 * (issue #1's multi-instance model) and degrades to per-process-only when it
 * isn't — matching the existing store.js tradeoff rather than inventing a new
 * one.
 *
 * The budget is a rolling window: spend is accumulated under a window-scoped
 * key and the window key naturally expires, so old spend ages out without any
 * background sweeper. Callers must reserve *before* making a real Claude call
 * and settle the actual cost afterwards (see reserveClaudeBudget /
 * settleClaudeBudget) so a mid-question cap trip can never leave a request
 * hung or silently unaccounted.
 */

// Default fleet-wide budget: 1000 cents ($10) of real Claude spend per rolling
// hour. Overridable via CLAUDE_FLEET_BUDGET_CENTS / CLAUDE_FLEET_WINDOW_MS so
// operators can tune it without a code change.
const DEFAULT_BUDGET_CENTS = 1000;
const DEFAULT_WINDOW_MS = 60 * 60 * 1000;

function budgetCents() {
  const raw = Number(process.env.CLAUDE_FLEET_BUDGET_CENTS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_BUDGET_CENTS;
}

function budgetWindowMs() {
  const raw = Number(process.env.CLAUDE_FLEET_WINDOW_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_WINDOW_MS;
}

// Window-scoped key so the counter resets (via TTL) once the rolling window
// elapses. Bucketing by window start keeps the key stable for the whole window
// and lets the store's TTL do the aging-out for us.
function budgetKey(now = Date.now()) {
  const windowMs = budgetWindowMs();
  const bucket = Math.floor(now / windowMs);
  return `claude:budget:${windowMs}:${bucket}`;
}

/**
 * Reserve `cents` of real Claude spend against the fleet-wide rolling budget.
 *
 * Returns true when the reservation fits within the remaining budget (and has
 * been recorded), false when the cap is already exhausted. Callers MUST treat
 * false as "do not call real Claude" and fall back to their deterministic path
 * (sandbox: canned response; Instant tier: fail closed to a refund).
 *
 * The reservation is recorded atomically via store.incrBy, so concurrent
 * requests across instances can never collectively overshoot the cap by more
 * than a single in-flight reservation.
 *
 * A non-finite or non-positive estimate is a programming error: silently
 * allowing it would let a bad cost estimate bypass the cap entirely, so we
 * throw rather than fail open.
 */
export async function reserveClaudeBudget(cents) {
  const amount = Number(cents);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new TypeError(
      `reserveClaudeBudget: invalid cost estimate ${String(cents)} (expected a finite, positive number of cents)`,
    );
  }

  const key = budgetKey();
  const cap = budgetCents();
  const spent = await store.incrBy(key, amount);
  if (spent <= cap) return true;

  // A rejected reservation must not stay on the counter, or a burst of
  // over-cap attempts would keep inflating spend that was never incurred.
  await store.incrBy(key, -amount);
  return false;
}

/**
 * Settle a previously-reserved Claude call with its actual cost.
 *
 * Reservations are made with an estimate; once the real usage is known the
 * caller reconciles the difference here. A positive delta adds the shortfall,
 * a negative delta refunds the over-estimate. This keeps the fleet-wide
 * counter honest without ever letting a request go unaccounted for.
 */
export async function settleClaudeBudget(reservedCents, actualCents) {
  const reserved = Number(reservedCents);
  const actual = Number(actualCents);
  if (!Number.isFinite(reserved) || !Number.isFinite(actual)) return;

  const delta = actual - reserved;
  if (delta === 0) return;

  const key = budgetKey();
  await store.incrBy(key, delta);
}

/**
 * Read the current fleet-wide spend for the active rolling window (in cents).
 * Exposed for observability and for the distributed-abuse load test to assert
 * the cap actually holds across many IPs.
 */
export async function claudeBudgetSpent() {
  const spent = await store.get(budgetKey());
  const value = Number(spent);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Remaining fleet-wide budget for the active rolling window (in cents).
 */
export async function claudeBudgetRemaining() {
  const remaining = budgetCents() - (await claudeBudgetSpent());
  return remaining > 0 ? remaining : 0;
}

/**
 * Run `fn` over `items` with at most `limit` in-flight promises at a time.
 *
 * Used to bound fan-out store reads (e.g. the team/payer question history
 * routes) so a single request can never issue thousands of concurrent GETs.
 * Results are returned in input order; the first rejection aborts the batch.
 */
export async function mapWithConcurrency(items, limit, fn) {
  const list = Array.from(items ?? []);
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 1;
  const results = new Array(list.length);
  let next = 0;

  async function worker() {
    while (true) {
      const index = next++;
      if (index >= list.length) return;
      results[index] = await fn(list[index], index);
    }
  }

  const workers = [];
  const count = Math.min(max, list.length);
  for (let i = 0; i < count; i++) workers.push(worker());
  await Promise.all(workers);
  return results;
}
