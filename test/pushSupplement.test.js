import test from 'node:test';
import assert from 'node:assert/strict';

import { sendPushSupplement } from '../src/pushSupplement.js';

// #640: the dispatch push supplement passed SSE target worker ids where
// getPushEligibleWorkerIds expects a category, pushed workers already
// reached over SSE, and gated on expiresInMs > 0 instead of
// PUSH_MIN_TIMEOUT_MS. These tests stub notifyWorker (and the eligibility
// lookup) and pin all three rules plus the bounded fan-out.

const payload = { questionId: 'q-640', question: '2+2?' };

function stubPush(eligibleIds) {
  const calls = { categories: [], notified: [] };
  return {
    calls,
    getPushEligibleWorkerIds: (category) => {
      calls.categories.push(category);
      return eligibleIds;
    },
    notifyWorker: async (workerId, sentPayload) => {
      calls.notified.push([workerId, sentPayload]);
      return true;
    },
  };
}

test('category-specific subscribers are notified for their category, SSE targets are not pushed', async () => {
  // w-math subscribed to "math" only, w-all to every category, w-sse is
  // already connected and was targeted over SSE for this question.
  const { calls, getPushEligibleWorkerIds, notifyWorker } = stubPush(['w-math', 'w-all', 'w-sse']);

  const recipients = await sendPushSupplement({
    category: 'math',
    expiresInMs: 30_000,
    minTimeoutForPushMs: 20_000,
    targetIds: ['w-sse'],
    payload,
    getPushEligibleWorkerIds,
    notifyWorker,
  });

  // The lookup must receive the category string, not an array of ids.
  assert.deepEqual(calls.categories, ['math']);
  assert.deepEqual(recipients, ['w-math', 'w-all']);
  assert.deepEqual(calls.notified, [
    ['w-math', payload],
    ['w-all', payload],
  ]);
});

test('no pushes when the window is below PUSH_MIN_TIMEOUT_MS; exactly at it still sends', async () => {
  const below = stubPush(['w-math']);
  const recipientsBelow = await sendPushSupplement({
    category: 'math',
    expiresInMs: 19_999,
    minTimeoutForPushMs: 20_000,
    targetIds: [],
    payload,
    getPushEligibleWorkerIds: below.getPushEligibleWorkerIds,
    notifyWorker: below.notifyWorker,
  });
  assert.deepEqual(recipientsBelow, []);
  assert.deepEqual(below.calls.categories, [], 'eligibility lookup must not even run below the threshold');
  assert.deepEqual(below.calls.notified, []);

  const atThreshold = stubPush(['w-math']);
  const recipientsAt = await sendPushSupplement({
    category: 'math',
    expiresInMs: 20_000,
    minTimeoutForPushMs: 20_000,
    targetIds: [],
    payload,
    getPushEligibleWorkerIds: atThreshold.getPushEligibleWorkerIds,
    notifyWorker: atThreshold.notifyWorker,
  });
  assert.deepEqual(recipientsAt, ['w-math']);
  assert.deepEqual(atThreshold.calls.notified, [['w-math', payload]]);
});

test('missing/undefined expiry sends nothing', async () => {
  const { calls, getPushEligibleWorkerIds, notifyWorker } = stubPush(['w-math']);
  const recipients = await sendPushSupplement({
    category: 'math',
    expiresInMs: undefined,
    minTimeoutForPushMs: 20_000,
    targetIds: [],
    payload,
    getPushEligibleWorkerIds,
    notifyWorker,
  });
  assert.deepEqual(recipients, []);
  assert.deepEqual(calls.notified, []);
});

test('duplicate eligible ids are pushed once', async () => {
  const { calls, getPushEligibleWorkerIds, notifyWorker } = stubPush(['w-math', 'w-math', 'w-all']);
  const recipients = await sendPushSupplement({
    category: 'math',
    expiresInMs: 30_000,
    minTimeoutForPushMs: 20_000,
    targetIds: [],
    payload,
    getPushEligibleWorkerIds,
    notifyWorker,
  });
  assert.deepEqual(recipients, ['w-math', 'w-all']);
  assert.equal(calls.notified.length, 2);
});

test('fan-out is parallel but bounded by the concurrency limit', async () => {
  const ids = Array.from({ length: 12 }, (_, i) => `w-${i}`);
  let inFlight = 0;
  let maxInFlight = 0;
  const notified = [];

  const recipients = await sendPushSupplement({
    category: 'math',
    expiresInMs: 30_000,
    minTimeoutForPushMs: 20_000,
    targetIds: [],
    payload,
    getPushEligibleWorkerIds: () => ids,
    notifyWorker: async (workerId) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      notified.push(workerId);
      return true;
    },
    concurrency: 3,
  });

  assert.deepEqual(recipients, ids);
  assert.deepEqual([...notified].sort(), [...ids].sort());
  assert.ok(maxInFlight > 1, `expected parallel sends, max in flight was ${maxInFlight}`);
  assert.ok(maxInFlight <= 3, `concurrency bound exceeded: max in flight was ${maxInFlight}`);
});

test('one failing notification does not block the rest or throw', async () => {
  const notified = [];
  const recipients = await sendPushSupplement({
    category: 'math',
    expiresInMs: 30_000,
    minTimeoutForPushMs: 20_000,
    targetIds: [],
    payload,
    getPushEligibleWorkerIds: () => ['w-bad', 'w-good'],
    notifyWorker: async (workerId) => {
      if (workerId === 'w-bad') throw new Error('push service down');
      notified.push(workerId);
      return true;
    },
  });
  assert.deepEqual(recipients, ['w-bad', 'w-good']);
  assert.deepEqual(notified, ['w-good']);
});
