import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../src/config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverSrc = fs.readFileSync(path.resolve(__dirname, '../src/server.js'), 'utf8');
const envExample = fs.readFileSync(path.resolve(__dirname, '../.env.example'), 'utf8');

test('owed and stake reads use the chainRead rate-limit bucket (#742)', () => {
  const owed = serverSrc.match(/app\.get\('\/workers\/:address\/owed',\s*rateLimited\('chainRead', byIp\)/);
  const stake = serverSrc.match(/app\.get\('\/workers\/:address\/stake',\s*rateLimited\('chainRead', byIp\)/);
  assert.ok(owed, 'owed route must apply rateLimited(chainRead, byIp)');
  assert.ok(stake, 'stake route must apply rateLimited(chainRead, byIp)');
});

test('owed and stake reads go through the short shared cache', () => {
  assert.match(serverSrc, /createChainReadCache\(\)/);
  assert.match(serverSrc, /cachedChainRead\('owed'/);
  assert.match(serverSrc, /cachedChainRead\('stake'/);
});

test('chainRead bucket is configurable and documented', () => {
  assert.equal(typeof config.rateLimits.chainRead.max, 'number');
  assert.equal(typeof config.rateLimits.chainRead.windowMs, 'number');
  assert.ok(config.rateLimits.chainRead.max > 0);
  assert.ok(config.rateLimits.chainRead.windowMs > 0);
  assert.match(envExample, /CHAIN_READ_RATE_LIMIT_MAX=/);
  assert.match(envExample, /CHAIN_READ_RATE_LIMIT_WINDOW_MS=/);
});
