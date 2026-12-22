import { randomBytes } from 'node:crypto';
import Stripe from 'stripe';
import { store } from './store.js';
import { config } from './config.js';
import { hashApiKey } from './apiKeyAuth.js';
import { logger } from './logger.js';
import { recordPaymentReversal } from './paymentReversals.js';
import {
  billingReservationCount,
  billingSettlementCount,
  billingReservationsReconciled,
  fiatPoolBalanceStroops,
} from './metrics.js';
import { getJob } from './jobs.js';
import { isLoopbackHost } from './securityPosture.js';

/**
 * The non-crypto onramp: a fiat customer pays via Stripe and is issued an
 * API key instead of ever touching a Stellar wallet. Every fiat-paid
 * question still settles on-chain — from ONE pooled balance under
 * config.billing.fiatPoolAddress, charged via the exact same
 * askMetered()/chargeBalance() path the wallet-based prepaid flow already
 * uses (see metered.js) — this module only handles how a customer gets
 * credit and how much of it they have, never the on-chain settlement
 * itself.
 *
 * Enterprise customers billed after the fact (net-30 invoicing) invert the
 * prepay-then-consume model: usage happens first, the bill comes later, and
 * accruing a balance owed is the entire point. Such accounts are marked
 * invoice-billed (see setInvoiceBilled/isInvoiceBilled) and their usage is
 * accumulated in a running total (recordInvoiceUsage) that is never
 * decremented by consumption, so a periodic report can be built from it.
 */
const STRIPE_RETRY_OPTS = { attempts: 2, timeoutMs: 8000, label: 'stripe.checkout.sessions.create' };

let stripeClient = null;
function getStripe() {
  if (!stripeClient) stripeClient = new Stripe(config.billing.stripeSecretKey, { maxNetworkRetries: 0 });
  return stripeClient;
}

/**
 * Processor-agnostic interface. Each concrete processor implements:
 *   - name: stable identifier used for per-processor availability and
 *     webhook event-id namespacing.
 *   - isConfigured(): whether this processor's env vars are present.
 *   - createCheckoutSession(amountUsd, successUrl, cancelUrl, currency):
 *     returns { checkoutUrl }.
 *   - verifyAndParseWebhook(rawBody, headers): verifies the processor's
 *     signature scheme and returns a normalized event
 *     { id, type, accountId, stroops } or null when the event is not a
 *     credit-granting event.
 * The Stripe implementation below is the original path, refactored to fit
 * this shape with zero behavior change.
 */

/**
 * Per-processor availability. isBillingConfigured() reports whether ANY
 * processor is usable (the pooled fiat balance is shared, so it is a
 * prerequisite for all of them); isProcessorConfigured() reports a single
 * processor. Both keep the existing Stripe env-var checks intact.
 */
export function isProcessorConfigured(name) {
  if (name === 'stripe') {
    return Boolean(config.billing.stripeSecretKey && config.billing.stripeWebhookSecret);
  }
  if (name === 'paypal') {
    return Boolean(config.billing.paypalClientId && config.billing.paypalClientSecret && config.billing.paypalWebhookId);
  }
  if (name === 'coinbase') {
    return Boolean(config.billing.coinbaseCommerceApiKey && config.billing.coinbaseCommerceWebhookSecret);
  }
  return false;
}

export function isBillingConfigured() {
  return Boolean(config.billing.fiatPoolAddress) && ['stripe', 'paypal', 'coinbase'].some(isProcessorConfigured);
}

function generateAccountId() {
  return `acct_${randomBytes(12).toString('hex')}`;
}

function generateApiKey() {
  return `ak_live_${randomBytes(32).toString('hex')}`;
}

export async function createAccount() {
  const accountId = generateAccountId();
  const rawKey = generateApiKey();
  // Durable, no TTL — same as every other identity record in this codebase
  // (worker/payer index entries, reputation).
  await store.set(`account:${accountId}`, { createdAt: Date.now(), suspended: false });
  await store.set(`apikey:${hashApiKey(rawKey)}`, { accountId });
  await store.set(`account-key:${accountId}`, hashApiKey(rawKey));
  return { accountId, rawKey };
}

/** Clears an account's suspended flag so its key resolves again via
 * apiKeyAuth.js. Admin-only, gated at the route layer. */
export async function unsuspendAccount(accountId) {
  const account = await store.get(`account:${accountId}`);
  if (!account) throw new Error(`no such account: ${accountId}`);
  await store.set(`account:${accountId}`, { ...account, suspended: false });
  return { accountId, suspended: false };
}

/**
 * Swaps an account's API key for a fresh one. The caller must already
 * hold the current key (resolved by the route via resolveApiKey()); the
 * old key's apikey:{hash} entry is deleted before returning, so it stops
 * working immediately — no grace period. Credit balance and history are
 * keyed by accountId and are untouched.
 */
