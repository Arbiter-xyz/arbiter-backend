import pg from 'pg';
import { getMigrationStatus } from './migrations.js';

/**
 * Postgres backend for store.js's KV interface (#91), a third option next
 * to MemoryStore and RedisStore, selected by DATABASE_URL. It implements
 * the same method surface (get/set/delete/incr/decr/setNX/hsetnx/hgetall/
 * hdel/incrBy/expire/decrIfAtLeast/setPresence/getPresence/listPush/
 * listRange/getClient) with the same semantics, so every call site works
 * unmodified — the same way RedisStore was added beside MemoryStore.
 *
 * Record families become real tables (migrations/postgres/0001): a key's
 * prefix picks the table and the rest of the key is the row id, so
 * 'job:42' lives at store_jobs.id = '42' and gets the indexed payer/status/
 * outcome/created_at columns that admin.js's listTransactions() filters on
 * (queryJobs below). Keys outside those families go to store_kv.
 *
 * Atomicity: every mutating method is ONE SQL statement. Postgres takes a
 * row lock for the statement's duration and, under READ COMMITTED, re-checks
 * a concurrent UPDATE's WHERE clause against the row version that won — so
 * decrIfAtLeast()'s `WHERE balance >= amount` can never let two concurrent
 * reservations both succeed against funds that cover only one, with no
 * explicit locking or SERIALIZABLE retries. Inserts race through
 * INSERT ... ON CONFLICT, which is atomic the same way. That's the same
 * per-key serialization the Redis Lua scripts give, so the concurrency
 * behavior callers see is unchanged.
 *
 * TTLs use the database clock (now()), so every instance agrees on expiry.
 * Expired rows are invisible immediately and deleted by purgeExpired().
 *
 * Not covered, by design: live-dispatch coordination. getClient() returns
 * the Redis client passed as `coordinationClient` (if REDIS_URL is also
 * set), otherwise null — dispatch.js then falls back to its single-process
 * presence/pub-sub behavior exactly as it does with MemoryStore.
 */

/** Prefix -> table routing. Order matters only if one prefix were a prefix
 * of another; none of these are. */
export const TABLE_FAMILIES = Object.freeze([
  Object.freeze({ prefix: 'job:', table: 'store_jobs' }),
  Object.freeze({ prefix: 'rep:', table: 'store_reputation' }),
  Object.freeze({ prefix: 'payer-questions:', table: 'store_payer_questions' }),
  Object.freeze({ prefix: 'pending:', table: 'store_pending_questions' }),
  Object.freeze({ prefix: 'anchor-tx:', table: 'store_anchor_transactions' }),
  Object.freeze({ prefix: 'credit:', table: 'store_credit_balances' }),
  Object.freeze({ prefix: 'apikey:', table: 'store_api_keys' }),
  Object.freeze({ prefix: 'account:', table: 'store_accounts' }),
]);
export const DEFAULT_TABLE = 'store_kv';
export const ALL_TABLES = Object.freeze([DEFAULT_TABLE, ...TABLE_FAMILIES.map((f) => f.table)]);

/** Pure: which table a store key lives in, and its row id there. */
export function tableForKey(key) {
  if (typeof key !== 'string' || key.length === 0) throw new TypeError('store key must be a non-empty string');
  for (const { prefix, table } of TABLE_FAMILIES) {
    if (key.startsWith(prefix) && key.length > prefix.length) return { table, id: key.slice(prefix.length) };
  }
  return { table: DEFAULT_TABLE, id: key };
}

/** Pure: Redis LRANGE index semantics (inclusive end, negatives count from
 * the end, out-of-range clamps). */
export function lrangeSlice(list, start = 0, end = -1) {
  const len = list.length;
  let s = start < 0 ? Math.max(len + start, 0) : start;
  let e = end < 0 ? len + end : Math.min(end, len - 1);
  if (s >= len || s > e) return [];
  return list.slice(s, e + 1);
}

const ALIVE = '(t.expires_at IS NULL OR t.expires_at > now())';
// Milliseconds -> expires_at; 0/null/undefined = no expiry.
const ttl = (param) => `CASE WHEN ${param}::bigint > 0 THEN now() + ${param}::bigint * interval '1 millisecond' END`;
const AS_INT = "(t.value #>> '{}')::bigint";
const PRESENCE_KEY = 'presence:workers';

