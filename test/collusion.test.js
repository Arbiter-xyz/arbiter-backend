'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const collusion = require('../src/collusion');

const {
  scorePair,
  detectCollusion,
  pairKey,
} = collusion;

test('collusion module exports expected functions', () => {
  assert.equal(typeof scorePair, 'function');
  assert.equal(typeof detectCollusion, 'function');
});

test('pairKey is order-independent', () => {
  assert.equal(pairKey('a', 'b'), pairKey('b', 'a'));
  assert.notEqual(pairKey('a', 'b'), pairKey('a', 'c'));
});

test('scorePair returns zero for no shared activity', () => {
  const score = scorePair({ id: 'a', bids: [] }, { id: 'b', bids: [] });
  assert.equal(score, 0);
});

test('scorePair increases with shared bids', () => {
  const a = { id: 'a', bids: [{ auctionId: 'x', amount: 100 }] };
  const b = { id: 'b', bids: [{ auctionId: 'x', amount: 100 }] };
  const c = { id: 'c', bids: [{ auctionId: 'y', amount: 100 }] };

  const shared = scorePair(a, b);
  const disjoint = scorePair(a, c);

  assert.ok(shared > disjoint);
});

test('detectCollusion flags a suspicious pair', () => {
  const participants = [
    { id: 'a', bids: [{ auctionId: 'x', amount: 100 }, { auctionId: 'y', amount: 200 }] },
    { id: 'b', bids: [{ auctionId: 'x', amount: 100 }, { auctionId: 'y', amount: 200 }] },
    { id: 'c', bids: [{ auctionId: 'z', amount: 300 }] },
  ];

  const result = detectCollusion(participants);
  assert.ok(Array.isArray(result));
  assert.ok(result.some((entry) => {
    const ids = entry.participants || entry.pair || [entry.a, entry.b];
    return ids.includes('a') && ids.includes('b');
  }));
});

test('detectCollusion returns empty for independent participants', () => {
  const participants = [
    { id: 'a', bids: [{ auctionId: 'x', amount: 100 }] },
    { id: 'b', bids: [{ auctionId: 'y', amount: 200 }] },
  ];

  const result = detectCollusion(participants);
  assert.ok(Array.isArray(result));
  assert.equal(result.length, 0);
});