export async function rotateApiKey(accountId, currentRawKey) {
  const rawKey = generateApiKey();
  const newHash = hashApiKey(rawKey);
  await store.set(`apikey:${newHash}`, { accountId });
  await store.delete(`apikey:${hashApiKey(currentRawKey)}`);
  await store.set(`account-key:${accountId}`, newHash);
  return rawKey;
}

export async function getCreditBalanceStroops(accountId) {
  return (await store.get(`credit:${accountId}`)) || 0;
}

/**
 * Durable pending-reservation records (#63, #472). Each live reservation is
 * one field in this hash, keyed `${accountId}:${questionId}`, written by
 * reserveCredit() before askMetered() runs and removed by
 * settleReservation(). A field that outlives its request means the process
 * died in between, and reconcilePendingReservations() settles it.
 *
 * One hash rather than one key per reservation because the store has no key
 * scan: hgetall() is how the sweep finds them, and hdel() is the atomic claim
 * that lets settleReservation() and the sweep (on any instance) race for the
 * same record with exactly one of them moving money. No TTL: a reservation
 * is money owed back to a customer and must never silently expire.
 */
const PENDING_RESERVATIONS_KEY = 'pending-reservations';

function pendingReservationField(accountId, questionId) {
  return `${accountId}:${questionId}`;
}

/** Every reservation not yet settled, as stored. For tests and operators. */
export async function getPendingReservations() {
  return Object.values(await store.hgetall(PENDING_RESERVATIONS_KEY));
}

/**
 * Reserves up to `maxStroops` BEFORE the real, possibly-lower surge price
 * is known — askMetered() only reveals the actual price it charged in its
 * return value (amountStroops), by which point the on-chain charge has
 * already happened and can't be undone. Reserving the worst case
 * (tier.priceStroops * MAX_SURGE_MULTIPLIER, see pricing.js) up front, then
 * refunding the difference via settleReservation(), means the ledger can
 * never go negative and a customer can never be charged more than their
 * balance covers, without needing to predict the exact price in advance.
 *
 * With a `questionId` (the id askMetered() will open the question under),
 * also writes the durable pending-reservation record, so a crash before
 * settleReservation() runs is repaired by reconcilePendingReservations()
 * instead of keeping the customer's whole reservation. The credit is taken
 * first and the record written second: a crash between the two leaves an
 * unrecorded reservation, as before, but the opposite order could leave a
 * record for credit that was never taken, and the sweep would refund money
 * the customer never paid. If the record can't be written, the credit is
 * put back and the error rethrown, so no request goes ahead unrecorded.
 *
 * Invoice-billed accounts deliberately bypass this path (see oracle.js):
 * going negative — accruing a balance owed — is the entire point for them.
 */
export async function reserveCredit(accountId, maxStroops, questionId = null) {
  const ok = await store.decrIfAtLeast(`credit:${accountId}`, maxStroops);
  if (!ok) {
    billingReservationCount.inc({ outcome: 'insufficient' });
    return false;
  }
  if (questionId !== null && questionId !== undefined) {
    const record = {
      accountId,
      questionId: String(questionId),
      reservedStroops: Number(maxStroops),
      createdAt: Date.now(),
    };
    let written = false;
    try {
      written = await store.hsetnx(PENDING_RESERVATIONS_KEY, pendingReservationField(accountId, questionId), record);
    } catch (err) {
      await store.incrBy(`credit:${accountId}`, maxStroops);
      throw err;
    }
    if (!written) {
      // Question ids are unique, so this is a caller bug. Reusing the
      // existing record would let one settlement clear two reservations.
      await store.incrBy(`credit:${accountId}`, maxStroops);
      throw new Error(`a pending reservation already exists for question ${questionId}`);
    }
  }
  billingReservationCount.inc({ outcome: 'reserved' });
  return true;
}

/** Credits back the unused portion of a reservation. Pass actualStroops=0
 * to refund the reservation in full (the downstream charge failed
 * entirely — e.g. the pooled on-chain balance itself was insufficient).
 *
 * With the same `questionId` passed to reserveCredit(), first claims (removes)
 * the durable pending-reservation record, so reconciliation never revisits a
 * settled reservation. If the record is already gone, the sweep settled this
 * reservation first, so this call moves no money and returns false; otherwise
 * true. Without a `questionId` no record is involved: the legacy call shape,
 * and how a follow-up settlement of a reservation's remainder works. */
export async function settleReservation(accountId, reservedStroops, actualStroops, questionId = null) {
  if (questionId !== null && questionId !== undefined) {
    const claimed = await store.hdel(PENDING_RESERVATIONS_KEY, pendingReservationField(accountId, questionId));
    if (!claimed) {
      billingSettlementCount.inc({ outcome: 'already_reconciled' });
      logger.warn({ accountId, questionId: String(questionId) }, 'reservation already settled by the pending-reservation sweep');
      return false;
    }
  }
  const refund = reservedStroops - actualStroops;
  if (refund > 0) await store.incrBy(`credit:${accountId}`, refund);
  billingSettlementCount.inc({ outcome: actualStroops > 0 ? 'charged' : 'refunded' });
  return true;
}

