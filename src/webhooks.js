import { randomBytes, createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { store } from './store.js';
import { config } from './config.js';

/**
 * Webhook registrations: an owner tells Arbiter where to POST when one of
 * their questions settles, instead of polling GET /oracle/:jobId. Delivery
 * and signing live in webhookDelivery.js; this module owns who may
 * register what, and how it's stored.
 *
 * Owners are one of two identities this backend already authenticates. It
 * has no account system of its own:
 *   - `payer:<G...address>`: a wallet payer that proved control of the
 *     address via the workerAuth.js session flow (verifySessionToken).
 *   - `account:<acct_...>`: a billing.js API-key customer (resolveApiKey).
 *
 * Storage follows the same durable (no TTL), bounded, index-backed pattern
 * as dispatch.js's WORKER_INDEX_KEY and payerIndex.js's PAYER_INDEX_KEY:
 *   webhook:<id>                 the registration record
 *   webhooks-by-owner:<owner>    that owner's registration ids
 *   known-webhook-ids            every registration id, for ops tooling
 *
 * The per-registration signing secret is generated here, returned once from
 * registerWebhook(), and never exposed by any read path afterwards. That's
 * the same one-time-reveal convention as billing.js's API keys, and as
 * Stripe's webhook signing secrets.
 *
 * Module boundary (reviewed, #324): this file never computes an HMAC or
 * opens a socket. It validates URLs up front (validateWebhookUrl, with
 * isBlockedAddress as the shared address check) and seals/opens the secret
 * at rest (sealSecret/openSecret). webhookDelivery.js owns signing and
 * sending, and re-applies isBlockedAddress at connect time (its DNS lookup
 * hook) to close the rebinding gap between registration and delivery. The
 * two checks are intentionally redundant; the signing convention is
 * documented only in webhookDelivery.js.
 *
 * Concurrency (#277): the per-owner index is a read-modify-write of a single
 * KV key, so registerWebhook() and deleteWebhook() serialize it through
 * withOwnerLock() and re-read the index inside the lock. See
 * docs/issues/277-webhook-owner-index-race.md for the cross-instance limit.
 */

const REG_PREFIX = 'webhook:';
const OWNER_PREFIX = 'webhooks-by-owner:';
const JOB_OWNER_PREFIX = 'job-webhook-owner:';
const WEBHOOK_INDEX_KEY = 'known-webhook-ids';
const MAX_TRACKED_WEBHOOKS = 5_000;
const MAX_URL_LENGTH = 2048;
const MAX_DESCRIPTION_LENGTH = 200;

export class WebhookError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// ── URL validation ───────────────────────────────────────────────────────
//
// Validation stance: unlike billing.js's isAllowedRedirectUrl(), a webhook
// target is by definition an external URL the owner controls, so there is
// no allowlist. What must never happen is the backend being tricked into
// POSTing at its OWN network (cloud metadata endpoints, Redis, admin
// sidecars): that's the SSRF risk. So:
//   - https only, no embedded credentials, bounded length;
//   - hostnames like localhost/*.local/*.internal and IP literals in
//     loopback, private, link-local, CGNAT, multicast or reserved ranges are
//     rejected at registration;
//   - the same range check runs again at DELIVERY time against the address
//     the hostname actually resolves to (webhookDelivery.js pins the checked
//     address for the connection). That defeats DNS rebinding, where a name
//     resolves publicly at registration and privately later.
// WEBHOOK_ALLOW_INSECURE_TARGETS=true lifts all of this for local
// development and tests only.

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['2001:db8::', 32],
  ['64:ff9b::', 96],
]) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

/**
 * Decodes the IPv4 address embedded in an IPv4-compatible (deprecated
 * `::a.b.c.d`) or 6to4 (`2002:aabb:ccdd::/16`, where the embedded IPv4 is
 * `aa.bb.cc.dd`) IPv6 literal. Returns null if `address` is neither form.
 */
function embeddedIpv4(address) {
  // IPv4-compatible: exactly `::a.b.c.d` (not `::ffff:a.b.c.d`, handled
  // separately, and not a bare `::` or `::1`).
  const compat = /^::(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (compat) return compat[1];

  // 6to4: 2002:XXXX:YYYY:: (and any suffix) encodes a.b.c.d in the next
  // 32 bits after the 2002::/16 prefix, where XXXX = a.b (hex) and
  // YYYY = c.d (hex).
  const sixToFour = /^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/i.exec(address);
  if (sixToFour) {
    const hi = parseInt(sixToFour[1], 16);
    const lo = parseInt(sixToFour[2], 16);
    if (Number.isFinite(hi) && Number.isFinite(lo)) {
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return null;
}

/** True for any address a webhook must never be delivered to. */
export function isBlockedAddress(address) {
  const family = isIP(address);
  if (family === 0) return true;
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return blocked.check(mapped[1], 'ipv4');
    const embedded = embeddedIpv4(address);
    if (embedded) return blocked.check(embedded, 'ipv4');
    return blocked.check(address, 'ipv6');
  }
  return blocked.check(address, 'ipv4');
}

/** Returns the normalized URL string, or throws WebhookError. */
export function validateWebhookUrl(raw, { allowInsecure = config.webhooks.allowInsecureTargets } = {}) {
  if (typeof raw !== 'string' || raw.trim() === '') throw new WebhookError('url (string) is required');
  if (raw.length > MAX_URL_LENGTH) throw new WebhookError(`url must be at most ${MAX_URL_LENGTH} characters`);

  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new WebhookError('url must be an absolute URL');
  }
  const schemes = allowInsecure ? ['https:', 'http:'] : ['https:'];
  if (!schemes.includes(url.protocol)) throw new WebhookError('url must use https');
  if (url.username || url.password) throw new WebhookError('url must not contain credentials');
  if (url.hash) throw new WebhookError('url must not contain a #fragment');

  if (!allowInsecure) {
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host === 'localhost' || /\.(localhost|local|internal|home\.arpa)$/.test(host)) {
      throw new WebhookError('url must point at a publicly reachable host');
    }
    if (isIP(host) && isBlockedAddress(host)) {
      throw new WebhookError('url must not target a private, loopback or reserved address');
    }
  }
  return url.toString();
}

