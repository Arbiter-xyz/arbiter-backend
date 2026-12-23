import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import {
  workerShareStroops,
  recordWorkerCredits,
  recordWorkerWithdrawal,
  getWorkerCredits,
  getWorkerWithdrawals,
  getWorkerEarningYears,
  getEarnersForYear,
  yearOf,
} from '../src/earnings.js';

// #300 — earnings.js is the platform-fee-split arithmetic and the
// per-worker credit ledger that taxReport.js and auto-withdraw read from,
// but it had no test file at all. The store is the real in-memory store
// (REDIS_URL is unset in tests), same as autoWithdraw.test.js; each test
// uses fresh worker ids so the shared store never leaks between tests.

const worker = () => `G${randomUUID().replaceAll('-', '')}`;
// Mid-year, midday UTC: safely inside 2026 in every tax timezone.
const CREDITED_AT = Date.UTC(2026, 5, 15, 12, 0, 0);

// ---------------------------------------------------------------------------
// workerShareStroops — 20% platform fee, remainder split evenly
// ---------------------------------------------------------------------------

test('workerShareStroops takes the 20% platform fee, then splits evenly', () => {
  assert.equal(workerShareStroops(1_000_000n, 1), 800_000n);
  assert.equal(workerShareStroops(1_000_000n, 4), 200_000n);
  assert.equal(workerShareStroops('1000000', 2), 400_000n);
});

test('workerShareStroops truncates like the contract i128 arithmetic', () => {
  // Fee is floor(101 * 2000 / 10000) = 20, net 81, split 2 ways = 40 each;
  // the leftover stroop stays in the contract, never credited.
  assert.equal(workerShareStroops(101n, 2), 40n);
  // Fee truncates to 0 below 5 stroops, so the whole amount is the net.
  assert.equal(workerShareStroops(4n, 1), 4n);
  assert.equal(workerShareStroops(5n, 1), 4n);
});

test('workerShareStroops returns 0n when there is nothing to split', () => {
  assert.equal(workerShareStroops(1_000_000n, 0), 0n);
  assert.equal(workerShareStroops(0n, 3), 0n);
  // Net 1 stroop split 2 ways truncates to a zero share.
  assert.equal(workerShareStroops(1n, 2), 0n);
});

test('workerShareStroops stays exact beyond Number.MAX_SAFE_INTEGER', () => {
  const amount = 123_456_789_012_345_678n;
  const fee = (amount * 2000n) / 10_000n;
  assert.equal(workerShareStroops(amount, 3), (amount - fee) / 3n);
});

// ---------------------------------------------------------------------------
// yearOf — calendar year in the configured tax timezone
// ---------------------------------------------------------------------------

test('yearOf buckets by calendar year in the given timezone', () => {
  const newYearUtc = Date.UTC(2026, 0, 1, 0, 30, 0);
  assert.equal(yearOf(newYearUtc, 'UTC'), 2026);
  // Still Dec 31, 2025 in New York at that instant.
  assert.equal(yearOf(newYearUtc, 'America/New_York'), 2025);
  assert.equal(yearOf(newYearUtc, 'Asia/Jakarta'), 2026);
  assert.equal(yearOf(Date.UTC(2026, 11, 31, 23, 59, 59), 'UTC'), 2026);
});

// ---------------------------------------------------------------------------
// recordWorkerCredits / getWorkerCredits
// ---------------------------------------------------------------------------

test('recordWorkerCredits records one fee-split credit per matching worker', async () => {
  const a = worker();
  const b = worker();
  await recordWorkerCredits('q-credits-1', [a, b], 1_000_000n, 'txhash1', CREDITED_AT);

  for (const id of [a, b]) {
    const credits = await getWorkerCredits(id, 2026);
    assert.equal(credits.length, 1);
    assert.deepEqual(credits[0], {
      questionId: 'q-credits-1',
      amountStroops: '400000',
      grossQuestionStroops: '1000000',
      matchingWorkers: 2,
      payoutTx: 'txhash1',
      creditedAt: CREDITED_AT,
    });
  }
});

