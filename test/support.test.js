import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, Transaction } from '@stellar/stellar-sdk';

import {
  createTicket,
  listTickets,
  getTicket,
  respondToTicket,
  isQuestionLinkedToAddress,
  _resetSupportForTesting,
  TICKET_STATUSES,
} from '../src/support.js';
import {
  buildChallengeXdr,
  verifyChallengeAndIssueSession,
  revokeSession,
} from '../src/workerAuth.js';
import { recordPayerQuestion } from '../src/payerIndex.js';
import { createJob } from '../src/jobs.js';
import { listAuditLog, _resetAuditLogForTesting } from '../src/auditLog.js';
import { config } from '../src/config.js';

async function issueRealSession(kp = Keypair.random()) {
  const address = kp.publicKey();
  const xdr = await buildChallengeXdr(address);
  const tx = new Transaction(xdr, config.networkPassphrase);
  tx.sign(kp);
  const session = await verifyChallengeAndIssueSession(address, tx.toXDR());
  assert.ok(session?.token, 'expected valid session token');
  return { kp, address, token: session.token };
}

beforeEach(async () => {
  _resetSupportForTesting();
  await _resetAuditLogForTesting();
});

describe('isQuestionLinkedToAddress', () => {
  test('returns false when address or questionId is missing', async () => {
    assert.equal(await isQuestionLinkedToAddress('', 'q-1'), false);
    assert.equal(await isQuestionLinkedToAddress(null, 'q-1'), false);
    assert.equal(await isQuestionLinkedToAddress('GADDR', ''), false);
    assert.equal(await isQuestionLinkedToAddress('GADDR', null), false);
  });

  test('returns true for a question in payer history', async () => {
    const payer = Keypair.random().publicKey();
    const qid = `support-payer-q-${Date.now()}`;
    await recordPayerQuestion(payer, qid);

    assert.equal(await isQuestionLinkedToAddress(payer, qid), true);
    assert.equal(await isQuestionLinkedToAddress(Keypair.random().publicKey(), qid), false);
  });

  test('returns true for a worker linked via job.workerId, matchingWorkers, or slashedWorkers', async () => {
    const directWorker = Keypair.random().publicKey();
    const matchingWorker = Keypair.random().publicKey();
    const slashedWorker = Keypair.random().publicKey();
    const stranger = Keypair.random().publicKey();

    const qDirect = `support-job-direct-${Date.now()}`;
    await createJob(qDirect, { workerId: directWorker });

    const qSettled = `support-job-settled-${Date.now()}`;
    await createJob(qSettled, {
      status: 'settled',
      outcome: 'resolved',
      matchingWorkers: [matchingWorker],
      slashedWorkers: [slashedWorker],
    });

    assert.equal(await isQuestionLinkedToAddress(directWorker, qDirect), true);
    assert.equal(await isQuestionLinkedToAddress(matchingWorker, qSettled), true);
    assert.equal(await isQuestionLinkedToAddress(slashedWorker, qSettled), true);
    assert.equal(await isQuestionLinkedToAddress(stranger, qSettled), false);
    assert.equal(await isQuestionLinkedToAddress(stranger, 'nonexistent-question-id'), false);
  });
});

