import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  dayKey,
  applyOutcome,
  computeStreak,
  buildDashboard,
  computeRank,
  recordWorkerActivity,
  getActivity,
  getWorkerDashboard,
  MAX_DAYS_RETAINED,
  MAX_WINDOW_DAYS,
} from '../src/workerAnalytics.js';
import { store } from '../src/store.js';
import { config } from '../src/config.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const utc = (iso) => Date.parse(iso);

describe('dayKey', () => {
  test('formats timestamps as UTC YYYY-MM-DD', () => {
    assert.equal(dayKey(utc('2026-03-15T00:00:00Z')), '2026-03-15');
    assert.equal(dayKey(utc('2026-03-15T23:59:59.999Z')), '2026-03-15');
    assert.equal(dayKey(utc('2026-12-31T23:30:00-08:00')), '2027-01-01');
  });
});

describe('computeStreak', () => {
  test('returns 0/0 when there is no activity', () => {
    assert.deepEqual(computeStreak({}, utc('2026-05-10T12:00:00Z')), { current: 0, longest: 0 });
  });

  test('counts consecutive active days ending today', () => {
    const days = {
      '2026-05-08': { answered: 2, matched: 2 },
      '2026-05-09': { answered: 1, matched: 0 },
      '2026-05-10': { answered: 3, matched: 2 },
    };
    assert.deepEqual(computeStreak(days, utc('2026-05-10T09:00:00Z')), { current: 3, longest: 3 });
  });

  test('keeps streak alive when last active day was yesterday (grace before missing today)', () => {
    const days = {
      '2026-05-08': { answered: 1, matched: 1 },
      '2026-05-09': { answered: 2, matched: 1 },
    };
    assert.deepEqual(computeStreak(days, utc('2026-05-10T01:00:00Z')), { current: 2, longest: 2 });
  });

  test('resets current streak to 0 after missing both yesterday and today, while preserving longest', () => {
    const days = {
      '2026-05-01': { answered: 1, matched: 1 },
      '2026-05-02': { answered: 1, matched: 1 },
      '2026-05-03': { answered: 1, matched: 1 },
      '2026-05-04': { answered: 1, matched: 1 },
    };
    assert.deepEqual(computeStreak(days, utc('2026-05-10T12:00:00Z')), { current: 0, longest: 4 });
  });

  test('ignores zero-answer buckets and splits runs across gaps', () => {
    const days = {
      '2026-05-01': { answered: 1, matched: 1 },
      '2026-05-02': { answered: 1, matched: 1 },
      '2026-05-03': { answered: 1, matched: 1 },
      '2026-05-04': { answered: 0, matched: 0 },
      '2026-05-05': { answered: 2, matched: 2 },
      '2026-05-09': { answered: 1, matched: 1 },
      '2026-05-10': { answered: 1, matched: 1 },
    };
    assert.deepEqual(computeStreak(days, utc('2026-05-10T12:00:00Z')), { current: 2, longest: 3 });
  });

  test('handles month, year, and leap-day UTC boundaries accurately', () => {
    const days = {
      '2024-02-28': { answered: 1, matched: 1 },
      '2024-02-29': { answered: 1, matched: 1 },
      '2024-03-01': { answered: 1, matched: 1 },
    };
    assert.deepEqual(computeStreak(days, utc('2024-03-01T15:00:00Z')), { current: 3, longest: 3 });

    const yearBoundary = {
      '2025-12-30': { answered: 1, matched: 1 },
      '2025-12-31': { answered: 1, matched: 1 },
      '2026-01-01': { answered: 1, matched: 1 },
    };
    assert.deepEqual(computeStreak(yearBoundary, utc('2026-01-01T00:05:00Z')), { current: 3, longest: 3 });
  });
});