/**
 * The reconciliation pass #63 asked for. Settles every pending reservation
 * older than `minAgeMs`, which by then can only belong to a request whose
 * process died before settleReservation() ran:
 *
 *   - a job exists for the question: askMetered() got as far as charging and
 *     opening it, so settle against what the job records it charged
 *     (amountStroops), exactly as the request itself would have;
 *   - no job: either the charge never happened, or it happened but the
 *     process died before the job was created. Either way the customer got
 *     nothing, so refund the reservation in full. In the second case the
 *     on-chain question is orphaned, and the disaster-recovery sweep
 *     refunds it to the fiat pool (disasterRecovery.js), so the pool is made
 *     whole too.
 *
 * Each record is claimed with an atomic hdel() before any credit moves, so a
 * slow live request, or the same sweep on another instance, can never settle
 * it a second time. A record that fails to process is left for the next run.
 */
export async function reconcilePendingReservations({
  now = Date.now(),
  minAgeMs = config.billing.reservationMinAgeMs,
  lookupJob = getJob,
} = {}) {
  const summary = { scanned: 0, tooRecent: 0, charged: 0, refunded: 0, refundedStroops: 0, skipped: 0, errors: 0 };
  const records = await store.hgetall(PENDING_RESERVATIONS_KEY);
  for (const [field, record] of Object.entries(records)) {
    summary.scanned += 1;
    const createdAt = Number(record?.createdAt);
    const reservedStroops = Number(record?.reservedStroops);
    if (!record?.accountId || !record?.questionId || !Number.isFinite(createdAt) || !Number.isFinite(reservedStroops)) {
      summary.skipped += 1;
      logger.error({ field, record }, 'malformed pending-reservation record; left for an operator');
      continue;
    }
    if (now - createdAt < minAgeMs) {
      summary.tooRecent += 1;
      continue;
    }
    try {
      const job = await lookupJob(record.questionId);
      let actualStroops = 0;
      if (job) {
        actualStroops = Number(job.amountStroops);
        if (!Number.isFinite(actualStroops) || actualStroops < 0) {
          summary.skipped += 1;
          logger.error(
            { accountId: record.accountId, questionId: record.questionId, amountStroops: job.amountStroops },
            'job for a pending reservation has no usable amountStroops; left for an operator',
          );
          continue;
        }
      }
      if (!(await store.hdel(PENDING_RESERVATIONS_KEY, field))) continue; // settled elsewhere meanwhile

      const refund = reservedStroops - actualStroops;
      if (refund > 0) await store.incrBy(`credit:${record.accountId}`, refund);
      const outcome = job ? 'charged' : 'refunded';
      billingReservationsReconciled.inc({ outcome });
      summary[outcome] += 1;
      summary.refundedStroops += Math.max(refund, 0);
      logger.warn(
        {
          accountId: record.accountId,
          questionId: record.questionId,
          reservedStroops,
          actualStroops,
          refundStroops: Math.max(refund, 0),
          outcome,
        },
        'reconciled a reservation that was never settled (process likely died mid-request)',
      );
    } catch (err) {
      summary.errors += 1;
      logger.error({ err, accountId: record.accountId, questionId: record.questionId }, 'pending-reservation reconciliation failed; will retry');
    }
  }
  return summary;
}

/** Runs reconcilePendingReservations() once on boot (the startup pass), then
 * every `intervalMs`, skipping a tick while the previous run is still going.
 * Returns stop() for tests and shutdown. */
export function startPendingReservationSweeper({
  intervalMs = config.billing.reservationSweepIntervalMs,
  minAgeMs = config.billing.reservationMinAgeMs,
} = {}) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await reconcilePendingReservations({ minAgeMs });
      if (summary.charged || summary.refunded || summary.errors || summary.skipped) {
        logger.info({ summary }, 'pending-reservation sweep finished');
      }
    } catch (err) {
      logger.error({ err }, 'pending-reservation sweep failed');
    } finally {
      running = false;
    }
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Creates a fresh account (and its one API key) and a Stripe Checkout
 * Session to fund it. The raw key is embedded in success_url and shown
 * exactly once on redirect — the same one-time-reveal pattern Stripe
 * itself uses for webhook signing secrets. Losing it means starting over;
 * proactive rotation (with the current key in hand) is available via
 * rotateApiKey(); recovery of a lost key is a deliberate v1 gap.
 *
 * successUrl/cancelUrl are caller-supplied, and the raw key is appended
 * directly to successUrl's query string — without validating the origin,
 * any caller could point successUrl at a domain they control and have
 * Stripe hand a freshly-minted API key straight to them once a real payer
 * completes checkout. Restricted to the same allowlist CORS already
 * enforces (config.allowedOrigins) — a redirect target has to be
 * somewhere this backend already trusts to run frontend code at all. */
/**
 * Puts credit back on an API-key account — used when the customer cancels a
 * question inside the undo window (see oracle.js's cancelJob). The on-chain
 * refund goes to the pooled fiat balance, not to the customer, so without
 * this the pool would be made whole while the customer stayed charged.
 */
