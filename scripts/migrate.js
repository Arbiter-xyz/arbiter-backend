#!/usr/bin/env node
/**
 * Applies (or reports) Postgres store migrations (#91, src/migrations.js).
 *
 *   npm run db:migrate          apply pending migrations
 *   npm run db:migrate:status   list applied/pending without changing anything
 *
 * Reads DATABASE_URL (from the environment or .env).
 */
import 'dotenv/config';
import pg from 'pg';
import { runMigrations, getMigrationStatus } from '../src/migrations.js';

const command = process.argv[2] || 'up';
const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}
if (!['up', 'status'].includes(command)) {
  console.error(`unknown command "${command}" (expected: up | status)`);
  process.exit(1);
}

const pool = new pg.Pool({ connectionString, max: 1 });
try {
  if (command === 'status') {
    console.log(JSON.stringify(await getMigrationStatus(pool), null, 2));
  } else {
    const applied = await runMigrations(pool, { log: (line) => console.log(line) });
    console.log(applied.length ? `applied ${applied.length} migration(s)` : 'schema already up to date');
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