describe('applyOutcome', () => {
  test('folds outcomes immutably and tracks firstSeenAt, lastActiveAt, and longestStreak', () => {
    const initial = { days: {}, firstSeenAt: null, lastActiveAt: null, longestStreak: 0 };
    const t1 = utc('2026-05-01T10:00:00Z');
    const t2 = utc('2026-05-01T14:00:00Z');
    const t3 = utc('2026-05-02T09:00:00Z');

    const a1 = applyOutcome(initial, true, t1);
    assert.deepEqual(initial.days, {}); // did not mutate input
    assert.deepEqual(a1.days['2026-05-01'], { answered: 1, matched: 1 });
    assert.equal(a1.firstSeenAt, new Date(t1).toISOString());
    assert.equal(a1.lastActiveAt, new Date(t1).toISOString());
    assert.equal(a1.longestStreak, 1);

    const a2 = applyOutcome(a1, false, t2);
    assert.deepEqual(a2.days['2026-05-01'], { answered: 2, matched: 1 });
    assert.equal(a2.firstSeenAt, new Date(t1).toISOString());
    assert.equal(a2.lastActiveAt, new Date(t2).toISOString());
    assert.equal(a2.longestStreak, 1);

    const a3 = applyOutcome(a2, true, t3);
    assert.deepEqual(a3.days['2026-05-02'], { answered: 1, matched: 1 });
    assert.equal(a3.longestStreak, 2);
  });

  test('trims oldest day buckets past MAX_DAYS_RETAINED while preserving longestStreak', () => {
    let activity = { days: {}, firstSeenAt: null, lastActiveAt: null, longestStreak: 0 };
    const start = utc('2024-01-01T12:00:00Z');
    const totalDays = MAX_DAYS_RETAINED + 10;

    for (let i = 0; i < totalDays; i++) {
      activity = applyOutcome(activity, true, start + i * DAY_MS);
    }

    const keys = Object.keys(activity.days).sort();
    assert.equal(keys.length, MAX_DAYS_RETAINED);
    assert.equal(keys[0], dayKey(start + 10 * DAY_MS));
    assert.equal(keys[keys.length - 1], dayKey(start + (totalDays - 1) * DAY_MS));
    // longestStreak exceeds MAX_DAYS_RETAINED? Wait: computeStreak only sees retained days (400),
    // so after 410 consecutive days, retained streak is 400 and longestStreak stays >= 400.
    // To verify historical survival across trim, seed a pre-existing higher longestStreak:
    const withHistoric = applyOutcome(
      { ...activity, longestStreak: 500 },
      true,
      start + totalDays * DAY_MS,
    );
    assert.equal(Object.keys(withHistoric.days).length, MAX_DAYS_RETAINED);
    assert.equal(withHistoric.longestStreak, 500);
  });
});

