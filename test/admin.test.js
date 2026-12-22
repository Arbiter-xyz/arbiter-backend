import test from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { requireAdmin } from '../src/adminAuth.js';
import { listTransactions, listWorkers, listPayers, getFeeRevenue, provisionAccount } from '../src/admin.js';
import { store } from '../src/store.js';
import { createJob } from '../src/jobs.js';
import { recordOutcome } from '../src/dispatch.js';
import { recordPayerQuestion } from '../src/payerIndex.js';
import { config } from '../src/config.js';
import * as admin from '../src/admin.js';
import * as alerting from '../src/alerting.js';

function uniqueId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

test('requireAdmin fails closed (503) when ADMIN_TOKEN is unset', () => {
  // No admin-test-env.js import in this file — config.admin.token is '',
  // matching this repo's default .env (see backend/.env.example).
  let statusCode = null;
  let nextCalled = false;
  const req = { get: () => undefined };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json() {
      return this;
    },
  };
  requireAdmin(req, res, () => {
    nextCalled = true;
  });
  assert.equal(statusCode, 503);
  assert.equal(nextCalled, false);
});

test('listTransactions surfaces a created job by questionId', async () => {
  const questionId = uniqueId('q');
  await createJob(questionId, { amountStroops: '1000000', payer: 'GPAYER' });

  const { transactions } = await listTransactions({ limit: 200 });
  const row = transactions.find((t) => t.questionId === questionId);
  assert.ok(row, 'created job should appear in listTransactions');
  assert.equal(row.status, 'awaiting_workers');
  assert.equal(row.amountStroops, '1000000');
});

test('listWorkers reports reputation for a non-address workerId without touching the chain', async () => {
  const workerId = uniqueId('worker');
  await recordOutcome(workerId, true);
  await recordOutcome(workerId, false);

  const workers = await listWorkers();
  const row = workers.find((w) => w.workerId === workerId);
  assert.ok(row, 'worker with a recorded outcome should appear in listWorkers');
  assert.equal(row.totalAnswers, 2);
  assert.equal(row.matched, 1);
  assert.equal(row.matchRatio, 0.5);
  assert.equal(row.stake, '0.0000000'); // non-address id: chain reads are skipped, defaults to 0
});

test('listWorkers treats a 56-char G-prefixed but invalid-checksum id as a non-address', async () => {
  // 56 chars, starts with 'G', but not a valid base32/checksum Ed25519 public key.
  const pseudoAddress = `G${'A'.repeat(55)}`;
  assert.equal(pseudoAddress.length, 56);
  assert.ok(pseudoAddress.startsWith('G'));

  await recordOutcome(pseudoAddress, true);

  const workers = await listWorkers();
  const row = workers.find((w) => w.workerId === pseudoAddress);
  assert.ok(row, 'worker with a recorded outcome should appear in listWorkers');
  assert.equal(row.totalAnswers, 1);
  assert.equal(row.matched, 1);
  // Invalid checksum: StrKey.isValidEd25519PublicKey() is false, so the
  // on-chain stake read is skipped and defaults to 0 rather than being
  // attempted and silently swallowed by the surrounding .catch(() => 0n).
  assert.equal(row.stake, '0.0000000');
});

test('listPayers aggregates a payer\'s tracked questions', async () => {
  const payerAddress = uniqueId('GPAYER');
  const questionId = uniqueId('q');
  await createJob(questionId, { amountStroops: '2000000', status: 'settled', outcome: 'resolved' });
  await recordPayerQuestion(payerAddress, questionId);

  const payers = await listPayers();
  const row = payers.find((p) => p.payerAddress === payerAddress);
  assert.ok(row, 'payer should appear in listPayers');
  assert.equal(row.totalTracked, 1);
  assert.equal(row.settled, 1);
});

test('listPayers paginates the tracked payer index', async () => {
  const payerAddresses = [];
  for (let i = 0; i < 5; i += 1) {
    const payerAddress = uniqueId('GPAYER-page');
    const questionId = uniqueId('q');
    await createJob(questionId, { amountStroops: '1000000' });
    await recordPayerQuestion(payerAddress, questionId);
    payerAddresses.push(payerAddress);
  }

  const page = await listPayers({ limit: 2, offset: 0 });
  assert.ok(Array.isArray(page), 'listPayers should return an array');
  assert.ok(page.length <= 2, `expected at most 2 payers, got ${page.length}`);
  for (const row of page) {
    assert.ok(payerAddresses.includes(row.payerAddress), `unexpected payer ${row.payerAddress} in page`);
  }
});

