import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_WINDOW_MS,
  MAX_REASON_LENGTH,
  MAX_WINDOWS,
  MaintenanceWindowError,
  parseWindowInput,
  computePause,
  addWindow,
  removeWindow,
  listWindows,
  listUpcomingWindows,
  getDispatchPause,
  describePause,
} from '../src/maintenanceWindows.js';

const NOW = Date.parse('2026-01-01T00:00:00.000Z');
const HOUR = 60 * 60 * 1000;

test('parseWindowInput accepts ISO strings and epoch milliseconds', () => {
  const fromIso = parseWindowInput(
    { startsAt: '2026-01-01T01:00:00.000Z', endsAt: '2026-01-01T02:00:00.000Z', reason: '  upgrade  ' },
    NOW,
  );
  assert.deepEqual(fromIso, { startsAt: NOW + HOUR, endsAt: NOW + 2 * HOUR, reason: 'upgrade' });

  const fromMs = parseWindowInput({ startsAt: NOW, endsAt: NOW + HOUR }, NOW);
  assert.deepEqual(fromMs, { startsAt: NOW, endsAt: NOW + HOUR, reason: null });
});

test('parseWindowInput rejects missing or invalid timestamps', () => {
  assert.throws(() => parseWindowInput({}, NOW), MaintenanceWindowError);
  assert.throws(() => parseWindowInput({ startsAt: 'nope', endsAt: NOW + HOUR }, NOW), MaintenanceWindowError);
});

test('parseWindowInput rejects an end before the start or in the past', () => {
  assert.throws(() => parseWindowInput({ startsAt: NOW + HOUR, endsAt: NOW }, NOW), /after startsAt/);
  assert.throws(() => parseWindowInput({ startsAt: NOW - 2 * HOUR, endsAt: NOW - HOUR }, NOW), /past/);
});

test('parseWindowInput rejects windows longer than the maximum', () => {
  assert.throws(
    () => parseWindowInput({ startsAt: NOW, endsAt: NOW + MAX_WINDOW_MS + 1 }, NOW),
    /at most/,
  );
});

test('parseWindowInput rejects a non-string or over-long reason', () => {
  assert.throws(() => parseWindowInput({ startsAt: NOW, endsAt: NOW + HOUR, reason: 42 }, NOW), /reason/);
  assert.throws(
    () => parseWindowInput({ startsAt: NOW, endsAt: NOW + HOUR, reason: 'x'.repeat(MAX_REASON_LENGTH + 1) }, NOW),
    /reason/,
  );
});

test('computePause returns null when no window is active', () => {
  assert.equal(computePause([], NOW), null);
  assert.equal(computePause([{ id: 'a', startsAt: NOW + HOUR, endsAt: NOW + 2 * HOUR }], NOW), null);
});

test('computePause extends across touching windows', () => {
  const windows = [
    { id: 'a', reason: 'first', startsAt: NOW - HOUR, endsAt: NOW + HOUR },
    { id: 'b', reason: 'second', startsAt: NOW + HOUR, endsAt: NOW + 3 * HOUR },
  ];
  assert.deepEqual(computePause(windows, NOW), {
    windowId: 'a',
    reason: 'first',
    startsAt: NOW - HOUR,
    resumesAt: NOW + 3 * HOUR,
  });
});

// ---------------------------------------------------------------------------
// #313 review: overlap/extend logic and input parsing edge cases.
// ---------------------------------------------------------------------------

const w = (id, startH, endH, reason = null) => ({
  id,
  reason,
  startsAt: NOW + startH * HOUR,
  endsAt: NOW + endH * HOUR,
});

test('computePause extends across a chain of overlapping and touching windows given in any order', () => {
  const windows = [
    w('later', 5, 6), // gap after the chain: must NOT be folded in
    w('c', 2, 4), // touches b's end
    w('a', -1, 1, 'primary'),
    w('b', 0.5, 2), // overlaps a
    w('past', -10, -9), // ended long ago: irrelevant
  ];
  const pause = computePause(windows, NOW);
  assert.equal(pause.windowId, 'a');
  assert.equal(pause.reason, 'primary');
  assert.equal(pause.startsAt, NOW - HOUR);
  assert.equal(pause.resumesAt, NOW + 4 * HOUR);
});

