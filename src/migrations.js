import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

/**
 * Forward-only SQL migration runner for the Postgres store backend (#91).
 *
 * Migrations are plain SQL files in migrations/postgres named
 * `NNNN_description.sql`, applied in version order, each in its own
 * transaction together with its row in `schema_migrations`, so a failed
 * migration leaves nothing half-applied. A session-level advisory lock
 * serializes runners, so two instances booting at once (or an operator
 * running `npm run db:migrate` during a deploy) can't both apply the same
 * file.
 *
 * Applied files are checksummed: editing a migration after it ran is an
 * error rather than silent drift between environments — write a new
 * migration instead. There are no down migrations; roll back by restoring
 * a backup, the same posture docs/runbooks/disaster-recovery.md takes.
 *
 * The runner takes anything with `query(text, params)` and `connect()`
 * returning such a client (a pg.Pool), so it has no hard dependency on pg
 * here.
 */

export const DEFAULT_MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'migrations',
  'postgres',
);

// Arbitrary but fixed: pg_advisory_lock key for "arbiter schema migrations".
const MIGRATION_LOCK_KEY = 914_091;
const FILENAME = /^(\d{4,})_([a-z0-9_]+)\.sql$/;

export class MigrationError extends Error {}

/** Pure: `0003_add_index.sql` -> { version: '0003', name: 'add_index' }, or
 * null for a file that isn't a migration. */
export function parseMigrationFilename(filename) {
  const m = FILENAME.exec(filename);
  return m ? { version: m[1], name: m[2] } : null;
}

export function checksum(sql) {
  return createHash('sha256').update(sql).digest('hex');
}

/** Reads every migration in `dir`, sorted by version. Throws on a
 * duplicate version or a .sql file whose name doesn't parse, so a typo
 * can't silently skip a migration. */
export function loadMigrations(dir = DEFAULT_MIGRATIONS_DIR) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const seen = new Set();
  return files.map((file) => {
    const parsed = parseMigrationFilename(file);
    if (!parsed) throw new MigrationError(`migration file name must look like 0001_description.sql: ${file}`);
    if (seen.has(parsed.version)) throw new MigrationError(`duplicate migration version ${parsed.version}`);
    seen.add(parsed.version);
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    return { ...parsed, file, sql, checksum: checksum(sql) };
  });
}

async function ensureMigrationsTable(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    text PRIMARY KEY,
      name       text NOT NULL,
      checksum   text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
}

async function appliedMigrations(db) {
  const { rows } = await db.query('SELECT version, name, checksum FROM schema_migrations ORDER BY version');
  return new Map(rows.map((r) => [r.version, r]));
}

/** Pure: which migrations are pending, and which applied ones no longer
 * match their file. */
export function planMigrations(available, applied) {
  const pending = [];
  const drifted = [];
  for (const m of available) {
    const done = applied.get(m.version);
    if (!done) pending.push(m);
    else if (done.checksum !== m.checksum) drifted.push(m);
  }
  const unknown = [...applied.keys()].filter((v) => !available.some((m) => m.version === v));
  return { pending, drifted, unknown };
}

/** Read-only: { applied: string[], pending: string[], drifted: string[] }.
 * Doesn't create schema_migrations, so it's safe against a read-only role. */
export async function getMigrationStatus(db, { dir = DEFAULT_MIGRATIONS_DIR } = {}) {
  const available = loadMigrations(dir);
  const { rows } = await db.query("SELECT to_regclass('schema_migrations') IS NOT NULL AS present");
  const applied = rows[0].present ? await appliedMigrations(db) : new Map();
  const plan = planMigrations(available, applied);
  return {
    applied: [...applied.keys()],
    pending: plan.pending.map((m) => m.file),
    drifted: plan.drifted.map((m) => m.file),
    unknown: plan.unknown,
  };
}

/** Applies every pending migration. Returns the files applied, in order. */
export async function runMigrations(pool, { dir = DEFAULT_MIGRATIONS_DIR, log = () => {} } = {}) {
  const available = loadMigrations(dir);
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      await ensureMigrationsTable(client);
      const plan = planMigrations(available, await appliedMigrations(client));
      if (plan.drifted.length > 0) {
        throw new MigrationError(
          `applied migration(s) changed on disk: ${plan.drifted.map((m) => m.file).join(', ')} — add a new migration instead of editing one that already ran`,
        );
      }
      const applied = [];
      for (const m of plan.pending) {
        await client.query('BEGIN');
        try {
          await client.query(m.sql);
          await client.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [
            m.version,
            m.name,
            m.checksum,
          ]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw new MigrationError(`migration ${m.file} failed: ${err.message}`);
        }
        log(`applied ${m.file}`);
        applied.push(m.file);
      }
      return applied;
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}
