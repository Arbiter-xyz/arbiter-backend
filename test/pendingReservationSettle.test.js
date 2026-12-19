import test from 'node:test';
import assert from 'node:assert/strict';

import {
  reserveCredit,
  settleReservation,
  getCreditBalanceStroops,
  reconcilePendingReservations,
  getPendingReservations,
} from '../src/billing.js';
import { createJob } from '../src/jobs.js';
import { store } from '../src/store.js';

// The settle-after-charge contract behind POST /oracle's split try (#730):
// once askMetered() succeeded, a settleReservation() failure must leave the
// durable pending reservation in place for the sweep — no inline refund —
// because the question is already live and the client has been answered 202
// (a refund + 503 there would charge a retrying client twice).
//
// Lives here rather than in billing.test.js because that file is red on
// main for unrelated reasons (missing imports from a bad merge).

function uniqueId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

const SWEEP_MIN_AGE_MS = 15 * 60 * 1000;
const afterMinAge = () => Date.now() + SWEEP_MIN_AGE_MS + 1;

async function fundedAccount(stroops) {
  const accountId = uniqueId('acct');
  await store.incrBy(`credit:${accountId}`, stroops);
  return accountId;
}

async function pendingFor(accountId) {
  return (await getPendingReservations()).filter((r) => r.accountId === accountId);
}

test('settleReservation failing once after a successful charge leaves the reservation for the sweep (#730)', async () => {
  const accountId = await fundedAccount(100_000_000);
  const questionId = uniqueId('q');
  await reserveCredit(accountId, 50_000_000, questionId);
  // askMetered() charged 30_000_000 and opened the job, then the store
  // blipped while settleReservation() tried to claim the record — the exact
  // scenario where the route must answer 202 instead of refunding and 503.
  await createJob(questionId, { amountStroops: '30000000', payer: 'GDPOOL' });

  const originalHdel = store.hdel;
  let threw = false;
  store.hdel = async (...args) => {
    if (!threw) {
      threw = true;
      throw new Error('redis went away');
    }
    return originalHdel.apply(store, args);
  };
  try {
    await assert.rejects(() => settleReservation(accountId, 50_000_000, 30_000_000, questionId), /redis went away/);
  } finally {
    store.hdel = originalHdel;
  }

  // No inline refund: the ceiling stays reserved and the durable record is
  // intact, which is what makes answering 202 (instead of 503 + retry)
  // safe — the retry would have charged the customer a second time.
  assert.equal(await getCreditBalanceStroops(accountId), 50_000_000);
  assert.equal((await pendingFor(accountId)).length, 1);

  // The sweep settles it against the job's real charge once the store recovers.
  await reconcilePendingReservations({ now: afterMinAge(), minAgeMs: SWEEP_MIN_AGE_MS });
  assert.equal(await getCreditBalanceStroops(accountId), 70_000_000, 'charged only what the job actually cost');
  assert.deepEqual(await pendingFor(accountId), []);
});

test('an askMetered-style failure path still refunds in full via settleReservation(..., 0) (#730)', async () => {
  const accountId = await fundedAccount(100_000_000);
  const questionId = uniqueId('q');
  await reserveCredit(accountId, 50_000_000, questionId);

  // The route's first catch calls exactly this when askMetered() throws —
  // behaviour unchanged by #730, pinned here so the split cannot drift.
  await settleReservation(accountId, 50_000_000, 0, questionId);
  assert.equal(await getCreditBalanceStroops(accountId), 100_000_000, 'full refund');
  assert.deepEqual(await pendingFor(accountId), []);
});