describe('createTicket', () => {
  test('rejects missing or invalid address and message with 400', async () => {
    await assert.rejects(
      () => createTicket('', null, 'help', { sessionToken: 'tok' }),
      (err) => err.status === 400 && /address is required/.test(err.message),
    );
    await assert.rejects(
      () => createTicket('GADDR', null, '   ', { sessionToken: 'tok' }),
      (err) => err.status === 400 && /message is required/.test(err.message),
    );
  });

  test('rejects missing, invalid, impersonated, or revoked session tokens with 401', async () => {
    const userA = await issueRealSession();
    const userB = await issueRealSession();

    // Missing token
    await assert.rejects(
      () => createTicket(userA.address, null, 'hello'),
      (err) => err.status === 401,
    );

    // Malformed token
    await assert.rejects(
      () => createTicket(userA.address, null, 'hello', { sessionToken: 'not-a-valid-token' }),
      (err) => err.status === 401,
    );

    // Impersonation: userB's valid token used for userA's address
    await assert.rejects(
      () => createTicket(userA.address, null, 'hello', { sessionToken: userB.token }),
      (err) => err.status === 401,
    );

    // Revoked session token
    await revokeSession(userA.token);
    await assert.rejects(
      () => createTicket(userA.address, null, 'hello', { sessionToken: userA.token }),
      (err) => err.status === 401,
    );
  });

  test('creates a ticket without questionId, trims message, persists, and writes audit log', async () => {
    const { address, token } = await issueRealSession();
    const ticket = await createTicket(address, null, '  Need help with payout  ', { sessionToken: token });

    assert.ok(ticket.ticketId);
    assert.equal(ticket.address, address);
    assert.equal(ticket.questionId, null);
    assert.equal(ticket.message, 'Need help with payout');
    assert.equal(ticket.status, 'open');
    assert.deepEqual(ticket.responses, []);
    assert.ok(ticket.createdAt);
    assert.ok(ticket.updatedAt);

    const fetched = await getTicket(ticket.ticketId);
    assert.deepEqual(fetched, ticket);

    const audit = await listAuditLog({ actor: address });
    assert.equal(audit.length, 1);
    assert.equal(audit[0].action, 'support.ticket.create');
    assert.equal(audit[0].target, ticket.ticketId);
  });

  test('accepts linked questionId and rejects unlinked questionId with 403', async () => {
    const { address, token } = await issueRealSession();
    const linkedQ = `support-linked-${Date.now()}`;
    await recordPayerQuestion(address, linkedQ);

    const ok = await createTicket(address, linkedQ, 'Issue with this question', { sessionToken: token });
    assert.equal(ok.questionId, linkedQ);

    await assert.rejects(
      () => createTicket(address, 'unlinked-question-id', 'Snooping', { sessionToken: token }),
      (err) => err.status === 403 && /not associated/.test(err.message),
    );
  });

  test('enforces per-address ticket creation rate limit (5/hour) without affecting other addresses', async () => {
    const userA = await issueRealSession();
    const userB = await issueRealSession();

    for (let i = 0; i < 5; i++) {
      await createTicket(userA.address, null, `ticket ${i}`, { sessionToken: userA.token });
    }

    await assert.rejects(
      () => createTicket(userA.address, null, 'ticket 6', { sessionToken: userA.token }),
      (err) => err.status === 429 && /too many support tickets/.test(err.message),
    );

    // Other addresses are unaffected
    const other = await createTicket(userB.address, null, 'other user ticket', { sessionToken: userB.token });
    assert.equal(other.status, 'open');
  });
});

describe('listTickets, getTicket, and respondToTicket', () => {
  test('getTicket returns null for unknown id', async () => {
    assert.equal(await getTicket('does-not-exist'), null);
  });

  test('respondToTicket rejects unknown ticket (404) and blank message (400)', async () => {
    await assert.rejects(
      () => respondToTicket('missing-id', 'reply', { adminId: 'admin-1' }),
      (err) => err.status === 404,
    );

    const { address, token } = await issueRealSession();
    const ticket = await createTicket(address, null, 'help', { sessionToken: token });

    await assert.rejects(
      () => respondToTicket(ticket.ticketId, '   ', { adminId: 'admin-1' }),
      (err) => err.status === 400 && /message is required/.test(err.message),
    );
  });

  test('respondToTicket transitions open -> answered -> closed, updates filters, and logs audit actions', async () => {
    const { address, token } = await issueRealSession();
    const t1 = await createTicket(address, null, 'first ticket', { sessionToken: token });
    const t2 = await createTicket(address, null, 'second ticket', { sessionToken: token });

    assert.deepEqual(TICKET_STATUSES, ['open', 'answered', 'closed']);
    assert.equal((await listTickets({ status: 'open' })).length, 2);

    const answered = await respondToTicket(t1.ticketId, '  We are looking into this  ', { adminId: 'admin-alice' });
    assert.equal(answered.status, 'answered');
    assert.equal(answered.responses.length, 1);
    assert.equal(answered.responses[0].message, 'We are looking into this');
    assert.equal(answered.responses[0].adminId, 'admin-alice');
    assert.ok(answered.responses[0].at);

    assert.equal((await listTickets({ status: 'open' })).length, 1);
    assert.equal((await listTickets({ status: 'answered' })).length, 1);
    assert.equal((await listTickets({ status: 'closed' })).length, 0);

    const closed = await respondToTicket(t1.ticketId, 'Resolved and refunded', {
      adminId: 'admin-bob',
      close: true,
    });
    assert.equal(closed.status, 'closed');
    assert.equal(closed.responses.length, 2);

    assert.equal((await listTickets({ status: 'open' })).map((t) => t.ticketId).join(','), t2.ticketId);
    assert.equal((await listTickets({ status: 'answered' })).length, 0);
    assert.equal((await listTickets({ status: 'closed' })).map((t) => t.ticketId).join(','), t1.ticketId);
    assert.equal((await listTickets()).length, 2);

    const allAudit = await listAuditLog();
    const actions = allAudit.map((e) => e.action);
    assert.ok(actions.includes('support.ticket.respond'));
    assert.ok(actions.includes('support.ticket.close'));
  });
});
