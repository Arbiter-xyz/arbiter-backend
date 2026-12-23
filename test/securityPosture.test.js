import test from 'node:test';
import assert from 'node:assert/strict';

import { checkSecurityPosture } from '../src/securityPosture.js';

function baseEnv(overrides = {}) {
  return {
    NODE_ENV: 'production',
    SESSION_SECRET: 'a'.repeat(64),
    ...overrides,
  };
}

test('production with a strong SESSION_SECRET passes', () => {
  const result = checkSecurityPosture(baseEnv());
  assert.equal(result.ok, true);
  assert.equal(result.fatal, false);
});

test('missing SESSION_SECRET is reported as an error, not fatal', () => {
  const result = checkSecurityPosture(baseEnv({ SESSION_SECRET: '' }));
  assert.equal(result.ok, false);
  assert.equal(result.fatal, false);
  assert.ok(
    result.issues.some((i) => i.level === 'error' && /SESSION_SECRET/.test(i.message)),
    'expected an error-level SESSION_SECRET issue',
  );
});

test('short SESSION_SECRET is reported as an error', () => {
  const result = checkSecurityPosture(baseEnv({ SESSION_SECRET: 'short' }));
  assert.equal(result.ok, false);
  assert.equal(result.fatal, false);
  assert.ok(
    result.issues.some((i) => i.level === 'error' && /SESSION_SECRET/.test(i.message)),
    'expected an error-level SESSION_SECRET issue',
  );
});

test('development mode does not require a strong SESSION_SECRET', () => {
  const result = checkSecurityPosture(baseEnv({ NODE_ENV: 'development', SESSION_SECRET: '' }));
  assert.equal(result.fatal, false);
});

test('missing SESSION_SECRET in production does not refuse to start', () => {
  const result = checkSecurityPosture(baseEnv({ SESSION_SECRET: '' }));
  assert.equal(result.fatal, false);
  assert.ok(
    !result.issues.some((i) => /REFUSING TO START: SESSION_SECRET/.test(i.message)),
    'SESSION_SECRET should not be fatal',
  );
});

test('posture result exposes issues array', () => {
  const result = checkSecurityPosture(baseEnv({ SESSION_SECRET: '' }));
  assert.ok(Array.isArray(result.issues));
});
