import './helpers/webhook-test-env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  deliverWithRetry,
  buildSettlementEvent,
} from '../src/webhookDelivery.js';
import { registerWebhook, listWebhooks, getDeliveryTargets, deleteWebhook } from '../src/webhooks.js';

// #736 — delivery counts are atomic store.incr keys, not read-modify-write
// fields of one record. Local receivers are plain HTTP like the rest of the
// webhook suite; no oracle.js import here so this file loads even while
// src/server.js is unbootable.

async function receiver(statuses = [200]) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push({ headers: req.headers, body, at: Date.now() });
      res.statusCode = statuses[Math.min(requests.length - 1, statuses.length - 1)];
      res.end('ok');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/hook`;
  return { url, requests, close: () => new Promise((r) => server.close(r)) };
}

const owner = () => `payer:GSTATS${Date.now()}${Math.random().toString(36).slice(2)}`;

test('two concurrent successful deliveries to one webhook count delivered: 2', async () => {
  const r = await receiver([200]);
  const o = owner();
  const hook = await registerWebhook(o, r.url);
  const [target] = await getDeliveryTargets(o);
  const event = buildSettlementEvent('736a', { status: 'settled', outcome: 'resolved' });

  const [a, b] = await Promise.all([
    deliverWithRetry(target, event),
    deliverWithRetry(target, event),
  ]);
  await r.close();

  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  const [listed] = await listWebhooks(o);
  assert.equal(listed.lastDelivery.delivered, 2);
  assert.equal(listed.lastDelivery.failed, 0);
  assert.equal(listed.lastDelivery.lastOutcome, 'delivered');
  assert.equal(listed.lastDelivery.lastEventId, event.id);
});

test('a failed delivery keeps the last status, error and event id alongside the counters', async () => {
  const r = await receiver([200]);
  const url = r.url;
  await r.close(); // port now refuses connections
  const o = owner();
  const hook = await registerWebhook(o, url);
  const [target] = await getDeliveryTargets(o);
  const event = buildSettlementEvent('736b', { status: 'settled' });

  const result = await deliverWithRetry(target, event);

  assert.equal(result.ok, false);
  const [listed] = await listWebhooks(o);
  assert.equal(listed.lastDelivery.failed, 1);
  assert.equal(listed.lastDelivery.delivered, 0);
  assert.equal(listed.lastDelivery.lastOutcome, 'failed');
  assert.equal(listed.lastDelivery.lastEventId, event.id);
  assert.ok(listed.lastDelivery.lastError, 'lastError survives on the record');
  assert.equal(listed.lastDelivery.lastStatus, null);
  assert.equal(listed.active, true); // plain failures never deactivate
});

test('deleting a registration removes its delivery counters too', async () => {
  const r = await receiver([200]);
  const o = owner();
  const hook = await registerWebhook(o, r.url);
  const [target] = await getDeliveryTargets(o);
  await deliverWithRetry(target, buildSettlementEvent('736c', { status: 'settled' }));
  await r.close();

  assert.equal((await listWebhooks(o))[0].lastDelivery.delivered, 1);
  assert.equal(await deleteWebhook(o, hook.id), true);
  assert.deepEqual(await listWebhooks(o), []);
});
