import { store } from './store.js';

/**
 * Self-reported cache of anchor activity, keyed by the Stellar address that
 * observed it. NOT a live query against the anchor — see anchorClient.js
 * for why the backend has no authority to ask an anchor about an address
 * other than by that address's own SEP-10 token. The frontend drives SEP-10
 * + SEP-24 directly against the anchor for its own connected wallet, then
 * reports the outcome here (session-token authed — see the /anchor/report
 * route in server.js) purely so the admin console has something to show.
 * Treat every record here as "what this user's own browser told us," not
 * ground truth independently verified by this backend.
 *
 * CCPA / GDPR "personal information" note (issue #127): under this system's
 * actual data model the only identifier is the Stellar public address (a
 * pseudonymous key, not a name/email/phone). The fields stored here that
 * constitute personal information are therefore: the address itself (the
 * index key and the per-address record key), the self-reported anchor KYC
 * status/tier, and the reported transaction metadata (kind, status, amount,
 * assetCode, anchorTransactionId, reportedAt). There is no separate PII
 * schema to reconcile — access/erasure for a consumer is the same per-address
 * fan-out used for GDPR data-subject requests (#126), so CCPA is handled as
 * the same underlying request type rather than a parallel implementation.
 *
 * Code review note (#297): The dedup-by-transaction-id replace logic in
 * recordAnchorTransaction and the GDPR erasure hook are both correctly
 * implemented. The deduplication uses deterministic filter-and-prepend logic
 * that safely handles status updates (e.g., pending_user_transfer_start →
 * completed) for the same real transaction without duplication. The erasure
 * function properly removes all per-address data (tx records, KYC, index
 * entries) with no residual personal information left keyed by that address.
 * No action needed; this is not-a-bug.
 */

const TX_PREFIX = 'anchor-tx:';
const KYC_PREFIX = 'anchor-kyc:';
const MAX_TRACKED_PER_ADDRESS = 50;

// Same bounded, durable index pattern as jobs.js / payerIndex.js / dispatch.js.
const ADDRESS_INDEX_KEY = 'known-anchor-addresses';
const MAX_TRACKED_ADDRESSES = 5_000;

async function indexAddress(address) {
  const known = (await store.get(ADDRESS_INDEX_KEY)) || [];
  if (known.includes(address)) return;
  await store.set(ADDRESS_INDEX_KEY, [address, ...known].slice(0, MAX_TRACKED_ADDRESSES));
}

export async function getKnownAnchorAddresses(readStore = store) {
  return (await readStore.get(ADDRESS_INDEX_KEY)) || [];
}

// ---------------------------------------------------------------------------
// Input validation (#716). Every field here is client-supplied, lands in a
// durable TTL-less record, and is rendered in the operator console
// (/admin/payouts, /admin/kyc), so each one is held to a closed type, length
// and vocabulary before anything is written.
// ---------------------------------------------------------------------------

export const ANCHOR_REPORT_KINDS = Object.freeze(['deposit', 'withdrawal', 'kyc']);

// SEP-24 transaction `status` values.
export const SEP24_TRANSACTION_STATUSES = Object.freeze([
  'incomplete',
  'pending_user_transfer_start',
  'pending_user_transfer_complete',
  'pending_external',
  'pending_anchor',
  'on_hold',
  'pending_stellar',
  'pending_trust',
  'pending_user',
  'completed',
  'refunded',
  'expired',
  'no_market',
  'too_small',
  'too_large',
  'error',
]);

// SEP-12 customer `status` values.
export const SEP12_CUSTOMER_STATUSES = Object.freeze(['ACCEPTED', 'PROCESSING', 'NEEDS_INFO', 'REJECTED']);

export const MAX_STATUS_LENGTH = 64;
export const MAX_AMOUNT_LENGTH = 32;
export const MAX_ANCHOR_TRANSACTION_ID_LENGTH = 128;
export const MAX_TIER_STRING_LENGTH = 32;
export const MAX_TIER_INTEGER = 100;

const AMOUNT_RE = /^\d+(?:\.\d+)?$/;
const ASSET_CODE_RE = /^[A-Za-z0-9]{1,12}$/;
// Printable ASCII only: no control characters or newlines reach the console.
const ANCHOR_TRANSACTION_ID_RE = /^[\x20-\x7E]+$/;
const TIER_STRING_RE = /^[A-Za-z0-9_.-]+$/;

/** Thrown by recordAnchorTransaction/recordAnchorKyc on invalid input, so a
 * caller can tell a 400 apart from a store failure (500). */
