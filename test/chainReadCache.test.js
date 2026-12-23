import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChainReadCache } from '../src/chainReadCache.js';

test('reuses one on-chain read within the TTL window (#742)', async () => {
  let calls = 0;
  const cache = createChainReadCache({ ttlMs: 5000 });
  const fn = async () => { calls += 1; return 123n; };

  const a = await cache('owed', 'GTTL_A', fn);
  const b = await cache('owed', 'GTTL_A', fn);

  assert.equal(a, 123n);
  assert.equal(b, 123n);
  assert.equal(calls, 1);
});

test('separates cache entries by kind and by address', async () => {
  let calls = 0;
  const cache = createChainReadCache({ ttlMs: 5000 });
  const fn = async () => { calls += 1; return BigInt(calls); };

  const owedA = await cache('owed', 'GSEP_A', fn);
  const stakeA = await cache('stake', 'GSEP_A', fn);
  const owedB = await cache('owed', 'GSEP_B', fn);

  assert.equal(calls, 3);
  assert.equal(owedA, 1n);
  assert.equal(stakeA, 2n);
  assert.equal(owedB, 3n);
});

test('re-reads after the TTL expires', async () => {
  let calls = 0;
  const cache = createChainReadCache({ ttlMs: 10 });
  const fn = async () => { calls += 1; return 9n; };

  await cache('owed', 'GEXP_A', fn);
  await new Promise((r) => setTimeout(r, 25));
  const again = await cache('owed', 'GEXP_A', fn);

  assert.equal(again, 9n);
  assert.equal(calls, 2);
});
