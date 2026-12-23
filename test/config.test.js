import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_WEBHOOK_RETRY_POLICY,
  WEBHOOK_RETRY_POLICY_BOUNDS,
  validateWebhookRetryPolicy,
  contractCompatibility,
  bigIntEnv,
  positiveInt,
  normalizedChoice,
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

test('bigIntEnv parses a valid non-negative integer', () => {
  assert.equal(bigIntEnv('NONEXISTENT_1', 12345n), 12345n);
  assert.equal(bigIntEnv('NONEXISTENT_2', 0n), 0n);
  assert.equal(bigIntEnv('NONEXISTENT_3'), 0n);
  assert.equal(bigIntEnv('NONEXISTENT_4'), 0n);
});

test('bigIntEnv rejects malformed values naming the variable', () => {
  for (const bad of ['1.5', 'abc', '-1', '1e3', ' 5']) {
    const varName = `TEST_BIGINT_${Math.random().toString(36)}`;
    process.env[varName] = bad;
    try {
      assert.throws(
        () => bigIntEnv(varName),
        (err) => err instanceof Error && new RegExp(varName).test(err.message),
        `expected error naming ${varName} for ${JSON.stringify(bad)}`,
      );
    } finally {
      delete process.env[varName];
    }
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


test('normalizedChoice lowercases valid values and rejects unknown ones naming the variable', () => {
  assert.equal(normalizedChoice('TEST_CHOICE', 'JSON', 'pretty', ['json', 'pretty']), 'json');
  assert.equal(normalizedChoice('TEST_CHOICE', undefined, 'pretty', ['json', 'pretty']), 'pretty');
  assert.throws(
    () => normalizedChoice('LOG_LEVEL', 'verbose', 'info', ['info', 'warn']),
    (err) => err instanceof Error && /LOG_LEVEL must be one of info, warn/.test(err.message),
  );
});

test('config module load rejects an invalid LOG_LEVEL naming the variable and allowed values', async () => {
  const prev = process.env.LOG_LEVEL;
  try {
    process.env.LOG_LEVEL = 'verbose';
    await assert.rejects(
      import(`../src/config.js?badLOG_LEVEL=verbose&t=${Date.now()}`),
      (err) => err instanceof Error && /LOG_LEVEL must be one of/.test(err.message),
    );
  } finally {
    if (prev === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = prev;
  }
});

test('config module load normalizes LOG_FORMAT=JSON to json', async () => {
  const prev = process.env.LOG_FORMAT;
  try {
    process.env.LOG_FORMAT = 'JSON';
    const { config } = await import(`../src/config.js?fmt=JSON&t=${Date.now()}`);
    assert.equal(config.logFormat, 'json');
  } finally {
    if (prev === undefined) delete process.env.LOG_FORMAT;
    else process.env.LOG_FORMAT = prev;
  }
});