describe('buildDashboard', () => {
  test('computes trailing window, disjoint previous window, trend deltas, bestDay, and lifetime stats', () => {
    const now = utc('2026-05-10T18:00:00Z');
    // Window = 7 days:
    //   current window:  2026-05-04 .. 2026-05-10 (inclusive)
    //   previous window: 2026-04-27 .. 2026-05-03 (inclusive)
    //   outside both:    2026-04-26 (must not be counted in either)
    const activity = {
      days: {
        '2026-04-26': { answered: 99, matched: 99 },
        '2026-04-28': { answered: 4, matched: 2 }, // previous window: 4 answered, 2 matched -> 0.5
        '2026-05-03': { answered: 2, matched: 1 }, // previous window: total 6 answered, 3 matched -> 0.5
        '2026-05-04': { answered: 2, matched: 2 }, // current window
        '2026-05-09': { answered: 5, matched: 4 }, // current window (best day)
        '2026-05-10': { answered: 3, matched: 3 }, // current window: total 10 answered, 9 matched -> 0.9
      },
      firstSeenAt: '2026-04-26T00:00:00.000Z',
      lastActiveAt: '2026-05-10T18:00:00.000Z',
      longestStreak: 12,
    };

    const gate = config.worker.minAnswersBeforeReputationGate;
    const dash = buildDashboard({
      workerId: 'w-analytics-1',
      reputation: { total: gate + 5, matched: gate + 3 },
      activity,
      window: 7,
      now,
      rank: { position: 2, of: 5, percentile: 0.75 },
    });

    assert.equal(dash.workerId, 'w-analytics-1');
    assert.deepEqual(dash.window, { days: 7, from: '2026-05-04', to: '2026-05-10' });
    assert.equal(dash.daily.length, 7);
    assert.equal(dash.daily[0].date, '2026-05-04');
    assert.equal(dash.daily[6].date, '2026-05-10');
    assert.equal(dash.daily[1].answered, 0);
    assert.equal(dash.daily[1].matchRatio, null);

    // Period metrics
    assert.equal(dash.period.answered, 10);
    assert.equal(dash.period.matched, 9);
    assert.ok(Math.abs(dash.period.matchRatio - 0.9) < 1e-12);
    assert.equal(dash.period.activeDays, 3);
    assert.ok(Math.abs(dash.period.avgAnswersPerActiveDay - 10 / 3) < 1e-12);
    assert.deepEqual(dash.period.bestDay, { date: '2026-05-09', answered: 5 });

    // Trend vs immediately preceding 7-day window (2026-04-27..2026-05-03)
    assert.equal(dash.trend.previous.answered, 6);
    assert.equal(dash.trend.previous.matched, 3);
    assert.equal(dash.trend.previous.activeDays, 2);
    assert.ok(Math.abs(dash.trend.previous.matchRatio - 0.5) < 1e-12);
    assert.equal(dash.trend.answeredDelta, 4);
    assert.ok(Math.abs(dash.trend.matchRatioDelta - 0.4) < 1e-12);

    // Streak preserves stored historical longestStreak (12 > current 2)
    assert.deepEqual(dash.streak, { current: 2, longest: 12 });

    // Lifetime & rank
    assert.equal(dash.lifetime.established, true);
    assert.equal(dash.lifetime.answersUntilEstablished, 0);
    assert.deepEqual(dash.rank, { position: 2, of: 5, percentile: 0.75 });
  });

  test('returns null ratios, null bestDay, and answersUntilEstablished for a brand-new worker', () => {
    const now = utc('2026-05-10T12:00:00Z');
    const gate = config.worker.minAnswersBeforeReputationGate;
    const dash = buildDashboard({
      workerId: 'w-fresh',
      reputation: { total: 0, matched: 0 },
      activity: { days: {}, firstSeenAt: null, lastActiveAt: null, longestStreak: 0 },
      window: 7,
      now,
      rank: null,
    });

    assert.equal(dash.lifetime.matchRatio, null);
    assert.equal(dash.lifetime.established, gate <= 0);
    assert.equal(dash.lifetime.answersUntilEstablished, Math.max(0, gate));
    assert.equal(dash.period.answered, 0);
    assert.equal(dash.period.matchRatio, null);
    assert.equal(dash.period.avgAnswersPerActiveDay, null);
    assert.equal(dash.period.bestDay, null);
    assert.equal(dash.trend.answeredDelta, 0);
    assert.equal(dash.trend.matchRatioDelta, null);
    assert.deepEqual(dash.streak, { current: 0, longest: 0 });
    assert.equal(dash.rank, null);
  });

  test('returns null matchRatioDelta when previous window had zero answers', () => {
    const now = utc('2026-05-10T12:00:00Z');
    const dash = buildDashboard({
      workerId: 'w-new-active',
      reputation: { total: 2, matched: 2 },
      activity: {
        days: { '2026-05-10': { answered: 2, matched: 2 } },
        firstSeenAt: '2026-05-10T10:00:00.000Z',
        lastActiveAt: '2026-05-10T11:00:00.000Z',
        longestStreak: 1,
      },
      window: 7,
      now,
    });

    assert.equal(dash.period.matchRatio, 1);
    assert.equal(dash.trend.previous.matchRatio, null);
    assert.equal(dash.trend.answeredDelta, 2);
    assert.equal(dash.trend.matchRatioDelta, null);
  });
});

