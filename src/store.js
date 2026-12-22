import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { logger } from './logger.js';
import { createReplicaReadStore } from './replicaStore.js';

/**
 * Storage abstraction so pendingQuestions/jobs/reputation/rate-limits
 * survive a backend restart and can be shared across instances, without
 * forcing Redis on anyone who just wants to run this locally.
 *
 * Falls back to an in-memory Map automatically when REDIS_URL is unset or
 * unreachable — that fallback is a single-instance, restart-loses-state
 * mode, which is fine for local dev/demo but not for production replicas.
 *
 * NOT covered by this abstraction: the live worker SSE registry and the
 * per-question quorum collector in dispatch.js. Those hold open socket
 * objects and in-process timers, which are inherently tied to whichever
 * process accepted the connection. See pubsub.js for how dispatch.js fans
 * those out across instances using getClient()/setNX()/hsetnx()/hgetall()
 * below as the coordination primitives.
 */

// Exported (like RedisStore below) so the expiry sweep is directly
// unit-testable without going through the process-wide `store` singleton.
export class MemoryStore {
  constructor({ sweepIntervalMs = 60_000, sweepBatchSize = 10_000 } = {}) {
    this.map = new Map();
    this.sweepBatchSize = sweepBatchSize;
    this._sweepIterator = null;
    // Expired entries used to be deleted only when their key happened to
    // be read again (#645): per-IP rate-limit keys, challenges, presence
    // keys etc. are typically never read after expiry, so the Map grew
    // for the life of the process — a slow leak in exactly the mode
    // (Redis unset/unreachable) this store is the production fallback
    // for. Sweep periodically instead. unref() so the timer never keeps
    // an otherwise-idle process alive.
    this.sweepTimer = sweepIntervalMs > 0
      ? setInterval(() => this.sweepExpired(), sweepIntervalMs)
      : null;
    this.sweepTimer?.unref?.();
  }

  /** Deletes expired entries, examining at most sweepBatchSize entries
   * per call so a huge Map can't stall the event loop in one tick. The
   * iterator is kept across calls, so successive sweeps continue where
   * the previous one stopped instead of rescanning the head of the Map
   * (whose entries may never expire) and starving the tail. Returns the
   * number of entries deleted. */
  sweepExpired(now = Date.now()) {
    let deleted = 0;
    let examined = 0;
    this._sweepIterator ??= this.map.entries();
    while (examined < this.sweepBatchSize) {
      const { value, done } = this._sweepIterator.next();
      if (done) {
        this._sweepIterator = null;
        break;
      }
      examined += 1;
      const [key, entry] = value;
      if (entry.expiresAt && entry.expiresAt < now) {
        this.map.delete(key);
        deleted += 1;
      }
    }
    return deleted;
  }

  /** Stops the periodic sweep (tests / graceful shutdown). */
  close() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  async get(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expiresAt && entry.expiresAt < Date.now()) {
      this.map.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key, value, ttlMs) {
    this.map.set(key, { value, expiresAt: ttlMs ? Date.now() + ttlMs : null });
  }

  async delete(key) {
    this.map.delete(key);
  }

  /**
   * Deliberately has NO `await` in its body, even though it's declared
   * async. JS's run-to-completion guarantee for synchronous code means the
   * read-modify-write below can't be interleaved by another queued incr()
   * call the way `await this.get(key)` followed by `await this.set(...)`
   * could be (two awaits create two separate points where concurrent
   * callers — e.g. a burst of requests from the same IP hitting the rate
   * limiter — can interleave and both read the same stale value). Only the
   * function's return value is wrapped in a Promise asynchronously.
   */
  async incr(key, ttlMs, delta = 1) {
    const entry = this.map.get(key);
    const now = Date.now();
    const alive = Boolean(entry && (!entry.expiresAt || entry.expiresAt >= now));
    const current = alive ? entry.value : 0;
    const next = current + delta;
    this.map.set(key, { value: next, expiresAt: alive ? entry.expiresAt : ttlMs ? now + ttlMs : null });
    return next;
  }

  /** Decrements an integer counter by `delta` (defaults to 1), preserving any
   * existing TTL on the key. Used by rateLimit.js's settleClaudeBudget() when
   * refunding an overestimated budget reservation (#251). */
  async decr(key, delta = 1) {
    const entry = this.map.get(key);
    const now = Date.now();
    const alive = Boolean(entry && (!entry.expiresAt || entry.expiresAt >= now));
    const current = alive ? entry.value : 0;
    const next = current - delta;
    this.map.set(key, { value: next, expiresAt: alive ? entry.expiresAt : null });
    return next;
  }

