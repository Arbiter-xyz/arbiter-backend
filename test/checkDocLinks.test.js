import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { githubSlug, collectHeadingSlugs, checkLinks } from '../scripts/check-doc-links.js';

test('githubSlug handles backticks, punctuation, and spacing', () => {
  assert.equal(githubSlug('`GET /admin/fees`'), 'get-adminfees');
  assert.equal(githubSlug('Hello, World!'), 'hello-world');
  assert.equal(githubSlug('  Spaced   Out  '), 'spaced-out');
  assert.equal(githubSlug('A_B-C'), 'a_b-c');
  assert.equal(githubSlug('What to do when...'), 'what-to-do-when');
});

test('collectHeadingSlugs dedupes repeated headings like GitHub', () => {
  const md = '# Title\n## Foo\n## Foo\n### Foo\n';
  const slugs = collectHeadingSlugs(md);
  assert.ok(slugs.has('title'));
  assert.ok(slugs.has('foo'));
  assert.ok(slugs.has('foo-1'));
  assert.ok(slugs.has('foo-2'));
});

test('checkLinks flags missing relative link and missing anchor', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doclinks-'));
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'README.md'), '[ok](docs/a.md)\n[bad](docs/missing.md)\n[anch](docs/a.md#nope)\n');
  fs.writeFileSync(path.join(root, 'docs/a.md'), '# Hello\n\nSee [self](#hello).\n');
  const { errors } = checkLinks({ root });
  assert.ok(errors.some((e) => e.includes('missing.md')));
  assert.ok(errors.some((e) => e.includes('#nope')));
  assert.ok(!errors.some((e) => e.includes('docs/a.md)'))); // valid file link
});
