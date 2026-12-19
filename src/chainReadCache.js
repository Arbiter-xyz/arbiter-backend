import { store } from './store.js';

const TTL_MS = 5000;

/** #742: dashboard polling must not turn into one RPC simulation per poll.
 * Values are cached as strings (not BigInts) for both store backends. */
export async function cachedChainRead(kind, address, read, now = Date.now) {
  const key = `chain-read:${kind}:${address}`;
  const cached = await store.get(key);
  if (cached && now() - cached.at < TTL_MS) return cached.value;
  const value = await read();
  await store.set(key, { at: now(), value }, TTL_MS);
  return value;
}
