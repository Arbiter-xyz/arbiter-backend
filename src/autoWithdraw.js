import { StrKey } from '@stellar/stellar-sdk';
import { store } from './store.js';
import { config } from './config.js';
import { logger } from './logger.js';
import { getOwedOnChain, buildWorkerWithdrawTx } from './stellarClient.js';
import { feeBumpWithdraw, feeBumpWithdrawTo } from './sponsor.js';
import { notifyWorker } from './push.js';
import { recordWorkerWithdrawal } from './earnings.js';
import { stroopsToUsdc } from './pricing.js';

/**
 * Configurable auto-withdraw: a worker sets a threshold, and once their
 * on-chain Owed balance reaches it, their full Owed balance is queued for
 * withdrawal without them having to check back and start it themselves.
 *
 * What "auto" can and can't mean here: withdraw()/withdraw_to() call
 * require_auth on the worker, and this backend never holds or signs with a
 * worker's key (see stellarClient.js's invokeAsAdmin, used only for
 * resolve()/refund()/charge()/touch()). So the backend can't move a
 * worker's money on its own, and that's deliberate. What it does:
 *
 *   1. Detect the crossing — right after a settlement credits the worker,
 *      and on a periodic sweep as a backstop.
 *   2. Prepare the exact unsigned withdraw transaction (simulated, with
 *      footprint and auth filled in) for the full Owed balance.
 *   3. Push it to the worker ("auto_withdraw_ready"). Their wallet, or an
 *      agent holding their key, signs it and POSTs it back, and it goes
 *      through the same fee-bump relay as /sponsor/withdraw, so the worker
 *      still needs zero XLM.
 *
 * One pending transaction per worker at a time. It's dropped when it
 * expires, when it's submitted, or when Owed falls below its amount (the
 * worker withdrew manually meanwhile), so a stale one can't sit there
 * failing at apply time.
 */

const SETTINGS_PREFIX = 'auto-withdraw:';
const PENDING_PREFIX = 'auto-withdraw-pending:';
const LOCK_PREFIX = 'auto-withdraw-lock:';
const INDEX_KEY = 'auto-withdraw-workers';
const LOCK_TTL_MS = 60_000;
const MAX_TRACKED_WORKERS = 5_000;
// The sweep used to check workers one at a time, so wall-clock time grew
// linearly with INDEX_KEY (each worker costs one or two RPC simulations).
// Run a bounded number of checks concurrently so a large index doesn't
// stretch the sweep past its interval, while still capping in-flight RPCs.
const SWEEP_CONCURRENCY = 8;

// Every chain/network side effect this module has, behind one object so the
// money-moving decisions below (when to prepare, when to drop a pending
// transaction, what to relay) are unit-testable without an RPC node, a
// relay or a push service. Production code never touches this; tests swap
// entries via _setAutoWithdrawDepsForTesting().
const deps = {
  getOwedOnChain,
  buildWorkerWithdrawTx,
  feeBumpWithdraw,
  feeBumpWithdrawTo,
  notifyWorker,
  recordWorkerWithdrawal,
};

/** Test-only: replaces some of this module's side-effecting dependencies.
 * Returns a function that restores the previous ones. */
export function _setAutoWithdrawDepsForTesting(overrides) {
  const previous = {};
  for (const [name, fn] of Object.entries(overrides)) {
    if (!(name in deps)) throw new Error(`unknown auto-withdraw dependency: ${name}`);
    previous[name] = deps[name];
    deps[name] = fn;
  }
  return () => Object.assign(deps, previous);
}

export class AutoWithdrawError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function isValidBeneficiary(address) {
  return StrKey.isValidEd25519PublicKey(address) || StrKey.isValidContract(address);
}

function parseThreshold(value) {
  let stroops;
  try {
    stroops = BigInt(value);
  } catch {
    throw new AutoWithdrawError('thresholdStroops must be an integer number of stroops');
  }
  if (stroops < config.autoWithdraw.minThresholdStroops) {
    throw new AutoWithdrawError(
      `thresholdStroops must be at least ${config.autoWithdraw.minThresholdStroops} (${stroopsToUsdc(config.autoWithdraw.minThresholdStroops)} USDC)`,
    );
  }
  return stroops;
}

