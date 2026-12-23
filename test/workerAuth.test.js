import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, Transaction } from '@stellar/stellar-sdk';
import {
  buildChallengeXdr,
  verifyChallengeAndIssueSession,
  verifySession,
  revokeSession,
} from '../src/workerAuth.js';
import { config } from '../src/config.js';

async function issueRealSession() {
  const kp = Keypair.random();
  const xdr = await buildChallengeXdr(kp.publicKey());
  const tx = new Transaction(xdr, config.networkPassphrase);
  tx.sign(kp);
  const session = await verifyChallengeAndIssueSession(kp.publicKey(), tx.toXDR());
  assert.ok(session && session.token, 'expected a real session token');
  return { kp, token: session.token };
}

test('verifySession returns the signer address for a real session token', async () => {
  const { kp, token } = await issueRealSession();
  assert.equal(await verifySession(token), kp.publicKey());
});

test('revokeSession invalidates the session so verifySession returns null', async () => {
  const { kp, token } = await issueRealSession();
  assert.equal(await verifySession(token), kp.publicKey());
  await revokeSession(token);
  assert.equal(await verifySession(token), null);
});

test('expired session tokens are rejected', async () => {
  const { token } = await issueRealSession();
  const realNow = Date.now;
  Date.now = () => realNow() + config.session.ttlMs + 1000;
  try {
    assert.equal(await verifySession(token), null);
  } finally {
    Date.now = realNow;
  }
});

test('tampered session tokens are rejected', async () => {
  const { token } = await issueRealSession();
  const [payload, mac] = token.split('.');
  const tamperedPayload = Buffer.from(
    JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')), address: Keypair.random().publicKey() })
  ).toString('base64url');
  assert.equal(await verifySession(`${tamperedPayload}.${mac}`), null);
  assert.equal(await verifySession(`${payload}.${mac.slice(0, -1)}x`), null);
});