describe('computeRank, recordWorkerActivity, and getWorkerDashboard', () => {
  test('computeRank ranks established workers by ratio desc then total desc, returning null for unestablished', async () => {
    const gate = config.worker.minAnswersBeforeReputationGate;
    const prevKnown = await store.get('known-worker-ids');
    const wTop = 'rank-test-top';
    const wTieBig = 'rank-test-tie-big';
    const wTieSmall = 'rank-test-tie-small';
    const wLow = 'rank-test-low';
    const wUnestablished = 'rank-test-fresh';

    try {
      await store.set('known-worker-ids', [wTop, wTieSmall, wTieBig, wLow, wUnestablished]);
      await store.set(`rep:${wTop}`, { matched: gate * 2, total: gate * 2 }); // 1.0
      await store.set(`rep:${wTieBig}`, { matched: gate * 8, total: gate * 10 }); // 0.8, larger sample
      await store.set(`rep:${wTieSmall}`, { matched: gate * 4, total: gate * 5 }); // 0.8, smaller sample
      await store.set(`rep:${wLow}`, { matched: gate, total: gate * 2 }); // 0.5
      await store.set(`rep:${wUnestablished}`, { matched: Math.max(0, gate - 1), total: Math.max(0, gate - 1) });

      assert.deepEqual(await computeRank(wTop), { position: 1, of: 4, percentile: 1 });
      const rankTieBig = await computeRank(wTieBig);
      assert.equal(rankTieBig.position, 2);
      assert.equal(rankTieBig.of, 4);
      assert.ok(Math.abs(rankTieBig.percentile - 2 / 3) < 1e-12);
      const rankTieSmall = await computeRank(wTieSmall);
      assert.equal(rankTieSmall.position, 3);
      assert.equal(rankTieSmall.of, 4);
      assert.ok(Math.abs(rankTieSmall.percentile - 1 / 3) < 1e-12);
      assert.deepEqual(await computeRank(wLow), { position: 4, of: 4, percentile: 0 });
      if (gate > 0) {
        assert.equal(await computeRank(wUnestablished), null);
      }
      assert.equal(await computeRank('rank-test-unknown'), null);
    } finally {
      if (prevKnown === null) await store.delete('known-worker-ids');
      else await store.set('known-worker-ids', prevKnown);
      for (const id of [wTop, wTieBig, wTieSmall, wLow, wUnestablished]) {
        await store.delete(`rep:${id}`);
      }
    }
  });

  test('computeRank returns percentile 1 when only one established worker exists', async () => {
    const gate = config.worker.minAnswersBeforeReputationGate;
    const prevKnown = await store.get('known-worker-ids');
    const solo = 'rank-test-solo';

    try {
      await store.set('known-worker-ids', [solo]);
      await store.set(`rep:${solo}`, { matched: gate, total: gate });
      assert.deepEqual(await computeRank(solo), { position: 1, of: 1, percentile: 1 });
    } finally {
      if (prevKnown === null) await store.delete('known-worker-ids');
      else await store.set('known-worker-ids', prevKnown);
      await store.delete(`rep:${solo}`);
    }
  });

  test('recordWorkerActivity persists to store and getWorkerDashboard clamps window bounds', async () => {
    const workerId = `w-dash-${Date.now()}`;
    const now = utc('2026-06-15T12:00:00Z');

    await recordWorkerActivity(workerId, true, now - DAY_MS);
    await recordWorkerActivity(workerId, false, now);
    await recordWorkerActivity(workerId, true, now);

    const stored = await getActivity(workerId);
    assert.deepEqual(stored.days['2026-06-14'], { answered: 1, matched: 1 });
    assert.deepEqual(stored.days['2026-06-15'], { answered: 2, matched: 1 });
    assert.equal(stored.longestStreak, 2);

    const defaultDash = await getWorkerDashboard(workerId, { window: 'not-a-number', now });
    assert.equal(defaultDash.window.days, 30);

    const clampedMax = await getWorkerDashboard(workerId, { window: 9999, now });
    assert.equal(clampedMax.window.days, MAX_WINDOW_DAYS);

    const clampedMin = await getWorkerDashboard(workerId, { window: -5, now });
    assert.equal(clampedMin.window.days, 1);
    assert.equal(clampedMin.period.answered, 2);
    assert.equal(clampedMin.trend.previous.answered, 1);

    await store.delete(`wact:${workerId}`);
  });
});
