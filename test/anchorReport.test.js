import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateAnchorReport,
  createAnchorReportHandler,
  recordAnchorTransaction,
  recordAnchorKyc,
  getAnchorTransactions,
  getAnchorKyc,
  AnchorReportValidationError,
  SEP24_TRANSACTION_STATUSES,
  SEP12_CUSTOMER_STATUSES,
} from '../src/anchorRecords.js';

function uniqueAddress(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

const TX = Object.freeze({
  kind: 'deposit',
  status: 'completed',
  amount: '10.50',
  assetCode: 'USDC',
  anchorTransactionId: 'a1b2c3d4-0000-4000-8000-000000000000',
});
const KYC = Object.freeze({ kind: 'kyc', status: 'ACCEPTED', tier: 'basic' });

function assertRejects(body, field, pattern) {
  const result = validateAnchorReport(body);
  assert.equal(result.ok, false, `expected ${JSON.stringify(body)?.slice(0, 120)} to be rejected`);
  assert.equal(result.field, field);
  if (pattern) assert.match(result.error, pattern);
  return result;
}

// --- body / kind -----------------------------------------------------------

test('validateAnchorReport rejects a non-object body', () => {
  for (const body of [undefined, null, 'x', 42, ['deposit']]) {
    assertRejects(body, null, /JSON object/);
  }
});

test('kind: accepts deposit, withdrawal and kyc; rejects anything else', () => {
  assert.equal(validateAnchorReport({ ...TX, kind: 'deposit' }).ok, true);
  assert.equal(validateAnchorReport({ ...TX, kind: 'withdrawal' }).ok, true);
  assert.equal(validateAnchorReport(KYC).ok, true);
  for (const kind of [undefined, 'payout', 'DEPOSIT', '', 1, ['deposit'], { k: 'deposit' }]) {
    assertRejects({ ...TX, kind }, 'kind', /deposit, withdrawal, kyc/);
  }
});

// --- status ----------------------------------------------------------------

test('status: every SEP-24 transaction status is accepted for deposit/withdrawal', () => {
  for (const status of SEP24_TRANSACTION_STATUSES) {
    assert.equal(validateAnchorReport({ ...TX, status }).ok, true, status);
    assert.equal(validateAnchorReport({ ...TX, kind: 'withdrawal', status }).ok, true, status);
  }
});

test('status: every SEP-12 customer status is accepted for kyc', () => {
  for (const status of SEP12_CUSTOMER_STATUSES) {
    assert.equal(validateAnchorReport({ ...KYC, status }).ok, true, status);
  }
});

test('status: rejects missing, non-string, oversized, and out-of-vocabulary values', () => {
  assertRejects({ ...TX, status: undefined }, 'status', /required/);
  assertRejects({ ...TX, status: '' }, 'status', /required/);
  assertRejects({ ...TX, status: 7 }, 'status', /must be a string/);
  assertRejects({ ...TX, status: { nested: 'completed' } }, 'status', /must be a string/);
  assertRejects({ ...TX, status: ['completed'] }, 'status', /must be a string/);
  assertRejects({ ...TX, status: 'x'.repeat(65) }, 'status', /at most 64/);
  assertRejects({ ...TX, status: 'done' }, 'status', /SEP-24/);
  // Vocabularies don't cross over between kinds.
  assertRejects({ ...TX, status: 'ACCEPTED' }, 'status', /SEP-24/);
  assertRejects({ ...KYC, status: 'completed' }, 'status', /SEP-12/);
  assertRejects({ ...KYC, status: 'PENDING' }, 'status', /SEP-12/);
});

// --- amount ----------------------------------------------------------------

test('amount: accepts absent/null and decimal strings up to 32 chars', () => {
  for (const amount of [undefined, null, '0', '10', '10.50', '0.0000001', '1'.repeat(32)]) {
    assert.equal(validateAnchorReport({ ...TX, amount }).ok, true, String(amount));
  }
});

test('amount: rejects numbers, objects, oversized and non-decimal strings', () => {
  assertRejects({ ...TX, amount: 10.5 }, 'amount', /decimal string/);
  assertRejects({ ...TX, amount: { $gt: 0 } }, 'amount', /decimal string/);
  assertRejects({ ...TX, amount: ['10'] }, 'amount', /decimal string/);
  assertRejects({ ...TX, amount: '1'.repeat(33) }, 'amount', /at most 32/);
  for (const amount of ['', '-1', '1e5', '1.', '.5', '1,000', ' 10', '10 USDC', 'NaN', '0x10']) {
    assertRejects({ ...TX, amount }, 'amount', /decimal/);
  }
});

// --- assetCode -------------------------------------------------------------

test('assetCode: accepts absent/null and 1-12 alphanumerics', () => {
  for (const assetCode of [undefined, null, 'X', 'USDC', 'native', 'ABCDEFGHIJKL']) {
    assert.equal(validateAnchorReport({ ...TX, assetCode }).ok, true, String(assetCode));
  }
});

test('assetCode: rejects non-strings, empty, oversized and non-alphanumeric', () => {
  for (const assetCode of [1, {}, [], '', 'ABCDEFGHIJKLM', 'US DC', 'USDC:GABC', '<b>', 'USDÇ']) {
    assertRejects({ ...TX, assetCode }, 'assetCode', /1-12 letters or digits/);
  }
});

// --- anchorTransactionId ---------------------------------------------------

test('anchorTransactionId: accepts printable ASCII up to 128 chars', () => {
  for (const id of ['1', 'tx-abc', 'a'.repeat(128), '82fhs729f63dh0v4']) {
    assert.equal(validateAnchorReport({ ...TX, anchorTransactionId: id }).ok, true, id);
  }
});

test('anchorTransactionId: required for deposit/withdrawal; rejects non-strings, oversized and control chars', () => {
  assertRejects({ ...TX, anchorTransactionId: undefined }, 'anchorTransactionId', /required/);
  assertRejects({ ...TX, anchorTransactionId: null }, 'anchorTransactionId', /required/);
  assertRejects({ ...TX, anchorTransactionId: '' }, 'anchorTransactionId', /required/);
  assertRejects({ ...TX, anchorTransactionId: 123 }, 'anchorTransactionId', /must be a string/);
  assertRejects({ ...TX, anchorTransactionId: { id: 'x' } }, 'anchorTransactionId', /must be a string/);
  assertRejects({ ...TX, anchorTransactionId: 'a'.repeat(129) }, 'anchorTransactionId', /at most 128/);
  assertRejects({ ...TX, anchorTransactionId: 'tx\nforged log line' }, 'anchorTransactionId', /printable ASCII/);
  assertRejects({ ...TX, anchorTransactionId: 'tx\u0000' }, 'anchorTransactionId', /printable ASCII/);
});

test('anchorTransactionId is not required for kyc', () => {
  assert.equal(validateAnchorReport({ kind: 'kyc', status: 'PROCESSING' }).ok, true);
});

// --- tier ------------------------------------------------------------------

test('tier: accepts absent/null, short strings, and small integers', () => {
  for (const tier of [undefined, null, 'basic', 'tier-2', 'level_1.5', 'x'.repeat(32), 0, 1, 100]) {
    assert.equal(validateAnchorReport({ ...KYC, tier }).ok, true, String(tier));
  }
});

test('tier: rejects oversized/odd strings, non-integers, out-of-range numbers and objects', () => {
  for (const tier of ['', 'x'.repeat(33), 'tier 2', '<script>', -1, 101, 1.5, Number.NaN, Infinity, true, {}, [1]]) {
    assertRejects({ ...KYC, tier }, 'tier', /tier must be/);
  }
});

// --- output shape ----------------------------------------------------------

test('report carries only the fields stored for its kind', () => {
  const tx = validateAnchorReport({ ...TX, tier: 'basic', note: 'x'.repeat(10_000), address: 'A', token: 't' });
  assert.deepEqual(tx, { ok: true, report: { ...TX } });

  const kyc = validateAnchorReport({ ...KYC, amount: '5', assetCode: 'USDC', anchorTransactionId: 'tx' });
  assert.deepEqual(kyc, { ok: true, report: { ...KYC } });

  const bare = validateAnchorReport({ kind: 'withdrawal', status: 'pending_anchor', anchorTransactionId: 'tx' });
  assert.deepEqual(bare.report, { kind: 'withdrawal', status: 'pending_anchor', anchorTransactionId: 'tx' });
});

test('error messages never echo the submitted value', () => {
  const secret = 'S3CR3T-PAYLOAD-' + 'z'.repeat(40);
  for (const field of ['status', 'amount', 'assetCode', 'anchorTransactionId']) {
    const { error } = validateAnchorReport({ ...TX, [field]: secret + '\n' });
    assert.ok(!error.includes(secret), `${field} error echoed input`);
  }
  assert.ok(!validateAnchorReport({ ...TX, kind: secret }).error.includes(secret));
});

// --- record functions validate too -----------------------------------------

test('recordAnchorTransaction throws AnchorReportValidationError and writes nothing on bad input', async () => {
  const address = uniqueAddress('addr');
  await assert.rejects(
    () => recordAnchorTransaction(address, { ...TX, amount: { huge: 'x'.repeat(5000) } }),
    (err) => err instanceof AnchorReportValidationError && err.field === 'amount',
  );
  await assert.rejects(
    () => recordAnchorTransaction(address, { ...TX, kind: 'kyc' }),
    (err) => err instanceof AnchorReportValidationError && err.field === 'kind',
  );
  assert.deepEqual(await getAnchorTransactions(address), []);
});

test('recordAnchorKyc throws AnchorReportValidationError and writes nothing on bad input', async () => {
  const address = uniqueAddress('addr');
  await assert.rejects(
    () => recordAnchorKyc(address, { status: 'ACCEPTED', tier: { nested: true } }),
    (err) => err instanceof AnchorReportValidationError && err.field === 'tier',
  );
  assert.equal(await getAnchorKyc(address), null);
});

// --- route handler ---------------------------------------------------------

function fakeRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function handlerHarness({ recordTransaction, recordKyc } = {}) {
  const writes = [];
  const logged = [];
  const handler = createAnchorReportHandler({
    verifySession: async (token) => (token === 'good-token' ? 'GADDR' : null),
    recordTransaction:
      recordTransaction ||
      (async (address, report) => {
        writes.push({ address, report });
      }),
    recordKyc:
      recordKyc ||
      (async (address, report) => {
        writes.push({ address, report });
      }),
  });
  const run = async (body) => {
    const res = fakeRes();
    await handler({ body, log: { error: (obj, msg) => logged.push({ obj, msg }) } }, res);
    return res;
  };
  return { run, writes, logged };
}

test('handler: 401 without a matching session, before any validation or write', async () => {
  const h = handlerHarness();
  const res = await h.run({ address: 'GADDR', token: 'bad', kind: 'nonsense' });
  assert.equal(res.statusCode, 401);
  assert.equal(h.writes.length, 0);
});

test('handler: 400 with the offending field and nothing written', async () => {
  const h = handlerHarness();
  const cases = [
    [{ status: { nested: true } }, 'status'],
    [{ amount: 'x'.repeat(5000) }, 'amount'],
    [{ assetCode: ['USDC'] }, 'assetCode'],
    [{ anchorTransactionId: 'a'.repeat(200) }, 'anchorTransactionId'],
    [{ kind: 'payout' }, 'kind'],
  ];
  for (const [override, field] of cases) {
    const res = await h.run({ address: 'GADDR', token: 'good-token', ...TX, ...override });
    assert.equal(res.statusCode, 400, field);
    assert.equal(res.body.field, field);
  }
  const res = await h.run({ address: 'GADDR', token: 'good-token', ...KYC, tier: 'x'.repeat(1000) });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.field, 'tier');
  assert.equal(h.writes.length, 0);
});

