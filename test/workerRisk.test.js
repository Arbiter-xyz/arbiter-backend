import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

// No admin-test-env.js import: config.admin.tokens is empty here, so this
// file exercises the "admin console not configured" (503) path.
// workerRiskRoutes.test.js covers the configured-token (401/200) paths.
import { requireAdmin } from '../src/adminAuth.js';
import { computeWorkerRiskScore, DEFAULT_RISK_THRESHOLDS, mountWorkerRiskRoutes } from '../src/workerRisk.js';
import { getWorkerRisk } from '../src/admin.js';
import {
  recordOutcome,
  registerWorker,
  unregisterWorker,
  registerCollector,
  clearCollector,
  submitAnswer,
  getWorkerSession,
} from '../src/dispatch.js';
import { config } from '../src/config.js';

const NOW = Date.parse('2026-06-01T12:00:00.000Z');
const HOUR = 3_600_000;
const BASE = { minAnswers: 5, minMatchRatio: 0.2, minStakeStroops: 0n, now: NOW };

const uniqueId = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

// ---------------------------------------------------------------------------
// computeWorkerRiskScore (pure)
// ---------------------------------------------------------------------------

test('a brand-new worker with no session is insufficient_data, never flagged', () => {
  const r = computeWorkerRiskScore({ ...BASE, reputation: { matched: 0, total: 0 } });
  assert.equal(r.score, null);
  assert.equal(r.level, 'insufficient_data');
  assert.equal(r.flagged, false);
  assert.equal(r.confidence, 0);
  assert.equal(r.signals.matchRatio.risk, null);
  assert.equal(r.signals.stake.risk, null);
  assert.equal(r.signals.velocity.risk, null);
});

test('match ratio below the reputation gate threshold is not scored', () => {
  // 0/4 would be terrible if scored, but 4 < minAnswers: fair first run.
  const r = computeWorkerRiskScore({ ...BASE, reputation: { matched: 0, total: 4 } });
  assert.equal(r.signals.matchRatio.risk, null);
  assert.match(r.signals.matchRatio.note, /fewer than 5/);
});

test('match ratio risk is 0 at/above healthy, 1 at/below the routing floor, linear between', () => {
  const risk = (matched, total) =>
    computeWorkerRiskScore({ ...BASE, reputation: { matched, total } }).signals.matchRatio.risk;
  assert.equal(risk(9, 10), 0);
  assert.equal(risk(8, 10), 0);
  assert.equal(risk(2, 10), 1);
  assert.equal(risk(1, 10), 1);
  assert.equal(risk(5, 10), 0.5); // halfway between 0.2 and 0.8
});

test('an established honest worker scores low; an established bad one is flagged high', () => {
  const honest = computeWorkerRiskScore({ ...BASE, reputation: { matched: 95, total: 100 } });
  assert.equal(honest.score, 0);
  assert.equal(honest.level, 'low');
  assert.equal(honest.flagged, false);

  const bad = computeWorkerRiskScore({ ...BASE, reputation: { matched: 10, total: 100 } });
  assert.equal(bad.score, 100);
  assert.equal(bad.level, 'high');
  assert.equal(bad.flagged, true);
  // Only the match signal was scorable: 0.5 of the total weight.
  assert.equal(bad.confidence, 0.5);
});

test('stake risk is not applicable when the stake gate is disabled or stake is unknown', () => {
  const disabled = computeWorkerRiskScore({ ...BASE, reputation: { matched: 0, total: 0 }, stakeStroops: 0n });
  assert.equal(disabled.signals.stake.risk, null);
  assert.match(disabled.signals.stake.note, /disabled/);

  const unknown = computeWorkerRiskScore({ ...BASE, minStakeStroops: 100n, reputation: { matched: 0, total: 0 } });
  assert.equal(unknown.signals.stake.risk, null);
  assert.match(unknown.signals.stake.note, /unknown/);
});