export async function restoreCredit(accountId, stroops) {
  if (stroops > 0) await store.incrBy(`credit:${accountId}`, stroops);
}

export function isAllowedRedirectUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  // A wildcard CORS allowlist must NOT disable redirect validation: the raw
  // API key is appended to successUrl, so any origin would receive it. With
  // '*' we fall back to loopback-only redirects (local dev), never arbitrary
  // hosts. Set ALLOWED_ORIGINS to an explicit list to allow real frontends.
  if (config.allowedOrigins.includes('*')) return isLoopbackHost(parsed.hostname);
  return config.allowedOrigins.includes(parsed.origin);
}

/**
 * Apple Pay / Google Pay quick-checkout (issue #105).
 *
 * Stripe Checkout auto-detects and offers Apple Pay / Google Pay on
 * supporting devices/browsers whenever the account has those payment
 * methods enabled — no `payment_method_types` array is needed here, and
 * passing one would actually *narrow* the methods offered. The only
 * code-side requirement is that the Checkout Session's redirect URLs
 * (success_url/cancel_url) live on a domain that has been registered with
 * Stripe for Apple Pay domain verification; that domain is exactly the
 * origin isAllowedRedirectUrl() already restricts to config.allowedOrigins,
 * so the existing allowlist is the single source of truth for both the
 * redirect-safety check and Apple Pay's domain-association requirement.
 *
 * This helper exists so the domain-verification requirement is explicit
 * and testable rather than an implicit assumption: it returns the origin
 * Stripe will associate with the session, or null when the URL is not on
 * an allowed origin (in which case createCheckoutSession() would already
 * have rejected it).
 */
export function getApplePayVerificationOrigin(url) {
  if (!isAllowedRedirectUrl(url)) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Supported checkout currencies. Deliberately USD-only: usdPerUnit is a
 * real, non-fabricated rate only for USD (1:1 by definition). Adding
 * another currency here means wiring a real live FX source first — a
 * hardcoded approximate rate is exactly the kind of silently-stale number
 * that shouldn't exist in a path that charges real money. minorUnits is
 * the processors' smallest-unit multiplier (100 = cents, matching Stripe's
 * unit_amount convention).
 */
export const SUPPORTED_CURRENCIES = Object.freeze({
  usd: Object.freeze({ minorUnits: 100, usdPerUnit: 1 }),
});

/** Validates and normalizes a currency code, throwing for anything not in
 * SUPPORTED_CURRENCIES rather than silently defaulting — a bad currency is
 * always a 400, never a silent USD substitution the caller didn't ask for. */
export function resolveCurrency(currency) {
  const code = String(currency).trim().toLowerCase();
  if (!/^[a-z]{3}$/.test(code) || !SUPPORTED_CURRENCIES[code]) {
    throw new Error(`unsupported currency: ${currency}`);
  }
  return { code, ...SUPPORTED_CURRENCIES[code] };
}

/**
 * Top-level entry point: picks the first configured processor (stripe,
 * then paypal, then coinbase — PROCESSORS' own declaration order) and
 * delegates to it. Callers that need a specific processor use
 * getProcessor(name) directly instead.
 */
export async function createCheckoutSession(amountUsd, successUrl, cancelUrl, currency = 'usd') {
  const [processorName] = configuredProcessors();
  if (!processorName) throw new Error('no payment processor is configured');
  return getProcessor(processorName).createCheckoutSession(amountUsd, successUrl, cancelUrl, currency);
}

/**
 * Converts a fiat amount (in the currency's major unit) to stroops of USDC
 * face value, using the currency's FX rate. The rate is resolved once at
 * checkout time and snapshotted into the Stripe session metadata so the
 * webhook credits at exactly the rate the customer saw — mirroring how
 * pricing.js's priceForTier() snapshots a surge-adjusted price at quote
 * time so it can't move under the payer before settlement.
 */
function fiatToStroops(amount, currency) {
  const { usdPerUnit } = resolveCurrency(currency);
  const usd = amount * usdPerUnit;
  return BigInt(Math.round(usd * Number(config.billing.usdToStroops)));
}

/**
 * Reads the minor-unit multiplier snapshotted at checkout creation. Orders
 * created before the snapshot existed fall back to the currency's current
 * minorUnits (USD-only today, so 100 — the value the old hardcoded `* 100`
 * assumed), never to a bare literal.
 */
function snapshotMinorUnits(snapshot) {
  const snapshotted = Number(snapshot?.minorUnits);
  if (Number.isFinite(snapshotted) && snapshotted > 0) return snapshotted;
  return resolveCurrency(snapshot?.currency || 'usd').minorUnits;
}

/**
 * Stripe processor — the original concrete implementation of the
 * processor-agnostic interface. Behavior is unchanged from before the
 * abstraction: same account creation, same session metadata snapshot, same
 * signature verification and idempotent event handling.
 */