function presentSettings(settings) {
  if (!settings) return { enabled: false, thresholdStroops: null, threshold: null, beneficiaryAddress: null };
  return {
    enabled: settings.enabled,
    thresholdStroops: settings.thresholdStroops,
    threshold: stroopsToUsdc(settings.thresholdStroops),
    beneficiaryAddress: settings.beneficiaryAddress,
    updatedAt: settings.updatedAt,
  };
}

function presentPending(pending) {
  if (!pending) return null;
  return {
    xdr: pending.xdr,
    amountStroops: pending.amountStroops,
    amount: stroopsToUsdc(pending.amountStroops),
    beneficiaryAddress: pending.beneficiaryAddress,
    createdAt: pending.createdAt,
    expiresAt: pending.expiresAt,
  };
}

async function indexWorker(workerAddress) {
  const known = (await store.get(INDEX_KEY)) || [];
  if (known.includes(workerAddress)) return;
  if (known.length >= MAX_TRACKED_WORKERS) {
    throw new AutoWithdrawError(
      `auto-withdraw worker index is full (${MAX_TRACKED_WORKERS} workers); cannot opt in another worker without evicting an existing one`,
      409,
    );
  }
  await store.set(INDEX_KEY, [workerAddress, ...known]);
}

async function unindexWorker(workerAddress) {
  const known = (await store.get(INDEX_KEY)) || [];
  if (!known.includes(workerAddress)) return;
  await store.set(
    INDEX_KEY,
    known.filter((a) => a !== workerAddress),
  );
}

export async function getAutoWithdrawSettings(workerAddress) {
  const settings = await store.get(SETTINGS_PREFIX + workerAddress);
  const pending = await store.get(PENDING_PREFIX + workerAddress);
  return { ...presentSettings(settings), pending: presentPending(pending) };
}

/** Creates or updates a worker's settings with PUT merge semantics: any
 * field left `undefined` keeps its stored value. Clearing the beneficiary
 * requires an explicit `beneficiaryAddress: null`; `enabled` defaults to
 * the stored value (or `true` when no settings exist yet). `enabled: false`
 * keeps the stored threshold (so re-enabling is one flag) but stops all
 * checks and drops any pending transaction. Changing the threshold or
 * beneficiary also drops a pending transaction, since it was prepared under
 * the old terms. */
export async function setAutoWithdrawSettings(workerAddress, { enabled, thresholdStroops, beneficiaryAddress } = {}) {
  if (!StrKey.isValidEd25519PublicKey(workerAddress)) {
    throw new AutoWithdrawError('auto-withdraw needs a real Stellar worker address');
  }

  const current = await store.get(SETTINGS_PREFIX + workerAddress);

  const nextEnabled = enabled === undefined ? (current ? current.enabled : true) : enabled;
  if (typeof nextEnabled !== 'boolean') throw new AutoWithdrawError('enabled must be a boolean');

  const threshold =
    thresholdStroops !== undefined && thresholdStroops !== null
      ? parseThreshold(thresholdStroops)
      : current
        ? BigInt(current.thresholdStroops)
        : null;
  if (threshold === null) throw new AutoWithdrawError('thresholdStroops is required');

  let nextBeneficiary;
  if (beneficiaryAddress === undefined) {
    nextBeneficiary = current ? current.beneficiaryAddress || null : null;
  } else if (beneficiaryAddress === null) {
    nextBeneficiary = null;
  } else {
    if (typeof beneficiaryAddress !== 'string' || !isValidBeneficiary(beneficiaryAddress)) {
      throw new AutoWithdrawError('beneficiaryAddress must be a valid Stellar account or contract address');
    }
    nextBeneficiary = beneficiaryAddress === workerAddress ? null : beneficiaryAddress;
  }

  const next = {
    enabled: nextEnabled,
    thresholdStroops: threshold.toString(),
    beneficiaryAddress: nextBeneficiary,
    updatedAt: Date.now(),
  };
  await store.set(SETTINGS_PREFIX + workerAddress, next);

  const termsChanged =
    !current ||
    !nextEnabled ||
    current.thresholdStroops !== next.thresholdStroops ||
    (current.beneficiaryAddress || null) !== next.beneficiaryAddress;
  if (termsChanged) await store.delete(PENDING_PREFIX + workerAddress);

  if (nextEnabled) await indexWorker(workerAddress);
  else await unindexWorker(workerAddress);

  return presentSettings(next);
}