  // No Redis client to duplicate a pub/sub connection from — see pubsub.js's
  // createPubSub(), which falls back to an in-process broker when this
  // returns null, same "no Redis, no distributed anything" trade-off as
  // every other feature in this file.
  getClient() {
    return null;
  }

  /** Same run-to-completion-safe check-then-set discipline as incr() above:
   * no `await` between the read and the write, so two concurrent callers
   * for the same key can't both observe "not set yet." */
  async setNX(key, value, ttlMs) {
    const entry = this.map.get(key);
    const now = Date.now();
    if (entry && (!entry.expiresAt || entry.expiresAt >= now)) return false;
    this.map.set(key, { value, expiresAt: ttlMs ? now + ttlMs : null });
    return true;
  }

  /** Atomic set-add — the earnings index primitive (#745): concurrent
   * settlements for different questions each SADD their worker/year into the
   * same index without a read-modify-write race. Returns the number of
   * newly added members, matching Redis SADD. No `await` between the read
   * and the write, same run-to-completion discipline as incr(). */
  async sadd(key, member) {
    const entry = this.map.get(key);
    const now = Date.now();
    const alive = Boolean(entry && (!entry.expiresAt || entry.expiresAt >= now));
    const set = alive ? entry.value : new Set();
    const had = set.has(member);
    set.add(member);
    this.map.set(key, { value: set, expiresAt: alive ? entry.expiresAt : null });
    return had ? 0 : 1;
  }

  /** Returns all members of a set as an array, matching Redis SMEMBERS. */
  async smembers(key) {
    const entry = this.map.get(key);
    if (!entry) return [];
    if (entry.expiresAt && entry.expiresAt < Date.now()) {
      this.map.delete(key);
      return [];
    }
    return [...entry.value];
  }

  /** Remaining TTL in milliseconds, matching Redis PTTL semantics: -2 when
   * the key does not exist, -1 when it exists with no expiry, otherwise the
   * remaining milliseconds. Used by rateLimit.js to compute Retry-After. */
  async pttl(key) {
    const entry = this.map.get(key);
    if (!entry) return -2;
    const now = Date.now();
    if (entry.expiresAt && entry.expiresAt < now) {
      this.map.delete(key);
      return -2;
    }
    if (!entry.expiresAt) return -1;
    return entry.expiresAt - now;
  }

  /** A hash living under one KV key, dedup'd per field — the answer-
   * collection primitive: many workers (fields) racing to write into one
   * question's (key's) hash, each exactly once. TTL is set only on the
   * hash's first-ever field, mirroring incr()'s TTL-on-first-write; later
   * fields extend the same entry without resetting its expiry. */
  async hsetnx(key, field, value, ttlMs) {
    const now = Date.now();
    const entry = this.map.get(key);
    const alive = entry && (!entry.expiresAt || entry.expiresAt >= now);
    const hash = alive ? entry.value : {};
    if (Object.prototype.hasOwnProperty.call(hash, field)) return false;
    hash[field] = value;
    this.map.set(key, { value: hash, expiresAt: alive ? entry.expiresAt : ttlMs ? now + ttlMs : null });
    return true;
  }

  async hgetall(key) {
    const entry = this.map.get(key);
    if (!entry) return {};
    if (entry.expiresAt && entry.expiresAt < Date.now()) {
      this.map.delete(key);
      return {};
    }
    return { ...entry.value };
  }

  /** Removes one field from a hash and reports whether this call was the one
   * that removed it — the claim primitive for billing.js's pending-
   * reservation records: settleReservation() and the reconciliation sweep
   * both try to remove the same field, and only the caller that gets `true`
   * moves any money. No `await` between the check and the delete, same
   * run-to-completion discipline as incr(). */
  async hdel(key, field) {
    const entry = this.map.get(key);
    if (!entry) return false;
    if (entry.expiresAt && entry.expiresAt < Date.now()) {
      this.map.delete(key);
      return false;
    }
    if (!Object.prototype.hasOwnProperty.call(entry.value, field)) return false;
    delete entry.value[field];
    return true;
  }

