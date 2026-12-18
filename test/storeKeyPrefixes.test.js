// Static guard for store key prefixes (issue #695).
//
// Store keys are plain strings built from per-module constants. Two
// modules declaring the same literal, or one _PREFIX that is a strict
// prefix of another module's _PREFIX (so startsWith scans or erasure
// sweeps match the wrong family), would corrupt data silently. This
// test reads every src/*.js file as text and rules both out.
//
// Allowlist: intentionally empty. The scan of current main finds no
// duplicate literals and no cross-module _PREFIX collisions (near
// pairs such as `job-owner:` / `job-webhook-owner:` and `team:` /
// `team-memberships:` share a stem but neither is a string prefix of
// the other). If a future collision is deliberate, add it to
// ALLOWLIST below with a comment saying why it is safe.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

const ALLOWLIST = new Set([
  // No entries needed on current main; see header comment.
]);

const SRC_DIR = fileURLToPath(new URL('../src', import.meta.url));
const DECLARATION = /const\s+([A-Z0-9_]*(?:PREFIX|KEY))\s*=\s*(?:'([^']*)'|"([^"]*)")/g;

function collectDeclarations() {
  const declarations = [];
  for (const file of readdirSync(SRC_DIR).filter((f) => f.endsWith('.js')).sort()) {
    const text = readFileSync(join(SRC_DIR, file), 'utf8');
    for (const match of text.matchAll(DECLARATION)) {
      declarations.push({ file, name: match[1], value: match[2] ?? match[3] });
    }
  }
  return declarations;
}

function formatTable(declarations) {
  const lines = declarations.map((d) => `  ${d.file} ${d.name} = '${d.value}'`);
  return [`store key declarations (${declarations.length}):`, ...lines].join('\n');
}

test('store key prefixes: no duplicate literals across modules', () => {
  const declarations = collectDeclarations();
  // Guard against the extractor silently rotting (renamed src/, new
  // quote style): a near-empty scan must fail loudly, not pass vacuously.
  assert.ok(
    declarations.length >= 20,
    `expected to find many PREFIX/KEY declarations, found ${declarations.length}\n${formatTable(declarations)}`,
  );

  const byValue = new Map();
  for (const d of declarations) {
    const owners = byValue.get(d.value) ?? [];
    owners.push(d);
    byValue.set(d.value, owners);
  }

  const violations = [];
  for (const [value, owners] of byValue) {
    const files = new Set(owners.map((o) => o.file));
    if (files.size > 1 && !ALLOWLIST.has(value)) {
      const where = owners.map((o) => `${o.file}: ${o.name}`).join(', ');
      violations.push(`duplicate literal '${value}' declared in multiple modules: ${where}`);
    }
  }

  assert.deepEqual(
    violations,
    [],
    `colliding store key literals:\n${violations.join('\n')}\n${formatTable(declarations)}`,
  );
});

test('store key prefixes: no _PREFIX is a prefix of another module\'s _PREFIX', () => {
  const declarations = collectDeclarations();
  assert.ok(
    declarations.length >= 20,
    `expected to find many PREFIX/KEY declarations, found ${declarations.length}\n${formatTable(declarations)}`,
  );

  const prefixes = declarations.filter((d) => d.name.endsWith('PREFIX'));
  const violations = [];
  for (const a of prefixes) {
    for (const b of prefixes) {
      if (a.file === b.file || a.value === b.value) continue;
      if (b.value.startsWith(a.value) && !ALLOWLIST.has(`${a.value} < ${b.value}`)) {
        violations.push(
          `${a.file}: ${a.name} '${a.value}' is a prefix of ${b.file}: ${b.name} '${b.value}'`,
        );
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `cross-module _PREFIX collisions:\n${violations.join('\n')}\n${formatTable(declarations)}`,
  );
});
