import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { slugify, extractHeadings, collectLinks } from '../scripts/check-doc-links.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('every link in the repo resolves (files and #anchors)', () => {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-doc-links.js')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('slugify drops backticks and punctuation, lowercases, spaces to hyphens', () => {
  assert.equal(slugify('Use `GET /v1` now!'), 'use-get-v1-now');
  assert.equal(slugify('Arbiter High Error Rate (5xx)'), 'arbiter-high-error-rate-5xx');
  assert.equal(slugify('ArbiterBackendDown'), 'arbiterbackenddown');
  assert.equal(slugify('escrow: stranded?'), 'escrow-stranded');
});

test('extractHeadings ignores fenced code and suffixes duplicate slugs', () => {
  const md = [
    '# Title',
    '## The `store` metric',
    '```bash',
    '# not a heading](./nope.md)',
    '```',
    '## The store metric',
    '### Deep',
  ].join('\n');
  assert.deepEqual([...extractHeadings(md)], ['title', 'the-store-metric', 'the-store-metric-1', 'deep']);
});

test('collectLinks finds blob URLs and relative links with line numbers', () => {
  const md = [
    'see [other](./other.md#part) and <https://example.com/x>',
    '```',
    '[ignored](./gone.md)',
    '```',
    '`[also](./ignored.md)`',
    'blob: https://github.com/Arbiter-xyz/arbiter-backend/blob/main/docs/a.md#b',
  ].join('\n');
  assert.deepEqual(collectLinks('README.md', md), [
    { target: './other.md#part', line: 1, kind: 'relative' },
    { target: 'docs/a.md#b', line: 6, kind: 'blob' },
  ]);
});
