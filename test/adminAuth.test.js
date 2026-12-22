import test from 'node:test';
import assert from 'node:assert/strict';

import {
  adminRole,
  requireAdminRole,
  requireAdminResolver,
  requireRole,
  resolveAdminRole,
} from '../src/adminAuth.js';

const FULL = 'full';
const READONLY = 'readonly';

function withEnv(vars, fn) {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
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
  };
  return res;
}

function makeReq(token) {
  return { headers: token ? { authorization: `Bearer ${token}` } : {} };
}

function runMiddleware(mw, req) {
  const res = makeRes();
  let nextCalled = false;
  mw(req, res, () => {
    nextCalled = true;
  });
  return { res, nextCalled };
}

const TOKENS = {
  ADMIN_TOKEN: 'full-token',
  ADMIN_READONLY_TOKEN: 'readonly-token',
};

test('requireAdminRole returns 503 when no admin tokens configured', () => {
  withEnv({ ADMIN_TOKEN: undefined, ADMIN_READONLY_TOKEN: undefined }, () => {
    const { res, nextCalled } = runMiddleware(requireAdminRole(), makeReq('anything'));
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 503);
  });
});

test('requireAdminRole returns 401 for missing or wrong token', () => {
  withEnv(TOKENS, () => {
    const missing = runMiddleware(requireAdminRole(), makeReq(undefined));
    assert.equal(missing.nextCalled, false);
    assert.equal(missing.res.statusCode, 401);

    const wrong = runMiddleware(requireAdminRole(), makeReq('nope'));
    assert.equal(wrong.nextCalled, false);
    assert.equal(wrong.res.statusCode, 401);
  });
});

test('requireAdminRole returns 403 when role is insufficient', () => {
  withEnv(TOKENS, () => {
    const { res, nextCalled } = runMiddleware(requireAdminRole(FULL), makeReq('readonly-token'));
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
  });
});

test('requireAdminRole calls next for sufficient role', () => {
  withEnv(TOKENS, () => {
    const full = runMiddleware(requireAdminRole(FULL), makeReq('full-token'));
    assert.equal(full.nextCalled, true);

    const readonly = runMiddleware(requireAdminRole(READONLY), makeReq('readonly-token'));
    assert.equal(readonly.nextCalled, true);
  });
});

test('resolveAdminRole returns role for known token and null otherwise', () => {
  withEnv(TOKENS, () => {
    assert.equal(resolveAdminRole('full-token'), FULL);
    assert.equal(resolveAdminRole('readonly-token'), READONLY);
    assert.equal(resolveAdminRole('unknown'), null);
    assert.equal(resolveAdminRole(undefined), null);
  });
});

test('requireAdminResolver throws UNAUTHENTICATED/401 for missing or wrong token', () => {
  withEnv(TOKENS, () => {
    for (const token of [undefined, 'nope']) {
      assert.throws(
        () => requireAdminResolver({ req: makeReq(token) }),
        (err) => {
          assert.equal(err.extensions.code, 'UNAUTHENTICATED');
          assert.equal(err.extensions.http.status, 401);
          return true;
        },
      );
    }
  });
});

test('requireAdminResolver throws FORBIDDEN/403 with requiredRole when insufficient', () => {
  withEnv(TOKENS, () => {
    assert.throws(
      () => requireAdminResolver({ req: makeReq('readonly-token') }, FULL),
      (err) => {
        assert.equal(err.extensions.code, 'FORBIDDEN');
        assert.equal(err.extensions.http.status, 403);
        assert.equal(err.extensions.requiredRole, FULL);
        return true;
      },
    );
  });
});

test('requireAdminResolver returns credential for sufficient role', () => {
  withEnv(TOKENS, () => {
    const cred = requireAdminResolver({ req: makeReq('full-token') }, FULL);
    assert.equal(cred.role, FULL);

    const readonly = requireAdminResolver({ req: makeReq('readonly-token') }, READONLY);
    assert.equal(readonly.role, READONLY);
  });
});

test('adminRole defaults to reviewer and returns null for unknown roles', () => {
  assert.equal(adminRole(undefined), 'reviewer');
  assert.equal(adminRole(''), 'reviewer');
  assert.equal(adminRole('reviewer'), 'reviewer');
  assert.equal(adminRole('full'), FULL);
  assert.equal(adminRole('readonly'), READONLY);
  assert.equal(adminRole('bogus'), null);
});

