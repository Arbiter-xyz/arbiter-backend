import test from 'node:test';
import assert from 'node:assert/strict';
import { cachedChainRead } from '../src/chainReadCache.js';
import { store } from '../src/store.js';

test('two reads within the TTL make one RPC call (#742)', async () => {
  const address = `cache-${Date.now()}`;
  let calls = 0;
  const read = async () => {
    calls += 1;
    return '12345';
  };
  assert.equal(await cachedChainRead('owed', address, read), '12345');
  assert.equal(await cachedChainRead('owed', address, read), '12345');
  assert.equal(calls, 1);
  await store.delete(`chain-read:owed:${address}`);
});

test('an expired cache entry triggers a fresh read', async () => {
  const address = `expired-${Date.now()}`;
  let now = 1_000_000;
  let calls = 0;
  const read = async () => String(++calls);
  assert.equal(await cachedChainRead('stake', address, read, () => now), '1');
  now += 5001;
  assert.equal(await cachedChainRead('stake', address, read, () => now), '2');
  assert.equal(calls, 2);
  await store.delete(`chain-read:stake:${address}`);
});
