'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const paymentReversals = require('../src/paymentReversals');

const {
  createReversalRecord,
  listReversals,
} = paymentReversals;

test('paymentReversals module exposes reversal helpers', () => {
  assert.equal(typeof createReversalRecord, 'function');
  assert.equal(typeof listReversals, 'function');
});

test('createReversalRecord builds a normalized reversal record', () => {
  const record = createReversalRecord({
    paymentId: 'pay_123',
    amountCents: 2500,
    reason: 'duplicate charge',
    requestedBy: 'user_42',
  });

  assert.equal(record.paymentId, 'pay_123');
  assert.equal(record.amountCents, 2500);
  assert.equal(record.reason, 'duplicate charge');
  assert.equal(record.requestedBy, 'user_42');
  assert.equal(record.status, 'pending');
  assert.ok(record.id, 'record should have an id');
  assert.ok(record.createdAt, 'record should have a createdAt timestamp');
});

test('createReversalRecord rejects missing paymentId', () => {
  assert.throws(
    () => createReversalRecord({ amountCents: 100, reason: 'test' }),
    /paymentId/i
  );
});

test('createReversalRecord rejects non-positive amount', () => {
  assert.throws(
    () => createReversalRecord({ paymentId: 'pay_1', amountCents: 0, reason: 'test' }),
    /amount/i
  );
});

test('listReversals returns an array of reversal records', () => {
  const reversals = listReversals();
  assert.ok(Array.isArray(reversals));
});

test('listReversals includes a newly created reversal record', () => {
  const record = createReversalRecord({
    paymentId: 'pay_list_1',
    amountCents: 500,
    reason: 'customer request',
    requestedBy: 'user_7',
  });

  const reversals = listReversals();
  assert.ok(
    reversals.some((r) => r.id === record.id),
    'listReversals should include the created record'
  );
});