export async function deleteAutoWithdrawSettings(workerAddress) {
  await store.delete(SETTINGS_PREFIX + workerAddress);
  await store.delete(PENDING_PREFIX + workerAddress);
  await unindexWorker(workerAddress);
}

/**
 * Checks one worker's Owed balance against their threshold and, if it's
 * reached, prepares and pushes the withdraw transaction. Safe to call as
 * often as you like: an existing pending transaction short-circuits it,
 * and a per-worker lock stops the settlement hook and the sweep from both
 * preparing one at the same moment.
 *
 * Returns { status, ... } where status is one of: 'disabled',
 * 'below_threshold', 'pending' (one already outstanding), 'prepared'
 * (just created), 'busy' (another check holds the lock).
 */
export async function checkAutoWithdraw(workerAddress) {
  const settings = await store.get(SETTINGS_PREFIX + workerAddress);
  if (!settings?.enabled) return { status: 'disabled' };

  const locked = await store.setNX(LOCK_PREFIX + workerAddress, Date.now(), LOCK_TTL_MS);
  if (!locked) return { status: 'busy' };

  try {
    const owed = await deps.getOwedOnChain(workerAddress);
    const pending = await store.get(PENDING_PREFIX + workerAddress);

    if (pending) {
      // Keep it only while it can still apply. Past expiresAt its time
      // bounds have lapsed, so it can never be submitted — and since the
      // record itself has no TTL, keeping it would short-circuit every later
      // check and the worker would never be offered a fresh one (#298). A
      // manual withdraw since it was prepared means it would fail at apply
      // time for insufficient Owed. Either way, drop it and fall through to
      // re-evaluate against the current balance.
      const isExpired = pending.expiresAt && Date.now() > pending.expiresAt;
      const hasSufficientBalance = owed >= BigInt(pending.amountStroops);

      if (!isExpired && hasSufficientBalance) {
        return { status: 'pending', pending: presentPending(pending) };
      }
      await store.delete(PENDING_PREFIX + workerAddress);
    }

    const threshold = BigInt(settings.thresholdStroops);
    if (owed < threshold) {
      return { status: 'below_threshold', owedStroops: owed.toString(), thresholdStroops: threshold.toString() };
    }

    const ttlMs = config.autoWithdraw.pendingTtlMs;
    const xdr = await deps.buildWorkerWithdrawTx(workerAddress, owed, settings.beneficiaryAddress, Math.floor(ttlMs / 1000));
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const record = {
      xdr,
      amountStroops: owed.toString(),
      beneficiaryAddress: settings.beneficiaryAddress || null,
      createdAt: now,
      expiresAt,
    };
    await store.set(PENDING_PREFIX + workerAddress, record);

    try {
      await deps.notifyWorker(workerAddress, {
        type: 'auto_withdraw_ready',
        amountStroops: owed.toString(),
        amount: stroopsToUsdc(owed),
        beneficiaryAddress: settings.beneficiaryAddress || null,
        expiresAt,
      });
    } catch (err) {
      logger.warn({ err, workerAddress }, 'auto-withdraw: failed to push ready notification');
    }

    return { status: 'prepared', pending: presentPending(record) };
  } finally {
    await store.delete(LOCK_PREFIX + workerAddress);
  }
}

/** Relays the worker-signed pending transaction through the fee-bump
 * relay. On a failed relay the pending transaction is dropped either way:
 * the usual causes (stale sequence number, expired time bound, Owed
 * changed) all mean it can never succeed as-is, and the next check
 * prepares a fresh one. */
