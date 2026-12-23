import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import config from '../src/config.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverPath = join(__dirname, '..', 'src', 'server.js');
const serverSource = readFileSync(serverPath, 'utf8');

// Collect every bucket name passed as a string literal to rateLimited('<name>', ...).
const bucketPattern = /rateLimited\(\s*['"]([^'"]+)['"]/g;
const usedBuckets = new Set();
let match;
while ((match = bucketPattern.exec(serverSource)) !== null) {
  usedBuckets.add(match[1]);
}

describe('rateLimited() buckets exist in config.rateLimits', () => {
  it('finds at least one rateLimited() call site', () => {
    assert.ok(usedBuckets.size > 0, 'expected to find rateLimited() call sites in src/server.js');
  });

  it('every rateLimited() bucket is defined in config.rateLimits with finite positive max and windowMs', () => {
    const rateLimits = config.rateLimits || {};
    for (const bucket of usedBuckets) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(rateLimits, bucket),
        `rateLimited('${bucket}') references unknown bucket '${bucket}' (not in config.rateLimits)`,
      );
      const { max, windowMs } = rateLimits[bucket];
      assert.ok(Number.isFinite(max) && max > 0, `config.rateLimits['${bucket}'].max must be a finite positive number, got ${max}`);
      assert.ok(Number.isFinite(windowMs) && windowMs > 0, `config.rateLimits['${bucket}'].windowMs must be a finite positive number, got ${windowMs}`);
    }
  });

  it('every configured bucket is used at least once in src/server.js', () => {
    const rateLimits = config.rateLimits || {};
    for (const bucket of Object.keys(rateLimits)) {
      assert.ok(
        usedBuckets.has(bucket),
        `config.rateLimits['${bucket}'] is defined but never used by rateLimited() in src/server.js`,
      );
    }
  });
});
