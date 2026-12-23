import test from 'node:test';
import assert from 'node:assert/strict';

import { parsePage, AdminQueryError } from '../src/admin.js';

// #649: admin pagination must reject negative/NaN limit and offset
// instead of letting them reach slice().

test('parsePage keeps historical defaults when params are absent', () => {
  assert.deepEqual(parsePage({}), { limit: 50, offset: 0 });
  assert.deepEqual(parsePage(), { limit: 50, offset: 0 });
});

test('parsePage accepts valid values unchanged', () => {
  assert.deepEqual(parsePage({ limit: '1', offset: '0' }), { limit: 1, offset: 0 });
  assert.deepEqual(parsePage({ limit: '200', offset: '37' }), { limit: 200, offset: 37 });
  assert.deepEqual(parsePage({ limit: '25' }), { limit: 25, offset: 0 });
  assert.deepEqual(parsePage({ offset: '10' }), { limit: 50, offset: 10 });
});

test('parsePage rejects the reported bad inputs', () => {
  assert.throws(() => parsePage({ limit: '-1' }), AdminQueryError);
  assert.throws(() => parsePage({ limit: 'abc' }), AdminQueryError);
  assert.throws(() => parsePage({ offset: '-3' }), AdminQueryError);
});

test('parsePage rejects other non-integer or out-of-range values', () => {
  for (const query of [
    { limit: '0' },
    { limit: '201' },
    { limit: '1.5' },
    { limit: '' },
    { limit: ['10', '20'] },
    { offset: '1.5' },
    { offset: 'abc' },
    { offset: '' },
  ]) {
    assert.throws(() => parsePage(query), AdminQueryError, JSON.stringify(query));
  }
});
