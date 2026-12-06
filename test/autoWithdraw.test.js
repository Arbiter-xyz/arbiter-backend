
import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@stellar/stellar-sdk';
import { store } from '../src/store.js';

test('checkAutoWithdraw replaces an expired pending transaction', async (t) => {
  const workerAddress = Keypair.random().publicKey();

  // Mock external dependencies so the test doesn't need a live Stellar network.
  t.mock.module('../src/stellarClient.js', {
    namedExports: {
      getOwedOnChain: async () => 1_000n,
      buildWorkerWithdrawTx: async () => 'fresh-transaction-xdr',
    },
  });

  t.mock.module('../src/push.js', {
    namedExports: {
      notifyWorker: async () => {},
    },
  });

  t.mock.module('../src/sponsor.js', {
    namedExports: {
      feeBumpWithdraw: async () => ({}),
      feeBumpWithdrawTo: async () => ({}),
    },
  });

  t.mock.module('../src/earnings.js', {
    namedExports: {
      recordWorkerWithdrawal: async () => {},
    },
  });

  const { checkAutoWithdraw } = await import('../src/autoWithdraw.js');

  const settingsKey = `auto-withdraw:${workerAddress}`;
  const pendingKey = `auto-withdraw-pending:${workerAddress}`;
  const lockKey = `auto-withdraw-lock:${workerAddress}`;

  t.after(async () => {
    await store.delete(settingsKey);
    await store.delete(pendingKey);
    await store.delete(lockKey);
  });

  // Enable auto-withdraw.
  await store.set(settingsKey, {
    enabled: true,
    thresholdStroops: '500',
    beneficiaryAddress: null,
  });

  // Existing transaction has expired, but the worker
  // still has enough balance to cover its amount.
  await store.set(pendingKey, {
    xdr: 'expired-transaction-xdr',
    amountStroops: '1000',
    beneficiaryAddress: null,
    createdAt: Date.now() - 10_000,
    expiresAt: Date.now() - 1_000,
  });

  const result = await checkAutoWithdraw(workerAddress);

  // A fresh transaction should be prepared instead of
  // returning the expired transaction as pending.
  assert.equal(result.status, 'prepared');
  assert.equal(result.pending.xdr, 'fresh-transaction-xdr');

  const storedPending = await store.get(pendingKey);

  assert.equal(storedPending.xdr, 'fresh-transaction-xdr');
  assert.ok(storedPending.expiresAt > Date.now());
});