  /** Durable accumulator — no TTL, matching every other money-like balance
   * in this codebase (Owed, reputation, payer records): a credit balance
   * must never silently expire. Same run-to-completion-safe check-then-
   * write discipline as incr(). */
  async incrBy(key, delta) {
    const entry = this.map.get(key);
    const next = (entry ? entry.value : 0) + delta;
    this.map.set(key, { value: next, expiresAt: null });
    return next;
  }

  /** Sets or replaces the TTL on an existing key. Used by billing.js's
   * recordUsage() to expire per-day usage counters (#516) without changing
   * incrBy()'s durable-by-default semantics for money-like balances. */
  async expire(key, ttlMs) {
    const entry = this.map.get(key);
    if (!entry) return false;
    if (entry.expiresAt && entry.expiresAt < Date.now()) {
      this.map.delete(key);
      return false;
    }
    entry.expiresAt = Date.now() + ttlMs;
    return true;
  }

  /** Atomic conditional decrement — the credit-reservation primitive: only
   * succeeds if the balance can afford `amount`, so two concurrent
   * reservations against the same account can never both succeed against
   * funds that only cover one of them. */
  async decrIfAtLeast(key, amount) {
    const entry = this.map.get(key);
    const current = entry ? entry.value : 0;
    if (current < amount) return false;
    this.map.set(key, { value: current - amount, expiresAt: null });
    return true;
  }

  /** Cluster-wide worker presence: each instance registers its own live
   * worker count under a per-instance field in one shared hash, so a
   * cluster-wide total is a sum over fields rather than a per-process
   * number. MemoryStore has no peers, so its own field is the whole
   * cluster — identical to today's single-instance behavior. */
  async setPresence(instanceId, count, ttlMs) {
    const key = 'presence:workers';
    const now = Date.now();
    const entry = this.map.get(key);
    const alive = entry && (!entry.expiresAt || entry.expiresAt >= now);
    const hash = alive ? entry.value : {};
    hash[instanceId] = { count, at: now };
    this.map.set(key, { value: hash, expiresAt: ttlMs ? now + ttlMs : null });
  }

  async getPresence() {
    const key = 'presence:workers';
    const entry = this.map.get(key);
    if (!entry) return {};
    if (entry.expiresAt && entry.expiresAt < Date.now()) {
      this.map.delete(key);
      return {};
    }
    const result = {};
    for (const [field, value] of Object.entries(entry.value)) {
      result[field] = value.count;
    }
    return result;
  }

  /** Atomic list prepend + truncate — the audit-log append primitive (#520).
   * Same run-to-completion-safe discipline as incr(): no `await` between the
   * read and the write, so concurrent appends can't lose an entry the way a
   * get()-then-set() read-modify-write of one big array could. `maxLen`
   * bounds the list, dropping the oldest entries past the cap. */
  async listPush(key, value, maxLen) {
    const entry = this.map.get(key);
    const now = Date.now();
    const alive = Boolean(entry && (!entry.expiresAt || entry.expiresAt >= now));
    const list = alive ? entry.value : [];
    list.unshift(value);
    if (maxLen && list.length > maxLen) list.length = maxLen;
    this.map.set(key, { value: list, expiresAt: alive ? entry.expiresAt : null });
    return list.length;
  }

  /** Inclusive index range, matching Redis LRANGE semantics (negative
   * indices count from the end). */
  async listRange(key, start = 0, end = -1) {
    const entry = this.map.get(key);
    if (!entry) return [];
    if (entry.expiresAt && entry.expiresAt < Date.now()) {
      this.map.delete(key);
      return [];
    }
    return entry.value.slice(start, end === -1 ? undefined : end + 1);
  }
}

// Exported (unlike MemoryStore) so its methods are directly unit-testable
// against a lightweight fake ioredis client — this codebase has no real
// Redis in CI, so this is the only way RedisStore's own logic (the Lua
// script in particular) ever actually runs under test, rather than just
// being trusted to be correct by inspection.
export class RedisStore {
  constructor(client) {
    this.client = client;
  }

  async get(key) {
    const raw = await this.client.get(key);
    return raw === null ? null : JSON.parse(raw);
  }

  async set(key, value, ttlMs) {
    const raw = JSON.stringify(value);
    if (ttlMs) await this.client.set(key, raw, 'PX', ttlMs);
    else await this.client.set(key, raw);
  }

