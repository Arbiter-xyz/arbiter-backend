import test from 'node:test';
import assert from 'node:assert/strict';

import { exactMatchVote, normalize } from '../src/vote.js';

test('normalize trims and lowercases strings', () => {
  assert.equal(normalize('  Hello World  '), 'hello world');
  assert.equal(normalize('MIXED Case'), 'mixed case');
});

test('normalize collapses internal whitespace', () => {
  assert.equal(normalize('a   b\tc\nd'), 'a b c d');
});

test('normalize strips punctuation but keeps letters and digits', () => {
  assert.equal(normalize('The answer is: 42!'), 'the answer is 42');
  assert.equal(normalize('  ! Hello, world?  '), 'hello world');
});

test('normalize preserves Unicode letters and digits across scripts', () => {
  assert.equal(normalize('  Café № 1! '), 'café 1');
  assert.equal(normalize('Москва, 2026.'), 'москва 2026');
  assert.equal(normalize('東京 100%'), '東京 100');
});

test('normalize returns empty string for empty, whitespace, or punctuation-only input', () => {
  assert.equal(normalize(''), '');
  assert.equal(normalize('   \t\n  '), '');
  assert.equal(normalize('!!! ... ??? ---'), '');
});

test('exactMatchVote groups equivalent normalized answers', () => {
  const result = exactMatchVote([
    { workerId: 'w1', answer: '  Foo Bar ' },
    { workerId: 'w2', answer: 'foo   bar' },
    { workerId: 'w3', answer: 'something else' },
  ]);
  assert.equal(result.consensus, '  Foo Bar ');
  assert.deepEqual(result.matchingWorkerIds, ['w1', 'w2']);
  assert.equal(result.confidence, 2 / 3);
  assert.equal(result.allAgree, false);
});

test('exactMatchVote reports unanimous agreement', () => {
  const result = exactMatchVote([
    { workerId: 'w1', answer: '42' },
    { workerId: 'w2', answer: '42.' },
  ]);
  assert.equal(result.consensus, '42');
  assert.equal(result.confidence, 1);
  assert.equal(result.allAgree, true);
});

test('exactMatchVote handles a single submission', () => {
  const result = exactMatchVote([{ workerId: 'w1', answer: 'Yes!' }]);
  assert.equal(result.consensus, 'Yes!');
  assert.deepEqual(result.matchingWorkerIds, ['w1']);
  assert.equal(result.confidence, 1);
  assert.equal(result.allAgree, true);
});

test('exactMatchVote preserves representative of the winning group when it is not first', () => {
  const result = exactMatchVote([
    { workerId: 'w1', answer: 'No' },
    { workerId: 'w2', answer: 'Yes!' },
    { workerId: 'w3', answer: 'yes' },
  ]);
  assert.equal(result.consensus, 'Yes!');
  assert.deepEqual(result.matchingWorkerIds, ['w2', 'w3']);
  assert.equal(result.confidence, 2 / 3);
  assert.equal(result.allAgree, false);
});

test('exactMatchVote breaks exact ties deterministically in favor of the first-seen group', () => {
  const tie2 = exactMatchVote([
    { workerId: 'w1', answer: 'Alpha' },
    { workerId: 'w2', answer: 'Beta' },
    { workerId: 'w3', answer: 'beta.' },
    { workerId: 'w4', answer: 'alpha!' },
  ]);
  assert.equal(tie2.consensus, 'Alpha');
  assert.deepEqual(tie2.matchingWorkerIds, ['w1', 'w4']);
  assert.equal(tie2.confidence, 0.5);
  assert.equal(tie2.allAgree, false);
});

test('exactMatchVote handles complete disagreement across workers', () => {
  const result = exactMatchVote([
    { workerId: 'w1', answer: 'Red' },
    { workerId: 'w2', answer: 'Green' },
    { workerId: 'w3', answer: 'Blue' },
  ]);
  assert.equal(result.consensus, 'Red');
  assert.deepEqual(result.matchingWorkerIds, ['w1']);
  assert.equal(result.confidence, 1 / 3);
  assert.equal(result.allAgree, false);
});
