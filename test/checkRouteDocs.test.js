'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'check-route-docs.js');

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-docs-'));
  const srcDir = path.join(dir, 'src');
  const docsDir = path.join(dir, 'docs', 'api');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(docsDir, { recursive: true });

  const serverFile = path.join(srcDir, 'server.js');
  fs.writeFileSync(
    serverFile,
    [
      "const express = require('express');",
      'const app = express();',
      "app.get('/health', (req, res) => res.json({ ok: true }));",
      "app.post('/billing/checkout', (req, res) => res.json({}));",
      "app.put('/workers/:address/analytics', (req, res) => res.json({}));",
      "app.patch('/leaderboard/xp', (req, res) => res.json({}));",
      "app.delete('/oracle/:jobId/cancel', (req, res) => res.json({}));",
      "app.get('/documented/route', (req, res) => res.json({}));",
      'module.exports = app;',
      '',
    ].join('\n')
  );

  fs.writeFileSync(
    path.join(docsDir, 'routes.md'),
    ['# API', '', 'GET /documented/route', ''].join('\n')
  );

  return { dir, serverFile, docsDir };
}

function runScript(args, cwd) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
  });
}

test('lists every route registered in the fixture server file', () => {
  const { dir, serverFile, docsDir } = makeFixture();
  try {
    const result = runScript(['--server', serverFile, '--docs', docsDir], dir);
    const output = `${result.stdout}\n${result.stderr}`;

    for (const route of [
      '/health',
      '/billing/checkout',
      '/workers/:address/analytics',
      '/leaderboard/xp',
      '/oracle/:jobId/cancel',
      '/documented/route',
    ]) {
      assert.ok(
        output.includes(route),
        `expected output to include route ${route}\n---\n${output}`
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('warn mode exits 0 even when routes are undocumented', () => {
  const { dir, serverFile, docsDir } = makeFixture();
  try {
    const result = runScript(['--server', serverFile, '--docs', docsDir], dir);
    assert.strictEqual(
      result.status,
      0,
      `expected exit 0 in warn mode, got ${result.status}\n${result.stdout}\n${result.stderr}`
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--strict exits 1 when any route is missing from the docs', () => {
  const { dir, serverFile, docsDir } = makeFixture();
  try {
    const result = runScript(
      ['--server', serverFile, '--docs', docsDir, '--strict'],
      dir
    );
    assert.strictEqual(
      result.status,
      1,
      `expected exit 1 in strict mode, got ${result.status}\n${result.stdout}\n${result.stderr}`
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--strict exits 0 when every route is documented', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-docs-'));
  try {
    const srcDir = path.join(dir, 'src');
    const docsDir = path.join(dir, 'docs', 'api');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(docsDir, { recursive: true });

    const serverFile = path.join(srcDir, 'server.js');
    fs.writeFileSync(
      serverFile,
      [
        'const app = require("express")();',
        "app.get('/health', (req, res) => res.json({ ok: true }));",
        "app.post('/billing/checkout', (req, res) => res.json({}));",
        'module.exports = app;',
        '',
      ].join('\n')
    );

    fs.writeFileSync(
      path.join(docsDir, 'routes.md'),
      ['# API', '', 'GET /health', 'POST /billing/checkout', ''].join('\n')
    );

    const result = runScript(
      ['--server', serverFile, '--docs', docsDir, '--strict'],
      dir
    );
    assert.strictEqual(
      result.status,
      0,
      `expected exit 0 in strict mode, got ${result.status}\n${result.stdout}\n${result.stderr}`
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});