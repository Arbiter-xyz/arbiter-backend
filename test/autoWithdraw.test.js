import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, StrKey } from '@stellar/stellar-sdk';

import { store } from '../src/store.js';
import { config } from '../src/config.js';
import {
  AutoWithdrawError,
  setAutoWithdrawSettings,
  getAutoWithdrawSettings,
  deleteAutoWithdrawSettings,
  checkAutoWithdraw,
  checkAutoWithdrawForWorkers,
  submitAutoWithdraw,
  sweepAutoWithdraw,
  _setAutoWithdrawDepsForTesting,
} from '../src/autoWithdraw.js';

// #298 — autoWithdraw.js prepares real withdraw transactions, so every
// chain/relay/push call is replaced with a recording fake. The store is the
// real in-memory store (REDIS_URL is unset in tests).

const MIN = BigInt(config.autoWithdraw.minThresholdStroops);
const PENDING_PREFIX = 'auto-withdraw-pending:';
const LOCK_PREFIX = 'auto-withdraw-lock:';
const INDEX_KEY = 'auto-withdraw-workers';

const newAddress = () => Keypair.random().publicKey();
const newContract = () => StrKey.encodeContract(Buffer.alloc(32, 7));

/** Installs fakes for every dependency and returns the call log plus knobs. */
function fakeChain({ owed = 0n } = {}) {
  const state = { owed: new Map(), defaultOwed: owed, failBuild: false, failNotify: false, failRelay: false, failRecord: false };
  const calls = { owed: [], build: [], notify: [], withdraw: [], withdrawTo: [], record: [] };
  const restore = _setAutoWithdrawDepsForTesting({
    async getOwedOnChain(address) {
      calls.owed.push(address);
      return state.owed.has(address) ? state.owed.get(address) : state.defaultOwed;
    },
    async buildWorkerWithdrawTx(address, amount, beneficiary, timeoutSeconds) {
      calls.build.push({ address, amount, beneficiary, timeoutSeconds });
      if (state.failBuild) throw new Error('simulation failed');
      return `xdr:${address}:${amount}`;
    },
    async notifyWorker(address, payload) {
      calls.notify.push({ address, payload });
      if (state.failNotify) throw new Error('push service down');
    },
    async feeBumpWithdraw(signedXdr, address, amountStroops) {
      calls.withdraw.push({ signedXdr, address, amountStroops });
      if (state.failRelay) throw new Error('tx_bad_seq');
      return { hash: 'hash-withdraw' };
    },
    async feeBumpWithdrawTo(signedXdr, address, beneficiary, amountStroops) {
      calls.withdrawTo.push({ signedXdr, address, beneficiary, amountStroops });
      if (state.failRelay) throw new Error('tx_bad_seq');
      return { hash: 'hash-withdraw-to' };
    },
    async recordWorkerWithdrawal(address, entry) {
      calls.record.push({ address, entry });
      if (state.failRecord) throw new Error('ledger write failed');
    },
  });
  return { state, calls, restore };
}