// ── Secret storage ───────────────────────────────────────────────────────

function deriveKey(k) {
  return k ? createHash('sha256').update(k).digest() : null;
}

function encryptionKey() {
  return deriveKey(config.webhooks.secretEncryptionKey);
}

/** Keys to try when decrypting, current first. The previous key lets
 * WEBHOOK_SECRET_ENCRYPTION_KEY be rotated without losing existing secrets;
 * records are re-sealed with the current key on their next write. */
function decryptionKeys() {
  const keys = [];
  const current = encryptionKey();
  if (current) keys.push(current);
  const previous = deriveKey(config.webhooks.secretEncryptionKeyPrevious);
  if (previous) keys.push(previous);
  return keys;
}

/** Encrypts a signing secret for storage when WEBHOOK_SECRET_ENCRYPTION_KEY
 * is set (AES-256-GCM, so tampering is detected on read). */
export function sealSecret(secret) {
  const key = encryptionKey();
  if (!key) return `raw:${secret}`;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return `gcm:${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${ct.toString('base64url')}`;
}

export function openSecret(sealed) {
  if (sealed.startsWith('raw:')) return sealed.slice(4);
  const keys = decryptionKeys();
  if (keys.length === 0) {
    throw new Error('webhook secret is encrypted but WEBHOOK_SECRET_ENCRYPTION_KEY is not set');
  }
  const [iv, tag, ct] = sealed.slice(4).split('.').map((p) => Buffer.from(p, 'base64url'));
  let lastError;
  for (const key of keys) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

// ── Registrations ────────────────────────────────────────────────────────

function publicView(record, delivery) {
  return {
    id: record.id,
    url: record.url,
    description: record.description,
    events: record.events,
    active: record.active,
    createdAt: record.createdAt,
    ...(record.deactivatedReason ? { deactivatedReason: record.deactivatedReason } : {}),
    lastDelivery: delivery || null,
  };
}

async function ownerIds(owner) {
  return (await store.get(OWNER_PREFIX + owner)) || [];
}

// Per-owner in-process lock. The owner index is a read-modify-write of one
// KV key, and store.set() is a blind overwrite, so two concurrent
// registrations for the same owner would otherwise both read the same ids
// and the second write would drop the first's id (#277). Serializing the
// read-modify-write per owner closes that window within an instance; the
// cross-instance case is documented in docs/issues/277-webhook-owner-index-race.md.
const ownerLocks = new Map();

async function withOwnerLock(owner, fn) {
  const previous = ownerLocks.get(owner) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  ownerLocks.set(owner, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (ownerLocks.get(owner) === chained) ownerLocks.delete(owner);
  }
}

/**
 * Creates a registration and returns it WITH its signing secret. This is
 * the only time the secret is ever returned.
 */
export async function registerWebhook(owner, rawUrl, { description } = {}) {
  if (!owner) throw new WebhookError('unauthenticated', 401);
  const url = validateWebhookUrl(rawUrl);
  if (description !== undefined && (typeof description !== 'string' || description.length > MAX_DESCRIPTION_LENGTH)) {
    throw new WebhookError(`description must be a string of at most ${MAX_DESCRIPTION_LENGTH} characters`);
  }

  const ids = await ownerIds(owner);
  const existing = (await Promise.all(ids.map((id) => store.get(REG_PREFIX + id)))).filter(Boolean);
  if (existing.length >= config.webhooks.maxPerOwner) {
    throw new WebhookError(`at most ${config.webhooks.maxPerOwner} webhooks per owner — delete one first`, 409);
  }
  if (existing.some((r) => r.url === url)) {
    throw new WebhookError('a webhook for this url is already registered', 409);
  }

  const id = `wh_${randomBytes(12).toString('hex')}`;
  const secret = `whsec_${randomBytes(32).toString('hex')}`;
  const record = {
    id,
    owner,
    url,
    description: description || null,
    events: ['question.settled'], // the only event type in v1
    active: true,
    createdAt: Date.now(),
    secret: sealSecret(secret),
  };

  // No TTL: registrations are identity/config records and must survive
  // restarts, like every other such record in this codebase.
  await store.set(REG_PREFIX + id, record);
  // Re-read the index inside the lock: the ids read above may be stale by
  // now, and writing them back would drop a concurrently added id (#277).
  await withOwnerLock(owner, async () => {
    const current = await ownerIds(owner);
    const live = (await Promise.all(current.map((x) => store.get(REG_PREFIX + x)))).filter(Boolean);
    await store.set(OWNER_PREFIX + owner, [id, ...live.map((r) => r.id)]);
  });
  const known = (await store.get(WEBHOOK_INDEX_KEY)) || [];
  await store.set(WEBHOOK_INDEX_KEY, [id, ...known].slice(0, MAX_TRACKED_WEBHOOKS));

  return { ...publicView(record, null), secret };
}

/** An owner's registrations, newest first, without secrets. */
export async function listWebhooks(owner) {
  const ids = await ownerIds(owner);
  const records = await Promise.all(ids.map((id) => store.get(REG_PREFIX + id)));
  const deliveries = await Promise.all(ids.map((id) => store.get(`webhook-delivery:${id}`)));
  const delivered = await Promise.all(ids.map((id) => store.get(`webhook-delivery:${id}:delivered`)));
  const failed = await Promise.all(ids.map((id) => store.get(`webhook-delivery:${id}:failed`)));
  return records
    .map((r, i) => {
      if (!r || r.owner !== owner) return null;
      // Counts moved to atomic counter keys in #736; before the first
      // post-change delivery seeds them, fall back to the count that older
      // records still carry inline.
      const last = deliveries[i]
        ? {
            ...deliveries[i],
            delivered: delivered[i] ?? deliveries[i].delivered ?? 0,
            failed: failed[i] ?? deliveries[i].failed ?? 0,
          }
        : null;
      return publicView(r, last);
    })
    .filter(Boolean);
}

/** Deletes a registration. Returns false when it doesn't exist OR belongs
 * to someone else: the caller answers 404 either way, so ids can't be
 * probed across owners. */
export async function deleteWebhook(owner, id) {
  const record = await store.get(REG_PREFIX + id);
  if (!record || record.owner !== owner) return false;

  await store.delete(REG_PREFIX + id);
  await store.delete(`webhook-delivery:${id}`);
  await store.delete(`webhook-delivery:${id}:delivered`);
  await store.delete(`webhook-delivery:${id}:failed`);
  await withOwnerLock(owner, async () => {
    await store.set(OWNER_PREFIX + owner, (await ownerIds(owner)).filter((x) => x !== id));
  });
  const known = (await store.get(WEBHOOK_INDEX_KEY)) || [];
  await store.set(WEBHOOK_INDEX_KEY, known.filter((x) => x !== id));
  return true;
}

/** Stops deliveries to a registration without deleting it, e.g. when the
 * receiver answers 410 Gone. The owner still sees it (and why) in
 * listWebhooks(). */
export async function deactivateWebhook(id, reason) {
  const record = await store.get(REG_PREFIX + id);
  if (!record) return;
  await store.set(REG_PREFIX + id, { ...record, active: false, deactivatedReason: reason });
}

/** Internal: active registrations for an owner WITH decrypted secrets, for
 * webhookDelivery.js only. Never returned over HTTP. */
export async function getDeliveryTargets(owner) {
  if (!owner) return [];
  const ids = await ownerIds(owner);
  const records = await Promise.all(ids.map((id) => store.get(REG_PREFIX + id)));
  const targets = [];
  for (const r of records) {
    if (!r || !r.active || r.owner !== owner) continue;
    let secret;
    try {
      secret = openSecret(r.secret);
    } catch (err) {
      // One undecryptable record (key rotated without a previous key, or
      // the encryption key unset) must not block the owner's other
      // webhooks. Deactivate it with a clear reason so the owner sees why
      // in listWebhooks() and can re-register.
      console.error(`webhook ${r.id}: cannot decrypt signing secret, deactivating: ${err.message}`);
      await deactivateWebhook(r.id, 'signing secret could not be decrypted; re-register this webhook').catch(() => {});
      continue;
    }
    targets.push({ id: r.id, url: r.url, secret });
  }
  return targets;
}

// ── Job ownership ────────────────────────────────────────────────────────

/** API-key jobs are paid from the shared fiat pool, so `job.payer` names the
 * pool, not the customer. The customer's account id is recorded here (not
 * on the job record, which GET /oracle/:jobId serves to anyone holding the
 * job id) so their settlement webhooks can be found. */
export async function setJobWebhookOwner(jobId, owner) {
  await store.set(JOB_OWNER_PREFIX + jobId, owner, config.jobResultTtlMs);
}

export async function resolveJobOwner(jobId, job) {
  const explicit = await store.get(JOB_OWNER_PREFIX + jobId);
  if (explicit) return explicit;
  const payer = job?.payer;
  if (payer && payer !== config.billing.fiatPoolAddress) return `payer:${payer}`;
  return null; // sandbox and other ownerless jobs
}
