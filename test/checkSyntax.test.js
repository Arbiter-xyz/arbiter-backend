import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(__dirname, '..', 'scripts', 'check-syntax.js');

function runCheck(target) {
  return spawnSync(process.execPath, [scriptPath, target], {
    encoding: 'utf8',
    timeout: 10000,
  });
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'check-syntax-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('exits 0 and reports 2 file(s) for two valid files', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'b.js'), 'export const b = 2;\n');

    const result = runCheck(dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /2 file\(s\)/);
  });
});

test('exits 1 and names the failing second file (guards #564)', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'b.js'), 'export const b = ;\n');

    const result = runCheck(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /b\.js/);
  });
});

test('includes nested subdirectory files and skips node_modules', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
    mkdirSync(join(dir, 'nested'));
    writeFileSync(join(dir, 'nested', 'c.js'), 'export const c = 3;\n');
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', 'bad.js'), 'export const bad = ;\n');

    const result = runCheck(dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /2 file\(s\)/);
  });
});

test('checks 0 files and exits 0 for a non-existent directory', () => {
  withTempDir((dir) => {
    const missing = join(dir, 'does-not-exist');

    const result = runCheck(missing);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /0 file\(s\)/);
  });
});
