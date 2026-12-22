import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { store, RedisStore, MemoryStore } from '../src/store.js';

function uniqueKey(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// This test suite otherwise only exercises MemoryStore (no Redis in CI —
// see README). RedisStore.incrBy/decrIfAtLeast were a real gap: they
// existed on MemoryStore but not RedisStore, so any Redis-backed
// deployment would crash on the first fiat-billing request. A minimal
// fake ioredis client — real enough for get/set/incrby/hsetnx/hgetall,
// and for eval() a faithful re-implementation of what the Lua script
// actually does (a real Lua interpreter isn't available without a real
// Redis instance) — is what makes RedisStore's own logic runnable at all
// under test, not just trusted by inspection.
class FakeRedisClient {
  constructor() {
    this.data = new Map();
    this.hashes = new Map();
    this.sets = new Map();
  }
  async get(key) {
    return this.data.has(key) ? String(this.data.get(key)) : null;
  }
  async set(key, value, ...args) {
    if (args.includes('NX') && this.data.has(key)) return null;
    this.data.set(key, value);
    return 'OK';
  }
  async del(key) {
    this.data.delete(key);
  }
  async incr(key) {
    const next = (Number(this.data.get(key)) || 0) + 1;
    this.data.set(key, String(next));
    return next;
  }
  async incrby(key, delta) {
    const next = (Number(this.data.get(key)) || 0) + Number(delta);
    this.data.set(key, String(next));
    return next;
  }
  async pexpire() {}
  async hsetnx(key, field, value) {
    const hash = this.hashes.get(key) || {};
    if (Object.prototype.hasOwnProperty.call(hash, field)) return 0;
    hash[field] = value;
    this.hashes.set(key, hash);
    return 1;
  }
  async hgetall(key) {
    return this.hashes.get(key) || {};
  }
  async hdel(key, field) {
    const hash = this.hashes.get(key);
    if (!hash || !Object.prototype.hasOwnProperty.call(hash, field)) return 0;
    delete hash[field];
    return 1;
  }
  async sadd(key, ...members) {
    const set = this.sets.get(key) || new Set();
    let added = 0;
    for (const m of members.flat()) {
      if (!set.has(String(m))) {
        set.add(String(m));
        added += 1;
      }
    }
    this.sets.set(key, set);
    return added;
  }
  async smembers(key) {
    const set = this.sets.get(key);
    return set ? [...set] : [];
  }
  async pttl(key) {
    return this.data.has(key) ? -1 : -2;
  }
  async eval(_script, _numKeys, key, amount) {
    const current = Number(this.data.get(key)) || 0;
    const amt = Number(amount);
    if (current < amt) return 0;
    this.data.set(key, String(current - amt));
    return 1;
  }
}

test('RedisStore.incrBy delegates to INCRBY and accumulates', async () => {
  const redisStore = new RedisStore(new FakeRedisClient());
  const key = uniqueKey('credit');
  assert.equal(await redisStore.incrBy(key, 100), 100);
  assert.equal(await redisStore.incrBy(key, 50), 150);
  assert.equal(await redisStore.incrBy(key, -30), 120);
});

test('RedisStore.decrIfAtLeast refuses when the balance is insufficient, leaving it unchanged', async () => {
  const redisStore = new RedisStore(new FakeRedisClient());
  const key = uniqueKey('credit');
  await redisStore.incrBy(key, 50);
  assert.equal(await redisStore.decrIfAtLeast(key, 100), false);
  assert.equal(await redisStore.incrBy(key, 0), 50); // unchanged by the refused attempt
});

test('RedisStore.decrIfAtLeast succeeds when the balance covers the amount', async () => {
  const redisStore = new RedisStore(new FakeRedisClient());
  const key = uniqueKey('credit');
  await redisStore.incrBy(key, 100);
  assert.equal(await redisStore.decrIfAtLeast(key, 60), true);
  assert.equal(await redisStore.incrBy(key, 0), 40);
});

test('RedisStore.decrIfAtLeast treats a never-written key as a zero balance', async () => {
  const redisStore = new RedisStore(new FakeRedisClient());
  assert.equal(await redisStore.decrIfAtLeast(uniqueKey('credit'), 1), false);
});

test('setNX only succeeds the first time for a given key', async () => {
  const key = uniqueKey('nx');
  assert.equal(await store.setNX(key, 1), true);
  assert.equal(await store.setNX(key, 2), false);
  assert.equal(await store.get(key), 1); // the second call must not overwrite
});

test('hsetnx dedupes per field, independently per key', async () => {
  const key = uniqueKey('hash');
  assert.equal(await store.hsetnx(key, 'workerA', 'yes'), true);
  assert.equal(await store.hsetnx(key, 'workerA', 'no'), false); // dup field, refused
  assert.equal(await store.hsetnx(key, 'workerB', 'yes'), true); // different field, fine
  assert.deepEqual(await store.hgetall(key), { workerA: 'yes', workerB: 'yes' });
});

test('hdel reports true only to the caller that actually removed the field', async () => {
  const key = uniqueKey('hash');
  await store.hsetnx(key, 'a', 1);
  await store.hsetnx(key, 'b', 2);
  const results = await Promise.all([store.hdel(key, 'a'), store.hdel(key, 'a')]);
  assert.deepEqual(results.sort(), [false, true]); // exactly one claim wins
  assert.equal(await store.hdel(key, 'missing'), false);
  assert.equal(await store.hdel(uniqueKey('never-written'), 'a'), false);
  assert.deepEqual(await store.hgetall(key), { b: 2 });
});

test('RedisStore.hdel maps HDEL\'s removed-count to a boolean claim', async () => {
  const redisStore = new RedisStore(new FakeRedisClient());
  const key = uniqueKey('hash');
  await redisStore.hsetnx(key, 'a', { x: 1 });
  assert.equal(await redisStore.hdel(key, 'a'), true);
  assert.equal(await redisStore.hdel(key, 'a'), false);
  assert.deepEqual(await redisStore.hgetall(key), {});
});

test('hgetall on a never-written key returns an empty object, not null/undefined', async () => {
  assert.deepEqual(await store.hgetall(uniqueKey('missing')), {});
});

test('incrBy accumulates positive and negative deltas, durably (no TTL)', async () => {
  const key = uniqueKey('credit');
  assert.equal(await store.incrBy(key, 100), 100);
  assert.equal(await store.incrBy(key, 50), 150);
  assert.equal(await store.incrBy(key, -30), 120);
  assert.equal(await store.get(key), 120);
});

test('decrIfAtLeast refuses when the balance is insufficient, leaving it unchanged', async () => {
  const key = uniqueKey('credit');
  await store.incrBy(key, 50);
  assert.equal(await store.decrIfAtLeast(key, 100), false);
  assert.equal(await store.get(key), 50); // untouched by the refused attempt
});

test('decrIfAtLeast succeeds atomically when the balance covers the amount', async () => {
  const key = uniqueKey('credit');
  await store.incrBy(key, 100);
  assert.equal(await store.decrIfAtLeast(key, 60), true);
  assert.equal(await store.get(key), 40);
});

test('decrIfAtLeast treats a never-written key as a zero balance', async () => {
  assert.equal(await store.decrIfAtLeast(uniqueKey('credit'), 1), false);
});

test('lpush/lrange/ltrim keep newest-first order and cap the list', async () => {
  const key = uniqueKey('list');
  assert.equal(await store.lpush(key, 'a'), 1);
  assert.equal(await store.lpush(key, 'b'), 2);
  assert.equal(await store.lpush(key, 'c'), 3);
  assert.deepEqual(await store.lrange(key, 0, -1), ['c', 'b', 'a']);
  await store.ltrim(key, 0, 1);
  assert.deepEqual(await store.lrange(key, 0, -1), ['c', 'b']);
});

test('lrange on a never-written key returns an empty array', async () => {
  assert.deepEqual(await store.lrange(uniqueKey('list'), 0, -1), []);
});

test('RedisStore.lpush/lrange/ltrim keep newest-first order and cap the list', async () => {
  const redisStore = new RedisStore(new FakeRedisClient());
  const key = uniqueKey('list');
  assert.equal(await redisStore.lpush(key, 'a'), 1);
  assert.equal(await redisStore.lpush(key, 'b'), 2);
  assert.equal(await redisStore.lpush(key, 'c'), 3);
  assert.deepEqual(await redisStore.lrange(key, 0, -1), ['c', 'b', 'a']);
  await redisStore.ltrim(key, 0, 1);
  assert.deepEqual(await redisStore.lrange(key, 0, -1), ['c', 'b']);
});

test('RedisStore.lrange on a never-written key returns an empty array', async () => {
  const redisStore = new RedisStore(new FakeRedisClient());
  assert.deepEqual(await redisStore.lrange(uniqueKey('list'), 0, -1), []);
});

test('RedisStore.setNX only succeeds the first time for a given key', async () => {
  const redisStore = new RedisStore(new FakeRedisClient());
  const key = uniqueKey('nx');
  assert.equal(await redisStore.setNX(key, 1), true);
  assert.equal(await redisStore.setNX(key, 2), false);
  assert.equal(await redisStore.get(key), 1);
});

test('sadd/smembers add members idempotently and enumerate them', async () => {
  const key = uniqueKey('set');
  assert.equal(await store.sadd(key, 'a'), 1);
  assert.equal(await store.sadd(key, 'b', 'a'), 1);
  assert.equal(await store.sadd(key, 'b'), 0);
  assert.deepEqual((await store.smembers(key)).sort(), ['a', 'b']);
});

test('smembers on a never-written key returns an empty array', async () => {
  assert.deepEqual(await store.smembers(uniqueKey('set')), []);
});

test('RedisStore.sadd/smembers add members idempotently and enumerate them', async () => {
  const redisStore = new RedisStore(new FakeRedisClient());
  const key = uniqueKey('set');
  assert.equal(await redisStore.sadd(key, 'a'), 1);
  assert.equal(await redisStore.sadd(key, 'b', 'a'), 1);
  assert.equal(await redisStore.sadd(key, 'b'), 0);
  assert.deepEqual((await redisStore.smembers(key)).sort(), ['a', 'b']);
});

test('RedisStore.smembers on a never-written key returns an empty array', async () => {
  const redisStore = new RedisStore(new FakeRedisClient());
  assert.deepEqual(await redisStore.smembers(uniqueKey('set')), []);
});

test('pttl reports -2 for a missing key and -1 for a key without expiry', async () => {
  assert.equal(await store.pttl(uniqueKey('missing')), -2);
  const key = uniqueKey('durable');
  await store.set(key, 'v');
  assert.equal(await store.pttl(key), -1);
});

test('RedisStore.pttl reports -2 for a missing key and -1 for a key without expiry', async () => {
  const redisStore = new RedisStore(new FakeRedisClient());
  assert.equal(await redisStore.pttl(uniqueKey('missing')), -2);
  const key = uniqueKey('durable');
  await redisStore.set(key, 'v');
  assert.equal(await redisStore.pttl(key), -1);
});

test('concurrent settlements for different questions keep every credit and earner index entry', async () => {
  const { recordWorkerCredits, listWorkerCredits, listEarnersForYear } = await import('../src/earnings.js');
  const year = 2026;
  const w1 = uniqueKey('w1');
  const w2 = uniqueKey('w2');
  await Promise.all([
    recordWorkerCredits({ worker: w1, year, questionId: '1', amount: 10 }),
    recordWorkerCredits({ worker: w1, year, questionId: '2', amount: 20 }),
    recordWorkerCredits({ worker: w2, year, questionId: '3', amount: 30 }),
  ]);
  const w1Credits = await listWorkerCredits(w1, year);
  assert.deepEqual(w1Credits.map((c) => String(c.questionId)).sort(), ['1', '2']);
  const earners = await listEarnersForYear(year);
  assert.ok(earners.includes(w1), 'W1 must be in the year earners index');
  assert.ok(earners.includes(w2), 'w2 must be in the year earners index');
});

test('re-driving the same question settlement yields exactly one credit', async () => {
  const { recordWorkerCredits, listWorkerCredits } = await import('../src/earnings.js');
  const year = 2026;
  const worker = uniqueKey('w');
  await Promise.all([
    recordWorkerCredits({ worker, year, questionId: 'q1', amount: 10 }),
    recordWorkerCredits({ worker, year, questionId: 'q1', amount: 10 }),
  ]);
  const credits = await listWorkerCredits(worker, year);
  assert.equal(credits.length, 1);
});

test('RedisStore concurrent settlements for different questions keep every credit and earner index entry', { skip: !REDIS_URL }, async () => {
  const { recordWorkerCredits, listWorkerCredits, listEarnersForYear } = await import('../src/earnings.js');
  const year = 2026;
  const w1 = uniqueKey('w1');
  const w2 = uniqueKey('w2');
  await Promise.all([
    recordWorkerCredits({ worker: w1, year, questionId: '1', amount: 10 }),
    recordWorkerCredits({ worker: w1, year, questionId: '2', amount: 20 }),
    recordWorkerCredits({ worker: w2, year, questionId: '3', amount: 30 }),
  ]);
  const w1Credits = await listWorkerCredits(w1, year);
  assert.deepEqual(w1Credits.map((c) => String(c.questionId)).sort(), ['1', '2']);
  const earners = await listEarnersForYear(year);
  assert.ok(earners.includes(w1), 'W1 must be in the year earners index');
  assert.ok(earners.includes(w2), 'w2 must be in the year earners index');
});

test('RedisStore re-driving the same question settlement yields exactly one credit', { skip: !REDIS_URL }, async () => {
  const { recordWorkerCredits, listWorkerCredits } = await import('../src/earnings.js');
  const year = 2026;
  const worker = uniqueKey('w');
  await Promise.all([
    recordWorkerCredits({ worker, year, questionId: 'q1', amount: 10 }),
    recordWorkerCredits({ worker, year, questionId: 'q1', amount: 10 }),
  ]);
  const credits = await listWorkerCredits(worker, year);
  assert.equal(credits.length, 1);
});

test('appendAuditLog: 50 concurrent appends produce 50 entries, newest first', async () => {
  const { appendAuditLog, listAuditLog } = await import('../src/auditLog.js');
  const actor = uniqueKey('actor');
  const entries = await Promise.all(
    Array.from({ length: 50 }, (_, i) =>
      appendAuditLog({ action: 'test.action', actor, metadata: { i } })
    )
  );
  assert.equal(entries.length, 50);
  assert.equal(new Set(entries.map((e) => e.id)).size, 50, 'every append gets a unique id');

  const listed = await listAuditLog();
  const mine = listed.filter((e) => e.actor === actor);
  assert.equal(mine.length, 50, 'no concurrent append may be lost');
  // Newest first: the last append must appear before the first append.
  const firstIdx = listed.findIndex((e) => e.id === entries[0].id);
  const lastIdx = listed.findIndex((e) => e.id === entries[49].id);
  assert.ok(lastIdx < firstIdx, 'listAuditLog must return newest entries first');
});

// ---------------------------------------------------------------------------
// Multi-process Redis-backed concurrency proof (issue #1).
//
// The tests above run against MemoryStore (or a single-process fake). They
// cannot prove that claimJob / session storage / job-state transitions stay
// correct when *separate OS processes* race against the *same* Redis under
// genuine network-latency-shaped interleaving. These tests fork real child
// processes (child_process.fork) that each open their own Redis connection
// and hammer the same keys, then assert the invariants hold.
//
// CI must provide a real Redis (see .github/workflows/ci.yml service
// container). When REDIS_URL is unset the multi-process tests are skipped so
// the suite still runs locally without Redis.
// ---------------------------------------------------------------------------

const REDIS_URL = process.env.REDIS_URL;
const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKER = join(__dirname, 'fixtures', 'redis-concurrency-worker.js');

function runWorker(env) {
  return new Promise((resolve, reject) => {
    const child = fork(WORKER, [], {
      env: { ...process.env, REDIS_URL, ...env },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`worker exited ${code}: ${out}`));
      try {
        resolve(JSON.parse(out.trim().split('\n').pop()));
      } catch (err) {
        reject(new Error(`worker produced no JSON result: ${out}`));
      }
    });
  });
}