test('requireRole enforces the required role', () => {
  withEnv(TOKENS, () => {
    const ok = runMiddleware(requireRole(FULL), makeReq('full-token'));
    assert.equal(ok.nextCalled, true);

    const forbidden = runMiddleware(requireRole(FULL), makeReq('readonly-token'));
    assert.equal(forbidden.nextCalled, false);
    assert.equal(forbidden.res.statusCode, 403);
  });
});

test('accepts a lowercase bearer scheme', () => {
  const { req, res, next, state } = mockReqRes('bearer test-admin-token');
  requireAdmin(req, res, next);
  assert.equal(state.nextCalled, true);
  assert.equal(state.statusCode, null);
});

test('accepts a mixed-case bearer scheme with extra whitespace', () => {
  const { req, res, next, state } = mockReqRes('BeArEr   test-admin-token');
  requireAdmin(req, res, next);
  assert.equal(state.nextCalled, true);
  assert.equal(state.statusCode, null);
});

function mockProvisionReqRes(body) {
  const state = { statusCode: null, body: null };
  const req = { body };
  const res = {
    status(code) {
      state.statusCode = code;
      return this;
    },
    json(payload) {
      state.body = payload;
      return this;
    },
  };
  return { req, res, state };
}

function makeStore({ incrByImpl } = {}) {
  const calls = { incrBy: [], del: [] };
  return {
    calls,
    async incrBy(key, delta) {
      calls.incrBy.push([key, delta]);
      if (incrByImpl) return incrByImpl(key, delta);
      return delta;
    },
    async delete(key) {
      calls.del.push(key);
      return 1;
    },
  };
}

test('createInvoiceBilledAccount rejects fractional amounts without creating an account', async () => {
  let created = 0;
  const createAccount = async () => {
    created += 1;
    return { accountId: 'acct-1', rawKey: 'key-1' };
  };
  const store = makeStore();
  const handler = createInvoiceBilledAccount({ createAccount, store });
  const { req, res, state } = mockProvisionReqRes({ amount: 1.5 });
  await handler(req, res);
  assert.equal(state.statusCode, 400);
  assert.equal(created, 0);
  assert.deepEqual(store.calls.incrBy, []);
});

test('createInvoiceBilledAccount rejects huge amounts without creating an account', async () => {
  let created = 0;
  const createAccount = async () => {
    created += 1;
    return { accountId: 'acct-1', rawKey: 'key-1' };
  };
  const store = makeStore();
  const handler = createInvoiceBilledAccount({ createAccount, store });
  const { req, res, state } = mockProvisionReqRes({ amount: Number.MAX_SAFE_INTEGER + 10 });
  await handler(req, res);
  assert.equal(state.statusCode, 400);
  assert.equal(created, 0);
  assert.deepEqual(store.calls.incrBy, []);
});

test('createInvoiceBilledAccount rolls back the account when crediting fails', async () => {
  const createAccount = async () => ({ accountId: 'acct-rollback', rawKey: 'key-rollback' });
  const store = makeStore({
    incrByImpl: async () => {
      throw new Error('INCRBY failed');
    },
  });
  const handler = createInvoiceBilledAccount({ createAccount, store });
  const { req, res, state } = mockProvisionReqRes({ amount: 10 });
  await handler(req, res);
  assert.equal(store.calls.del[0], 'credit:acct-rollback');
  assert.match(store.calls.del[1], /^apikey:/);
  assert.equal(state.statusCode, 500);
});

test('createInvoiceBilledAccount returns the one-time rawKey as apiKey (#642)', async () => {
  const createAccount = async () => ({ accountId: 'acct-ok', rawKey: 'key-ok' });
  const store = makeStore();
  const handler = createInvoiceBilledAccount({ createAccount, store });
  const { req, res, state } = mockProvisionReqRes({ amount: 50_000_000 });
  await handler(req, res);
  assert.equal(state.statusCode, 201);
  assert.equal(state.body.accountId, 'acct-ok');
  assert.equal(state.body.apiKey, 'key-ok');
  assert.deepEqual(store.calls.incrBy, [['credit:acct-ok', 50_000_000]]);
});