test('computePause does not bridge a gap, however small', () => {
  const pause = computePause([w('a', -1, 1), w('b', 1.001, 3)], NOW);
  assert.equal(pause.resumesAt, NOW + HOUR);
});

test('computePause uses the latest end among simultaneously active windows', () => {
  // Both are active; b starts later but ends later.
  const pause = computePause([w('a', -2, 1), w('b', -1, 3)], NOW);
  assert.equal(pause.resumesAt, NOW + 3 * HOUR);
  // The earliest-starting active window names the pause.
  assert.equal(pause.windowId, 'a');
});

test('computePause folds in a future window reached only through a longer active one', () => {
  // a ends first, but b (also active) reaches c; c must extend the pause.
  const pause = computePause([w('a', -1, 1), w('b', -0.5, 2), w('c', 2, 3)], NOW);
  assert.equal(pause.resumesAt, NOW + 3 * HOUR);
});

test('computePause treats windows as half-open [startsAt, endsAt)', () => {
  assert.equal(computePause([w('a', -1, 0)], NOW), null, 'a window ending exactly now is over');
  const pause = computePause([w('a', 0, 1)], NOW);
  assert.ok(pause, 'a window starting exactly now is active');
  assert.equal(pause.resumesAt, NOW + HOUR);
});

test('computePause does not mutate or reorder its input', () => {
  const windows = [w('c', 2, 4), w('a', -1, 1), w('b', 1, 2)];
  const snapshot = JSON.parse(JSON.stringify(windows));
  computePause(windows, NOW);
  assert.deepEqual(windows, snapshot);
});

test('parseWindowInput accepts ISO-8601 with an explicit offset and date-only strings', () => {
  assert.equal(
    parseWindowInput({ startsAt: '2026-01-01T02:00:00+01:00', endsAt: NOW + 2 * HOUR }, NOW).startsAt,
    NOW + HOUR,
  );
  assert.equal(parseWindowInput({ startsAt: '2026-01-01', endsAt: NOW + HOUR }, NOW).startsAt, NOW);
  assert.equal(
    parseWindowInput({ startsAt: ' 2026-01-01T01:00Z ', endsAt: NOW + 2 * HOUR }, NOW).startsAt,
    NOW + HOUR,
  );
});

test('parseWindowInput rejects date-times without a timezone offset and non-ISO formats', () => {
  // Date.parse() would read these in the server's local timezone, so the
  // scheduled instant would depend on the host's TZ setting.
  for (const startsAt of ['2026-01-01T01:00:00', 'Jan 1 2026 01:00', '01/01/2026', String(NOW)]) {
    assert.throws(
      () => parseWindowInput({ startsAt, endsAt: NOW + 2 * HOUR }, NOW),
      MaintenanceWindowError,
      `expected ${JSON.stringify(startsAt)} to be rejected`,
    );
  }
});

test('parseWindowInput rejects non-finite numbers', () => {
  assert.throws(() => parseWindowInput({ startsAt: NOW, endsAt: Infinity }, NOW), MaintenanceWindowError);
  assert.throws(() => parseWindowInput({ startsAt: NaN, endsAt: NOW + HOUR }, NOW), MaintenanceWindowError);
});

test('parseWindowInput accepts a window of exactly the maximum length', () => {
  const fields = parseWindowInput({ startsAt: NOW, endsAt: NOW + MAX_WINDOW_MS }, NOW);
  assert.equal(fields.endsAt - fields.startsAt, MAX_WINDOW_MS);
});

test('describePause names the reason and the resume time', () => {
  const resumesAt = NOW + HOUR;
  assert.equal(
    describePause({ reason: 'db upgrade', resumesAt }),
    `dispatch is paused for scheduled maintenance (db upgrade) until ${new Date(resumesAt).toISOString()}`,
  );
  assert.equal(
    describePause({ reason: null, resumesAt }),
    `dispatch is paused for scheduled maintenance until ${new Date(resumesAt).toISOString()}`,
  );
});

