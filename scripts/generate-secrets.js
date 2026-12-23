#!/usr/bin/env node
'use strict';

/**
 * Mint every production secret the backend needs (#706).
 *
 * Prints a .env fragment to stdout only — never writes files, and never
 * reads .env unless --rotate is given. Pipe it into your secret manager:
 *
 *   node scripts/generate-secrets.js
 *   node scripts/generate-secrets.js --only ADMIN_TOKEN
 *   node scripts/generate-secrets.js --rotate SESSION_SECRET
 */

const crypto = require('crypto');
const webpush = require('web-push');

const SECRET_NAMES = [
  'SESSION_SECRET',
  'ADMIN_TOKEN',
  'METRICS_TOKEN',
  'WEBHOOK_SECRET_ENCRYPTION_KEY',
  'COLLUSION_IP_HASH_SECRET',
];

const VAPID_NAMES = ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'];
const ALL_NAMES = [...SECRET_NAMES, ...VAPID_NAMES];

function randomHex() {
  return crypto.randomBytes(32).toString('hex');
}

function generateVapid() {
  const keys = webpush.generateVAPIDKeys();
  return { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey };
}

function generateAll() {
  const values = {};
  const seen = new Set();
  for (const name of SECRET_NAMES) {
    let value = randomHex();
    while (seen.has(value)) value = randomHex();
    seen.add(value);
    values[name] = value;
  }
  Object.assign(values, generateVapid());
  return values;
}

function parseArgs(argv) {
  const opts = { only: null, rotate: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--only' || arg === '--rotate') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`${arg} requires a secret name`);
      }
      opts[arg.slice(2)] = value;
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function usage() {
  return [
    'Usage: node scripts/generate-secrets.js [--only NAME] [--rotate NAME]',
    '',
    `Names: ${ALL_NAMES.join(', ')}`,
    '',
    'Prints a .env fragment to stdout. Never writes files.',
    '--rotate NAME also prints NAME_PREVIOUS=<current value from the environment>.',
  ].join('\n');
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n\n${usage()}\n`);
    process.exitCode = 1;
    return;
  }

  if (opts.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  const target = opts.only || opts.rotate;
  if (target && !ALL_NAMES.includes(target)) {
    process.stderr.write(`Unknown secret name: ${target}\n\n${usage()}\n`);
    process.exitCode = 1;
    return;
  }

  const values = generateAll();
  const lines = [];

  if (target) {
    lines.push(`${target}=${values[target]}`);
    if (opts.rotate) {
      const previous = process.env[target];
      if (previous) lines.push(`${target}_PREVIOUS=${previous}`);
    }
  } else {
    for (const name of ALL_NAMES) lines.push(`${name}=${values[name]}`);
  }

  process.stdout.write(`${lines.join('\n')}\n`);
}

if (require.main === module) main();

module.exports = { SECRET_NAMES, VAPID_NAMES, ALL_NAMES, generateAll };