  async delete(key) {
    await this.client.del(key);
  }

  async incr(key, ttlMs, delta = 1) {
    const next = delta === 1 ? await this.client.incr(key) : await this.client.incrby(key, delta);
    if (next === delta && ttlMs) await this.client.pexpire(key, ttlMs);
    return next;
  }

  async decr(key, delta = 1) {
    return delta === 1 ? this.client.decr(key) : this.client.decrby(key, delta);
  }

  getClient() {
    return this.client;
  }

  async setNX(key, value, ttlMs) {
    const raw = JSON.stringify(value);
    const result = ttlMs
      ? await this.client.set(key, raw, 'PX', ttlMs, 'NX')
      : await this.client.set(key, raw, 'NX');
    return result === 'OK';
  }

  // SADD is atomic and returns how many members were newly added, so
  // concurrent settlements can't lose an index entry (#745).
  async sadd(key, member) {
    return this.client.sadd(key, member);
  }

  async smembers(key) {
    return this.client.smembers(key);
  }

  // PTTL semantics: -2 missing key, -1 no expiry, else remaining ms.
  async pttl(key) {
    return this.client.pttl(key);
  }

  async hsetnx(key, field, value, ttlMs) {
    const wasSet = await this.client.hsetnx(key, field, JSON.stringify(value));
    if (wasSet === 1 && ttlMs) await this.client.pexpire(key, ttlMs);
    return wasSet === 1;
  }

  async hgetall(key) {
    const raw = await this.client.hgetall(key);
    const result = {};
    for (const [field, value] of Object.entries(raw)) {
      result[field] = JSON.parse(value);
    }
    return result;
  }

  // HDEL is atomic and returns how many fields it removed, so exactly one
  // of several concurrent callers (across instances) sees `true`.
  async hdel(key, field) {
    return (await this.client.hdel(key, field)) === 1;
  }

  // Durable — no TTL, matching MemoryStore's incrBy (money-like balances
  // must never expire).
  async incrBy(key, delta) {
    return this.client.incrby(key, delta);
  }

  // Sets/replaces the TTL on an existing key — see MemoryStore.expire().
  async expire(key, ttlMs) {
    const result = await this.client.pexpire(key, ttlMs);
    return result === 1;
  }

  // Atomic conditional decrement via a Lua script so the read-compare-write
  // can't interleave with a concurrent reservation on the same account.
  async decrIfAtLeast(key, amount) {
    const script = `
      local current = tonumber(redis.call('GET', KEYS[1]) or '0')
      local amount = tonumber(ARGV[1])
      if current < amount then return 0 end
      redis.call('SET', KEYS[1], current - amount)
      return 1
    `;
    const result = await this.client.eval(script, 1, key, amount);
    return result === 1;
  }

  async setPresence(instanceId, count, ttlMs) {
    const key = 'presence:workers';
    await this.client.hset(key, instanceId, JSON.stringify({ count, at: Date.now() }));
    if (ttlMs) await this.client.pexpire(key, ttlMs);
  }

  async getPresence() {
    const raw = await this.client.hgetall('presence:workers');
    const result = {};
    for (const [field, value] of Object.entries(raw)) {
      result[field] = JSON.parse(value).count;
    }
    return result;
  }

  // Atomic list prepend + truncate via a Lua script so the LPUSH and LTRIM
  // can't interleave with a concurrent append (#520) — a plain LPUSH
  // followed by a separate LTRIM round-trip would still be safe for
  // correctness of entries, but the script keeps the cap enforced atomically
  // with the push.
  async listPush(key, value, maxLen) {
    const raw = JSON.stringify(value);
    if (!maxLen) {
      return this.client.lpush(key, raw);
    }
    const script = `
      redis.call('LPUSH', KEYS[1], ARGV[1])
      redis.call('LTRIM', KEYS[1], 0, tonumber(ARGV[2]) - 1)
      return redis.call('LLEN', KEYS[1])
    `;
    return this.client.eval(script, 1, key, raw, maxLen);
  }

  async listRange(key, start = 0, end = -1) {
    const raw = await this.client.lrange(key, start, end);
    return raw.map((value) => JSON.parse(value));
  }
}

async function connectRedis() {
  const { default: Redis } = await import('ioredis');
  const client = new Redis(config.redisUrl, { lazyConnect: false });
  await client.ping();
  return client;
}