test('getFeeRevenue sums the platform\'s 20% cut only over settled+resolved jobs', async () => {
  const resolvedId = uniqueId('q-resolved');
  const refundedId = uniqueId('q-refunded');
  const pendingId = uniqueId('q-pending');

  // 10_000_000 stroops = 1 USDC (7 decimals); 20% platform cut = 0.2 USDC.
  await createJob(resolvedId, { amountStroops: '10000000', status: 'settled', outcome: 'resolved' });
  await createJob(refundedId, { amountStroops: '10000000', status: 'settled', outcome: 'refunded' }); // excluded
  await createJob(pendingId, { amountStroops: '10000000' }); // still awaiting_workers, excluded

  // Cumulative across the whole known-job index (shared with other tests in
  // this file), so assert a floor rather than an exact total.
  const { resolvedCount, totalFeeRevenue } = await getFeeRevenue();
  assert.ok(resolvedCount >= 1);
  assert.ok(Number(totalFeeRevenue) >= 0.2 - 1e-6, `expected at least ~0.2 USDC of fee revenue, got ${totalFeeRevenue}`);
});

test('checkTreasuryBalance warns and raises one treasury_unreadable alert when the fiat pool cannot be read', async (t) => {
  const originalMinUsdc = config.alerting.treasuryMinUsdc;
  const originalFiatPoolAddress = config.billing.fiatPoolAddress;
  const originalPlatformAddress = config.platformAddress;

  config.alerting.treasuryMinUsdc = 10;
  config.billing.fiatPoolAddress = 'GFIATPOOL';
  config.platformAddress = 'GPLATFORM';

  const fiatPoolAddress = config.billing.fiatPoolAddress;
  const getTreasuryStub = mock.method(admin, 'getTreasury', async () => ({
    configured: true,
    platformAddress: config.platformAddress,
    usdcBalance: 100,
    fiatPool: { address: fiatPoolAddress, error: 'Horizon 503' },
  }));
  const alertStub = mock.method(alerting, 'sendAlert', async () => {});
  const warnStub = mock.method(console, 'warn', () => {});

  t.after(() => {
    getTreasuryStub.mock.restore();
    alertStub.mock.restore();
    warnStub.mock.restore();
    config.alerting.treasuryMinUsdc = originalMinUsdc;
    config.billing.fiatPoolAddress = originalFiatPoolAddress;
    config.platformAddress = originalPlatformAddress;
  });

  // First call: state change -> one warning + one alert.
  await alerting.checkTreasuryBalance();

  const unreadableAlerts = () =>
    alertStub.mock.calls.filter((call) => call.arguments[0]?.type === 'treasury_unreadable');
  const unreadableWarnings = () =>
    warnStub.mock.calls.filter((call) => String(call.arguments[0]).includes('fiat'));

  assert.equal(unreadableAlerts().length, 1, 'expected exactly one treasury_unreadable alert');
  assert.equal(unreadableWarnings().length, 1, 'expected exactly one warning about the fiat pool');
  assert.equal(unreadableAlerts()[0].arguments[0].address, fiatPoolAddress);

  // Second call while the state persists: no re-raise, no extra warning.
  await alerting.checkTreasuryBalance();
  assert.equal(unreadableAlerts().length, 1, 'alert should not be re-raised while unreadable');
  assert.equal(unreadableWarnings().length, 1, 'warning should not be repeated while unreadable');
});

// --- #642: provisionAccount must return the one-time key and credit safely ---
test('provisionAccount returns a non-empty apiKey', async () => {
  const result = await provisionAccount();
  assert.ok(result.accountId);
  assert.equal(typeof result.apiKey, 'string');
  assert.ok(result.apiKey.length > 0);
});

test('provisionAccount({ creditUsdc: 5 }) credits 50,000,000 stroops without throwing', async () => {
  const result = await provisionAccount({ creditUsdc: 5 });
  assert.ok(result.apiKey);
  assert.equal(Number(await store.get(`credit:${result.accountId}`)), 50_000_000);
});
