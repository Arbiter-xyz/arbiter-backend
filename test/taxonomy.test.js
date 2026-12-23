import test from 'node:test';
import assert from 'node:assert/strict';
import { store } from '../src/store.js';
import { registerWorker, unregisterWorker, onlineWorkerCount } from '../src/dispatch.js';
import { validatePayerCategory, createCategory, deleteCategory, getCategories, MAX_CATEGORIES } from '../src/categories.js';

test('concurrent taxonomy edits retain every entry and enforce the cap', async () => {
  const names = ['sports', 'news', 'games', 'music'];
  await Promise.all(names.map(createCategory));
  assert.deepEqual((await getCategories()).sort(), names.sort());
  await assert.rejects(createCategory('SPORTS'), { status: 409 });
  await assert.rejects(deleteCategory('missing'), { status: 404 });
  await Promise.all(Array.from({ length: MAX_CATEGORIES - 4 }, (_, i) => createCategory(String(i))));
  await assert.rejects(createCategory('overflow'), { status: 400 });
  await store.delete('known-categories');
});

test('unknown declarations leave generalists and specialists distinct', async () => {
  await createCategory('sports');
  for (const categories of [[], ['sports']]) {
    const res = {};
    assert.deepEqual(await registerWorker('test', res, [...categories, 'typo']), {
      categories, rejectedCategories: ['typo'],
    });
    assert.equal(await onlineWorkerCount(), 1);
    await unregisterWorker('test', res);
    assert.equal(await onlineWorkerCount(), 0);
  }
});

test('close during a pending taxonomy read prevents presence', async t => {
  let release;
  t.mock.method(store, 'get', () => new Promise(resolve => { release = resolve; }));
  const res = {};
  const pending = registerWorker('early', res, ['sports']);
  await unregisterWorker('early', res);
  release(['sports']);
  assert.equal(await pending, null);
  assert.equal(await onlineWorkerCount(), 0);
});

test('oracle checks categories before classic and API-key payment handling', async () => {
  await store.delete('known-categories');
  const free = { body: { category: ' Free ' } };
  await validatePayerCategory(free, {}, () => {});
  assert.equal(free.body.category, ' Free ');
  await createCategory('sports');
  for (const headers of [{}, { authorization: 'Bearer ak_live_test' }]) {
    const req = { headers, body: { category: 'weather' } };
    const res = { status: code => ({ json: () => code }) };
    assert.equal(await validatePayerCategory(req, res, assert.fail), 400);
    req.body.category = ' Sports ';
    assert.equal(await validatePayerCategory(req, res, () => req.body.category), 'sports');
  }
});