const stripeProcessor = {
  name: 'stripe',
  isConfigured: () => isProcessorConfigured('stripe'),

  async createCheckoutSession(amountUsd, successUrl, cancelUrl, currency = 'usd') {
    if (!Number.isFinite(amountUsd) || amountUsd < config.billing.minTopupUsd) {
      throw new Error(`amountUsd must be a number >= ${config.billing.minTopupUsd}`);
    }
    if (!isAllowedRedirectUrl(successUrl) || !isAllowedRedirectUrl(cancelUrl)) {
      throw new Error('successUrl/cancelUrl must be on an allowed origin (see ALLOWED_ORIGINS)');
    }

    // Apple Pay / Google Pay (issue #105) require the redirect domain to be
    // registered with Stripe for Apple Pay domain association. Resolve and
    // log the origin Stripe will associate with this session so an operator
    // can confirm it's registered; isAllowedRedirectUrl() above already
    // guarantees this resolves to a real origin, never null, for both URLs.
    const applePayOrigin = getApplePayVerificationOrigin(successUrl);
    if (applePayOrigin) {
      logger.info({ applePayOrigin }, 'createCheckoutSession: Apple Pay/Google Pay domain for this session');
    } else {
      logger.warn({ successUrl }, 'createCheckoutSession: could not resolve Apple Pay verification origin for successUrl');
    }

    // Reject unsupported/malformed currencies before creating any account or
    // Stripe session — a bad currency is a 400, never a silent USD default.
    const { code, minorUnits, usdPerUnit } = resolveCurrency(currency);

    const { accountId, rawKey } = await createAccount();
    const session = await getStripe().checkout.sessions.create({
      mode: 'payment',
      line_items: [
        {
          price_data: {
            currency: code,
            product_data: { name: 'Arbiter API credit' },
            unit_amount: Math.round(amountUsd * minorUnits),
          },
          quantity: 1,
        },
      ],
      // Snapshot the FX rate (as stroops per major unit) at checkout time so
      // the webhook credits at the rate the customer actually saw, immune to
      // rate drift between checkout and webhook delivery.
      metadata: {
        accountId,
        currency: code,
        stroopsPerUnit: String(fiatToStroops(1, code)),
        usdPerUnit: String(usdPerUnit),
      },
      success_url: `${successUrl}?apiKey=${rawKey}`,
      cancel_url: cancelUrl,
    });

    return { checkoutUrl: session.url };
  },

  /**
   * Verifies the Stripe signature (constructEvent) and normalizes the
   * event into the shared { id, type, accountId, stroops } shape. Returns
   * null for events that don't grant credit. Idempotency is keyed on the
   * processor-namespaced event id so a second processor's event ids can
   * never collide with Stripe's.
   */
  async verifyAndParseWebhook(rawBody, headers) {
    const signature = headers['stripe-signature'];
    const event = getStripe().webhooks.constructEvent(
      rawBody,
      signature,
      config.billing.stripeWebhookSecret,
    );
    if (event.type !== 'checkout.session.completed') return null;
    const session = event.data.object;
    const { accountId, stroopsPerUnit } = session.metadata || {};
    if (!accountId || !stroopsPerUnit) return null;
    const stroops = BigInt(stroopsPerUnit) * BigInt(session.amount_total || 0);
    return { id: event.id, type: event.type, accountId, stroops };
  },
};

/**
 * PayPal processor — additive second implementation of the same interface.
 * Uses PayPal Orders v2 for checkout and PayPal's webhook verification
 * endpoint for signature validation. Event ids are namespaced under
 * `paypal-event:` so they can never collide with Stripe's dedup keys.
 */