test('stake risk scales with the shortfall against minStakeStroops, using exact BigInt math', () => {
  const risk = (stakeStroops) =>
    computeWorkerRiskScore({ ...BASE, minStakeStroops: 1_000n, stakeStroops, reputation: { matched: 0, total: 0 } }).signals.stake;
  assert.equal(risk(0n).risk, 1);
  assert.equal(risk(250n).risk, 0.75);
  assert.equal(risk('1000').risk, 0, 'string stroops accepted');
  assert.equal(risk(5_000n).risk, 0);
  assert.equal(risk(0n).minStakeStroops, '1000');

  const huge = computeWorkerRiskScore({
    ...BASE,
    minStakeStroops: 10n ** 30n,
    stakeStroops: 10n ** 30n / 2n,
    reputation: { matched: 0, total: 0 },
  });
  assert.equal(huge.signals.stake.risk, 0.5);
});

test('velocity is not judged before the session has run minSessionMs', () => {
  const r = computeWorkerRiskScore({
    ...BASE,
    reputation: { matched: 0, total: 0 },
    session: { connectedAt: NOW - 60_000, answers: 50 },
  });
  assert.equal(r.signals.velocity.risk, null);
  assert.equal(r.signals.velocity.sessionAnswers, 50);
  assert.equal(r.signals.velocity.answersPerHour, null);
});

test('velocity risk is 0 at a normal rate and saturates at maxAnswersPerHour', () => {
  const velocity = (answers, hours = 1) =>
    computeWorkerRiskScore({
      ...BASE,
      reputation: { matched: 0, total: 0 },
      session: { connectedAt: NOW - hours * HOUR, answers },
    }).signals.velocity;
  const { normalAnswersPerHour, maxAnswersPerHour } = DEFAULT_RISK_THRESHOLDS;
  assert.equal(velocity(normalAnswersPerHour).risk, 0);
  assert.equal(velocity((normalAnswersPerHour + maxAnswersPerHour) / 2).risk, 0.5);
  assert.equal(velocity(maxAnswersPerHour * 3).risk, 1);
  assert.equal(velocity(240, 2).answersPerHour, 120);
});

test('a new worker can never be flagged on velocity alone (false-positive guard)', () => {
  const r = computeWorkerRiskScore({
    ...BASE,
    reputation: { matched: 0, total: 1 },
    session: { connectedAt: NOW - HOUR, answers: 10_000 },
  });
  assert.equal(r.score, 100, 'the score still surfaces the anomaly to a reviewer');
  assert.equal(r.level, 'high');
  assert.equal(r.confidence, 0.3);
  assert.equal(r.flagged, false);
});

test('signals combine by renormalised weight', () => {
  const r = computeWorkerRiskScore({
    ...BASE,
    minStakeStroops: 1_000n,
    stakeStroops: 0n, // stake risk 1
    reputation: { matched: 9, total: 10 }, // match risk 0
    session: { connectedAt: NOW - HOUR, answers: 60 }, // velocity risk 0
  });
  // (0*0.5 + 1*0.2 + 0*0.3) / 1.0
  assert.equal(r.score, 20);
  assert.equal(r.level, 'low');
  assert.equal(r.confidence, 1);

  const medium = computeWorkerRiskScore({
    ...BASE,
    minStakeStroops: 1_000n,
    stakeStroops: 0n, // 1
    reputation: { matched: 5, total: 10 }, // 0.5
  });
  // (0.5*0.5 + 1*0.2) / 0.7 = 0.643
  assert.equal(medium.score, 64);
  assert.equal(medium.level, 'medium');
  assert.equal(medium.flagged, false);
});

test('thresholds and weights can be overridden', () => {
  const r = computeWorkerRiskScore(
    { ...BASE, reputation: { matched: 5, total: 10 } },
    { healthyMatchRatio: 0.5, weights: { matchRatio: 1 } },
  );
  assert.equal(r.signals.matchRatio.risk, 0);
  assert.equal(r.score, 0);
});

