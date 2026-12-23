import test from 'node:test';
import assert from 'node:assert/strict';
import { broadcast, registerWorker, unregisterWorker } from '../src/dispatch.js';
import { setFlag, deleteFlag } from '../src/featureFlags.js';
import { store } from '../src/store.js';

test('the rollout prefers established recipients without weakening explicit tier routing', async t => {
  const ids = ['trusted', 'new'];
  t.after(async () => {
    await deleteFlag('preferEstablishedRouting');
    await store.delete('rep:trusted');
    await Promise.all(ids.map(id => unregisterWorker(id)));
  });
  for (const id of ids) await registerWorker(id, { write: () => true });
  await store.set('rep:trusted', { matched: 1000, total: 1000 });
  const send = preferEstablished => broadcast('123', 'test', { quorumSize: 1, expiresInMs: 10, preferEstablished });
  assert.deepEqual(await send(false), ids);
  await setFlag('preferEstablishedRouting', { enabled: true, rolloutPercentage: 100 });
  assert.deepEqual(await send(false), ['trusted']);
  await setFlag('preferEstablishedRouting', { enabled: true, rolloutPercentage: 0 });
  assert.deepEqual(await send(true), ['trusted']);
});
