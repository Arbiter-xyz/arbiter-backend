'use strict';

const fs = require('fs');
const path = require('path');

const SRC_DIR = path.join(__dirname, '..', 'src');

// Intentional duplicates: none currently. If a duplicate literal is ever
// required, add it here with a comment explaining why.
const ALLOWED_DUPLICATES = new Set([
  // e.g. 'some:prefix', // shared between foo.js and bar.js because ...
]);

// Intentional prefix relationships between different modules' _PREFIX values.
// Keyed as `${shorter} -> ${longer}`.
const ALLOWED_PREFIX_PAIRS = new Set([
  // e.g. 'team: -> team-memberships:', // ...
]);

const DECL_RE = /const\s+([A-Za-z0-9_]+_(?:PREFIX|KEY))\s*=\s*(['"])([^'"]*)\2/g;

function collectDeclarations() {
  const files = fs
    .readdirSync(SRC_DIR)
    .filter((f) => f.endsWith('.js'))
    .sort();

  const decls = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(SRC_DIR, file), 'utf8');
    let match;
    DECL_RE.lastIndex = 0;
    while ((match = DECL_RE.exec(text)) !== null) {
      decls.push({
        file,
        name: match[1],
        value: match[3],
        isPrefix: match[1].endsWith('_PREFIX'),
      });
    }
  }
  return decls;
}

function formatTable(decls) {
  return decls
    .map((d) => `${d.file}\t${d.name}\t${JSON.stringify(d.value)}`)
    .join('\n');
}

describe('store key prefixes', () => {
  const decls = collectDeclarations();

  test('extracts at least one declaration', () => {
    expect(decls.length).toBeGreaterThan(0);
  });

  test('no duplicate literals across files', () => {
    const byValue = new Map();
    for (const d of decls) {
      if (!byValue.has(d.value)) byValue.set(d.value, []);
      byValue.get(d.value).push(d);
    }

    const duplicates = [];
    for (const [value, entries] of byValue.entries()) {
      if (entries.length < 2) continue;
      if (ALLOWED_DUPLICATES.has(value)) continue;
      duplicates.push({ value, entries });
    }

    if (duplicates.length > 0) {
      const detail = duplicates
        .map(
          (dup) =>
            `Duplicate literal ${JSON.stringify(dup.value)}:\n` +
            dup.entries.map((e) => `  ${e.file} ${e.name}`).join('\n')
        )
        .join('\n');
      throw new Error(
        `${detail}\n\nFull declaration table:\n${formatTable(decls)}`
      );
    }
  });

  test('no _PREFIX is a prefix of a different module\'s _PREFIX', () => {
    const prefixes = decls.filter((d) => d.isPrefix);
    const collisions = [];

    for (const a of prefixes) {
      for (const b of prefixes) {
        if (a === b) continue;
        if (a.file === b.file) continue;
        if (a.value === b.value) continue; // handled by duplicate test
        if (!b.value.startsWith(a.value)) continue;
        const pair = `${a.value} -> ${b.value}`;
        if (ALLOWED_PREFIX_PAIRS.has(pair)) continue;
        collisions.push({ a, b, pair });
      }
    }

    if (collisions.length > 0) {
      const detail = collisions
        .map(
          (c) =>
            `Prefix collision ${JSON.stringify(c.a.value)} (${c.a.file} ${c.a.name}) ` +
            `is a prefix of ${JSON.stringify(c.b.value)} (${c.b.file} ${c.b.name})`
        )
        .join('\n');
      throw new Error(
        `${detail}\n\nFull declaration table:\n${formatTable(decls)}`
      );
    }
  });
});
