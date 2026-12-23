import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';

import {
  createTicket,
  getTicket,
  listTickets,
  respondToTicket,
  isQuestionLinkedToAddress,
  TICKET_STATUSES,
} from '../src/support.js';
import { config } from '../src/config.js';
import { recordPayerQuestion } from '../src/payerIndex.js';
import { store } from '../src/store.js';

// Mint a session token in exactly the shape workerAuth.js issues and
// verifies: base64url({ address, exp (ms), sid }) + '.' + HMAC-SHA256 MAC
// under config.session.secret.
function makeToken(address, ttlMs = 60 * 60 * 1000) {
  const payload = Buffer.from(
    JSON.stringify({ address, exp: Date.now() + ttlMs, sid: randomUUID() }),
  ).toString('base64url');
  const mac = createHmac('sha256', config.session.secret).update(payload).digest('base64url');
  return `${payload}.${mac}`;
}

// Unique address per test: ticket state and the per-address creation rate
// limit are module-level, so tests must not share an address.
function freshAddress(label) {
  return `G${label}${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`;
}

async function assertStatus(promise, status) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.status, status, `expected status ${status}, got ${err.status}: ${err.message}`);
    return true;
  });
}

test('createTicket opens a ticket for a valid session and trims the message', async () => {
  const address = freshAddress('HAPPY');
  const ticket = await createTicket(address, null, '  my payout is stuck  ', {
    sessionToken: makeToken(address),
  });

  assert.equal(ticket.address, address);
  assert.equal(ticket.questionId, null);
  assert.equal(ticket.message, 'my payout is stuck');
  assert.equal(ticket.status, 'open');
  assert.deepEqual(ticket.responses, []);
  assert.ok(TICKET_STATUSES.includes(ticket.status));

  assert.equal((await getTicket(ticket.ticketId)).ticketId, ticket.ticketId);
  const open = await listTickets({ status: 'open' });
  assert.ok(open.some((t) => t.ticketId === ticket.ticketId));
});

test('createTicket rejects a missing or invalid session token with 401', async () => {
  const address = freshAddress('NOAUTH');
  await assertStatus(createTicket(address, null, 'help', {}), 401);
  await assertStatus(createTicket(address, null, 'help', { sessionToken: 'not-a-token' }), 401);
  await assertStatus(
    createTicket(address, null, 'help', { sessionToken: makeToken(address, -1000) }),
    401,
  );
});

test('createTicket rejects a session token issued for a different address', async () => {
  const address = freshAddress('VICTIM');
  const other = freshAddress('OTHER');
  await assertStatus(
    createTicket(address, null, 'help', { sessionToken: makeToken(other) }),
    401,
  );
});

test('createTicket validates address and message with 400', async () => {
  const address = freshAddress('VALID');
  await assertStatus(createTicket('', null, 'help', { sessionToken: makeToken(address) }), 400);
  await assertStatus(createTicket(address, null, '   ', { sessionToken: makeToken(address) }), 400);
  await assertStatus(createTicket(address, null, null, { sessionToken: makeToken(address) }), 400);
});

test('createTicket rejects a questionId not linked to the address with 403', async () => {
  const address = freshAddress('UNLINKED');
  await assertStatus(
    createTicket(address, `q-${randomUUID()}`, 'about this question', {
      sessionToken: makeToken(address),
    }),
    403,
  );
});

test('createTicket accepts a questionId the address paid for', async () => {
  const address = freshAddress('PAYER');
  const questionId = `q-${randomUUID()}`;
  await recordPayerQuestion(address, questionId);

  const ticket = await createTicket(address, questionId, 'about this question', {
    sessionToken: makeToken(address),
  });
  assert.equal(ticket.questionId, questionId);
  assert.equal(ticket.status, 'open');
});

test('isQuestionLinkedToAddress covers payer, worker, and unlinked cases', async () => {
  const payer = freshAddress('LINKPAYER');
  const worker = freshAddress('LINKWORKER');
  const stranger = freshAddress('LINKSTRANGER');
  const payerQuestion = `q-${randomUUID()}`;
  const workerQuestion = `q-${randomUUID()}`;
  await recordPayerQuestion(payer, payerQuestion);
  await store.set(`job:${workerQuestion}`, { workerId: worker });

  assert.equal(await isQuestionLinkedToAddress(payer, payerQuestion), true);
  assert.equal(await isQuestionLinkedToAddress(worker, workerQuestion), true);
  assert.equal(await isQuestionLinkedToAddress(stranger, payerQuestion), false);
  assert.equal(await isQuestionLinkedToAddress(payer, null), false);
  assert.equal(await isQuestionLinkedToAddress(null, payerQuestion), false);
});

test('respondToTicket records a response, then closes on request', async () => {
  const address = freshAddress('RESPOND');
  const ticket = await createTicket(address, null, 'need help', {
    sessionToken: makeToken(address),
  });

  const answered = await respondToTicket(ticket.ticketId, '  looking into it  ', {
    adminId: 'admin-1',
  });
  assert.equal(answered.status, 'answered');
  assert.equal(answered.responses.length, 1);
  assert.equal(answered.responses[0].message, 'looking into it');
  assert.equal(answered.responses[0].adminId, 'admin-1');

  const open = await listTickets({ status: 'open' });
  assert.ok(!open.some((t) => t.ticketId === ticket.ticketId));

  const closed = await respondToTicket(ticket.ticketId, 'resolved', {
    adminId: 'admin-1',
    close: true,
  });
  assert.equal(closed.status, 'closed');
  assert.equal(closed.responses.length, 2);
  const closedList = await listTickets({ status: 'closed' });
  assert.ok(closedList.some((t) => t.ticketId === ticket.ticketId));
});

test('respondToTicket rejects unknown tickets with 404 and empty messages with 400', async () => {
  await assertStatus(respondToTicket(`missing-${randomUUID()}`, 'hi', {}), 404);

  const address = freshAddress('RESPOND400');
  const ticket = await createTicket(address, null, 'need help', {
    sessionToken: makeToken(address),
  });
  await assertStatus(respondToTicket(ticket.ticketId, '   ', {}), 400);
});

test('getTicket returns null for an unknown id', async () => {
  assert.equal(await getTicket(`missing-${randomUUID()}`), null);
});

test('createTicket rate-limits an address to 5 tickets per hour', async () => {
  const address = freshAddress('RATELIMIT');
  const sessionToken = makeToken(address);
  for (let i = 0; i < 5; i += 1) {
    const ticket = await createTicket(address, null, `ticket ${i}`, { sessionToken });
    assert.equal(ticket.status, 'open');
  }
  await assertStatus(createTicket(address, null, 'one too many', { sessionToken }), 429);

  // The limit is per address: a different address is unaffected.
  const other = freshAddress('RATELIMITOTHER');
  const ticket = await createTicket(other, null, 'still fine', {
    sessionToken: makeToken(other),
  });
  assert.equal(ticket.status, 'open');
});