export async function submitAutoWithdraw(workerAddress, signedXdr) {
  if (!StrKey.isValidEd25519PublicKey(workerAddress)) {
    throw new AutoWithdrawError('auto-withdraw needs a real Stellar worker address');
  }
  if (typeof signedXdr !== 'string' || signedXdr.length === 0) {
    throw new AutoWithdrawError('signedXdr is required');
  }
  const pending = await store.get(PENDING_PREFIX + workerAddress);
  if (!pending) {
    throw new AutoWithdrawError('no pending auto-withdraw for this worker; it may have expired or already been submitted', 404);
  }
  if (pending.expiresAt && Date.now() > pending.expiresAt) {
    await store.delete(PENDING_PREFIX + workerAddress);
    throw new AutoWithdrawError('pending auto-withdraw transaction has expired; request a fresh one', 410);
  }

  let result;
  try {
    result = pending.beneficiaryAddress
      ? await deps.feeBumpWithdrawTo(signedXdr, workerAddress, pending.beneficiaryAddress, pending.amountStroops)
      : await deps.feeBumpWithdraw(signedXdr, workerAddress, pending.amountStroops);
  } catch (err) {
    await store.delete(PENDING_PREFIX + workerAddress);
    throw new AutoWithdrawError(`auto-withdraw relay failed: ${err.message}. A fresh transaction will be prepared on the next check.`);
  }

  await store.delete(PENDING_PREFIX + workerAddress);
  await deps.recordWorkerWithdrawal(workerAddress, {
    amountStroops: pending.amountStroops,
    txHash: result.hash,
    beneficiaryAddress: pending.beneficiaryAddress,
    auto: true,
  }).catch((err) => logger.error({ err, workerAddress }, 'failed to record auto-withdraw in earnings ledger'));

  return { hash: result.hash, amountStroops: pending.amountStroops, amount: stroopsToUsdc(pending.amountStroops) };
}

/** Settlement hook: checks every credited worker who has auto-withdraw on.
 * Fire-and-forget from the caller's side; never throws. */
export async function checkAutoWithdrawForWorkers(workerIds) {
  for (const workerId of workerIds) {
    if (!StrKey.isValidEd25519PublicKey(workerId)) continue;
    try {
      await checkAutoWithdraw(workerId);
    } catch (err) {
      logger.error({ err, workerId }, 'auto-withdraw check failed after settlement');
    }
  }
}

/**
 * Periodic backstop: checks every opted-in worker. Runs with bounded
 * concurrency (SWEEP_CONCURRENCY) so wall-clock time stays roughly flat as
 * INDEX_KEY grows toward MAX_TRACKED_WORKERS instead of scaling linearly
 * with the number of workers. Per-worker failures are logged and skipped so
 * one bad worker can't abort the sweep.
 */
export async function sweepAutoWithdraw() {
  const workers = (await store.get(INDEX_KEY)) || [];
  if (workers.length === 0) return { checked: 0, prepared: 0 };

  let prepared = 0;
  let next = 0;

  async function runWorker() {
    while (next < workers.length) {
      const workerAddress = workers[next++];
      try {
        const result = await checkAutoWithdraw(workerAddress);
        if (result.status === 'prepared') prepared += 1;
      } catch (err) {
        logger.warn({ err, workerAddress }, 'auto-withdraw: sweep check failed');
      }
    }
  }

  const lanes = Math.min(SWEEP_CONCURRENCY, workers.length);
  await Promise.all(Array.from({ length: lanes }, () => runWorker()));

  return { checked: workers.length, prepared };
}

let sweepHandle = null;

export function startAutoWithdrawSweep() {
  const intervalMs = config.autoWithdraw.sweepIntervalMs;
  if (!intervalMs || sweepHandle || !config.contractId) return null;
  sweepHandle = setInterval(() => {
    sweepAutoWithdraw()
      .then((summary) => {
        if (summary.checked > 0) logger.info(summary, 'auto-withdraw sweep complete');
      })
      .catch((err) => logger.error({ err }, 'auto-withdraw sweep failed'));
  }, intervalMs);
  // Unlike a pending webhook retry, nothing is lost if the process exits
  // between sweeps; the next boot just sweeps again.
  sweepHandle.unref();
  return sweepHandle;
}

export function stopAutoWithdrawSweep() {
  if (sweepHandle) clearInterval(sweepHandle);
  sweepHandle = null;
}

/** Current number of workers in the sweep index, for /metrics. */
export async function getAutoWithdrawIndexSize() {
  const workers = (await store.get(INDEX_KEY)) || [];
  return workers.length;
}