const ttlParam = (ttlMs) => (ttlMs ? Math.ceil(Number(ttlMs)) : null);
const json = (value) => JSON.stringify(value === undefined ? null : value);

export class PostgresStore {
  /**
   * @param {pg.Pool|{query: Function}} pool
   * @param {{ coordinationClient?: object|null }} [options]
   */
  constructor(pool, { coordinationClient = null } = {}) {
    this.pool = pool;
    this.coordinationClient = coordinationClient;
    this.sweepHandle = null;
  }

  async #q(sql, params) {
    return this.pool.query(sql, params);
  }

  async get(key) {
    const { table, id } = tableForKey(key);
    const { rows } = await this.#q(`SELECT t.value FROM ${table} t WHERE t.id = $1 AND ${ALIVE}`, [id]);
    return rows.length ? rows[0].value : null;
  }

  async set(key, value, ttlMs) {
    const { table, id } = tableForKey(key);
    await this.#q(
      `INSERT INTO ${table} AS t (id, value, expires_at) VALUES ($1, $2::jsonb, ${ttl('$3')})
       ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`,
      [id, json(value), ttlParam(ttlMs)],
    );
  }

  async delete(key) {
    const { table, id } = tableForKey(key);
    await this.#q(`DELETE FROM ${table} WHERE id = $1`, [id]);
  }

  /** Same semantics as MemoryStore.incr(): the TTL applies only when the
   * counter is (re)created; an existing live counter keeps its expiry. */
  async incr(key, ttlMs, delta = 1) {
    const { table, id } = tableForKey(key);
    const { rows } = await this.#q(
      `INSERT INTO ${table} AS t (id, value, expires_at) VALUES ($1, to_jsonb($2::bigint), ${ttl('$3')})
       ON CONFLICT (id) DO UPDATE SET
         value = CASE WHEN ${ALIVE} THEN to_jsonb(${AS_INT} + $2::bigint) ELSE EXCLUDED.value END,
         expires_at = CASE WHEN ${ALIVE} THEN t.expires_at ELSE EXCLUDED.expires_at END
       RETURNING (value #>> '{}')::bigint AS n`,
      [id, delta, ttlParam(ttlMs)],
    );
    return Number(rows[0].n);
  }

  /** Preserves an existing TTL; a missing/expired counter starts at 0 with
   * no TTL (MemoryStore.decr()). */
  async decr(key, delta = 1) {
    const { table, id } = tableForKey(key);
    const { rows } = await this.#q(
      `INSERT INTO ${table} AS t (id, value, expires_at) VALUES ($1, to_jsonb(-($2::bigint)), NULL)
       ON CONFLICT (id) DO UPDATE SET
         value = CASE WHEN ${ALIVE} THEN to_jsonb(${AS_INT} - $2::bigint) ELSE EXCLUDED.value END,
         expires_at = CASE WHEN ${ALIVE} THEN t.expires_at ELSE NULL END
       RETURNING (value #>> '{}')::bigint AS n`,
      [id, delta],
    );
    return Number(rows[0].n);
  }

  getClient() {
    return this.coordinationClient;
  }

  async setNX(key, value, ttlMs) {
    const { table, id } = tableForKey(key);
    const { rowCount } = await this.#q(
      `INSERT INTO ${table} AS t (id, value, expires_at) VALUES ($1, $2::jsonb, ${ttl('$3')})
       ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at
       WHERE NOT ${ALIVE}`,
      [id, json(value), ttlParam(ttlMs)],
    );
    return rowCount === 1;
  }

  /** A field is written at most once per hash; the TTL is set only when the
   * hash is created (MemoryStore.hsetnx()). */
  async hsetnx(key, field, value, ttlMs) {
    const { table, id } = tableForKey(key);
    const { rowCount } = await this.#q(
      `INSERT INTO ${table} AS t (id, value, expires_at)
         VALUES ($1, jsonb_build_object($2::text, $3::jsonb), ${ttl('$4')})
       ON CONFLICT (id) DO UPDATE SET
         value = CASE WHEN ${ALIVE} THEN t.value || EXCLUDED.value ELSE EXCLUDED.value END,
         expires_at = CASE WHEN ${ALIVE} THEN t.expires_at ELSE EXCLUDED.expires_at END
       WHERE NOT ${ALIVE} OR NOT (t.value ? $2::text)`,
      [id, String(field), json(value), ttlParam(ttlMs)],
    );
    return rowCount === 1;
  }

  async hgetall(key) {
    const value = await this.get(key);
    return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
  }

  /** Exactly one of several concurrent callers removing the same field
   * gets true (the billing reservation claim primitive). */
  async hdel(key, field) {
    const { table, id } = tableForKey(key);
    const { rowCount } = await this.#q(
      `UPDATE ${table} AS t SET value = t.value - $2::text
       WHERE t.id = $1 AND ${ALIVE} AND jsonb_typeof(t.value) = 'object' AND t.value ? $2::text`,
      [id, String(field)],
    );
    return rowCount === 1;
  }

  /** Durable accumulator: always leaves the key without a TTL
   * (MemoryStore.incrBy()). */
  async incrBy(key, delta) {
    const { table, id } = tableForKey(key);
    const { rows } = await this.#q(
      `INSERT INTO ${table} AS t (id, value, expires_at) VALUES ($1, to_jsonb($2::bigint), NULL)
       ON CONFLICT (id) DO UPDATE SET
         value = CASE WHEN ${ALIVE} THEN to_jsonb(${AS_INT} + $2::bigint) ELSE EXCLUDED.value END,
         expires_at = NULL
       RETURNING (value #>> '{}')::bigint AS n`,
      [id, delta],
    );
    return Number(rows[0].n);
  }

  async expire(key, ttlMs) {
    const { table, id } = tableForKey(key);
    const { rowCount } = await this.#q(
      `UPDATE ${table} AS t SET expires_at = ${ttl('$2')} WHERE t.id = $1 AND ${ALIVE}`,
      [id, ttlParam(ttlMs)],
    );
    return rowCount === 1;
  }

  /** Atomic conditional decrement — see the class comment for why a single
   * UPDATE ... WHERE balance >= amount is enough. */
  async decrIfAtLeast(key, amount) {
    const { table, id } = tableForKey(key);
    const { rowCount } = await this.#q(
      `UPDATE ${table} AS t SET value = to_jsonb(${AS_INT} - $2::bigint), expires_at = NULL
       WHERE t.id = $1 AND ${ALIVE} AND ${AS_INT} >= $2::bigint`,
      [id, amount],
    );
    if (rowCount === 1) return true;
    // A missing balance reads as 0, which covers a non-positive amount
    // (MemoryStore parity); real reservations are always positive.
    if (amount <= 0 && (await this.get(key)) === null) {
      await this.incrBy(key, -amount);
      return true;
    }
    return false;
  }

  async setPresence(instanceId, count, ttlMs) {
    const { table, id } = tableForKey(PRESENCE_KEY);
    await this.#q(
      `INSERT INTO ${table} AS t (id, value, expires_at)
         VALUES ($1, jsonb_build_object($2::text, jsonb_build_object('count', $3::bigint, 'at', $4::bigint)), ${ttl('$5')})
       ON CONFLICT (id) DO UPDATE SET
         value = CASE WHEN ${ALIVE} THEN t.value || EXCLUDED.value ELSE EXCLUDED.value END,
         expires_at = EXCLUDED.expires_at`,
      [id, String(instanceId), count, Date.now(), ttlParam(ttlMs)],
    );
  }

  async getPresence() {
    const hash = await this.hgetall(PRESENCE_KEY);
    const result = {};
    for (const [field, value] of Object.entries(hash)) result[field] = value?.count;
    return result;
  }

  /** Atomic prepend + cap in one statement, so concurrent appends never
   * lose an entry and the list never exceeds maxLen. Returns the length. */
  async listPush(key, value, maxLen) {
    const { table, id } = tableForKey(key);
    const { rows } = await this.#q(
      `INSERT INTO ${table} AS t (id, value, expires_at) VALUES ($1, jsonb_build_array($2::jsonb), NULL)
       ON CONFLICT (id) DO UPDATE SET
         value = CASE WHEN ${ALIVE} AND jsonb_typeof(t.value) = 'array' THEN (
           SELECT COALESCE(jsonb_agg(x.e ORDER BY x.i), '[]'::jsonb)
           FROM jsonb_array_elements(jsonb_build_array($2::jsonb) || t.value) WITH ORDINALITY AS x(e, i)
           WHERE $3::int IS NULL OR $3::int <= 0 OR x.i <= $3::int
         ) ELSE EXCLUDED.value END,
         expires_at = CASE WHEN ${ALIVE} THEN t.expires_at ELSE NULL END
       RETURNING jsonb_array_length(value) AS n`,
      [id, json(value), maxLen ? Number(maxLen) : null],
    );
    return Number(rows[0].n);
  }

  async listRange(key, start = 0, end = -1) {
    const value = await this.get(key);
    return Array.isArray(value) ? lrangeSlice(value, start, end) : [];
  }

  /**
   * Relational read for admin.js's listTransactions() (#91): filters on the
   * indexed generated columns instead of loading the whole job index.
   * `from` is inclusive and `to` exclusive, both epoch ms on createdAt.
   * Newest first. Returns { total, jobs: [{ questionId, ...record }] }.
   */
  async queryJobs({ payer = null, status = null, outcome = null, from = null, to = null, limit = 50, offset = 0 } = {}) {
    const where = `${ALIVE}
      AND ($1::text IS NULL OR t.payer = $1)
      AND ($2::text IS NULL OR t.status = $2)
      AND ($3::text IS NULL OR t.outcome = $3)
      AND ($4::bigint IS NULL OR t.created_at_ms >= $4)
      AND ($5::bigint IS NULL OR t.created_at_ms < $5)`;
    const params = [payer, status, outcome, from, to];
    const [count, page] = await Promise.all([
      this.#q(`SELECT count(*)::bigint AS n FROM store_jobs t WHERE ${where}`, params),
      this.#q(
        `SELECT t.id, t.value FROM store_jobs t WHERE ${where}
         ORDER BY t.created_at_ms DESC NULLS LAST, t.id DESC LIMIT $6 OFFSET $7`,
        [...params, limit, offset],
      ),
    ]);
    return {
      total: Number(count.rows[0].n),
      jobs: page.rows.map((r) => ({ questionId: r.id, ...r.value })),
    };
  }

  /** Deletes expired rows from every table; returns how many. Expired rows
   * are already invisible to reads, so this only reclaims space. */
  async purgeExpired() {
    let removed = 0;
    for (const table of ALL_TABLES) {
      const { rowCount } = await this.#q(`DELETE FROM ${table} WHERE expires_at IS NOT NULL AND expires_at <= now()`);
      removed += rowCount;
    }
    return removed;
  }

  startExpirySweep(intervalMs, onError = () => {}) {
    if (!intervalMs || this.sweepHandle) return this.sweepHandle;
    this.sweepHandle = setInterval(() => {
      this.purgeExpired().catch(onError);
    }, intervalMs);
    this.sweepHandle.unref();
    return this.sweepHandle;
  }

  async close() {
    if (this.sweepHandle) clearInterval(this.sweepHandle);
    this.sweepHandle = null;
    await this.pool.end?.();
  }
}

/**
 * Connects, verifies the schema is fully migrated, and returns a
 * PostgresStore. Fails closed: an unreachable database or a pending
 * migration throws (and so stops boot), unlike Redis's fallback to the
 * in-memory store — an operator who configured DATABASE_URL asked for
 * durable storage, and silently running on a Map would lose money-like
 * state (credit balances, jobs) on the next restart.
 */
export async function createPostgresStore({ connectionString, max = 10, coordinationClient = null, migrationsDir } = {}) {
  const pool = new pg.Pool({ connectionString, max });
  try {
    await pool.query('SELECT 1');
    const status = await getMigrationStatus(pool, migrationsDir ? { dir: migrationsDir } : undefined);
    if (status.pending.length > 0 || status.drifted.length > 0) {
      throw new Error(
        `database schema is not up to date (pending: ${status.pending.join(', ') || 'none'}; changed: ${status.drifted.join(', ') || 'none'}) — run \`npm run db:migrate\``,
      );
    }
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }
  return new PostgresStore(pool, { coordinationClient });
}
