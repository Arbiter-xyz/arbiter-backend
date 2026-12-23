import test from 'node:test';
import assert from 'node:assert/strict';

import { listTransactions, parseTransactionFilters, jobMatchesFilters, AdminQueryError } from '../src/admin.js';
import { createJob, updateJob } from '../src/jobs.js';

// #91: /admin/transactions filters. With DATABASE_URL set these run through
// PostgresStore.queryJobs(); otherwise through the in-memory scan fallback.

const uniqueId = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

test('parseTransactionFilters accepts text filters and epoch-ms / ISO times', () => {
  assert.deepEqual(parseTransactionFilters({}), { payer: null, status: null, outcome: null, from: null, to: null });
  assert.deepEqual(
    parseTransactionFilters({ payer: 'GP', status: 'settled', outcome: 'resolved', from: '1000', to: '1970-01-01T00:00:02Z' }),
    { payer: 'GP', status: 'settled', outcome: 'resolved', from: 1000, to: 2000 },
  );
});

test('parseTransactionFilters rejects bad input', () => {
  assert.throws(() => parseTransactionFilters({ from: 'yesterday' }), AdminQueryError);
  assert.throws(() => parseTransactionFilters({ from: '2000', to: '1000' }), /after from/);
  assert.throws(() => parseTransactionFilters({ payer: ['a', 'b'] }), AdminQueryError);
  assert.throws(() => parseTransactionFilters({ outcome: 'x'.repeat(200) }), AdminQueryError);
});

test('jobMatchesFilters: from is inclusive, to is exclusive', () => {
  const job = { payer: 'P', status: 'settled', outcome: 'resolved', createdAt: 100 };
  assert.equal(jobMatchesFilters(job, { from: 100, to: 101 }), true);
  assert.equal(jobMatchesFilters(job, { to: 100 }), false);
  assert.equal(jobMatchesFilters(job, { payer: 'Q' }), false);
  assert.equal(jobMatchesFilters(job, { outcome: 'refunded' }), false);
  assert.equal(jobMatchesFilters(null, {}), false);
});

test('listTransactions filters by payer, outcome and date range', async () => {
  const payer = uniqueId('GPAYER');
  const ids = [];
  for (let i = 0; i < 4; i += 1) {
    const id = uniqueId('q');
    ids.push(id);
    await createJob(id, { payer, amountStroops: '1000' });
  }
  await updateJob(ids[1], { status: 'settled', outcome: 'resolved' });
  await updateJob(ids[3], { status: 'settled', outcome: 'refunded' });

  const all = await listTransactions({ payer, limit: 10 });
  assert.equal(all.total, 4);
  assert.deepEqual(new Set(all.transactions.map((t) => t.questionId)), new Set(ids));

  const resolved = await listTransactions({ payer, outcome: 'resolved' });
  assert.deepEqual(resolved.transactions.map((t) => t.questionId), [ids[1]]);
  assert.equal(resolved.total, 1);

  const page = await listTransactions({ payer, limit: 2, offset: 0 });
  assert.equal(page.total, 4);
  assert.equal(page.transactions.length, 2);

  const future = await listTransactions({ payer, from: Date.now() + 60_000 });
  assert.equal(future.total, 0);

  const nobody = await listTransactions({ payer: uniqueId('GNOBODY') });
  assert.deepEqual(nobody, { total: 0, transactions: [] });
});
