import { store } from './store.js';

const PREFIX = 'chain-read:';

/**
 * Returns a caching wrapper for one on-chain balance read (#742). These
 * endpoints return public ledger data that changes at most once per ledger
 * close, so a short shared TTL keyed by (kind, address) stops dashboard
 * polling and scraper bursts from paying for the same RPC simulation over
 * and over. The store's own TTL does the expiry; fn is the RPC call and is
 * only invoked on a miss. Returns a BigInt, matching getOwedOnChain /
 * getStakeOnChain.
 */
export function createChainReadCache({ store: kv = store, ttlMs = 5000 } = {}) {
  return async function cachedChainRead(kind, address, fn) {
    const hit = await kv.get(`${PREFIX}${kind}:${address}`);
    if (hit !== null && hit !== undefined) return BigInt(hit);
    const value = await fn();
    await kv.set(`${PREFIX}${kind}:${address}`, String(value), ttlMs);
    return value;
  };
}
