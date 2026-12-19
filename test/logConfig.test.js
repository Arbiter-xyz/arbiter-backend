import test from 'node:test';
import assert from 'node:assert/strict';

import { LOG_LEVELS, LOG_FORMATS, parseLogLevel, parseLogFormat } from '../src/config.js';

test('parseLogLevel accepts every pino level, case-insensitively', () => {
  for (const level of LOG_LEVELS) {
    assert.equal(parseLogLevel(level), level);
  }
  assert.equal(parseLogLevel('INFO'), 'info');
  assert.equal(parseLogLevel(' trace '), 'trace');
});

test('parseLogLevel defaults to info when unset or empty', () => {
  assert.equal(parseLogLevel(undefined), 'info');
  assert.equal(parseLogLevel(''), 'info');
});

test('parseLogLevel rejects invalid levels naming LOG_LEVEL and the allowed values', () => {
  for (const bad of ['verbose', 'WARNING', 'silly', '  ']) {
    assert.throws(
      () => parseLogLevel(bad),
      (err) =>
        err instanceof Error &&
        /LOG_LEVEL/.test(err.message) &&
        LOG_LEVELS.every((l) => err.message.includes(l)),
      `expected error naming LOG_LEVEL and allowed values for ${JSON.stringify(bad)}`,
    );
  }
});

test('parseLogFormat lowercases so JSON/JSON still emits JSON lines', () => {
  assert.equal(parseLogFormat('JSON', 'pretty'), 'json');
  assert.equal(parseLogFormat('Pretty', 'json'), 'pretty');
  assert.equal(parseLogFormat(undefined, 'json'), 'json');
  assert.equal(parseLogFormat('', 'pretty'), 'pretty');
});

test('parseLogFormat rejects unknown formats naming LOG_FORMAT', () => {
  for (const bad of ['text', 'ndjson', 'JSONL']) {
    assert.throws(
      () => parseLogFormat(bad, 'json'),
      (err) =>
        err instanceof Error &&
        /LOG_FORMAT/.test(err.message) &&
        LOG_FORMATS.every((f) => err.message.includes(f)),
      `expected error naming LOG_FORMAT and allowed values for ${JSON.stringify(bad)}`,
    );
  }
});

test('config module load fails on LOG_LEVEL=verbose with an actionable message', async () => {
  const prev = process.env.LOG_LEVEL;
  try {
    process.env.LOG_LEVEL = 'verbose';
    await assert.rejects(
      import(`../src/config.js?badlevel=${Date.now()}`),
      (err) => err instanceof Error && /LOG_LEVEL/.test(err.message) && err.message.includes('verbose'),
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
    const mod = await import(`../src/config.js?fmt=${Date.now()}`);
    assert.equal(mod.config.logFormat, 'json');
  } finally {
    if (prev === undefined) delete process.env.LOG_FORMAT;
    else process.env.LOG_FORMAT = prev;
  }
});