test('recordWorkerCredits is idempotent per (worker, questionId)', async () => {
  const a = worker();
  await recordWorkerCredits('q-credits-2', [a], 500_000n, 'txhash2', CREDITED_AT);
  // A re-driven settlement for the same question must not double-count,
  // even if it arrives with a different payout tx.
  await recordWorkerCredits('q-credits-2', [a], 500_000n, 'txhash2-retry', CREDITED_AT);

  const credits = await getWorkerCredits(a, 2026);
  assert.equal(credits.length, 1);
  assert.equal(credits[0].amountStroops, '400000');
  assert.equal(credits[0].payoutTx, 'txhash2');
});

test('recordWorkerCredits keeps separate questions as separate credits', async () => {
  const a = worker();
  await recordWorkerCredits('q-credits-3a', [a], 100_000n, null, CREDITED_AT);
  await recordWorkerCredits('q-credits-3b', [a], 200_000n, null, CREDITED_AT);

  const credits = await getWorkerCredits(a, 2026);
  assert.equal(credits.length, 2);
  const byQuestion = new Map(credits.map((c) => [c.questionId, c]));
  assert.equal(byQuestion.get('q-credits-3a').amountStroops, '80000');
  assert.equal(byQuestion.get('q-credits-3b').amountStroops, '160000');
  // A missing payout tx is stored as null, not undefined.
  assert.equal(byQuestion.get('q-credits-3a').payoutTx, null);
});

test('recordWorkerCredits records nothing when the share is zero', async () => {
  const a = worker();
  // No matching workers at all.
  await recordWorkerCredits('q-credits-4', [], 1_000_000n, 'tx', CREDITED_AT);
  // Net 1 stroop split 2 ways truncates to a zero share.
  await recordWorkerCredits('q-credits-5', [a, worker()], 1n, 'tx', CREDITED_AT);

  assert.deepEqual(await getWorkerCredits(a, 2026), []);
  assert.deepEqual(await getWorkerEarningYears(a), []);
});

// ---------------------------------------------------------------------------
// recordWorkerWithdrawal / getWorkerWithdrawals
// ---------------------------------------------------------------------------

test('recordWorkerWithdrawal records a withdrawal with its defaults', async () => {
  const a = worker();
  await recordWorkerWithdrawal(a, { amountStroops: 123_456n, txHash: 'wtx1' }, CREDITED_AT);

  const withdrawals = await getWorkerWithdrawals(a, 2026);
  assert.equal(withdrawals.length, 1);
  assert.deepEqual(withdrawals[0], {
    txHash: 'wtx1',
    amountStroops: '123456',
    beneficiaryAddress: null,
    auto: false,
    withdrawnAt: CREDITED_AT,
  });
});

test('recordWorkerWithdrawal is idempotent per txHash and keeps auto/beneficiary', async () => {
  const a = worker();
  const entry = { amountStroops: '5000', txHash: 'wtx2', beneficiaryAddress: 'GBENEFICIARY', auto: true };
  await recordWorkerWithdrawal(a, entry, CREDITED_AT);
  await recordWorkerWithdrawal(a, entry, CREDITED_AT);

  const withdrawals = await getWorkerWithdrawals(a, 2026);
  assert.equal(withdrawals.length, 1);
  assert.equal(withdrawals[0].beneficiaryAddress, 'GBENEFICIARY');
  assert.equal(withdrawals[0].auto, true);
});

// ---------------------------------------------------------------------------
// Year / earner indexes
// ---------------------------------------------------------------------------

test('credits and withdrawals index the worker year and the year earners', async () => {
  const a = worker();
  await recordWorkerCredits('q-index-1', [a], 100_000n, 'tx', Date.UTC(2025, 5, 15, 12, 0, 0));
  await recordWorkerWithdrawal(a, { amountStroops: 1n, txHash: 'wtx-index' }, CREDITED_AT);

  assert.deepEqual(await getWorkerEarningYears(a), [2025, 2026]);
  assert.ok((await getEarnersForYear(2025)).includes(a));
  assert.ok((await getEarnersForYear(2026)).includes(a));
  // The 2025 credit is not visible under 2026 and vice versa.
  assert.equal((await getWorkerCredits(a, 2025)).length, 1);
  assert.equal((await getWorkerCredits(a, 2026)).length, 0);
});

test('unknown workers read back empty', async () => {
  const a = worker();
  assert.deepEqual(await getWorkerCredits(a, 2026), []);
  assert.deepEqual(await getWorkerWithdrawals(a, 2026), []);
  assert.deepEqual(await getWorkerEarningYears(a), []);
});
