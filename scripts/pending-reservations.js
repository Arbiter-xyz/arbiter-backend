#!/usr/bin/env node
'use strict';

/**
 * Operator tooling for durable pending API-key credit reservations (#472).
 *
 * Usage:
 *   node scripts/pending-reservations.js list
 *   node scripts/pending-reservations.js reconcile [--dry-run]   (default)
 *   node scripts/pending-reservations.js reconcile --execute
 *
 * Exit codes:
 *   0  ok
 *   2  one or more records are malformed / would be skipped by the sweeper
 *   1  unexpected error
 */

require('dotenv').config();

const billing = require('../src/billing');

const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_SKIPPED = 2;

function parseArgs(argv) {
  const args = argv.slice(2);
  const command = args[0] || 'list';
  const flags = new Set(args.slice(1));
  return {
    command,
    dryRun: !flags.has('--execute'),
    execute: flags.has('--execute'),
  };
}

function formatAge(createdAt, now) {
  if (!createdAt || Number.isNaN(Number(createdAt))) return 'unknown';
  const ms = Math.max(0, now - Number(createdAt));
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function isMalformed(record) {
  if (!record || typeof record !== 'object') return true;
  if (!record.accountId || !record.questionId) return true;
  const amount = Number(record.reservedStroops);
  if (!Number.isFinite(amount) || amount <= 0) return true;
  return false;
}

function formatTable(records, { now = Date.now(), jobLookup } = {}) {
  const header = ['accountId', 'questionId', 'reservedStroops', 'age', 'job', 'amountStroops'];
  const rows = records.map((record) => {
    const job = jobLookup ? jobLookup(record.questionId) : null;
    const hasJob = Boolean(job);
    const hasAmount = hasJob && Number.isFinite(Number(job.amountStroops));
    return [
      record.accountId || '(missing)',
      record.questionId || '(missing)',
      record.reservedStroops != null ? String(record.reservedStroops) : '(missing)',
      formatAge(record.createdAt, now),
      hasJob ? 'yes' : 'no',
      hasAmount ? 'yes' : 'no',
    ];
  });

  const widths = header.map((col, i) =>
    Math.max(col.length, ...rows.map((row) => String(row[i]).length))
  );
  const render = (cols) => cols.map((c, i) => String(c).padEnd(widths[i])).join('  ');

  const lines = [render(header), render(widths.map((w) => '-'.repeat(w)))];
  for (const row of rows) lines.push(render(row));
  return lines.join('\n');
}

function summarize(records) {
  const malformed = records.filter(isMalformed);
  return { total: records.length, malformed: malformed.length };
}

async function runList(store) {
  const records = await store.getPendingReservations();
  if (!records || records.length === 0) {
    console.log('No pending reservations.');
    return EXIT_OK;
  }
  const jobLookup = store.getJob ? (questionId) => store.getJob(questionId) : null;
  console.log(formatTable(records, { jobLookup }));
  const { malformed } = summarize(records);
  if (malformed > 0) {
    console.error(`\n${malformed} malformed record(s) found.`);
    return EXIT_SKIPPED;
  }
  return EXIT_OK;
}

async function runReconcile(store, { execute }) {
  const records = await store.getPendingReservations();
  const { total, malformed } = summarize(records);

  if (!execute) {
    console.log(`Dry run: ${total} pending reservation(s), ${malformed} malformed/skipped.`);
    if (total > 0) {
      const jobLookup = store.getJob ? (questionId) => store.getJob(questionId) : null;
      console.log(formatTable(records, { jobLookup }));
    }
    console.log('No changes written. Re-run with --execute to reconcile.');
    return malformed > 0 ? EXIT_SKIPPED : EXIT_OK;
  }

  const summary = await store.reconcilePendingReservations();
  console.log('Reconcile summary:', JSON.stringify(summary));
  const skipped = summary && typeof summary.skipped === 'number' ? summary.skipped : malformed;
  return skipped > 0 ? EXIT_SKIPPED : EXIT_OK;
}

async function main(argv = process.argv) {
  const { command, execute } = parseArgs(argv);
  const store = {
    getPendingReservations: () => billing.getPendingReservations(),
    reconcilePendingReservations: () => billing.reconcilePendingReservations(),
  };

  if (command === 'list') return runList(store);
  if (command === 'reconcile') return runReconcile(store, { execute });

  console.error(`Unknown command: ${command}`);
  console.error('Usage: pending-reservations.js <list|reconcile> [--dry-run|--execute]');
  return EXIT_ERROR;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err && err.stack ? err.stack : err);
      process.exit(EXIT_ERROR);
    }
  );
}

module.exports = {
  EXIT_OK,
  EXIT_ERROR,
  EXIT_SKIPPED,
  parseArgs,
  formatAge,
  isMalformed,
  formatTable,
  summarize,
  runList,
  runReconcile,
  main,
};