test('claimJob is atomic across 2+ real OS processes racing the same Redis', { skip: !REDIS_URL }, async () => {
  const jobId = uniqueKey('job');
  const workers = 4;
  const results = await Promise.all(
    Array.from({ length: workers }, () => runWorker({ MODE: 'claim', JOB_ID: jobId }))
  );
  const winners = results.filter((r) => r.claimed);
  assert.equal(winners.length, 1, 'exactly one process may claim the job');
  assert.equal(results.filter((r) => !r.claimed).length, workers - 1);
});

test('session storage stays consistent across concurrent processes', { skip: !REDIS_URL }, async () => {
  const sessionKey = uniqueKey('session');
  const workers = 4;
  const results = await Promise.all(
    Array.from({ length: workers }, (_, i) => runWorker({ MODE: 'session', SESSION_KEY: sessionKey, WORKER_ID: String(i) }))
  );
  // Every process must read back exactly what it wrote, and the final value
  // must be one of the written values (no torn/partial writes).
  for (const r of results) assert.equal(r.readBack, r.wrote);
  const final = await runWorker({ MODE: 'read', SESSION_KEY: sessionKey });
  assert.ok(results.some((r) => r.wrote === final.value), 'final value must be a complete write');
});

test('job-state transitions remain correct under multi-process contention', { skip: !REDIS_URL }, async () => {
  const jobId = uniqueKey('state');
  const workers = 4;
  const results = await Promise.all(
    Array.from({ length: workers }, () => runWorker({ MODE: 'transition', JOB_ID: jobId }))
  );
  // Only one process may move the job out of its initial state; the rest must
  // observe the already-transitioned state rather than clobbering it.
  assert.equal(results.filter((r) => r.transitioned).length, 1);
  const final = await runWorker({ MODE: 'readState', JOB_ID: jobId });
  assert.equal(final.state, 'claimed');
});