test('computeWorkerRiskScore is pure: same input, same output, input untouched', () => {
  const input = { ...BASE, reputation: { matched: 3, total: 10 }, session: { connectedAt: NOW - HOUR, answers: 5 } };
  const snapshot = JSON.stringify(input, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
  assert.deepEqual(computeWorkerRiskScore(input), computeWorkerRiskScore(input));
  assert.equal(JSON.stringify(input, (_, v) => (typeof v === 'bigint' ? v.toString() : v)), snapshot);
});

// ---------------------------------------------------------------------------
// Route: 503 when the admin console isn't configured
// ---------------------------------------------------------------------------

async function withServer(app, fn) {
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GET /admin/workers/:address/risk fails closed (503) when no admin token is configured', async () => {
  assert.equal(config.admin.tokens.length, 0, 'precondition: no admin token in this file');
  let called = false;
  const app = express();
  mountWorkerRiskRoutes(app, requireAdmin, {
    getWorkerRisk: async () => {
      called = true;
      return {};
    },
  });
  await withServer(app, async (base) => {
    const res = await fetch(`${base}/admin/workers/GABC/risk`, { headers: { authorization: 'Bearer anything' } });
    assert.equal(res.status, 503);
  });
  assert.equal(called, false, 'scorer never runs without auth');
});

// ---------------------------------------------------------------------------
// getWorkerRisk / session tracking against the in-memory store
// ---------------------------------------------------------------------------

test('getWorkerRisk returns null for a worker with no record at all', async () => {
  assert.equal(await getWorkerRisk(uniqueId('ghost')), null);
});

test('getWorkerRisk scores reputation recorded by recordOutcome, without touching the chain', async () => {
  const workerId = uniqueId('worker'); // not a Stellar address: no stake RPC
  for (let i = 0; i < 10; i += 1) await recordOutcome(workerId, i === 0); // 1/10 matched

  const risk = await getWorkerRisk(workerId, { now: NOW });
  assert.equal(risk.workerId, workerId);
  assert.equal(risk.informationalOnly, true);
  assert.equal(risk.computedAt, NOW);
  assert.equal(risk.signals.matchRatio.total, 10);
  assert.equal(risk.signals.matchRatio.ratio, 0.1);
  assert.equal(risk.signals.stake.risk, null);
  assert.equal(risk.score, 100);
  assert.equal(risk.flagged, true);
});

test('registerWorker starts a session and accepted answers are counted toward velocity', async () => {
  const workerId = uniqueId('fast');
  const fakeRes = { write() {}, end() {} };
  await registerWorker(workerId, fakeRes, ['general']);
  try {
    const session = await getWorkerSession(workerId);
    assert.ok(session);
    assert.ok(Math.abs(session.connectedAt - Date.now()) < 5_000);
    assert.equal(session.answers, 0);

    // Accepted answers count; duplicates and answers with no collector don't.
    const q1 = uniqueId('q');
    const q2 = uniqueId('q');
    registerCollector(q1, { quorumSize: 5, finish: () => {} });
    registerCollector(q2, { quorumSize: 5, finish: () => {} });
    assert.equal(submitAnswer(q1, workerId, 'yes'), true);
    assert.equal(submitAnswer(q1, workerId, 'yes again'), false, 'duplicate is rejected');
    assert.equal(submitAnswer(q2, workerId, 'no'), true);
    clearCollector(q1);
    clearCollector(q2);
    // Counting is fire-and-forget (it must never delay an answer), so wait
    // for it to land — immediate with the in-memory store, a round trip or
    // two with a real database.
    let answers = 0;
    for (let i = 0; i < 100 && answers < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      answers = (await getWorkerSession(workerId)).answers;
    }
    assert.equal(answers, 2);

    // A reconnect starts a fresh session.
    await registerWorker(workerId, fakeRes, ['general']);
    assert.equal((await getWorkerSession(workerId)).answers, 0);

    // getWorkerRisk now knows this worker even with no settled outcome yet.
    const risk = await getWorkerRisk(workerId, { now: Date.now() + 2 * HOUR });
    assert.ok(risk, 'a worker with only a session is known');
    assert.equal(risk.signals.velocity.sessionAnswers, 0);
    assert.equal(risk.signals.velocity.risk, 0);
  } finally {
    await unregisterWorker(workerId);
  }
});
