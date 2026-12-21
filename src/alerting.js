import { config } from './config.js';
import { logger } from './logger.js';
import { getTreasury } from './admin.js';
import { store } from './store.js';

/**
 * On-call alerting. The failure paths that already produce a tagged job
 * outcome (refund_pending_timeout, fulfillment crash) call raiseAlert()
 * directly, so the alert and the job record come from the same code path
 * rather than from a log scraper re-deriving the condition.
 *
 * Delivery is fire-and-forget: a slow or dead receiver must never delay or
 * fail settlement, so raiseAlert() returns immediately and never throws.
 * Repeated alerts with the same key are throttled: within the cooldown the
 * alert is suppressed and counted, and the next delivered alert carries the
 * suppressed count. The cooldown state lives in the shared store so it holds
 * across instances.
 *
 * Only a generic JSON webhook for now. PagerDuty's Events API wants a
 * routing key and a severity model that doesn't map onto this payload, so
 * it's a follow-up rather than a guess baked in here.
 */

export function isAlertingConfigured() {
  return Boolean(config.alerting.webhookUrl);
}

const ALERT_COOLDOWN_PREFIX = 'alert_cooldown:';

// Returns { deliver, suppressed } for this key. The cooldown gate is a
// store key claimed with setNX + the cooldown as its TTL, so exactly one
// caller across instances delivers per window; repeats inside the window
// bump a separate suppressed counter (incr, no TTL — it must outlive the
// gate so the next delivered alert can carry the count, and it is deleted
// when that alert claims the gate again).
async function throttleAlert(key) {
  const cooldownMs = config.alerting.alertCooldownMs;
  if (!(cooldownMs > 0)) return { deliver: true, suppressed: 0 };
  const gateKey = `${ALERT_COOLDOWN_PREFIX}${key}`;
  const suppressedKey = `${gateKey}:suppressed`;
  const claimed = await store.setNX(gateKey, { lastSentAt: Date.now() }, cooldownMs);
  if (!claimed) {
    await store.incr(suppressedKey);
    return { deliver: false, suppressed: 0 };
  }
  const suppressed = Number(await store.get(suppressedKey)) || 0;
  if (suppressed > 0) await store.delete(suppressedKey);
  return { deliver: true, suppressed };
}

async function deliverAlert(key, summary, details, webhookUrl) {
  const { deliver, suppressed } = await throttleAlert(key);
  if (!deliver) {
    logger.debug({ key }, 'alert suppressed by cooldown');
    return;
  }
  const payload = {
    text: `[arbiter] ${key}: ${summary}`,
    key,
    summary,
    details: suppressed > 0 ? { ...details, suppressedAlerts: suppressed } : details,
    source: 'arbiter-backend',
    ts: new Date().toISOString(),
  };
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) logger.error({ key, status: res.status }, 'alert webhook rejected the alert');
}

// Fire-and-forget for callers: returns immediately, never throws, and the
// returned promise never rejects (failures are logged), so settlement paths
// can ignore it while tests can await delivery.
export function raiseAlert(key, summary, details = {}) {
  if (!isAlertingConfigured()) return Promise.resolve();
  const webhookUrl = config.alerting.webhookUrl;
  return deliverAlert(key, summary, details, webhookUrl).catch((err) =>
    logger.error({ err, key }, 'raiseAlert failed'),
  );
}

// Edge-triggered: one alert on the crossing below the threshold, not one per
// poll while it stays below. Keyed by balance label so the platform and
// fiat-pool addresses each track their own state.
const lowBalanceState = new Map();

function evaluateBalance(label, address, usdcBalance, minUsdc) {
  const balance = Number(usdcBalance);
  const low = balance < minUsdc;
  let pending;
  if (low && !lowBalanceState.get(label)) {
    pending = raiseAlert('treasury_low_balance', `${label} USDC balance ${balance} is below ${minUsdc}`, {
      account: label,
      address,
      usdcBalance: balance,
      thresholdUsdc: minUsdc,
    });
  }
  if (!low && lowBalanceState.get(label)) {
    logger.info({ account: label, usdcBalance: balance }, 'treasury balance recovered above threshold');
  }
  lowBalanceState.set(label, low);
  return pending;
}

function evaluateXlmBalance(label, address, xlmBalance, minXlm) {
  const balance = Number(xlmBalance);
  const low = balance < minXlm;
  let pending;
  if (low && !lowBalanceState.get(label)) {
    pending = raiseAlert('treasury_low_xlm', `${label} XLM balance ${balance} is below ${minXlm}`, {
      account: label,
      address,
      xlmBalance: balance,
      thresholdXlm: minXlm,
    });
  }
  if (!low && lowBalanceState.get(label)) {
    logger.info({ account: label, xlmBalance: balance }, 'treasury XLM balance recovered above threshold');
  }
  lowBalanceState.set(label, low);
  return pending;
}

// `getTreasury` is injectable so tests can drive the edge-trigger without
// chain reads; production callers use the default.
export async function checkTreasuryBalance({ getTreasury: loadTreasury = getTreasury } = {}) {
  const minUsdc = config.alerting.treasuryMinUsdc;
  const minXlm = config.alerting.treasuryMinXlm;
  if ((minUsdc == null && minXlm == null) || !isAlertingConfigured()) return;
  const treasury = await loadTreasury();
  if (!treasury.configured) return;
  const pending = [];
  if (minUsdc != null) {
    pending.push(evaluateBalance('platform', treasury.platformAddress, treasury.usdcBalance, minUsdc));
    if (treasury.fiatPool && !treasury.fiatPool.error) {
      pending.push(evaluateBalance('fiat_pool', treasury.fiatPool.address, treasury.fiatPool.usdcBalance, minUsdc));
    }
  }
  if (minXlm != null) {
    pending.push(evaluateXlmBalance('platform_xlm', treasury.platformAddress, treasury.xlmBalance, minXlm));
  }
  await Promise.all(pending);
}

export function startTreasuryMonitor() {
  if (
    (config.alerting.treasuryMinUsdc == null && config.alerting.treasuryMinXlm == null) ||
    !isAlertingConfigured()
  ) {
    return null;
  }
  const run = () => checkTreasuryBalance().catch((err) => logger.warn({ err }, 'treasury balance check failed'));
  run();
  const timer = setInterval(run, config.alerting.treasuryIntervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
