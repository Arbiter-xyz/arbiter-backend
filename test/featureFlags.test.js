import test from 'node:test';
import assert from 'node:assert/strict';
import { store } from '../src/store.js';
import { defineFlag, setFlag, getFlag, listFlags, deleteFlag, evaluateFlag } from '../src/featureFlags.js';

test('rollout uses persisted percentages and buckets targets consistently', async () => {
  for (const rolloutPercentage of [0, 50, 100]) {
    await setFlag('roll', { enabled: true, rolloutPercentage });
    const results = await Promise.all(Array.from({ length: 1000 }, (_, i) => evaluateFlag('roll', String(i))));
    const count = results.filter(Boolean).length;
    if (rolloutPercentage === 50) assert.ok(count > 400 && count < 600);
    else assert.equal(count, rolloutPercentage * 10);
    const repeat = await Promise.all(Array.from({ length: 100 }, () => evaluateFlag('roll', '42')));
    assert.deepEqual(repeat, Array(100).fill(results[42]));
  }
  await deleteFlag('roll');
});

test('disabled records, list and deletion use stored values', async () => {
  const record = await setFlag('disabled', { default: true });
  assert.deepEqual(await getFlag('disabled'), record);
  assert.deepEqual(await listFlags(), [record]);
  assert.equal(await evaluateFlag('disabled', 'x'), true);
  await deleteFlag('disabled');
  assert.ok((await getFlag('disabled')) == null);
  assert.deepEqual(await listFlags(), []);
  await assert.rejects(setFlag('  '), /name/);
  for (const rolloutPercentage of [-1, 101, NaN, '25']) {
    await assert.rejects(setFlag('invalid', { rolloutPercentage }), /rolloutPercentage/);
  }
});

test('slow and failed reads fall back to the defined default', async t => {
  defineFlag('fallback', true);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const get = t.mock.method(store, 'get', () => new Promise(() => {}));
  const slow = evaluateFlag('fallback', 'key');
  t.mock.timers.tick(100);
  assert.equal(await slow, true);
  get.mock.mockImplementation(async () => { throw new Error('unavailable'); });
  assert.equal(await evaluateFlag('fallback', 'key'), true);
});
