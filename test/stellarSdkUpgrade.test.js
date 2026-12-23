// Regression tests for the @stellar/stellar-sdk 16 -> 17 upgrade (#228).
// 17.x (js-xdr 5) turned XDR unions/structs into plain objects (`.type` and
// named fields instead of `.switch()` and accessor methods) and returns
// Uint8Array instead of Buffer for raw bytes. Each test pins one call site
// that broke silently under the new shapes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Keypair,
  TransactionBuilder,
  Transaction,
  Account,
  Contract,
  Operation,
  StrKey,
  xdr,
} from '@stellar/stellar-sdk';
import { config } from '../src/config.js';
import { buildChallengeXdr, verifyChallengeAndIssueSession, verifySessionToken } from '../src/workerAuth.js';
import { assertSingleMatchingInvocation } from '../src/sponsor.js';
import { rotateContractId, u64Arg, addressArg, describeXdrValue } from '../src/stellarClient.js';
import { wasmHashFromInstance } from '../src/contractVersionCheck.js';

const PASSPHRASE = config.networkPassphrase;

// --- workerAuth: challenge signature + nonce ---------------------------------

function signChallenge(challengeXdr, signer) {
  const tx = new Transaction(challengeXdr, PASSPHRASE);
  tx.sign(signer);
  return tx.toXDR();
}

test('worker challenge: a correctly signed challenge issues a session for that address', async () => {
  const worker = Keypair.random();
  const challenge = await buildChallengeXdr(worker.publicKey());
  const session = await verifyChallengeAndIssueSession(worker.publicKey(), signChallenge(challenge, worker));
  assert.ok(session?.token, 'a valid signature over the issued nonce must authenticate');
  assert.equal(verifySessionToken(session.token), worker.publicKey());
});

test('worker challenge: a signature from a different key is rejected', async () => {
  const worker = Keypair.random();
  const challenge = await buildChallengeXdr(worker.publicKey());
  assert.equal(await verifyChallengeAndIssueSession(worker.publicKey(), signChallenge(challenge, Keypair.random())), null);
});

test('worker challenge: a self-built transaction with a different nonce is rejected', async () => {
  const worker = Keypair.random();
  await buildChallengeXdr(worker.publicKey());
  const forged = new TransactionBuilder(new Account(worker.publicKey(), '0'), { fee: '100', networkPassphrase: PASSPHRASE })
    .addOperation(Operation.manageData({ name: 'arbiter-auth', value: 'f'.repeat(64) }))
    .setTimeout(300)
    .build();
  forged.sign(worker);
  assert.equal(await verifyChallengeAndIssueSession(worker.publicKey(), forged.toXDR()), null);
});

test('worker challenge: a challenge can be used only once', async () => {
  const worker = Keypair.random();
  const signed = signChallenge(await buildChallengeXdr(worker.publicKey()), worker);
  assert.ok(await verifyChallengeAndIssueSession(worker.publicKey(), signed));
  assert.equal(await verifyChallengeAndIssueSession(worker.publicKey(), signed), null);
});

// --- sponsor: fee-relay invocation check -------------------------------------

const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 9));

function invocationTx(contractId, method, args, extraOps = 0) {
  const source = Keypair.random();
  let builder = new TransactionBuilder(new Account(source.publicKey(), '1'), { fee: '100', networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(contractId).call(method, ...args));
  for (let i = 0; i < extraOps; i += 1) {
    builder = builder.addOperation(Operation.manageData({ name: `x${i}`, value: 'y' }));
  }
  // Round-trip through XDR exactly as relayFeeBump() receives it.
  return TransactionBuilder.fromXDR(builder.setTimeout(60).build().toXDR(), PASSPHRASE);
}

test('sponsor: an exactly matching invocation passes the relay check', () => {
  rotateContractId(CONTRACT_ID);
  const worker = Keypair.random().publicKey();
  const args = [addressArg(worker), u64Arg(5n)];
  const tx = invocationTx(CONTRACT_ID, 'withdraw', args);
  assert.doesNotThrow(() => assertSingleMatchingInvocation(tx, 'withdraw', 'withdraw', args));
});

test('sponsor: different args, method or contract are rejected as a mismatch, not a TypeError', () => {
  rotateContractId(CONTRACT_ID);
  const worker = Keypair.random().publicKey();
  const args = [addressArg(worker), u64Arg(5n)];
  const cases = [
    invocationTx(CONTRACT_ID, 'withdraw', [addressArg(worker), u64Arg(6n)]),
    invocationTx(CONTRACT_ID, 'stake', args),
    invocationTx(StrKey.encodeContract(Buffer.alloc(32, 1)), 'withdraw', args),
  ];
  for (const tx of cases) {
    assert.throws(() => assertSingleMatchingInvocation(tx, 'withdraw', 'withdraw', args), /does not match the expected withdraw\(\) call/);
  }
});

test('sponsor: more than one operation is rejected', () => {
  rotateContractId(CONTRACT_ID);
  const args = [u64Arg(1n)];
  const tx = invocationTx(CONTRACT_ID, 'withdraw', args, 1);
  assert.throws(() => assertSingleMatchingInvocation(tx, 'withdraw', 'withdraw', args), /exactly one operation/);
});

// --- contractVersionCheck: wasm hash from a contract instance ---------------

function instanceRoundTrip(executable) {
  const scv = xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable, storage: null }));
  // Decode from wire bytes, the way an RPC response arrives.
  return xdr.ScVal.fromXDR(scv.toXDR('base64'), 'base64').instance;
}

test('contractVersionCheck: wasmHashFromInstance reads a wasm executable hash as lowercase hex', () => {
  const hash = 'ab'.repeat(32);
  const instance = instanceRoundTrip(xdr.ContractExecutable.contractExecutableWasm(Buffer.from(hash, 'hex')));
  assert.equal(wasmHashFromInstance(instance), hash);
});

test('contractVersionCheck: a Stellar Asset Contract or missing instance has no wasm hash', () => {
  assert.equal(wasmHashFromInstance(instanceRoundTrip(xdr.ContractExecutable.contractExecutableStellarAsset())), null);
  assert.equal(wasmHashFromInstance(null), null);
  assert.equal(wasmHashFromInstance({}), null);
});

// --- stellarClient: error descriptions with bigint XDR fields ----------------

test('describeXdrValue serializes bigint fields and byte arrays instead of throwing', () => {
  const described = describeXdrValue({ feeCharged: 100n, hash: new Uint8Array([0xde, 0xad]), code: 'txFailed' });
  assert.equal(described, '{"feeCharged":"100","hash":"dead","code":"txFailed"}');
});

test('describeXdrValue handles a real decoded XDR value', () => {
  const scv = xdr.ScVal.fromXDR(u64Arg(42n).toXDR('base64'), 'base64');
  assert.match(describeXdrValue(scv), /42/);
});
