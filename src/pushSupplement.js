/**
 * Push supplement for SSE dispatch (#640).
 *
 * Kept in its own dependency-free module — with the push lookup and the
 * sender injected — so the supplement rules can be unit-tested with a
 * stubbed `notifyWorker` without loading the whole dispatch/config module
 * graph. dispatch.js wires in the real `getPushEligibleWorkerIds` /
 * `notifyWorker` from push.js and `config.push.minTimeoutForPushMs`.
 *
 * Rules:
 * - Eligibility is by question `category` (that is what
 *   getPushEligibleWorkerIds takes — passing worker ids there meant an
 *   array was compared against category names and only all-categories
 *   subscribers ever matched).
 * - Workers already reached over SSE (`targetIds`) are not pushed again:
 *   push supplements SSE for workers who are not currently connected.
 * - No push at all when the quorum window is below
 *   `minTimeoutForPushMs` (PUSH_MIN_TIMEOUT_MS): a push round-trip
 *   (deliver -> notice -> tap -> app loads) cannot realistically finish
 *   inside a short/express-tier window.
 * - Fan-out runs in parallel with a small concurrency bound instead of
 *   one sequential await per worker, and one failed notification never
 *   blocks the rest (notifyWorker already never throws; allSettled keeps
 *   that guarantee even if a sender ever does).
 *
 * Returns the worker ids a notification was attempted for.
 */
export async function sendPushSupplement({
  category,
  expiresInMs,
  minTimeoutForPushMs = 20_000,
  targetIds = [],
  payload,
  getPushEligibleWorkerIds,
  notifyWorker,
  concurrency = 5,
} = {}) {
  if (!(expiresInMs >= minTimeoutForPushMs)) return [];

  const alreadyTargeted = new Set([...targetIds].map((id) => String(id)));
  const eligibleIds = await getPushEligibleWorkerIds(category);
  const recipients = [...new Set(eligibleIds ?? [])].filter(
    (workerId) => !alreadyTargeted.has(String(workerId)),
  );

  const limit = Math.max(1, Math.trunc(concurrency) || 1);
  for (let i = 0; i < recipients.length; i += limit) {
    const batch = recipients.slice(i, i + limit);
    await Promise.allSettled(batch.map((workerId) => notifyWorker(workerId, payload)));
  }
  return recipients;
}
