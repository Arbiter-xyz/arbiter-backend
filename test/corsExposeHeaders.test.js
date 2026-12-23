import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverSrc = fs.readFileSync(path.resolve(__dirname, '../src/server.js'), 'utf8');

test('CORS exposes Retry-After, X-Request-Id and X-Arbiter-Instance-Role (#743)', () => {
  // One shared list, passed into both the open and locked-down CORS branches,
  // so a cross-origin browser client can read the headers the API tells it to
  // honor (Retry-After backoff, request-id correlation, canary role).
  assert.match(serverSrc, /const EXPOSED_HEADERS = \['Retry-After', 'X-Request-Id', 'X-Arbiter-Instance-Role'\]/);
  const uses = serverSrc.match(/exposedHeaders:\s*EXPOSED_HEADERS/g) || [];
  assert.equal(uses.length, 2, 'both CORS branches must expose the same headers');
});