async function createStore() {
  if (config.databaseUrl) {
    // Fails closed (throws) — see createPostgresStore() for why this doesn't
    // fall back to MemoryStore the way the Redis branch below does.
    const { createPostgresStore } = await import('./postgresStore.js');
    let coordinationClient = null;
    if (config.redisUrl) {
      try {
        coordinationClient = await connectRedis();
      } catch (err) {
        logger.warn({ err }, 'Redis unavailable — live-dispatch coordination stays single-instance');
      }
    }
    const pgStore = await createPostgresStore({
      connectionString: config.databaseUrl,
      max: config.databasePoolMax,
      coordinationClient,
    });
    pgStore.startExpirySweep(config.databaseExpirySweepMs, (err) =>
      logger.warn({ err }, 'postgres store expiry sweep failed'),
    );
    logger.info(
      coordinationClient
        ? 'Connected to Postgres store (Redis used for live-dispatch coordination)'
        : 'Connected to Postgres store (no REDIS_URL — live dispatch is single-instance)',
    );
    return pgStore;
  }
  if (!config.redisUrl) {
    logger.info('REDIS_URL not set — using in-memory store (single-instance only)');
    return new MemoryStore();
  }
  try {
    const client = await connectRedis();
    logger.info('Connected to Redis store');
    return new RedisStore(client);
  } catch (err) {
    logger.warn({ err }, 'Redis unavailable — falling back to in-memory store (single-instance only)');
    return new MemoryStore();
  }
}

export const store = await createStore();

/**
 * Federation reputation credentials (#86).
 *
 * A worker with established reputation on deployment A can present a signed,
 * portable credential to deployment B so B's dispatch.js::isEligible() can
 * accept it without B trusting A's API by fiat. The credential is signed by
 * A's federation key (config.worker.federation.signingKey) and carries the
 * origin deployment id, workerId, matched/total counts, and an issuedAt
 * timestamp. B verifies the signature against the origin's published key
 * (config.worker.federation.trustedOrigins) before accepting it.
 *
 * Federation is opt-in: when config.worker.federation.enabled is false,
 * verifyFederatedReputation() always returns null and callers fall back to
 * the local rep: record exactly as before.
 */

function federationConfig() {
  return (config.worker && config.worker.federation) || {};
}

function canonicalCredentialPayload(cred) {
  // Deterministic field order so signer and verifier hash identical bytes.
  return JSON.stringify({
    origin: cred.origin,
    workerId: cred.workerId,
    matched: cred.matched,
    total: cred.total,
    issuedAt: cred.issuedAt,
  });
}

/**
 * Sign a reputation credential with the local deployment's federation key.
 * Returns the credential object (including `signature`) or null when
 * federation is disabled / no signing key is configured.
 */
export function signReputationCredential({ workerId, matched, total }) {
  const fed = federationConfig();
  if (!fed.enabled || !fed.signingKey || !fed.deploymentId) return null;
  const cred = {
    origin: fed.deploymentId,
    workerId,
    matched,
    total,
    issuedAt: Date.now(),
  };
  cred.signature = createHmac('sha256', fed.signingKey)
    .update(canonicalCredentialPayload(cred))
    .digest('hex');
  return cred;
}

/**
 * Verify a presented credential. Returns the credential's { matched, total }
 * when the signature is valid and the origin is trusted, otherwise null.
 * A forged/tampered credential (e.g. inflated matched/total with an invalid
 * signature) is rejected here.
 */
export function verifyFederatedReputation(cred) {
  const fed = federationConfig();
  if (!fed.enabled) return null;
  if (!cred || typeof cred !== 'object') return null;
  const { origin, workerId, matched, total, issuedAt, signature } = cred;
  if (typeof origin !== 'string' || typeof workerId !== 'string') return null;
  if (!Number.isFinite(matched) || !Number.isFinite(total)) return null;
  if (matched < 0 || total < 0 || matched > total) return null;
  if (typeof signature !== 'string') return null;

  const trusted = fed.trustedOrigins || {};
  const originKey = trusted[origin];
  if (!originKey) return null;

  const expected = createHmac('sha256', originKey)
    .update(canonicalCredentialPayload({ origin, workerId, matched, total, issuedAt }))
    .digest('hex');

  // Constant-time compare to avoid leaking signature bytes via timing.
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(signature, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  return { matched, total, origin };
}
