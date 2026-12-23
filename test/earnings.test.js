import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  yearOf,
  workerShareStroops,
  recordWorkerCredits,
  recordWorkerWithdrawal,
  getWorkerCredits,
  getWorkerWithdrawals,
  getWorkerEarningYears,
  getEarnersForYear,
} from '../src/earnings.js';

let seq = 0;
function uniqueId(prefix) {
  seq += 1;
  return `${prefix}-${Date.now()}-${seq}`;
}

describe('workerShareStroops', () => {
  test('deducts 20% platform fee (2000 bps) and splits evenly across matching workers', () => {
    // 1_000_000 stroops -> 200_000 fee -> 800_000 net
    assert.equal(workerShareStroops(1_000_000, 1), 800_000n);
    assert.equal(workerShareStroops(1_000_000, 2), 400_000n);
    assert.equal(workerShareStroops('1000000', 4), 200_000n);
    assert.equal(workerShareStroops(10_000_000n, 5), 1_600_000n);
  });

  test('matches Soroban i128 truncating integer division (remainder stroops stay in contract)', () => {
    // 100 -> fee = 20, net = 80, 80 / 3 = 26 (2 stroops remain in contract)
    assert.equal(workerShareStroops(100, 3), 26n);
    // 1001 -> fee = (1001 * 2000) / 10000 = 200, net = 801, 801 / 2 = 400 (1 stroop remainder)
    assert.equal(workerShareStroops(1001, 2), 400n);
    // 1 -> fee = 0, net = 1, 1 / 2 = 0
    assert.equal(workerShareStroops(1, 2), 0n);
    // Large BigInt beyond Number.MAX_SAFE_INTEGER
    const large = 100_000_000_000_000_000_000n;
    assert.equal(workerShareStroops(large, 4), 20_000_000_000_000_000_000n);
  });

  test('returns 0n for zero, missing, or negative matchingCount or amountStroops', () => {
    assert.equal(workerShareStroops(1_000_000, 0), 0n);
    assert.equal(workerShareStroops(1_000_000, -2), 0n);
    assert.equal(workerShareStroops(1_000_000, null), 0n);
    assert.equal(workerShareStroops(0, 2), 0n);
    assert.equal(workerShareStroops(-500_000, 2), 0n);
  });
});

describe('yearOf', () => {
  test('buckets timestamps into calendar year according to the given IANA timezone', () => {
    // 2026-12-31 23:30 PST is 2027-01-01 07:30 UTC
    const boundary = Date.parse('2026-12-31T23:30:00-08:00');
    assert.equal(yearOf(boundary, 'America/Los_Angeles'), 2026);
    assert.equal(yearOf(boundary, 'UTC'), 2027);
    assert.equal(yearOf(boundary, 'Asia/Tokyo'), 2027);
  });
});