async function enabledWorker(threshold = MIN, beneficiaryAddress = null) {
  const worker = newAddress();
  await setAutoWithdrawSettings(worker, { thresholdStroops: threshold.toString(), beneficiaryAddress });
  return worker;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

test('setAutoWithdrawSettings validates its input', async () => {
  const worker = newAddress();
  const rejects = (args, re, addr = worker) =>
    assert.rejects(() => setAutoWithdrawSettings(addr, args), (err) => err instanceof AutoWithdrawError && err.status === 400 && re.test(err.message));

  await rejects({ thresholdStroops: MIN.toString() }, /real Stellar worker address/, 'not-an-address');
  await rejects({ thresholdStroops: MIN.toString() }, /real Stellar worker address/, newContract());
  await rejects({ enabled: 'yes', thresholdStroops: MIN.toString() }, /enabled must be a boolean/);
  await rejects({}, /thresholdStroops is required/);
  await rejects({ thresholdStroops: 'ten' }, /integer number of stroops/);
  await rejects({ thresholdStroops: 1.5 }, /integer number of stroops/);
  await rejects({ thresholdStroops: (MIN - 1n).toString() }, /at least/);
  await rejects({ thresholdStroops: MIN.toString(), beneficiaryAddress: 'GNOPE' }, /beneficiaryAddress/);
  await rejects({ thresholdStroops: MIN.toString(), beneficiaryAddress: 42 }, /beneficiaryAddress/);

  assert.deepEqual((await getAutoWithdrawSettings(worker)).enabled, false, 'nothing was stored');
});

test('setAutoWithdrawSettings stores and presents settings; a self-beneficiary is normalised away', async () => {
  const worker = newAddress();
  const saved = await setAutoWithdrawSettings(worker, { thresholdStroops: MIN * 3n, beneficiaryAddress: worker });
  assert.equal(saved.enabled, true);
  assert.equal(saved.thresholdStroops, (MIN * 3n).toString());
  assert.equal(saved.beneficiaryAddress, null);

  const contract = newContract();
  const withContract = await setAutoWithdrawSettings(worker, { beneficiaryAddress: contract });
  assert.equal(withContract.thresholdStroops, (MIN * 3n).toString(), 'threshold kept when omitted');
  assert.equal(withContract.beneficiaryAddress, contract, 'contract beneficiaries are accepted');

  const read = await getAutoWithdrawSettings(worker);
  assert.equal(read.enabled, true);
  assert.equal(read.pending, null);
  await deleteAutoWithdrawSettings(worker);
  assert.equal((await getAutoWithdrawSettings(worker)).enabled, false);
});

test('changing terms or disabling drops a pending transaction; an identical re-save keeps it', async () => {
  const chain = fakeChain({ owed: MIN * 2n });
  try {
    const worker = await enabledWorker();
    assert.equal((await checkAutoWithdraw(worker)).status, 'prepared');

    await setAutoWithdrawSettings(worker, { thresholdStroops: MIN.toString() });
    assert.ok((await getAutoWithdrawSettings(worker)).pending, 'same terms: pending kept');

    await setAutoWithdrawSettings(worker, { thresholdStroops: (MIN + 1n).toString() });
    assert.equal((await getAutoWithdrawSettings(worker)).pending, null, 'new threshold: pending dropped');

    assert.equal((await checkAutoWithdraw(worker)).status, 'prepared');
    await setAutoWithdrawSettings(worker, { beneficiaryAddress: newAddress() });
    assert.equal((await getAutoWithdrawSettings(worker)).pending, null, 'new beneficiary: pending dropped');

    assert.equal((await checkAutoWithdraw(worker)).status, 'prepared');
    await setAutoWithdrawSettings(worker, { enabled: false });
    const after = await getAutoWithdrawSettings(worker);
    assert.equal(after.pending, null, 'disabled: pending dropped');
    assert.equal(after.thresholdStroops, (MIN + 1n).toString(), 'disabled: threshold kept for re-enabling');
    assert.equal((await checkAutoWithdraw(worker)).status, 'disabled');
  } finally {
    chain.restore();
  }
});

// ---------------------------------------------------------------------------
// checkAutoWithdraw
// ---------------------------------------------------------------------------

test('checkAutoWithdraw is a no-op for a worker who never opted in', async () => {
  const chain = fakeChain({ owed: MIN * 10n });
  try {
    assert.deepEqual(await checkAutoWithdraw(newAddress()), { status: 'disabled' });
    assert.equal(chain.calls.owed.length, 0, 'no RPC for a non-opted-in worker');
  } finally {
    chain.restore();
  }
});

test('checkAutoWithdraw reports below_threshold without building anything', async () => {
  const chain = fakeChain({ owed: MIN - 1n });
  try {
    const worker = await enabledWorker();
    const result = await checkAutoWithdraw(worker);
    assert.equal(result.status, 'below_threshold');
    assert.equal(result.owedStroops, (MIN - 1n).toString());
    assert.equal(chain.calls.build.length, 0);
    assert.equal(chain.calls.notify.length, 0);
  } finally {
    chain.restore();
  }
});

test('checkAutoWithdraw prepares the full Owed balance once the threshold is reached, and pushes it', async () => {
  const chain = fakeChain();
  try {
    const beneficiary = newAddress();
    const worker = await enabledWorker(MIN, beneficiary);
    chain.state.owed.set(worker, MIN * 4n);

    const result = await checkAutoWithdraw(worker);
    assert.equal(result.status, 'prepared');
    assert.equal(result.pending.amountStroops, (MIN * 4n).toString(), 'full Owed, not just the threshold');
    assert.equal(result.pending.beneficiaryAddress, beneficiary);
    assert.equal(result.pending.expiresAt - result.pending.createdAt, config.autoWithdraw.pendingTtlMs);

    assert.deepEqual(chain.calls.build, [
      {
        address: worker,
        amount: MIN * 4n,
        beneficiary,
        timeoutSeconds: Math.floor(config.autoWithdraw.pendingTtlMs / 1000),
      },
    ]);
    assert.equal(chain.calls.notify.length, 1);
    assert.equal(chain.calls.notify[0].payload.type, 'auto_withdraw_ready');
    assert.equal(chain.calls.notify[0].payload.amountStroops, (MIN * 4n).toString());

    assert.equal((await getAutoWithdrawSettings(worker)).pending.xdr, `xdr:${worker}:${MIN * 4n}`);
    assert.equal(await store.get(LOCK_PREFIX + worker), null, 'lock released');
  } finally {
    chain.restore();
  }
});

test('checkAutoWithdraw returns the outstanding transaction instead of preparing a second one', async () => {
  const chain = fakeChain({ owed: MIN * 2n });
  try {
    const worker = await enabledWorker();
    const first = await checkAutoWithdraw(worker);
    // Owed grew meanwhile: the outstanding tx is still valid, so keep it.
    chain.state.defaultOwed = MIN * 5n;
    const second = await checkAutoWithdraw(worker);
    assert.equal(second.status, 'pending');
    assert.deepEqual(second.pending, first.pending);
    assert.equal(chain.calls.build.length, 1);
    assert.equal(chain.calls.notify.length, 1, 'worker is not re-notified');
  } finally {
    chain.restore();
  }
});

test('checkAutoWithdraw replaces a pending transaction that Owed can no longer cover', async () => {
  const chain = fakeChain({ owed: MIN * 3n });
  try {
    const worker = await enabledWorker();
    await checkAutoWithdraw(worker);
    // The worker withdrew part of it manually: the old tx would now fail.
    chain.state.defaultOwed = MIN * 2n;
    const result = await checkAutoWithdraw(worker);
    assert.equal(result.status, 'prepared');
    assert.equal(result.pending.amountStroops, (MIN * 2n).toString());
  } finally {
    chain.restore();
  }
});

test('checkAutoWithdraw drops a stale pending transaction when Owed fell below the threshold', async () => {
  const chain = fakeChain({ owed: MIN * 3n });
  try {
    const worker = await enabledWorker();
    await checkAutoWithdraw(worker);
    chain.state.defaultOwed = 0n; // withdrew everything manually
    assert.equal((await checkAutoWithdraw(worker)).status, 'below_threshold');
    assert.equal((await getAutoWithdrawSettings(worker)).pending, null);
  } finally {
    chain.restore();
  }
});

test('checkAutoWithdraw replaces an expired pending transaction instead of reporting it forever (#298)', async () => {
  const chain = fakeChain({ owed: MIN * 2n });
  try {
    const worker = await enabledWorker();
    const first = await checkAutoWithdraw(worker);

    // Age the record past its expiry. Its time bounds have lapsed, so it can
    // never be submitted; before the fix every later check kept returning
    // 'pending' for it and the worker was never offered a fresh one.
    const record = await store.get(PENDING_PREFIX + worker);
    await store.set(PENDING_PREFIX + worker, { ...record, createdAt: record.createdAt - 1e9, expiresAt: Date.now() - 1 });

    const result = await checkAutoWithdraw(worker);
    assert.equal(result.status, 'prepared');
    assert.ok(result.pending.expiresAt > Date.now());
    assert.ok(result.pending.expiresAt >= first.pending.expiresAt);
    assert.equal(chain.calls.build.length, 2);
    assert.equal(chain.calls.notify.length, 2, 'worker is pushed the fresh transaction');
  } finally {
    chain.restore();
  }
});

test('checkAutoWithdraw returns busy while another check holds the worker lock', async () => {
  const chain = fakeChain({ owed: MIN * 2n });
  try {
    const worker = await enabledWorker();
    await store.setNX(LOCK_PREFIX + worker, Date.now(), 60_000);
    assert.deepEqual(await checkAutoWithdraw(worker), { status: 'busy' });
    assert.equal(chain.calls.owed.length, 0);
    await store.delete(LOCK_PREFIX + worker);
  } finally {
    chain.restore();
  }
});

test('concurrent checks for one worker prepare exactly one transaction', async () => {
  const chain = fakeChain({ owed: MIN * 2n });
  try {
    const worker = await enabledWorker();
    const results = await Promise.all([checkAutoWithdraw(worker), checkAutoWithdraw(worker), checkAutoWithdraw(worker)]);
    const statuses = results.map((r) => r.status).sort();
    assert.equal(statuses.filter((s) => s === 'prepared').length, 1);
    // A check that starts after the winner released the lock sees its
    // transaction as 'pending'; one that overlaps it sees 'busy'.
    assert.ok(statuses.every((s) => ['prepared', 'busy', 'pending'].includes(s)), statuses.join(','));
    assert.equal(chain.calls.build.length, 1);
  } finally {
    chain.restore();
  }
});

test('a failed push does not undo a prepared transaction', async () => {
  const chain = fakeChain({ owed: MIN * 2n });
  chain.state.failNotify = true;
  try {
    const worker = await enabledWorker();
    assert.equal((await checkAutoWithdraw(worker)).status, 'prepared');
    assert.ok((await getAutoWithdrawSettings(worker)).pending);
  } finally {
    chain.restore();
  }
});

test('a failed build throws, stores nothing and releases the lock', async () => {
  const chain = fakeChain({ owed: MIN * 2n });
  chain.state.failBuild = true;
  try {
    const worker = await enabledWorker();
    await assert.rejects(() => checkAutoWithdraw(worker), /simulation failed/);
    assert.equal((await getAutoWithdrawSettings(worker)).pending, null);
    assert.equal(await store.get(LOCK_PREFIX + worker), null);
    chain.state.failBuild = false;
    assert.equal((await checkAutoWithdraw(worker)).status, 'prepared', 'next check is not blocked');
  } finally {
    chain.restore();
  }
});

// ---------------------------------------------------------------------------
// submitAutoWithdraw
// ---------------------------------------------------------------------------

test('submitAutoWithdraw validates input and requires a pending transaction', async () => {
  const chain = fakeChain();
  try {
    await assert.rejects(() => submitAutoWithdraw('nope', 'xdr'), (err) => err.status === 400);
    await assert.rejects(() => submitAutoWithdraw(newAddress(), ''), (err) => err.status === 400 && /signedXdr/.test(err.message));
    await assert.rejects(() => submitAutoWithdraw(newAddress(), 42), (err) => err.status === 400);
    await assert.rejects(() => submitAutoWithdraw(newAddress(), 'signed'), (err) => err.status === 404);
    assert.equal(chain.calls.withdraw.length + chain.calls.withdrawTo.length, 0);
  } finally {
    chain.restore();
  }
});

test('submitAutoWithdraw relays the exact pending amount, clears it and records the withdrawal', async () => {
  const chain = fakeChain({ owed: MIN * 2n });
  try {
    const worker = await enabledWorker();
    await checkAutoWithdraw(worker);
    const result = await submitAutoWithdraw(worker, 'signed-by-worker');

    assert.deepEqual(result, { hash: 'hash-withdraw', amountStroops: (MIN * 2n).toString(), amount: result.amount });
    assert.deepEqual(chain.calls.withdraw, [
      { signedXdr: 'signed-by-worker', address: worker, amountStroops: (MIN * 2n).toString() },
    ]);
    assert.equal(chain.calls.withdrawTo.length, 0);
    assert.equal(chain.calls.record.length, 1);
    assert.equal(chain.calls.record[0].entry.auto, true);
    assert.equal(chain.calls.record[0].entry.txHash, 'hash-withdraw');
    assert.equal((await getAutoWithdrawSettings(worker)).pending, null);
    await assert.rejects(() => submitAutoWithdraw(worker, 'signed-by-worker'), (err) => err.status === 404, 'cannot be replayed');
  } finally {
    chain.restore();
  }
});

test('submitAutoWithdraw routes a beneficiary payout through withdraw_to', async () => {
  const chain = fakeChain({ owed: MIN });
  try {
    const beneficiary = newAddress();
    const worker = await enabledWorker(MIN, beneficiary);
    await checkAutoWithdraw(worker);
    const result = await submitAutoWithdraw(worker, 'signed');
    assert.equal(result.hash, 'hash-withdraw-to');
    assert.deepEqual(chain.calls.withdrawTo, [
      { signedXdr: 'signed', address: worker, beneficiary, amountStroops: MIN.toString() },
    ]);
    assert.equal(chain.calls.withdraw.length, 0);
  } finally {
    chain.restore();
  }
});

test('submitAutoWithdraw refuses an expired transaction with 410 and drops it', async () => {
  const chain = fakeChain({ owed: MIN });
  try {
    const worker = await enabledWorker();
    await checkAutoWithdraw(worker);
    const record = await store.get(PENDING_PREFIX + worker);
    await store.set(PENDING_PREFIX + worker, { ...record, expiresAt: Date.now() - 1 });

    await assert.rejects(() => submitAutoWithdraw(worker, 'signed'), (err) => err.status === 410);
    assert.equal(chain.calls.withdraw.length, 0, 'nothing relayed');
    assert.equal((await getAutoWithdrawSettings(worker)).pending, null);
  } finally {
    chain.restore();
  }
});

test('a failed relay drops the pending transaction and records nothing', async () => {
  const chain = fakeChain({ owed: MIN });
  chain.state.failRelay = true;
  try {
    const worker = await enabledWorker();
    await checkAutoWithdraw(worker);
    await assert.rejects(
      () => submitAutoWithdraw(worker, 'signed'),
      (err) => err instanceof AutoWithdrawError && err.status === 400 && /tx_bad_seq/.test(err.message),
    );
    assert.equal(chain.calls.record.length, 0);
    assert.equal((await getAutoWithdrawSettings(worker)).pending, null);
  } finally {
    chain.restore();
  }
});

test('a failed earnings-ledger write does not fail an already-relayed withdrawal', async () => {
  const chain = fakeChain({ owed: MIN });
  chain.state.failRecord = true;
  try {
    const worker = await enabledWorker();
    await checkAutoWithdraw(worker);
    const result = await submitAutoWithdraw(worker, 'signed');
    assert.equal(result.hash, 'hash-withdraw');
  } finally {
    chain.restore();
  }
});

// ---------------------------------------------------------------------------
// Settlement hook and sweep
// ---------------------------------------------------------------------------

test('checkAutoWithdrawForWorkers skips non-address ids and never throws', async () => {
  const chain = fakeChain({ owed: MIN });
  chain.state.failBuild = true;
  try {
    const worker = await enabledWorker();
    await checkAutoWithdrawForWorkers(['worker-123', worker]);
    assert.deepEqual(chain.calls.owed, [worker], 'only the real address is checked');
  } finally {
    chain.restore();
  }
});

test('sweepAutoWithdraw checks every opted-in worker and survives per-worker failures', async () => {
  await store.delete(INDEX_KEY);
  const chain = fakeChain({ owed: 0n });
  try {
    assert.deepEqual(await sweepAutoWithdraw(), { checked: 0, prepared: 0 });

    const ready = await enabledWorker();
    const notReady = await enabledWorker();
    const broken = await enabledWorker();
    const optedOut = await enabledWorker();
    await setAutoWithdrawSettings(optedOut, { enabled: false });
    chain.state.owed.set(ready, MIN * 2n);
    chain.state.owed.set(broken, MIN * 2n);
    const realGetOwed = chain.state;
    const restoreBroken = _setAutoWithdrawDepsForTesting({
      async getOwedOnChain(address) {
        if (address === broken) throw new Error('rpc timeout');
        return realGetOwed.owed.get(address) ?? 0n;
      },
    });
    try {
      assert.deepEqual(await sweepAutoWithdraw(), { checked: 3, prepared: 1 });
      assert.ok((await getAutoWithdrawSettings(ready)).pending);
      assert.equal((await getAutoWithdrawSettings(notReady)).pending, null);
      // Second sweep: the outstanding transaction is not rebuilt.
      assert.deepEqual(await sweepAutoWithdraw(), { checked: 3, prepared: 0 });
    } finally {
      restoreBroken();
    }

    await deleteAutoWithdrawSettings(ready);
    assert.equal((await sweepAutoWithdraw()).checked, 2, 'deleted worker leaves the index');
  } finally {
    chain.restore();
    await store.delete(INDEX_KEY);
  }
});

test('_setAutoWithdrawDepsForTesting rejects unknown dependency names', () => {
  assert.throws(() => _setAutoWithdrawDepsForTesting({ nope() {} }), /unknown auto-withdraw dependency/);
});
