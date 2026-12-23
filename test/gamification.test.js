import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildContext,
  buildProfile,
  evaluateBadges,
  computeXp,
  levelForXp,
  xpForLevel,
  BADGES,
} from '../src/gamification.js';

const DAY = 24 * 60 * 60 * 1000;

function makeActivity(days, longestStreak = 0) {
  return { days, longestStreak };
}

function makeReputation(total, matched) {
  return { total, matched };
}

test('buildContext: derives match ratio, streak and perfect days', () => {
  const now = Date.UTC(2024, 0, 10, 12);
  const days = {
    '2024-01-08': { answered: 10, matched: 10 },
    '2024-01-09': { answered: 4, matched: 3 },
    '2024-01-10': { answered: 2, matched: 2 },
  };
  const ctx = buildContext(makeReputation(16, 15), makeActivity(days), now);
  assert.equal(ctx.total, 16);
  assert.equal(ctx.matched, 15);
  assert.equal(ctx.matchRatio, 15 / 16);
  assert.equal(ctx.currentStreak, 3);
  assert.equal(ctx.longestStreak, 3);
  assert.equal(ctx.perfectDays, 1);
});

test('evaluateBadges: awards badges when thresholds are met', () => {
  const now = Date.UTC(2024, 0, 10, 12);
  const days = {
    '2024-01-08': { answered: 10, matched: 10 },
    '2024-01-09': { answered: 10, matched: 10 },
    '2024-01-10': { answered: 10, matched: 10 },
  };
  const ctx = buildContext(makeReputation(30, 30), makeActivity(days), now);
  const { badges, newlyEarned } = evaluateBadges(ctx, {}, now);
  const byId = Object.fromEntries(badges.map((b) => [b.id, b]));
  assert.equal(byId['first-answer'].earned, true);
  assert.equal(byId['ten-answers'].earned, true);
  assert.equal(byId['perfect-day'].earned, true);
  assert.equal(byId['sharpshooter'].earned, false);
  assert.ok(newlyEarned.includes('first-answer'));
  assert.ok(newlyEarned.includes('ten-answers'));
  assert.ok(newlyEarned.includes('perfect-day'));
});

test('evaluateBadges: awarding is idempotent', () => {
  const now = Date.UTC(2024, 0, 10, 12);
  const days = {
    '2024-01-08': { answered: 10, matched: 10 },
    '2024-01-09': { answered: 10, matched: 10 },
    '2024-01-10': { answered: 10, matched: 10 },
  };
  const ctx = buildContext(makeReputation(30, 30), makeActivity(days), now);
  const first = evaluateBadges(ctx, {}, now);
  const earnedAt = {};
  for (const b of first.badges) if (b.earned) earnedAt[b.id] = b.earnedAt;
  const second = evaluateBadges(ctx, earnedAt, now + DAY);
  assert.deepEqual(second.newlyEarned, []);
  for (const b of second.badges) {
    if (earnedAt[b.id]) assert.equal(b.earnedAt, earnedAt[b.id]);
  }
});

test('buildProfile: computes xp, level and badge summary', () => {
  const now = Date.UTC(2024, 0, 10, 12);
  const days = {
    '2024-01-08': { answered: 10, matched: 10 },
    '2024-01-09': { answered: 10, matched: 10 },
    '2024-01-10': { answered: 10, matched: 10 },
  };
  const profile = buildProfile({
    workerId: 'w1',
    reputation: makeReputation(30, 30),
    activity: makeActivity(days),
    now,
  });
  const ctx = buildContext(makeReputation(30, 30), makeActivity(days), now);
  assert.equal(profile.workerId, 'w1');
  assert.equal(profile.xp, computeXp(ctx));
  assert.equal(profile.level, levelForXp(profile.xp));
  assert.equal(profile.streak.current, 3);
  assert.equal(profile.streak.longest, 3);
  assert.equal(profile.earnedCount, profile.badges.filter((b) => b.earned).length);
  assert.ok(profile.newlyEarned.length > 0);
  assert.equal(profile.levelProgress.nextLevelAt, xpForLevel(profile.level + 1));
});

test('BADGES catalog exposes progress targets', () => {
  const ctx = buildContext(makeReputation(0, 0), makeActivity({}), Date.now());
  for (const badge of BADGES) {
    const [current, target] = badge.progress(ctx);
    assert.equal(typeof current, 'number');
    assert.equal(typeof target, 'number');
    assert.ok(target > 0);
  }
});