describe('recordWorkerCredits & queries', () => {
  test('records per-worker shares with metadata and indexes years and earners', async () => {
    const w1 = uniqueId('earn-w1');
    const w2 = uniqueId('earn-w2');
    const qid = uniqueId('q');
    const creditedAt = Date.parse('2026-07-15T12:00:00Z');

    await recordWorkerCredits(qid, [w1, w2], 1_000_000, 'tx-hash-1', creditedAt);

    const w1Credits = await getWorkerCredits(w1, 2026);
    const w2Credits = await getWorkerCredits(w2, 2026);

    assert.equal(w1Credits.length, 1);
    assert.equal(w2Credits.length, 1);
    assert.deepEqual(w1Credits[0], {
      questionId: qid,
      amountStroops: '400000',
      grossQuestionStroops: '1000000',
      matchingWorkers: 2,
      payoutTx: 'tx-hash-1',
      creditedAt,
    });
    assert.equal(w2Credits[0].amountStroops, '400000');

    assert.deepEqual(await getWorkerEarningYears(w1), [2026]);
    const earners = await getEarnersForYear(2026);
    assert.ok(earners.includes(w1));
    assert.ok(earners.includes(w2));
  });

  test('is a no-op when share is 0n (empty worker list or tiny/zero amount)', async () => {
    const w = uniqueId('earn-zero');
    const ts = Date.parse('2026-03-01T00:00:00Z');

    await recordWorkerCredits(uniqueId('q-empty'), [], 1_000_000, 'tx-0', ts);
    await recordWorkerCredits(uniqueId('q-zero'), [w], 0, 'tx-0', ts);
    await recordWorkerCredits(uniqueId('q-dust'), [w], 1, 'tx-0', ts); // 1 stroop split across 1 -> 1n, try 2 workers:
    const w2 = uniqueId('earn-dust2');
    await recordWorkerCredits(uniqueId('q-dust-2'), [w2, uniqueId('earn-dust3')], 1, 'tx-0', ts);

    assert.deepEqual(await getWorkerCredits(w2, 2026), []);
    assert.deepEqual(await getWorkerEarningYears(w2), []);
  });

  test('is idempotent per (workerId, questionId) even under concurrent re-driven settlements', async () => {
    const w = uniqueId('earn-idem');
    const qid = uniqueId('q-idem');
    const ts = Date.parse('2026-08-01T00:00:00Z');

    await Promise.all([
      recordWorkerCredits(qid, [w], 500_000, 'tx-a', ts),
      recordWorkerCredits(qid, [w], 500_000, 'tx-a', ts),
      recordWorkerCredits(qid, [w], 500_000, 'tx-a', ts),
    ]);

    const credits = await getWorkerCredits(w, 2026);
    assert.equal(credits.length, 1);
    assert.equal(credits[0].amountStroops, '400000');
  });

  test('preserves all credits under concurrent settlements for distinct questions', async () => {
    const w = uniqueId('earn-conc');
    const ts = Date.parse('2026-09-01T00:00:00Z');
    const qids = [uniqueId('qc1'), uniqueId('qc2'), uniqueId('qc3'), uniqueId('qc4')];

    await Promise.all(qids.map((qid) => recordWorkerCredits(qid, [w], 100_000, `tx-${qid}`, ts)));

    const credits = await getWorkerCredits(w, 2026);
    assert.deepEqual(
      credits.map((c) => c.questionId).sort(),
      [...qids].sort(),
    );
  });

  test('buckets credits across multiple years and returns sorted numeric earning years', async () => {
    const w = uniqueId('earn-years');
    await recordWorkerCredits(uniqueId('q-2026'), [w], 100_000, null, Date.parse('2026-04-01T00:00:00Z'));
    await recordWorkerCredits(uniqueId('q-2024'), [w], 200_000, 'tx-24', Date.parse('2024-11-01T00:00:00Z'));
    await recordWorkerCredits(uniqueId('q-2025'), [w], 300_000, 'tx-25', Date.parse('2025-06-01T00:00:00Z'));

    assert.deepEqual(await getWorkerEarningYears(w), [2024, 2025, 2026]);
    assert.equal((await getWorkerCredits(w, 2024))[0].amountStroops, '160000');
    assert.equal((await getWorkerCredits(w, 2025))[0].amountStroops, '240000');
    assert.equal((await getWorkerCredits(w, 2026))[0].payoutTx, null);
  });
});

describe('recordWorkerWithdrawal & getWorkerWithdrawals', () => {
  test('records withdrawals idempotently by txHash and indexes worker years and earners', async () => {
    const w = uniqueId('earn-wd');
    const withdrawnAt = Date.parse('2025-12-20T15:00:00Z');

    await recordWorkerWithdrawal(
      w,
      {
        amountStroops: 750_000,
        txHash: 'wd-tx-1',
        beneficiaryAddress: 'GBENEFICIARY',
        auto: true,
      },
      withdrawnAt,
    );
    // Duplicate replay with same txHash is ignored
    await recordWorkerWithdrawal(
      w,
      {
        amountStroops: 750_000,
        txHash: 'wd-tx-1',
        beneficiaryAddress: 'GBENEFICIARY',
        auto: true,
      },
      withdrawnAt,
    );

    const withdrawals = await getWorkerWithdrawals(w, 2025);
    assert.equal(withdrawals.length, 1);
    assert.deepEqual(withdrawals[0], {
      txHash: 'wd-tx-1',
      amountStroops: '750000',
      beneficiaryAddress: 'GBENEFICIARY',
      auto: true,
      withdrawnAt,
    });

    assert.deepEqual(await getWorkerEarningYears(w), [2025]);
    assert.ok((await getEarnersForYear(2025)).includes(w));
  });
});