const paypalProcessor = {
  name: 'paypal',
  isConfigured: () => isProcessorConfigured('paypal'),

  async createCheckoutSession(amountUsd, successUrl, cancelUrl, currency = 'usd') {
    if (!Number.isFinite(amountUsd) || amountUsd < config.billing.minTopupUsd) {
      throw new Error(`amountUsd must be a number >= ${config.billing.minTopupUsd}`);
    }
    if (!isAllowedRedirectUrl(successUrl) || !isAllowedRedirectUrl(cancelUrl)) {
      throw new Error('successUrl/cancelUrl must be on an allowed origin (see ALLOWED_ORIGINS)');
    }
    const { code, minorUnits, usdPerUnit } = resolveCurrency(currency);
    const { accountId, rawKey } = await createAccount();

    const auth = Buffer.from(
      `${config.billing.paypalClientId}:${config.billing.paypalClientSecret}`,
    ).toString('base64');
    const res = await fetch(`${config.billing.paypalApiBase}/v2/checkout/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Basic ${auth}` },
      body: JSON.stringify({
        intent: 'CAPTURE',
        purchase_units: [
          {
            amount: { currency_code: code.toUpperCase(), value: amountUsd.toFixed(2) },
            custom_id: accountId,
          },
        ],
        application_context: {
          return_url: `${successUrl}?apiKey=${rawKey}`,
          cancel_url: cancelUrl,
        },
      }),
    });
    if (!res.ok) throw new Error(`paypal order creation failed: ${res.status}`);
    const order = await res.json();
    const approve = (order.links || []).find((l) => l.rel === 'approve');
    if (!approve) throw new Error('paypal order missing approve link');
    // Snapshot the FX rate and minor-unit multiplier so the webhook credits
    // at the rate the customer saw, in the currency they actually paid in.
    await store.set(`paypal-order:${order.id}`, {
      accountId,
      stroopsPerUnit: String(fiatToStroops(1, code)),
      usdPerUnit: String(usdPerUnit),
      minorUnits,
      currency: code,
    });
    return { checkoutUrl: approve.href };
  },

  /**
   * Verifies the PayPal webhook signature via PayPal's verify-webhook-
   * signature endpoint, then normalizes a completed capture into the shared
   * event shape. Idempotency is keyed on `paypal-event:<id>`.
   */
  async verifyAndParseWebhook(rawBody, headers) {
    const auth = Buffer.from(
      `${config.billing.paypalClientId}:${config.billing.paypalClientSecret}`,
    ).toString('base64');
    const verifyRes = await fetch(`${config.billing.paypalApiBase}/v1/notifications/verify-webhook-signature`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Basic ${auth}` },
      body: JSON.stringify({
        auth_algo: headers['paypal-auth-algo'],
        cert_url: headers['paypal-cert-url'],
        transmission_id: headers['paypal-transmission-id'],
        transmission_sig: headers['paypal-transmission-sig'],
        transmission_time: headers['paypal-transmission-time'],
        webhook_id: config.billing.paypalWebhookId,
        webhook_event: JSON.parse(rawBody),
      }),
    });
    if (!verifyRes.ok) return null;
    const { verification_status: status } = await verifyRes.json();
    if (status !== 'SUCCESS') return null;

    const event = JSON.parse(rawBody);
    if (event.event_type !== 'PAYMENT.CAPTURE.COMPLETED') return null;
    const resource = event.resource || {};
    const accountId = resource.custom_id;
    const orderId = resource.supplementary_data?.related_ids?.order_id;
    if (!accountId || !orderId) return null;
    const snapshot = await store.get(`paypal-order:${orderId}`);
    if (!snapshot) return null;
    const minorUnits = snapshotMinorUnits(snapshot);
    const stroops = BigInt(snapshot.stroopsPerUnit) * BigInt(Math.round(Number(resource.amount?.value || 0) * minorUnits));
    return { id: event.id, type: event.event_type, accountId, stroops };
  },
};

/**
 * Coinbase Commerce processor — additive third implementation. Uses
 * Charges for checkout and the shared-secret HMAC-SHA256 signature scheme
 * for webhook verification. Event ids are namespaced under
 * `coinbase-event:`.
 */
const coinbaseProcessor = {
  name: 'coinbase',
  isConfigured: () => isProcessorConfigured('coinbase'),

  async createCheckoutSession(amountUsd, successUrl, cancelUrl, currency = 'usd') {
    if (!Number.isFinite(amountUsd) || amountUsd < config.billing.minTopupUsd) {
      throw new Error(`amountUsd must be a number >= ${config.billing.minTopupUsd}`);
    }
    if (!isAllowedRedirectUrl(successUrl) || !isAllowedRedirectUrl(cancelUrl)) {
      throw new Error('successUrl/cancelUrl must be on an allowed origin (see ALLOWED_ORIGINS)');
    }
    const { code, minorUnits, usdPerUnit } = resolveCurrency(currency);
    const { accountId, rawKey } = await createAccount();

    const res = await fetch('https://api.commerce.coinbase.com/charges', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-cc-api-key': config.billing.coinbaseCommerceApiKey,
        'x-cc-version': '2018-03-22',
      },
      body: JSON.stringify({
        name: 'Arbiter API credit',
        pricing_type: 'fixed_price',
        local_price: { amount: amountUsd.toFixed(2), currency: code.toUpperCase() },
        metadata: { accountId },
        redirect_url: `${successUrl}?apiKey=${rawKey}`,
        cancel_url: cancelUrl,
      }),
    });
    if (!res.ok) throw new Error(`coinbase charge creation failed: ${res.status}`);
    const { data } = await res.json();
    await store.set(`coinbase-charge:${data.id}`, {
      accountId,
      stroopsPerUnit: String(fiatToStroops(1, code)),
      usdPerUnit: String(usdPerUnit),
      minorUnits,
      currency: code,
    });
    return { checkoutUrl: data.hosted_url };
  },

  /**
   * Verifies the Coinbase Commerce HMAC-SHA256 signature over the raw body
   * using the shared webhook secret, then normalizes a confirmed charge
   * into the shared event shape. Idempotency is keyed on
   * `coinbase-event:<id>`.
   */
  async verifyAndParseWebhook(rawBody, headers) {
    const signature = headers['x-cc-webhook-signature'];
    if (!signature) return null;
    const { createHmac, timingSafeEqual } = await import('node:crypto');
    const expected = createHmac('sha256', config.billing.coinbaseCommerceWebhookSecret)
      .update(rawBody)
      .digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

    const event = JSON.parse(rawBody);
    if (event.event?.type !== 'charge:confirmed') return null;
    const charge = event.event.data || {};
    const accountId = charge.metadata?.accountId;
    if (!accountId) return null;
    const snapshot = await store.get(`coinbase-charge:${charge.id}`);
    if (!snapshot) return null;
    const minorUnits = snapshotMinorUnits(snapshot);
    const stroops = BigInt(snapshot.stroopsPerUnit) * BigInt(Math.round(Number(charge.pricing?.local?.amount || 0) * minorUnits));
    return { id: event.id, type: event.event.type, accountId, stroops };
  },
};

const PROCESSORS = {
  stripe: stripeProcessor,
  paypal: paypalProcessor,
  coinbase: coinbaseProcessor,
};

/** Resolves a processor by name, throwing for unknown names. */
export function getProcessor(name) {
  const processor = PROCESSORS[name];
  if (!processor) throw new Error(`unknown payment processor: ${name}`);
  return processor;
}

/** Names of every processor that is currently configured. */
export function configuredProcessors() {
  return Object.keys(PROCESSORS).filter((name) => PROCESSORS[name].isConfigured());
}

/**
 * Verifies the Stripe signature (constructEvent throws on a bad/missing
 * one — the route handler turns that into a 400) and, for a completed
 * checkout, credits the account; for a refund/dispute, debits it (see
 * reverseCharge). Every other event type is ignored. Idempotent per Stripe event id via
 * store.setNX, since Stripe retries webhook delivery on anything but a 2xx
 * response — without this, a retried delivery would double-credit the same
 * payment.
 */
export async function handleStripeWebhook(rawBody, signature) {
  const event = getStripe().webhooks.constructEvent(rawBody, signature, config.billing.stripeWebhookSecret);
  if (!HANDLED_EVENT_TYPES.has(event.type)) return;

  const isNew = await store.setNX(`stripe-event:${event.id}`, 1, THIRTY_DAYS_MS);
  if (!isNew) return;

  if (event.type === 'checkout.session.completed') return creditCheckout(event);
  return reverseCharge(event);
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const HANDLED_EVENT_TYPES = new Set(['checkout.session.completed', 'charge.refunded', 'charge.dispute.created']);

// amount_total is USD cents (integer, no float involved). stroopsPerCent
// is exact (10_000_000n / 100n = 100_000n) at USDC's 7-decimal
// convention, so this conversion never loses a fraction of a cent.
function centsToStroops(cents) {
  return Number(BigInt(cents) * (config.billing.usdToStroops / 100n));
}

async function creditCheckout(event) {
  const session = event.data.object;
  const accountId = session.metadata?.accountId;
  if (!accountId) {
    logger.error({ eventId: event.id }, 'stripe checkout.session.completed missing accountId metadata');
    return;
  }
  // Durable paymentIntent -> account mapping, so a later refund/dispute
  // (which carries only the PaymentIntent, not our checkout metadata) can
  // be correlated back to the account it credited.
  if (session.payment_intent) {
    await store.set(`stripe-pi:${session.payment_intent}`, { accountId, amountCents: session.amount_total });
  }
  await store.incrBy(`credit:${accountId}`, centsToStroops(session.amount_total));
}

/**
 * Claws back credit for a refunded or disputed charge. The balance is
 * floored at 0, never negative — it may already be partially or fully
 * spent (settled on-chain out of the fiat pool), and that is an explicit
 * policy choice: the shortfall is recorded for the admin console
 * (/admin/reversals) rather than carried as debt on the account.
 */
async function reverseCharge(event) {
  const obj = event.data.object;
  const mapping = obj.payment_intent ? await store.get(`stripe-pi:${obj.payment_intent}`) : null;
  const accountId = mapping?.accountId || obj.metadata?.accountId;
  if (!accountId) {
    logger.error({ eventId: event.id, type: event.type }, 'stripe reversal could not be correlated to an account');
    return;
  }

  // charge.refunded carries the cumulative amount_refunded on the charge;
  // charge.dispute.created carries the disputed amount.
  const amountCents = event.type === 'charge.refunded' ? obj.amount_refunded : obj.amount;
  const cumulativeCents = amountCents || 0;

  // amount_refunded is cumulative across every refund on the charge, so a
  // second partial refund reports the total of both. Track what we have
  // already reversed per payment_intent and debit only the delta, otherwise
  // each partial refund would re-debit the whole cumulative amount.
  const reversedKey = obj.payment_intent ? `stripe-reversed:${obj.payment_intent}` : null;
  const alreadyReversedCents = reversedKey ? Number((await store.get(reversedKey)) || 0) : 0;
  const deltaCents = cumulativeCents - alreadyReversedCents;
  if (deltaCents <= 0) {
    logger.info({ accountId, eventId: event.id, type: event.type, cumulativeCents, alreadyReversedCents }, 'stripe reversal already accounted for — no debit');
    return;
  }

  const requestedStroops = centsToStroops(deltaCents);
  const debitedStroops = await debitCreditFloored(accountId, requestedStroops);

  // Persist the new cumulative total only after the debit attempt, so a
  // failed debit is retried by the next delivery rather than silently lost.
  if (reversedKey) await store.set(reversedKey, cumulativeCents);

  await recordPaymentReversal(accountId, {
    eventId: event.id,
    type: event.type,
    paymentIntent: obj.payment_intent || null,
    amountCents: deltaCents,
    requestedStroops: String(requestedStroops),
    debitedStroops: String(debitedStroops),
    shortfallStroops: String(requestedStroops - debitedStroops),
  });
  logger.warn({ accountId, eventId: event.id, type: event.type, requestedStroops, debitedStroops }, 'stripe payment reversed — credit debited');
}

/** Debits up to `stroops` from an account, never below 0. Retries around
 * concurrent spends via the atomic decrIfAtLeast. Returns the amount
 * actually debited. */
async function debitCreditFloored(accountId, stroops) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const balance = await getCreditBalanceStroops(accountId);
    const take = Math.min(balance, stroops);
    if (take <= 0) return 0;
    if (await store.decrIfAtLeast(`credit:${accountId}`, take)) return take;
  }
  return 0;
}

/**
 * Per-customer usage analytics. Unlike stats.js's incrementStat() counters
 * (global, platform-wide, sandbox-excluded), these are keyed per account so
 * a customer can see their own per-endpoint/per-tier call patterns via
 * GET /billing/usage. Keyed usage:{accountId}:{endpoint}:{tier}:{day} so a
 * rolling window can be read back without scanning the whole keyspace.
 *
 * Sandbox traffic is excluded by the caller (server.js), consistent with
 * how stats.js already excludes it from platform-wide numbers.
 */
const USAGE_WINDOW_DAYS = 30;

function usageDay(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
}

/** Records one API call for an account. Called from the resolveApiKey()-
 * gated request flow in server.js's POST /oracle, alongside the existing
 * incrementStat() calls. Each per-day counter is given a TTL of
 * USAGE_WINDOW_DAYS + 1 days so old days expire instead of accumulating
 * forever (incrBy alone never sets a TTL). */
export async function recordUsage(accountId, endpoint, tier, ts = Date.now()) {
  if (!accountId || !endpoint || !tier) return;
  const key = `usage:${accountId}:${endpoint}:${tier}:${usageDay(ts)}`;
  await store.incrBy(key, 1);
  await store.expire(key, (USAGE_WINDOW_DAYS + 1) * 24 * 60 * 60 * 1000);
}

/**
 * Converts a Horizon decimal balance string (e.g. "123.4567890") to
 * stroops (7 decimals) exactly, via string/BigInt arithmetic — a float
 * multiply would silently lose stroops on large balances. Returns null
 * for anything that is not a plain non-negative decimal string.
 */
export function usdcBalanceToStroops(balance) {
  if (typeof balance !== 'string') return null;
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(balance.trim());
  if (!match) return null;
  const whole = BigInt(match[1]) * 10_000_000n;
  const frac = BigInt((match[2] ?? '').padEnd(7, '0'));
  return Number(whole + frac);
}

/**
 * Reads the pooled fiat balance for the /metrics endpoint (issue #162).
 * Returns null when billing isn't configured so the metrics route can skip
 * the gauge entirely rather than reporting a misleading zero.
 *
 * The balance is the pool account's on-chain USDC trustline balance, read
 * from Horizon the same way admin.js's loadUsdcBalances() reads it (#644:
 * this used to read a `pool:<addr>` store key that no code ever wrote, so
 * the gauge and the low-balance alert always saw 0). An account that
 * exists but has no USDC trustline genuinely holds 0 and returns 0; a
 * Horizon read failure returns null (not 0) so the "alert when unreadable"
 * path (#517) can tell the two apart. `loadAccount` is injectable for
 * tests; production resolves it from sponsor.js's getHorizon().
 */
export async function getFiatPoolBalanceStroops({ loadAccount } = {}) {
  if (!isBillingConfigured()) return null;
  try {
    let load = loadAccount;
    if (!load) {
      const { getHorizon } = await import('./sponsor.js');
      const horizon = getHorizon();
      load = (address) => horizon.loadAccount(address);
    }
    const account = await load(config.billing.fiatPoolAddress);
    const usdc = (account?.balances ?? []).find(
      (b) => b.asset_code === config.usdc.code && b.asset_issuer === config.usdc.issuer,
    );
    if (!usdc) return 0;
    return usdcBalanceToStroops(usdc.balance);
  } catch (err) {
    logger.warn({ err }, 'fiat pool balance unreadable from Horizon');
    return null;
  }
}

/**
 * Refreshes the fiat-pool-balance gauge. Called by the /metrics handler
 * before scraping so the gauge reflects the current pool rather than a
 * stale value from process start. No-op when billing is unconfigured.
 */
export async function refreshFiatPoolBalanceMetric() {
  const balance = await getFiatPoolBalanceStroops();
  if (balance === null) return;
  fiatPoolBalanceStroops.set(balance);
}