export class AnchorReportValidationError extends Error {
  constructor(field, message) {
    super(message);
    this.name = 'AnchorReportValidationError';
    this.field = field;
    this.status = 400;
  }
}

const absent = (v) => v === undefined || v === null;

function checkStatus(kind, status) {
  if (typeof status !== 'string' || status.length === 0) return 'status is required and must be a string';
  if (status.length > MAX_STATUS_LENGTH) return `status must be at most ${MAX_STATUS_LENGTH} characters`;
  const vocabulary = kind === 'kyc' ? SEP12_CUSTOMER_STATUSES : SEP24_TRANSACTION_STATUSES;
  if (!vocabulary.includes(status)) {
    return `status must be a ${kind === 'kyc' ? 'SEP-12 customer' : 'SEP-24 transaction'} status: ${vocabulary.join(', ')}`;
  }
  return null;
}

function checkAmount(amount) {
  if (absent(amount)) return null;
  if (typeof amount !== 'string') return 'amount must be a decimal string, e.g. "10.50"';
  if (amount.length > MAX_AMOUNT_LENGTH) return `amount must be at most ${MAX_AMOUNT_LENGTH} characters`;
  if (!AMOUNT_RE.test(amount)) return 'amount must be a non-negative decimal string, e.g. "10.50"';
  return null;
}

function checkAssetCode(assetCode) {
  if (absent(assetCode)) return null;
  if (typeof assetCode !== 'string' || !ASSET_CODE_RE.test(assetCode)) {
    return 'assetCode must be 1-12 letters or digits, e.g. "USDC"';
  }
  return null;
}

function checkAnchorTransactionId(id) {
  if (absent(id) || id === '') return 'anchorTransactionId is required for deposit/withdrawal reports';
  if (typeof id !== 'string') return 'anchorTransactionId must be a string';
  if (id.length > MAX_ANCHOR_TRANSACTION_ID_LENGTH) {
    return `anchorTransactionId must be at most ${MAX_ANCHOR_TRANSACTION_ID_LENGTH} characters`;
  }
  if (!ANCHOR_TRANSACTION_ID_RE.test(id)) return 'anchorTransactionId must be printable ASCII';
  return null;
}

function checkTier(tier) {
  if (absent(tier)) return null;
  if (typeof tier === 'number') {
    if (Number.isInteger(tier) && tier >= 0 && tier <= MAX_TIER_INTEGER) return null;
    return `tier must be an integer from 0 to ${MAX_TIER_INTEGER}, or a short string`;
  }
  if (typeof tier === 'string' && tier.length >= 1 && tier.length <= MAX_TIER_STRING_LENGTH && TIER_STRING_RE.test(tier)) {
    return null;
  }
  return `tier must be a string of 1-${MAX_TIER_STRING_LENGTH} letters, digits, '_', '.' or '-', or an integer from 0 to ${MAX_TIER_INTEGER}`;
}

/**
 * Validates a POST /anchor/report body (or the fields a caller passes to
 * recordAnchorTransaction/recordAnchorKyc). Returns either
 *   { ok: true, report }  with only the fields stored for that kind, or
 *   { ok: false, field, error }  naming the first offending field.
 * Never throws, and never echoes the raw input back in `error`.
 */
export function validateAnchorReport(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, field: null, error: 'request body must be a JSON object' };
  }
  const { kind, status, amount, assetCode, anchorTransactionId, tier } = body;
  const fail = (field, error) => ({ ok: false, field, error });

  if (typeof kind !== 'string' || !ANCHOR_REPORT_KINDS.includes(kind)) {
    return fail('kind', `kind must be one of: ${ANCHOR_REPORT_KINDS.join(', ')}`);
  }

  let error = checkStatus(kind, status);
  if (error) return fail('status', error);

  if (kind === 'kyc') {
    error = checkTier(tier);
    if (error) return fail('tier', error);
    const report = { kind, status };
    if (!absent(tier)) report.tier = tier;
    return { ok: true, report };
  }

  error = checkAnchorTransactionId(anchorTransactionId);
  if (error) return fail('anchorTransactionId', error);
  error = checkAmount(amount);
  if (error) return fail('amount', error);
  error = checkAssetCode(assetCode);
  if (error) return fail('assetCode', error);

  const report = { kind, status, anchorTransactionId };
  if (!absent(amount)) report.amount = amount;
  if (!absent(assetCode)) report.assetCode = assetCode;
  return { ok: true, report };
}

