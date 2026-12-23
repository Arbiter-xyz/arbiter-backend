import test from 'node:test';
import assert from 'node:assert/strict';

import {
  config,
  DEFAULT_WEBHOOK_RETRY_POLICY,
  WEBHOOK_RETRY_POLICY_BOUNDS,
  validateWebhookRetryPolicy,
  contractCompatibility,
  parseMinStakeStroops,
  positiveInt,
} from '../src/config.js';

test('validateWebhookRetryPolicy returns the default policy when unset', () => {
  assert.deepEqual(validateWebhookRetryPolicy(undefined), { ...DEFAULT_WEBHOOK_RETRY_POLICY });
  assert.deepEqual(validateWebhookRetryPolicy(null), { ...DEFAULT_WEBHOOK_RETRY_POLICY });
});

test('validateWebhookRetryPolicy accepts an in-range policy unchanged', () => {
  assert.deepEqual(validateWebhookRetryPolicy({ attempts: 3, baseDelayMs: 500 }), {
    attempts: 3,
    baseDelayMs: 500,
  });
});

test('validateWebhookRetryPolicy rejects out-of-range attempts', () => {
  const b = WEBHOOK_RETRY_POLICY_BOUNDS;
  assert.throws(() => validateWebhookRetryPolicy({ attempts: b.minAttempts - 1, baseDelayMs: 500 }), /attempts/);
  assert.throws(() => validateWebhookRetryPolicy({ attempts: b.maxAttempts + 1, baseDelayMs: 500 }), /attempts/);
  assert.throws(() => validateWebhookRetryPolicy({ attempts: 1.5, baseDelayMs: 500 }), /attempts/);
});

test('validateWebhookRetryPolicy rejects out-of-range baseDelayMs', () => {
  const b = WEBHOOK_RETRY_POLICY_BOUNDS;
  assert.throws(() => validateWebhookRetryPolicy({ attempts: 2, baseDelayMs: b.minBaseDelayMs - 1 }), /baseDelayMs/);
  assert.throws(() => validateWebhookRetryPolicy({ attempts: 2, baseDelayMs: b.maxBaseDelayMs + 1 }), /baseDelayMs/);
});

test('contractCompatibility exposes a version and a lowercased wasm hash', () => {
  assert.equal(typeof contractCompatibility.version, 'string');
  assert.equal(contractCompatibility.wasmHash, contractCompatibility.wasmHash.toLowerCase());
});

test('parseMinStakeStroops parses a valid non-negative integer', () => {
  assert.equal(parseMinStakeStroops('12345'), 12345n);
  assert.equal(parseMinStakeStroops('0'), 0n);
  assert.equal(parseMinStakeStroops(undefined), 0n);
  assert.equal(parseMinStakeStroops(''), 0n);
});

test('parseMinStakeStroops rejects malformed values naming the variable', () => {
  for (const bad of ['1.5', 'abc', '-1', '1e3', ' 5']) {
    assert.throws(
      () => parseMinStakeStroops(bad),
      (err) => err instanceof Error && /WORKER_MIN_STAKE_STROOPS/.test(err.message),
      `expected error naming WORKER_MIN_STAKE_STROOPS for ${JSON.stringify(bad)}`,
    );
  }
});

test('config module load validates WORKER_MIN_STAKE_STROOPS', async () => {
  const prev = process.env.WORKER_MIN_STAKE_STROOPS;
  try {
    process.env.WORKER_MIN_STAKE_STROOPS = '1.5';
    await assert.rejects(
      import(`../src/config.js?bad=${Date.now()}`),
      (err) => err instanceof Error && /WORKER_MIN_STAKE_STROOPS/.test(err.message),
    );
  } finally {
    if (prev === undefined) delete process.env.WORKER_MIN_STAKE_STROOPS;
    else process.env.WORKER_MIN_STAKE_STROOPS = prev;
  }
});

test('positiveInt returns the fallback when unset or empty', () => {
  assert.equal(positiveInt('TEST_POSITIVE_INT', undefined, 42), 42);
  assert.equal(positiveInt('TEST_POSITIVE_INT', '', 42), 42);
});

test('positiveInt accepts positive integers', () => {
  assert.equal(positiveInt('TEST_POSITIVE_INT', '1', 42), 1);
  assert.equal(positiveInt('TEST_POSITIVE_INT', '60000', 42), 60000);
});

test('positiveInt rejects zero, negatives, non-integers, and NaN naming the variable', () => {
  for (const bad of ['0', '-1', '1.5', 'abc', 'NaN']) {
    assert.throws(
      () => positiveInt('TEST_POSITIVE_INT', bad, 42),
      (err) => err instanceof Error && /TEST_POSITIVE_INT/.test(err.message),
      `expected error naming TEST_POSITIVE_INT for ${JSON.stringify(bad)}`,
    );
  }
});

test('config module load rejects invalid rate-limit env vars naming the variable', async () => {
  const cases = [
    ['ORACLE_RATE_LIMIT_WINDOW_MS', '0'],
    ['ORACLE_RATE_LIMIT_WINDOW_MS', '-1'],
    ['ORACLE_RATE_LIMIT_WINDOW_MS', '1.5'],
    ['ORACLE_RATE_LIMIT_MAX', '0'],
    ['WORKER_RATE_LIMIT_WINDOW_MS', '0'],
  ];
  for (const [name, value] of cases) {
    const prev = process.env[name];
    try {
      process.env[name] = value;
      await assert.rejects(
        import(`../src/config.js?bad=${name}=${value}&t=${Date.now()}`),
        (err) => err instanceof Error && new RegExp(name).test(err.message),
        `expected error naming ${name} for ${JSON.stringify(value)}`,
      );
    } finally {
      if (prev === undefined) delete process.env[name];
      else process.env[name] = prev;
    }
  }
});

test('config.draftSuggestions exists with safe defaults (#647)', () => {
  assert.ok(config.draftSuggestions, 'draftSuggestions block must exist');
  assert.equal(typeof config.draftSuggestions.enabled, 'boolean');
  assert.ok(Array.isArray(config.draftSuggestions.tiers));
  assert.ok(config.draftSuggestions.tiers.includes('standard'));
  assert.ok(!config.draftSuggestions.tiers.includes('instant'));
});
