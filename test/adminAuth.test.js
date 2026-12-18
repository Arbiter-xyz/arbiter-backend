import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// Set admin tokens BEFORE any src/ module (and thus config) is loaded.
// config is Object.freeze'd, so tests must not reassign config.* after import.
process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'test-admin-token';
process.env.ADMIN_READONLY_TOKEN = process.env.ADMIN_READONLY_TOKEN || 'test-admin-readonly-token';

const require = createRequire(import.meta.url);
const { config } = require('../src/config.js');
const { createAdminAuth } = require('../src/adminAuth.js');

const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
const ADMIN_READONLY_TOKEN = process.env.ADMIN_READONLY_TOKEN;

function makeReq(headers = {}) {
  return { headers };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    end() {
      return this;
    },
  };
  return res;
}

function runMiddleware(middleware, req) {
  const res = makeRes();
  let nextCalled = false;
  middleware(req, res, () => {
    nextCalled = true;
  });
  return { res, nextCalled };
}

test('adminAuth: config exposes admin tokens from env', () => {
  assert.equal(config.admin.token, ADMIN_TOKEN);
  assert.equal(config.admin.readonlyToken, ADMIN_READONLY_TOKEN);
});

test('adminAuth: rejects missing token', () => {
  const { requireAdmin } = createAdminAuth({ config });
  const { res, nextCalled } = runMiddleware(requireAdmin, makeReq());
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
});

test('adminAuth: rejects invalid token', () => {
  const { requireAdmin } = createAdminAuth({ config });
  const { res, nextCalled } = runMiddleware(
    requireAdmin,
    makeReq({ authorization: 'Bearer not-a-real-token' }),
  );
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
});

test('adminAuth: accepts valid admin token', () => {
  const { requireAdmin } = createAdminAuth({ config });
  const { res, nextCalled } = runMiddleware(
    requireAdmin,
    makeReq({ authorization: `Bearer ${ADMIN_TOKEN}` }),
  );
  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, 200);
});

test('adminAuth: accepts valid readonly token', () => {
  const { requireAdmin } = createAdminAuth({ config });
  const { res, nextCalled } = runMiddleware(
    requireAdmin,
    makeReq({ authorization: `Bearer ${ADMIN_READONLY_TOKEN}` }),
  );
  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, 200);
});

test('adminAuth: readonly token is rejected for write routes', () => {
  const { requireAdminWrite } = createAdminAuth({ config });
  const { res, nextCalled } = runMiddleware(
    requireAdminWrite,
    makeReq({ authorization: `Bearer ${ADMIN_READONLY_TOKEN}` }),
  );
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
});

test('adminAuth: admin token is accepted for write routes', () => {
  const { requireAdminWrite } = createAdminAuth({ config });
  const { res, nextCalled } = runMiddleware(
    requireAdminWrite,
    makeReq({ authorization: `Bearer ${ADMIN_TOKEN}` }),
  );
  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, 200);
});

test('adminAuth: accepts token via x-admin-token header', () => {
  const { requireAdmin } = createAdminAuth({ config });
  const { res, nextCalled } = runMiddleware(
    requireAdmin,
    makeReq({ 'x-admin-token': ADMIN_TOKEN }),
  );
  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, 200);
});

test('adminAuth: rejects readonly token via x-admin-token on write route', () => {
  const { requireAdminWrite } = createAdminAuth({ config });
  const { res, nextCalled } = runMiddleware(
    requireAdminWrite,
    makeReq({ 'x-admin-token': ADMIN_READONLY_TOKEN }),
  );
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
});

test('adminAuth: rejects malformed authorization header', () => {
  const { requireAdmin } = createAdminAuth({ config });
  const { res, nextCalled } = runMiddleware(
    requireAdmin,
    makeReq({ authorization: 'Basic abc' }),
  );
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
});

test('adminAuth: rejects empty bearer token', () => {
  const { requireAdmin } = createAdminAuth({ config });
  const { res, nextCalled } = runMiddleware(
    requireAdmin,
    makeReq({ authorization: 'Bearer ' }),
  );
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
});

test('adminAuth: rejects token with wrong casing', () => {
  const { requireAdmin } = createAdminAuth({ config });
  const { res, nextCalled } = runMiddleware(
    requireAdmin,
    makeReq({ authorization: `Bearer ${ADMIN_TOKEN.toUpperCase()}` }),
  );
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
});

test('adminAuth: does not mutate frozen config', () => {
  assert.equal(Object.isFrozen(config), true);
  assert.equal(Object.isFrozen(config.admin), true);
});
