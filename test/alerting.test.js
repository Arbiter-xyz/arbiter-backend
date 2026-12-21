import test from 'node:test';
import assert from 'node:assert/strict';

import { config } from '../src/config.js';
import {
  raiseAlert,
  checkTreasuryBalance,
  startTreasuryMonitor,
} from '../src/alerting.js';

// config.alerting is deliberately not frozen (see config.js) so tests can
// re-point the webhook / thresholds / cooldown; always restore afterwards.
async function withAlerting(overrides, fn) {
  const original = { ...config.alerting };
  Object.assign(config.alerting, overrides);
  try {
    return await fn();
  } finally {
    Object.assign(config.alerting, original);
  }
}

function captureFetch() {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts, body: JSON.parse(opts.body) });
    return { ok: true, status: 200 };
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('raiseAlert is a no-op when no webhook URL is configured', async () => {
  const cap = captureFetch();
  try {
    await withAlerting({ webhookUrl: '' }, () => raiseAlert('noop_key', 'summary', { a: 1 }));
    assert.equal(cap.calls.length, 0);
  } finally {
    cap.restore();
  }
});

test('raiseAlert posts a payload when configured', async () => {
  const cap = captureFetch();
  try {
    await withAlerting(
      { webhookUrl: 'https://example.test/hook', alertCooldownMs: 0 },
      () => raiseAlert('payload_key', 'summary', { a: 1 }),
    );
    assert.equal(cap.calls.length, 1);
    assert.equal(cap.calls[0].url, 'https://example.test/hook');
    assert.equal(cap.calls[0].opts.method, 'POST');
    assert.equal(cap.calls[0].body.key, 'payload_key');
    assert.equal(cap.calls[0].body.summary, 'summary');
    assert.deepEqual(cap.calls[0].body.details, { a: 1 });
  } finally {
    cap.restore();
  }
});

// #639 acceptance: two raiseAlert calls with the same key inside the
// cooldown deliver once; the next one after the cooldown carries
// suppressedAlerts: 1.
test('raiseAlert throttles repeats within the cooldown and reports suppressedAlerts after it', async () => {
  const cap = captureFetch();
  try {
    await withAlerting(
      { webhookUrl: 'https://example.test/hook', alertCooldownMs: 60 },
      async () => {
        await raiseAlert('throttle_key', 'first');
        await raiseAlert('throttle_key', 'repeat inside cooldown');
        assert.equal(cap.calls.length, 1);
        assert.equal(cap.calls[0].body.details.suppressedAlerts, undefined);

        // A different key is not throttled by another key's cooldown.
        await raiseAlert('throttle_other_key', 'unrelated');
        assert.equal(cap.calls.length, 2);

        await sleep(90);
        await raiseAlert('throttle_key', 'after cooldown');
        assert.equal(cap.calls.length, 3);
        assert.equal(cap.calls[2].body.key, 'throttle_key');
        assert.equal(cap.calls[2].body.details.suppressedAlerts, 1);
      },
    );
  } finally {
    cap.restore();
  }
});

function treasury({ usdcBalance, fiatUsdcBalance = null }) {
  return async () => ({
    configured: true,
    platformAddress: 'GPLATFORM',
    usdcBalance,
    xlmBalance: 100,
    fiatPool:
      fiatUsdcBalance == null
        ? null
        : { address: 'GFIATPOOL', usdcBalance: fiatUsdcBalance, xlmBalance: 100 },
  });
}

test('crossing below threshold alerts once, staying low does not re-alert, recovery resets', async () => {
  const cap = captureFetch();
  try {
    // alertCooldownMs: 0 isolates the edge-trigger from the per-key
    // throttle, which is covered by its own test above.
    await withAlerting(
      {
        webhookUrl: 'https://example.test/hook',
        alertCooldownMs: 0,
        treasuryMinUsdc: 50,
        treasuryMinXlm: null,
      },
      async () => {
        await checkTreasuryBalance({ getTreasury: treasury({ usdcBalance: 100 }) });
        assert.equal(cap.calls.length, 0);

        await checkTreasuryBalance({ getTreasury: treasury({ usdcBalance: 40 }) });
        assert.equal(cap.calls.length, 1);
        assert.equal(cap.calls[0].body.key, 'treasury_low_balance');

        await checkTreasuryBalance({ getTreasury: treasury({ usdcBalance: 30 }) });
        assert.equal(cap.calls.length, 1);

        await checkTreasuryBalance({ getTreasury: treasury({ usdcBalance: 80 }) });
        assert.equal(cap.calls.length, 1);

        // Low again after recovery is a new crossing.
        await checkTreasuryBalance({ getTreasury: treasury({ usdcBalance: 40 }) });
        assert.equal(cap.calls.length, 2);

        // Reset the label so other tests start from a healthy state.
        await checkTreasuryBalance({ getTreasury: treasury({ usdcBalance: 100 }) });
        assert.equal(cap.calls.length, 2);
      },
    );
  } finally {
    cap.restore();
  }
});

test('platform and fiat-pool states are tracked independently', async () => {
  const cap = captureFetch();
  try {
    await withAlerting(
      {
        webhookUrl: 'https://example.test/hook',
        alertCooldownMs: 0,
        treasuryMinUsdc: 50,
        treasuryMinXlm: null,
      },
      async () => {
        // Platform low, fiat pool healthy: one alert.
        await checkTreasuryBalance({
          getTreasury: treasury({ usdcBalance: 40, fiatUsdcBalance: 100 }),
        });
        assert.equal(cap.calls.length, 1);
        assert.equal(cap.calls[0].body.details.account, 'platform');

        // Fiat pool crossing alerts independently even though the platform
        // is already low.
        await checkTreasuryBalance({
          getTreasury: treasury({ usdcBalance: 40, fiatUsdcBalance: 10 }),
        });
        assert.equal(cap.calls.length, 2);
        assert.equal(cap.calls[1].body.details.account, 'fiat_pool');

        // Both staying low: no re-alert.
        await checkTreasuryBalance({
          getTreasury: treasury({ usdcBalance: 35, fiatUsdcBalance: 10 }),
        });
        assert.equal(cap.calls.length, 2);

        // Reset both labels so other tests start from a healthy state.
        await checkTreasuryBalance({
          getTreasury: treasury({ usdcBalance: 100, fiatUsdcBalance: 100 }),
        });
        assert.equal(cap.calls.length, 2);
      },
    );
  } finally {
    cap.restore();
  }
});

test('startTreasuryMonitor returns null when unconfigured', async () => {
  await withAlerting({ webhookUrl: '', treasuryMinUsdc: null, treasuryMinXlm: null }, () => {
    assert.equal(startTreasuryMonitor(), null);
  });
});
