#!/usr/bin/env node
'use strict';

require('dotenv').config();

const config = require('../src/config');
const { getRedisClient } = require('../src/redis');
const {
  KNOWN_WEBHOOK_IDS_KEY,
  SECRET_PREFIX,
  DECRYPT_FAILURE_REASON,
  deriveKey,
  sealSecret,
  openSecret,
  webhookKey,
} = require('../src/webhooks');

const args = new Set(process.argv.slice(2));
const execute = args.has('--execute');
const reactivate = args.has('--reactivate');

async function main() {
  const currentKey = deriveKey(config.webhooks.secretEncryptionKey);
  if (!currentKey) {
    console.error('WEBHOOK_SECRET_ENCRYPTION_KEY is not set; refusing to run.');
    process.exit(1);
  }

  const redis = getRedisClient();
  const ids = await redis.smembers(KNOWN_WEBHOOK_IDS_KEY);
  const counts = { resealed: 0, alreadyCurrent: 0, raw: 0, undecryptable: 0, reactivated: 0 };

  for (const id of ids) {
    const key = webhookKey(id);
    const raw = await redis.get(key);
    if (!raw) continue;
    const record = JSON.parse(raw);
    const opened = openSecret(record.secret);

    if (opened.value === null) {
      counts.undecryptable += 1;
      continue;
    }

    if (opened.key === 'raw') {
      counts.raw += 1;
    }

    const needsReseal = opened.key !== 'current' || !String(record.secret).startsWith(SECRET_PREFIX);
    let updated = record;

    if (needsReseal) {
      updated = { ...updated, secret: sealSecret(opened.value, currentKey) };
      counts.resealed += 1;
    } else {
      counts.alreadyCurrent += 1;
    }

    if (
      reactivate &&
      updated.active === false &&
      updated.deactivatedReason === DECRYPT_FAILURE_REASON
    ) {
      updated = { ...updated, active: true, deactivatedReason: null };
      counts.reactivated += 1;
    }

    if (execute && updated !== record) {
      await redis.set(key, JSON.stringify(updated));
    }
  }

  console.log(`mode: ${execute ? 'execute' : 'dry-run'}`);
  console.log(`resealed: ${counts.resealed}`);
  console.log(`already-current: ${counts.alreadyCurrent}`);
  console.log(`raw: ${counts.raw}`);
  console.log(`undecryptable: ${counts.undecryptable}`);
  if (reactivate) console.log(`reactivated: ${counts.reactivated}`);

  if (counts.undecryptable > 0) process.exit(2);
}

main().catch((err) => {
  console.error('reseal-webhook-secrets failed:', err.message);
  process.exit(1);
});
