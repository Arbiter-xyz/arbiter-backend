import test from 'node:test';
import assert from 'node:assert/strict';
import { submitApiKeyQuestion } from '../src/apiKeyAsk.js';

function harness({ settleThrowsOnce = false } = {}) {
  const pending = new Map();
  const calls = [];
  const log = { error: (...args) => calls.push(args) };
  let throwsLeft = settleThrowsOnce ? 1 : 0;
  const store = {
    async hdel(key, field) {
      if (throwsLeft > 0) {
        throwsLeft -= 1;
        throw new Error('redis hdel failed');
      }
      return pending.delete(`${key}:${field}`);
    },
    async incrBy() {},
  };
  const settleReservation = async (account, reserved, actual, questionId) => {
    calls.push(['settle', account, reserved, actual, questionId]);
    const claimed = await store.hdel('pending', questionId);
    if (!claimed) return false;
    if (reserved - actual > 0) await store.incrBy(`credit:${account}`, reserved - actual);
    return true;
  };
  return { pending, calls, log, store, settleReservation };
}

const deps = (h, overrides = {}) => ({
  settleReservation: h.settleReservation,
  log: h.log,
  accountId: 'acct_1',
  maxStroops: 100,
  questionId: 'q1',
  question: 'will it rain?',
  tier: 'instant',
  category: 'weather',
  consensusRule: 'majority',
  fiatPoolAddress: 'GPOOL',
  ...overrides,
});

test('a settleReservation failure after a successful charge still returns 202 without an inline refund (#730)', async () => {
  const h = harness({ settleThrowsOnce: true });
  h.pending.set('pending:q1', { accountId: 'acct_1' });
  let askCalls = 0;
  const outcome = await submitApiKeyQuestion(deps(h, {
    askMetered: async () => {
      askCalls += 1;
      return { jobId: 'job1', amountStroops: '60' };
    },
  }));

  assert.equal(outcome.status, 202);
  assert.deepEqual(outcome.body, { jobId: 'job1', amountStroops: '60', statusUrl: '/oracle/job1' });
  assert.equal(askCalls, 1);
  assert.deepEqual(h.calls.filter((c) => c[0] === 'settle'), [['settle', 'acct_1', 100, 60, 'q1']]);
  assert.equal(h.pending.has('pending:q1'), true, 'the pending reservation stays for the sweeper');
  assert.ok(h.calls.some((c) => c[0] !== 'settle'), 'the failure is logged');
});

test('an askMetered failure still refunds in full and returns 503 (#730)', async () => {
  const h = harness();
  h.pending.set('pending:q1', { accountId: 'acct_1' });
  const outcome = await submitApiKeyQuestion(deps(h, {
    askMetered: async () => {
      throw new Error('pool empty');
    },
  }));

  assert.equal(outcome.status, 503);
  assert.match(outcome.body.error, /try again shortly/);
  assert.deepEqual(h.calls.filter((c) => c[0] === 'settle'), [['settle', 'acct_1', 100, 0, 'q1']]);
  assert.equal(h.pending.has('pending:q1'), false);
});
