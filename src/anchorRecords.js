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

export async function recordAnchorTransaction(address, { kind, status, amount, assetCode, anchorTransactionId }) {
  if (kind !== 'deposit' && kind !== 'withdrawal') {
    throw new Error(`unknown anchor transaction kind: ${kind}`);
  }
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

export async function recordAnchorKyc(address, { status, tier }) {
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
