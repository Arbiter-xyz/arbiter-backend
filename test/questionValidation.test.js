import test from 'node:test';
import assert from 'node:assert/strict';
import { validateQuestion, validateAnswer, isBlank } from '../src/questionValidation.js';
import { config } from '../src/config.js';

// Issue #562: the single question check shared by POST /oracle/sandbox and
// every question-creating branch of POST /oracle.
test('validateQuestion accepts a non-empty string within the limit', () => {
  assert.equal(validateQuestion('Is it raining in Lagos?'), null);
  assert.equal(validateQuestion('x'.repeat(config.maxQuestionLength)), null);
});

test('validateQuestion requires a non-empty string', () => {
  for (const bad of [undefined, null, '', 0, 42, true, {}, ['q']]) {
    assert.equal(validateQuestion(bad), 'body.question (string) is required');
  }
});

test('validateQuestion rejects whitespace-only and zero-width-only questions', () => {
  for (const bad of ['   ', '\n\t', '\u200B', ' \u200B\t ']) {
    assert.equal(validateQuestion(bad), 'body.question must not be blank');
  }
});

test('validateQuestion rejects a question longer than config.maxQuestionLength', () => {
  assert.equal(
    validateQuestion('x'.repeat(config.maxQuestionLength + 1)),
    `body.question must be at most ${config.maxQuestionLength} characters`,
  );
});

test('validateQuestion honors an explicit maxLength', () => {
  assert.equal(validateQuestion('abc', 3), null);
  assert.equal(validateQuestion('abcd', 3), 'body.question must be at most 3 characters');
});

// Issue #738: whitespace-only and zero-width-only input is blank, not valid.
test('validateQuestion rejects blank questions (whitespace and zero-width only)', () => {
  for (const bad of ['   ', '\n\t', ' \n\t ', '\u200b', '\u200b\u200b\u200b', '\u200b \u200b', '\ufeff']) {
    assert.equal(validateQuestion(bad), 'body.question must not be blank', JSON.stringify(bad));
  }
});

test('validateQuestion still accepts questions that merely contain zero-width characters', () => {
  assert.equal(validateQuestion('why\u200b is 2+2?'), null);
  assert.equal(validateQuestion('a\u200b'), null);
});

test('validateAnswer rejects blank answers before they can fill a quorum slot', () => {
  for (const bad of ['', '   ', '\n\t', '\u200b', '\u200b \n']) {
    assert.equal(validateAnswer(bad), 'answer must not be blank', JSON.stringify(bad));
  }
  assert.equal(validateAnswer('42'), null);
  assert.equal(validateAnswer('yes\u200b'), null, 'visible content with a stray zero-width char is not blank');
  assert.equal(
    validateAnswer('x'.repeat(config.maxAnswerLength + 1)),
    `answer must be at most ${config.maxAnswerLength} characters`,
  );
});

test('isBlank sees through whitespace and zero-width characters only', () => {
  assert.equal(isBlank('  \n\t '), true);
  assert.equal(isBlank('\u200b'), true);
  assert.equal(isBlank('\ufeff'), true);
  assert.equal(isBlank(''), true);
  assert.equal(isBlank('a\u200b'), false);
  assert.equal(isBlank('0'), false);
});