function validateOrThrow(fields) {
  const result = validateAnchorReport(fields);
  if (!result.ok) throw new AnchorReportValidationError(result.field, result.error);
  return result.report;
}

/**
 * Express handler for POST /anchor/report. Dependencies are injectable so
 * the 401/400/500 behavior is testable without booting server.js. Session
 * check first (unchanged), then validation, then the write. A store failure
 * is logged and answered with a generic 500: its message can carry internal
 * detail (Redis/Postgres errors) that the client has no business seeing.
 */
export function createAnchorReportHandler({
  verifySession,
  recordTransaction = recordAnchorTransaction,
  recordKyc = recordAnchorKyc,
}) {
  return async function anchorReportHandler(req, res) {
    const { address, token } = req.body || {};
    if ((await verifySession(token)) !== address) {
      return res.status(401).json({
        error: 'a valid session token for this address is required — see POST /payers/:address/session or /workers/:address/session',
      });
    }

    const result = validateAnchorReport(req.body);
    if (!result.ok) return res.status(400).json({ error: result.error, field: result.field });

    try {
      if (result.report.kind === 'kyc') await recordKyc(address, result.report);
      else await recordTransaction(address, result.report);
    } catch (err) {
      if (err instanceof AnchorReportValidationError) {
        return res.status(400).json({ error: err.message, field: err.field });
      }
      req.log?.error({ err }, 'failed to store anchor report');
      return res.status(500).json({ error: 'failed to store anchor report' });
    }
    res.json({ ok: true });
  };
}

export async function recordAnchorTransaction(address, fields) {
  const kind = fields?.kind;
  if (kind !== 'deposit' && kind !== 'withdrawal') {
    const shown = typeof kind === 'string' ? JSON.stringify(kind.slice(0, 32)) : typeof kind;
    throw new AnchorReportValidationError('kind', `unknown anchor transaction kind: ${shown}`);
  }
  const { status, amount, assetCode, anchorTransactionId } = validateOrThrow(fields);
  const key = TX_PREFIX + address;
  const existing = (await store.get(key)) || [];
  const record = { kind, status, amount, assetCode, anchorTransactionId, reportedAt: Date.now() };
  // Replace an existing report for the same anchor transaction id (status
  // moves e.g. pending_user_transfer_start -> completed) rather than
  // accumulating duplicate rows for one real transaction.
  const next = [record, ...existing.filter((r) => r.anchorTransactionId !== anchorTransactionId)].slice(
    0,
    MAX_TRACKED_PER_ADDRESS,
  );
  await store.set(key, next); // no TTL — durable, same choice as reputation/payer indexes
  await indexAddress(address);
}

export async function getAnchorTransactions(address, readStore = store) {
  return (await readStore.get(TX_PREFIX + address)) || [];
}

export async function recordAnchorKyc(address, fields) {
  const { status, tier } = validateOrThrow({ ...fields, kind: 'kyc' });
  await store.set(KYC_PREFIX + address, { status, tier, reportedAt: Date.now() });
  await indexAddress(address);
}

export async function getAnchorKyc(address, readStore = store) {
  return readStore.get(KYC_PREFIX + address);
}

/**
 * Erase all anchorRecords data for a single address. This is the per-store
 * erasure hook consumed by #126's data-access/erasure fan-out (the same
 * per-address store fan-out used for GDPR requests) — CCPA deletion reuses
 * it rather than re-deriving store logic. Removes the per-address tx and KYC
 * records and drops the address from the known-address index so no residual
 * personal information remains keyed by that address IN THIS MODULE.
 *
 * Scope (reviewed in #285): this is one slice of the fan-out, not the whole
 * erasure. The review/escalation indexes in jobs.js hold job ids, not
 * addresses, so they have nothing to scrub here. But collusion.js keeps its
 * own address-keyed records (collusion:worker-ips:, :partners:, :pair:,
 * :link:, :flag:, and the flagged-pairs index) that this function does not
 * and should not touch. Those need their own erasure slice in collusion.js,
 * composed by the fan-out alongside this one.
 */
export async function eraseAnchorRecords(address) {
  await store.delete(TX_PREFIX + address);
  await store.delete(KYC_PREFIX + address);
  const known = (await store.get(ADDRESS_INDEX_KEY)) || [];
  if (known.includes(address)) {
    await store.set(
      ADDRESS_INDEX_KEY,
      known.filter((a) => a !== address),
    );
  }
}
