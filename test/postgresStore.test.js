import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

import { PostgresStore, tableForKey, lrangeSlice, DEFAULT_TABLE } from '../src/postgresStore.js';
import { parseMigrationFilename, planMigrations, loadMigrations, runMigrations, getMigrationStatus } from '../src/migrations.js';

// #91. Pure helpers always run. The backend contract runs only against a
// real Postgres: set TEST_DATABASE_URL to a disposable database (the tests
// apply migrations to it). Skipped otherwise, like the REDIS_URL tests in
// store.test.js.
const DB = process.env.TEST_DATABASE_URL;

test('tableForKey routes record families to their tables and strips the prefix', () => {
  assert.deepEqual(tableForKey('job:42'), { table: 'store_jobs', id: '42' });
  assert.deepEqual(tableForKey('credit:acct_1'), { table: 'store_credit_balances', id: 'acct_1' });
  assert.deepEqual(tableForKey('account:a'), { table: 'store_accounts', id: 'a' });
  // Look-alike prefixes stay in the generic table.
  assert.deepEqual(tableForKey('account-key:a'), { table: DEFAULT_TABLE, id: 'account-key:a' });
  assert.deepEqual(tableForKey('job-owner:1'), { table: DEFAULT_TABLE, id: 'job-owner:1' });
  assert.deepEqual(tableForKey('pending-reservations'), { table: DEFAULT_TABLE, id: 'pending-reservations' });
  assert.deepEqual(tableForKey('job:'), { table: DEFAULT_TABLE, id: 'job:' }, 'bare prefix has no id');
  assert.throws(() => tableForKey(''), TypeError);
});

test('lrangeSlice follows Redis LRANGE semantics', () => {
  const l = [0, 1, 2, 3, 4];
  assert.deepEqual(lrangeSlice(l), l);
  assert.deepEqual(lrangeSlice(l, 1, 2), [1, 2]);
  assert.deepEqual(lrangeSlice(l, -2, -1), [3, 4]);
  assert.deepEqual(lrangeSlice(l, 0, 99), l);
  assert.deepEqual(lrangeSlice(l, 4, 1), []);
  assert.deepEqual(lrangeSlice(l, 9, 10), []);
  assert.deepEqual(lrangeSlice(l, -99, 0), [0]);
});

test('migration files parse, load in order and are planned against applied state', () => {
  assert.deepEqual(parseMigrationFilename('0001_store_tables.sql'), { version: '0001', name: 'store_tables' });
  assert.equal(parseMigrationFilename('store.sql'), null);
  const available = loadMigrations();
  assert.ok(available.length >= 1);
  assert.deepEqual(available.map((m) => m.version), [...available.map((m) => m.version)].sort());
  const [first] = available;
  assert.deepEqual(planMigrations(available, new Map()).pending.map((m) => m.version)[0], first.version);
  const drift = planMigrations(available, new Map([[first.version, { checksum: 'edited' }]]));
  assert.deepEqual(drift.drifted.map((m) => m.version), [first.version]);
  assert.deepEqual(planMigrations([], new Map([['9999', {}]])).unknown, ['9999']);
});

test('PostgresStore implements the store.js contract', { skip: !DB }, async () => {
  const pool = new pg.Pool({ connectionString: DB, max: 20 });
  try {
    await runMigrations(pool);
    assert.deepEqual((await getMigrationStatus(pool)).pending, []);
    assert.deepEqual(await runMigrations(pool), [], 'second run is a no-op');

    const s = new PostgresStore(pool);
    const u = (p) => `${p}${Date.now()}${Math.random()}`;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let k = u('job:'); await s.set(k, { a: 1, payer: 'P', status: 's', createdAt: Date.now() });
    assert.deepEqual((await s.get(k)).a, 1); await s.delete(k); assert.equal(await s.get(k), null);
    k = u('t'); await s.set(k, 1, 50); await sleep(80); assert.equal(await s.get(k), null);
    k = u('c'); assert.equal(await s.incr(k, 60), 1); assert.equal(await s.incr(k, 60, 4), 5); await sleep(80); assert.equal(await s.incr(k), 1, 'expired counter restarts');
    assert.equal(await s.decr(k, 3), -2);
    k = u('nx'); assert.equal(await s.setNX(k, 'a', 50), true); assert.equal(await s.setNX(k, 'b'), false); await sleep(80); assert.equal(await s.setNX(k, 'c'), true); assert.equal(await s.get(k), 'c');
    k = u('h'); assert.equal(await s.hsetnx(k, 'f', { x: 1 }), true); assert.equal(await s.hsetnx(k, 'f', 2), false); assert.equal(await s.hsetnx(k, 'g', 2), true);
    assert.deepEqual(await s.hgetall(k), { f: { x: 1 }, g: 2 }); assert.equal(await s.hdel(k, 'f'), true); assert.equal(await s.hdel(k, 'f'), false);
    const hk = u('h'); await s.hsetnx(hk, 'r', 1); const claims = await Promise.all(Array.from({ length: 20 }, () => s.hdel(hk, 'r'))); assert.equal(claims.filter(Boolean).length, 1, 'hdel single winner');
    k = u('credit:'); assert.equal(await s.incrBy(k, 100), 100); assert.equal(await s.expire(k, 100000), true); assert.equal(await s.incrBy(k, 0), 100);
    const results = await Promise.all(Array.from({ length: 50 }, () => s.decrIfAtLeast(k, 10)));
    assert.equal(results.filter(Boolean).length, 10, 'exactly 10 reservations of 10 against 100'); assert.equal(await s.get(k), 0);
    assert.equal(await s.decrIfAtLeast(u('credit:'), 5), false);
    await s.setPresence('i1', 3, 1000); await s.setPresence('i2', 4, 1000); const pres = await s.getPresence(); assert.equal(pres.i1, 3); assert.equal(pres.i2, 4);
    k = u('l'); const lens = await Promise.all(Array.from({ length: 30 }, (_, i) => s.listPush(k, i, 25))); assert.ok(Math.max(...lens) <= 25);
    const list = await s.listRange(k); assert.equal(list.length, 25); assert.equal(new Set(list).size, 25);
    assert.deepEqual(await s.listRange(k, 0, 1), list.slice(0, 2)); assert.deepEqual(await s.listRange(k, -2, -1), list.slice(-2));
    // queryJobs
    const payer = u('PAY'); const base = Date.now();
    for (let i = 0; i < 5; i++) await s.set(`job:${payer}-${i}`, { payer, status: i % 2 ? 'settled' : 'awaiting_workers', outcome: i % 2 ? 'resolved' : null, createdAt: base + i });
    let r = await s.queryJobs({ payer, limit: 2 }); assert.equal(r.total, 5); assert.deepEqual(r.jobs.map((j) => j.questionId), [`${payer}-4`, `${payer}-3`]);
    r = await s.queryJobs({ payer, outcome: 'resolved' }); assert.equal(r.total, 2);
    r = await s.queryJobs({ payer, from: base + 1, to: base + 3 }); assert.equal(r.total, 2);
    assert.ok((await s.purgeExpired()) >= 0);
  } finally {
    await pool.end();
  }
});