// #645: expired keys that are never read again must still be evicted —
// before the periodic sweep they accumulated for the life of the process.
test('MemoryStore sweep evicts expired keys that are never read again', async () => {
  const mem = new MemoryStore({ sweepIntervalMs: 10 });
  try {
    for (let i = 0; i < 1000; i += 1) await mem.set(`ratelimit:${i}`, 1, 5);
    await mem.set('durable', 'keep');
    assert.equal(mem.map.size, 1001);
    // Never read the expiring keys; wait past TTL + a few sweep ticks.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(mem.map.size, 1);
    assert.equal(await mem.get('durable'), 'keep');
  } finally {
    mem.close();
  }
});

test('MemoryStore sweep timer does not keep the process alive', () => {
  const mem = new MemoryStore();
  try {
    assert.equal(mem.sweepTimer.hasRef(), false);
  } finally {
    mem.close();
  }
});

test('MemoryStore sweepExpired is bounded per call and resumes where it stopped', async () => {
  const mem = new MemoryStore({ sweepIntervalMs: 0, sweepBatchSize: 10 });
  for (let i = 0; i < 25; i += 1) await mem.set(`k:${i}`, 1, 1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(mem.sweepExpired(), 10);
  assert.equal(mem.sweepExpired(), 10);
  assert.equal(mem.sweepExpired(), 5);
  assert.equal(mem.map.size, 0);
});