// ---------------------------------------------------------------------------
// Store-backed functions (in-memory store; REDIS_URL unset in tests).
// ---------------------------------------------------------------------------

async function clearWindows() {
  for (const win of await listWindows()) await removeWindow(win.id, NOW);
}

test('addWindow / listWindows / getDispatchPause / removeWindow round-trip', async () => {
  await clearWindows();
  const later = await addWindow({ startsAt: NOW + 2 * HOUR, endsAt: NOW + 3 * HOUR }, { now: NOW });
  const active = await addWindow(
    { startsAt: NOW - HOUR, endsAt: NOW + 2 * HOUR, reason: 'upgrade' },
    { createdBy: 'ops', now: NOW },
  );
  assert.match(active.id, /^mw_/);
  assert.equal(active.createdBy, 'ops');
  assert.equal(active.createdAt, NOW);

  assert.deepEqual((await listWindows()).map((x) => x.id), [active.id, later.id], 'soonest first');

  const pause = await getDispatchPause(NOW);
  assert.equal(pause.windowId, active.id);
  assert.equal(pause.resumesAt, NOW + 3 * HOUR, 'touching future window extends the pause');

  // Removing the active window ends the pause early.
  assert.equal(await removeWindow(active.id, NOW), true);
  assert.equal(await removeWindow(active.id, NOW), false, 'second remove reports not found');
  assert.equal(await getDispatchPause(NOW), null);
  await clearWindows();
});

test('listUpcomingWindows hides windows that have already ended', async () => {
  await clearWindows();
  const ended = await addWindow({ startsAt: NOW - 2 * HOUR, endsAt: NOW - HOUR }, { now: NOW - 3 * HOUR });
  const upcoming = await addWindow({ startsAt: NOW + HOUR, endsAt: NOW + 2 * HOUR }, { now: NOW });
  assert.deepEqual((await listWindows()).map((x) => x.id), [ended.id, upcoming.id]);
  assert.deepEqual((await listUpcomingWindows(NOW)).map((x) => x.id), [upcoming.id]);
  await clearWindows();
});

test('addWindow prunes windows that ended more than a week ago', async () => {
  await clearWindows();
  const old = await addWindow({ startsAt: NOW - 9 * 24 * HOUR, endsAt: NOW - 8 * 24 * HOUR }, { now: NOW - 10 * 24 * HOUR });
  const recent = await addWindow({ startsAt: NOW - 2 * HOUR, endsAt: NOW - HOUR }, { now: NOW - 3 * HOUR });
  await addWindow({ startsAt: NOW + HOUR, endsAt: NOW + 2 * HOUR }, { now: NOW });
  const ids = (await listWindows()).map((x) => x.id);
  assert.ok(!ids.includes(old.id), 'window ended 8 days ago is pruned');
  assert.ok(ids.includes(recent.id), 'window ended an hour ago is kept for the console');
  await clearWindows();
});

test('addWindow refuses to store more than MAX_WINDOWS windows', async () => {
  await clearWindows();
  for (let i = 0; i < MAX_WINDOWS; i += 1) {
    await addWindow({ startsAt: NOW + i * HOUR, endsAt: NOW + (i + 1) * HOUR }, { now: NOW });
  }
  await assert.rejects(
    () => addWindow({ startsAt: NOW, endsAt: NOW + HOUR }, { now: NOW }),
    (err) => err instanceof MaintenanceWindowError && /at most/.test(err.message),
  );
  await clearWindows();
});

test('addWindow rejects invalid input without writing anything', async () => {
  await clearWindows();
  await assert.rejects(() => addWindow({ startsAt: NOW + HOUR, endsAt: NOW }, { now: NOW }), MaintenanceWindowError);
  assert.deepEqual(await listWindows(), []);
});
