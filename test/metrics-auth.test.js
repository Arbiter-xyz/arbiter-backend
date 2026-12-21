import test from 'node:test';
import assert from 'node:assert/strict';

import { metricsHandler } from '../src/metrics.js';

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = JSON.stringify(obj); return this; },
    set(k, v) { this.headers[k] = v; },
    end(body) { this.body = body; },
  };
}

async function call(auth) {
  const handler = metricsHandler({ token: 's3cret' });
  const res = mockRes();
  await handler({ headers: auth ? { authorization: auth } : {} }, res);
  return res;
}

test('metricsHandler accepts Bearer and lowercase bearer (RFC 7235)', async () => {
  assert.equal((await call('Bearer s3cret')).statusCode, 200);
  assert.equal((await call('bearer s3cret')).statusCode, 200);
});

test('metricsHandler rejects wrong or missing token', async () => {
  assert.equal((await call('Bearer wrong')).statusCode, 401);
  assert.equal((await call('Bearer s3cretX')).statusCode, 401);
  assert.equal((await call('')).statusCode, 401);
  assert.equal((await call('Basic s3cret')).statusCode, 401);
});
