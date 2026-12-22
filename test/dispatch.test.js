import test from 'node:test';
import assert from 'node:assert/strict';
import { context, trace, propagation, ROOT_CONTEXT } from '@opentelemetry/api';

import {
  readPresence,
  registerCollector,
  getCollector,
  clearCollector,
  contextFromTraceparent,
  currentTraceparent,
} from '../src/dispatch.js';

test('registerCollector stores a collector retrievable by string id', () => {
  const questionId = 424242;
  const collector = registerCollector(questionId, {
    quorumSize: 3,
    finish: () => {},
  });

  assert.ok(collector);
  assert.equal(collector.quorumSize, 3);
  assert.equal(collector.finished, false);
  assert.ok(collector.submissions instanceof Map);

  const found = getCollector(String(questionId));
  assert.equal(found, collector);

  clearCollector(questionId);
});

test('clearCollector removes a registered collector', () => {
  const questionId = 515151;
  registerCollector(questionId, { quorumSize: 1, finish: () => {} });

  assert.ok(getCollector(String(questionId)));

  clearCollector(questionId);

  assert.equal(getCollector(String(questionId)), undefined);
});

test('contextFromTraceparent(undefined) returns the active context', () => {
  const active = context.active();
  assert.equal(contextFromTraceparent(undefined), active);
  assert.equal(contextFromTraceparent(null), active);
});

test('a valid traceparent round-trips through currentTraceparent', () => {
  const traceId = '0af7651916cd43dd8448eb211c80319c';
  const spanId = 'b7ad6b7169203331';
  const traceparent = `00-${traceId}-${spanId}-01`;

  const extracted = contextFromTraceparent(traceparent);
  const spanContext = trace.getSpanContext(extracted);
  assert.ok(spanContext);
  assert.equal(spanContext.traceId, traceId);
  assert.equal(spanContext.spanId, spanId);

  const roundTripped = context.with(extracted, () => currentTraceparent());
  assert.equal(roundTripped, traceparent);
});

test('currentTraceparent returns undefined without an active span', () => {
  const result = context.with(ROOT_CONTEXT, () => currentTraceparent());
  assert.equal(result, undefined);
});

test('readPresence merges hash + indexed per-worker keys without KEYS or per-worker GETs (#641)', async () => {
  const calls = { mget: [], srem: [] };
  const client = {
    hgetall: async () => ({
      hashWorker: JSON.stringify({ categories: ['a'], connectedAt: 1 }),
      broken: 'not-json',
    }),
    smembers: async (key) => {
      assert.equal(key, 'presence:index');
      return ['w1', 'w2', 'stale', 'workers', ''];
    },
    mget: async (...keys) => {
      calls.mget.push(keys);
      return [
        JSON.stringify({ categories: ['b'], connectedAt: 2 }),
        JSON.stringify({ categories: [], connectedAt: 3 }),
        null, // expired per-worker key -> pruned from the index
      ];
    },
    srem: async (key, ...members) => {
      calls.srem.push([key, ...members]);
    },
    keys: async () => {
      throw new Error('KEYS must not be used');
    },
    get: async () => {
      throw new Error('per-worker GET must not be used');
    },
  };

  const presence = await readPresence(client);

  assert.deepEqual([...presence.keys()].sort(), ['hashWorker', 'w1', 'w2']);
  assert.deepEqual(presence.get('w1'), { categories: ['b'], connectedAt: 2 });
  // One batched MGET for all indexed workers, not one GET per worker.
  assert.deepEqual(calls.mget, [['presence:w1', 'presence:w2', 'presence:stale']]);
  // Only the expired member is pruned from the index.
  assert.deepEqual(calls.srem, [['presence:index', 'stale']]);
});

test('readPresence tolerates an empty presence index (#641)', async () => {
  const client = {
    hgetall: async () => ({}),
    smembers: async () => [],
    mget: async () => {
      throw new Error('MGET must not run with no members');
    },
  };
  const presence = await readPresence(client);
  assert.equal(presence.size, 0);
});