test('handler: valid transaction and kyc reports are written with only their own fields', async () => {
  const h = handlerHarness();
  const tx = await h.run({ address: 'GADDR', token: 'good-token', ...TX, tier: 'ignored' });
  assert.equal(tx.statusCode, 200);
  assert.deepEqual(tx.body, { ok: true });
  const kyc = await h.run({ address: 'GADDR', token: 'good-token', ...KYC });
  assert.equal(kyc.statusCode, 200);
  assert.deepEqual(h.writes, [
    { address: 'GADDR', report: { ...TX } },
    { address: 'GADDR', report: { ...KYC } },
  ]);
});

test('handler: a store failure is a generic 500 that does not leak err.message', async () => {
  const internal = 'ECONNREFUSED 10.0.0.12:6379 redis-primary.internal';
  const h = handlerHarness({
    recordTransaction: async () => {
      throw new Error(internal);
    },
    recordKyc: async () => {
      throw new Error(internal);
    },
  });
  for (const body of [TX, KYC]) {
    const res = await h.run({ address: 'GADDR', token: 'good-token', ...body });
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { error: 'failed to store anchor report' });
    assert.ok(!JSON.stringify(res.body).includes('ECONNREFUSED'));
  }
  assert.equal(h.logged.length, 2, 'the real error is logged server-side');
  assert.equal(h.logged[0].obj.err.message, internal);
});

test('handler: end to end against the real store writes a validated record', async () => {
  const handler = createAnchorReportHandler({ verifySession: async () => 'GREAL' });
  const address = 'GREAL';
  const id = uniqueAddress('tx');
  const res = fakeRes();
  await handler({ body: { address, token: 't', ...TX, anchorTransactionId: id } }, res);
  assert.equal(res.statusCode, 200);
  const stored = (await getAnchorTransactions(address)).find((r) => r.anchorTransactionId === id);
  assert.equal(stored.status, 'completed');
  assert.equal(stored.amount, '10.50');
  assert.equal(stored.assetCode, 'USDC');
});
