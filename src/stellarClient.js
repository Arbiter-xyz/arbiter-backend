import { createHash } from 'node:crypto';
import { Keypair, TransactionBuilder, Contract, Account, Address, nativeToScVal, scValToNative, rpc } from '@stellar/stellar-sdk';
import { config } from './config.js';
import { withRetry, withTimeout } from './retry.js';
import { recordAdminInvocation } from './metrics.js';
import { canonicalJson } from './provenanceVerify.js';

/**
 * Machine-readable mapping of `arbiter-contract`'s `#[repr(u32)] pub enum ContractError`
 * (see repo-root `src/lib.rs` and `docs/versioning.md` in `Arbiter-xyz/arbiter-contract`).
 * Keeping numeric codes in one exported table rather than hand-typed regexes in route
 * handlers ensures any contract error-code renumbering (Class D breaking change) has a
 * single explicit source of truth (#236).
 */
export const CONTRACT_ERROR_CODES = Object.freeze({
  INSUFFICIENT_BALANCE: 13,
});

export function isContractError(err, code) {
  const msg = typeof err === 'string' ? err : err?.message || '';
  return new RegExp(`Error\\(Contract,\\s*#${Number(code)}\\)`).test(msg);
}

/** Deterministic contract failure (e.g. `Error(Contract, #13)`). Marked
 * non-retryable so withRetry() fails fast instead of re-running a call that
 * will fail identically every time (#508). */
export class ContractError extends Error {
  constructor(message, { code = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ContractError';
    this.retryable = false;
    this.contractCode = code;
  }
}

/** True when a simulation error payload/message denotes a deterministic
 * contract error (contains `Error(Contract,`). */
function isContractSimulationError(err) {
  const msg = typeof err === 'string' ? err : err?.message || '';
  return /Error\(Contract,/.test(msg);
}

export function isInsufficientBalanceError(err) {
  return isContractError(err, CONTRACT_ERROR_CODES.INSUFFICIENT_BALANCE);
}
import { store } from './store.js';
import { createSignerLock } from './canary.js';

/** Chaos fault injection: env-gated, inert unless CHAOS_FAULT is set to a
 * recognized scenario. Follows config.js's "everything is an env var with a
 * safe default" convention — the default (unset) leaves every code path
 * byte-for-byte identical to before this existed. Never reachable in
 * production: config.chaosFault is only honored when config.chaosEnabled is
 * true, which itself requires an explicit env opt-in. */
function chaosFault() {
  if (!config.chaosEnabled) return null;
  return config.chaosFault || null;
}

/** Wraps a Soroban RPC call so a chaos scenario can inject a transient
 * failure at exactly the seam retry.js already wraps. When no fault is
 * configured this is a pass-through with zero behavioral change. */
async function withChaosFault(operation, fn) {
  const fault = chaosFault();
  if (fault === `rpc-timeout:${operation}` || fault === `rpc-timeout:${operation}:once`) {
    const err = new Error(`chaos: injected RPC timeout during ${operation}`);
    err.code = 'CHAOS_INJECTED_TIMEOUT';
    throw err;
  }
  return fn();
}

let server = null;
export function getServer() {
  if (!server) {
    server = new rpc.Server(config.sorobanRpcUrl, { allowHttp: config.sorobanRpcUrl.startsWith('http://') });
  }
  return server;
}

/** Latest ledger sequence seen by the configured RPC endpoint — used by
 * healthProbes.js's chain-liveness probe. */
export async function getLatestLedgerSequence() {
  const { sequence } = await getServer().getLatestLedger();
  return sequence;
}

/** Fetches the real settlement transaction's envelope XDR by hash, for
 * provenanceVerify.js's extractContractCall()/verifyPayout() (#468): this
 * is what ties a committed provenance record to the actual on-chain call,
 * instead of trusting this backend's own job record. Returns null if the
 * RPC endpoint no longer has the transaction (outside its retention
 * window) or it isn't found, so callers can report "not independently
 * verifiable right now" rather than throwing. */
export async function getTransactionEnvelope(hash) {
  const tx = await getServer().getTransaction(hash);
  if (!tx || tx.status !== 'SUCCESS' || !tx.envelopeXdr) return null;
  return typeof tx.envelopeXdr === 'string' ? tx.envelopeXdr : tx.envelopeXdr.toXDR('base64');
}

/** Ordered list of configured RPC URLs (primary first, then failover
 * candidates). Reads config.sorobanRpcUrls directly — the env var is already
 * split into a list in config.js — instead of re-splitting the single
 * primary URL (config.sorobanRpcUrl === sorobanRpcUrls[0]), which would
 * always yield a one-element list and never exercise failover (#506). Falls
 * back to [config.sorobanRpcUrl] when the array is absent/empty. */
function getRpcUrls() {
  const urls = Array.isArray(config.sorobanRpcUrls) ? config.sorobanRpcUrls : [];
  const cleaned = urls.map((u) => String(u).trim()).filter(Boolean);
  if (cleaned.length > 0) return cleaned;
  const primary = String(config.sorobanRpcUrl || '').trim();
  return primary ? [primary] : [];
}

const failoverServers = new Map();
function getServerForUrl(url) {
  if (!failoverServers.has(url)) {
    failoverServers.set(url, new rpc.Server(url, { allowHttp: url.startsWith('http://') }));
  }
  return failoverServers.get(url);
}

/** Runs `fn(srv)` against the primary server, and if it throws (e.g. a
 * withRetry-exhausted failure against a degraded provider), retries once
 * against each subsequent configured URL before giving up. Failover happens
 * only *before* a call starts — `fn` is re-invoked from scratch against the
 * next server, never resumed mid-flight — so a mid-submission failover can
 * never race the sequence number createSerialQueue() serializes over. */
async function withServerFailover(fn) {
  const urls = getRpcUrls();
  let lastErr;
  for (let i = 0; i < urls.length; i++) {
    const srv = i === 0 ? getServer() : getServerForUrl(urls[i]);
    try {
      return await fn(srv);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

let adminKeypair = null;
export function getAdminKeypair() {
  if (!config.platformSecret) throw new Error('PLATFORM_SECRET not configured');
  if (!adminKeypair) adminKeypair = Keypair.fromSecret(config.platformSecret);
  return adminKeypair;
}

/** The full settlement signer pool (#161/#164/#466): PLATFORM_SECRET plus
 * any PLATFORM_SECRETS_EXTRA keys, each lazily turned into a Keypair once.
 * Pool size 1 (the default, nothing configured beyond PLATFORM_SECRET) is
 * byte-for-byte the old single-signer behavior. */
let signerPool = null;
export function getSignerPool() {
  if (!signerPool) {
    const secrets = [config.platformSecret, ...config.platformSecretsExtra].filter(Boolean);
    if (secrets.length === 0) throw new Error('PLATFORM_SECRET not configured');
    signerPool = secrets.map((secret) => Keypair.fromSecret(secret));
  }
  return signerPool;
}

/** Live-reloadable contract id. `config.contractId` is frozen at module load,
 * so a redeployment would otherwise require a full process restart. Every
 * call site reads through this accessor instead of the frozen value, and
 * rotateContractId() swaps it in place. */
let currentContractId = config.contractId;

export function getContractId() {
  return currentContractId;
}

/** Rotates the active contract id without a restart. The serial admin-call
 * queue guarantees any in-flight call already queued against the old id
 * finishes (or fails) before a newly-queued call reads the rotated id — see
 * createSerialQueue() below. */
export function rotateContractId(newContractId) {
  if (!newContractId || typeof newContractId !== 'string') {
    throw new Error('rotateContractId requires a non-empty contract id string');
  }
  currentContractId = newContractId;
  return currentContractId;
}

export function u64Arg(value) {
  return nativeToScVal(BigInt(value), { type: 'u64' });
}

export function i128Arg(value) {
  return nativeToScVal(BigInt(value), { type: 'i128' });
}

export function addressArg(address) {
  return new Address(address).toScVal();
}

export function vecOfAddresses(addresses) {
  return nativeToScVal(
    addresses.map((a) => new Address(a)),
    { type: 'Vec' },
  );
}

/**
 * Computes the 32-byte SHA-256 notarization digest (`BytesN<32>`) over the
 * canonical JSON `{ question, answer }` pair for `resolve(env, question_id,
 * workers, losing_workers, answer_hash)` (#232, arbiter-contract #59/#173).
 */
export function computeAnswerHash(question, consensusAnswer) {
  const payload = canonicalJson({
    question: String(question ?? ''),
    answer: String(consensusAnswer ?? ''),
  });
  return createHash('sha256').update(payload, 'utf8').digest();
}

export function bytes32Arg(hashInput) {
  let buf;
  if (Buffer.isBuffer(hashInput) || hashInput instanceof Uint8Array) {
    buf = Buffer.from(hashInput);
  } else if (typeof hashInput === 'string' && /^[0-9a-fA-F]{64}$/.test(hashInput)) {
    buf = Buffer.from(hashInput, 'hex');
  } else {
    throw new Error('answerHash must be a 32-byte Buffer/Uint8Array or 64-char hex string');
  }
  if (buf.length !== 32) {
    throw new Error(`answerHash must be 32 bytes, got ${buf.length}`);
  }
  return nativeToScVal(buf, { type: 'bytes' });
}

/** Builds, prepares (simulates + assembles auth/footprint), signs as the
 * platform admin, submits, and polls a contract call. Used ONLY for
 * resolve()/refund() — the backend never signs on behalf of a payer or
 * worker.
 *
 * Retried as a whole (not just the send step): each attempt re-fetches a
 * fresh account/sequence number and rebuilds the transaction from scratch,
 * so retrying the full flow is safe — there's no risk of resubmitting a
 * stale, already-consumed sequence number. A double-send of the same
 * *logical* call is also safe at the contract level: resolve()/refund()
 * both reject a non-Pending question, so a retry that lands after an
 * earlier attempt actually succeeded just fails harmlessly with
 * QuestionNotPending instead of double-settling anything. Bounded to 2
 * attempts / 10s each — this sits in the critical path of settling a
 * question, so it must fail fast enough to still hit the fail-closed
 * refund fallback promptly, not retry indefinitely.
 *
 * Failover is layered *outside* withRetry: the whole retried flow is
 * re-run against the next configured URL only after the primary's retries
 * are exhausted, so a failover attempt always starts with its own fresh
 * getAccount() read against the server that will actually submit it.
 */
async function runInvokeAsAdmin(method, scValArgs, admin) {
  // Phase 1: build/prepare/sign/send. Retried (and failed over) only while no
  // transaction hash exists — once sendTransaction returns a hash the tx may
  // already have landed, so it must never be rebuilt/resubmitted (#507).
  const sent = await withServerFailover((srv) =>
    withRetry(
      async () => {
        const account = await srv.getAccount(admin.publicKey());
        const contract = new Contract(getContractId());

        const tx = new TransactionBuilder(account, { fee: config.adminTxFeeStroops, networkPassphrase: config.networkPassphrase })
          .addOperation(contract.call(method, ...scValArgs))
          .setTimeout(60)
          .build();

        const prepared = await srv.prepareTransaction(tx);
        prepared.sign(admin);

        const sendResult = await srv.sendTransaction(prepared);
        if (sendResult.status === 'ERROR') {
          throw new Error(`submit failed for ${method}: ${JSON.stringify(sendResult.errorResult ?? sendResult)}`);
        }
        return { hash: sendResult.hash, srv };
      },
      { attempts: 2, timeoutMs: 10_000, baseDelayMs: 300, label: `invokeAsAdmin(${method})` },
    ),
  );

  // Phase 2: poll the already-submitted hash to completion. Polling often
  // takes longer than the send timeout, so it gets its own longer budget and
  // is never retried by resubmitting. On timeout we return the hash with an
  // 'unknown' status and let the caller check the question's on-chain state.
  const { hash, srv } = sent;
  let finalResult;
  try {
    finalResult = await withTimeout(() => srv.pollTransaction(hash), 30_000, `pollTransaction(${method})`);
  } catch (err) {
    return { hash, status: 'unknown', error: err };
  }
  if (finalResult.status !== 'SUCCESS') {
    throw new Error(`${method} transaction ${hash} did not succeed: ${finalResult.status}`);
  }
  return { hash, status: 'SUCCESS', result: finalResult };
}

/** Each Stellar account requires a strictly increasing, gap-free sequence
 * number per submitted transaction from that account. Two invokeAsAdmin()
 * calls signing with the SAME key that overlap in time would otherwise both
 * fetch the same current sequence and both build a transaction for
 * `sequence + 1` — only one can land. This is ordinary production traffic,
 * not a rare edge case: two questions settling around the same moment, or
 * sweepWorkerTtls()'s daily Promise.all() fan-out across every known worker.
 *
 * Queuing every call for a given key onto one chain — waiting for the
 * previous call's entire build/sign/submit/poll cycle to finish before the
 * next one even starts — makes that key's sequence numbers strictly ordered
 * by construction. The queue is a plain promise chain: each task's
 * rejection is swallowed for the *chain* (so one failed call can't poison
 * every subsequent call on that key) while still being propagated to that
 * task's own caller.
 */
export function createSerialQueue() {
  let tail = Promise.resolve();
  return function enqueue(task) {
    const run = tail.then(task, task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

/** Multi-signer settlement pool (#161/#164/#466): removes the single
 * admin-key throughput ceiling by giving EACH key in getSignerPool() its
 * own serial queue (so sequence numbers per key stay strictly ordered) and
 * its own signer-lock role (so the cross-instance canary/primary handoff in
 * canary.js keeps working per key, not just globally). Calls are routed
 * round-robin across the pool, which is exactly what #161's own acceptance
 * criteria asks for: throughput scales with pool size instead of
 * flatlining at one signer's rate. A pool of size 1 (default, nothing
 * configured beyond PLATFORM_SECRET) collapses back to the old
 * one-queue-one-lock behavior byte-for-byte. */
let signerSlots = null;
function getSignerSlots() {
  if (!signerSlots) {
    signerSlots = getSignerPool().map((keypair, i) => ({
      keypair,
      enqueue: createSerialQueue(),
      lock: createSignerLock({
        store,
        role: config.canary.role,
        ttlMs: config.canary.signerLockTtlMs,
        waitMs: config.canary.signerLockWaitMs,
        // Namespaced per signer so N keys don't contend for one lock key.
        key: `lock:platform-signer:${i}:${keypair.publicKey()}`,
      }),
    }));
  }
  return signerSlots;
}

let nextSlot = 0;
/** Picks the next pool slot round-robin. Exported for load-test tooling
 * that wants to assert throughput actually scales with pool size. */
export function pickSignerSlot() {
  const slots = getSignerSlots();
  const slot = slots[nextSlot % slots.length];
  nextSlot += 1;
  return slot;
}

function invokeAsAdmin(method, scValArgs) {
  const slot = pickSignerSlot();
  return slot
    .enqueue(() => slot.lock.run(() => runInvokeAsAdmin(method, scValArgs, slot.keypair)))
    .then(
      (result) => {
        recordAdminInvocation(method, true);
        return result;
      },
      (err) => {
        recordAdminInvocation(method, false);
        throw err;
      },
    );
}

/** Reads a contract method via simulation (no submission, no signing).
 *
 * Simulation never checks the source account's sequence number, so there is
 * no need to load the admin keypair or fetch a real account from RPC: a
 * dummy Account built from a fixed G-address (or config.platformAddress when
 * configured) is enough. This keeps read endpoints working on deployments
 * without PLATFORM_SECRET and removes a getAccount round trip per read. */
export async function simulateRead(method, scValArgs = []) {
  return withServerFailover((srv) =>
    withRetry(
      async () => {
        const account = new Account(
          config.platformAddress || 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
          '0',
        );
        const contract = new Contract(getContractId());
        const tx = new TransactionBuilder(account, { fee: config.adminTxFeeStroops, networkPassphrase: config.networkPassphrase })
          .addOperation(contract.call(method, ...scValArgs))
          .setTimeout(60)
          .build();
        const sim = await srv.simulateTransaction(tx);
        if (sim.error) {
          const message = `simulate ${method} failed: ${JSON.stringify(sim.error)}`;
          if (isContractSimulationError(message)) {
            const match = /Error\(Contract,\s*#(\d+)\)/.exec(message);
            throw new ContractError(message, { code: match ? Number(match[1]) : null });
          }
          throw new Error(message);
        }
        return sim.result ? scValToNative(sim.result.retval) : null;
      },
      { attempts: 2, timeoutMs: 10_000, baseDelayMs: 300, label: `simulateRead(${method})` },
    ),
  );
}

export async function getOwedOnChain(workerAddress) {
  const owed = await simulateRead('get_owed', [addressArg(workerAddress)]);
  return BigInt(owed ?? 0);
}

export async function getStakeOnChain(workerAddress) {
  const stake = await simulateRead('get_stake', [addressArg(workerAddress)]);
  return BigInt(stake ?? 0);
}

export async function getBalanceOnChain(payerAddress) {
  const balance = await simulateRead('get_balance', [addressArg(payerAddress)]);
  return BigInt(balance ?? 0);
}

// A data-less Rust enum variant (Status::Pending etc.) decodes via
// scValToNative as a single-element ARRAY, e.g. ['Pending'] — confirmed
// against a real deployed contract's live RPC response, not assumed from
// memory. Handling only the plain-object shape here silently decodes
// onChain.status to "0" (an array's stringified numeric key) instead of
// "pending".
export function decodeStatus(raw) {
  if (Array.isArray(raw)) return String(raw[0]).toLowerCase();
  if (typeof raw === 'string') return raw.toLowerCase();
  if (raw && typeof raw === 'object') return Object.keys(raw)[0]?.toLowerCase();
  return String(raw).toLowerCase();
}

/** Zero-fee simulated read — checks payment state without needing a signature. */
export async function getQuestionOnChain(questionId) {
  const native = await simulateRead('get_question', [u64Arg(questionId)]);
  if (!native) return null;
  return {
    payer: native.payer,
    amount: BigInt(native.amount),
    status: decodeStatus(native.status),
    createdAt: Number(native.created_at),
  };
}

/** Charges a payer's prepaid balance for a question as the platform admin.
 * Retrying is not safe here — an insufficient-balance error fails the same
 * way again, so the caller should surface it, not retry it. */
export async function chargeBalance(payerAddress, questionId, amountStroops) {
  return invokeAsAdmin('charge', [addressArg(payerAddress), u64Arg(questionId), i128Arg(amountStroops)]);
}

/** touch() keeps a worker's storage entries from archiving off-chain when
 * they have a balance but haven't been touched by any other call recently —
 * a worker who earns once and never returns has no other way to keep their
 * balance from archiving off-chain storage. */
export async function touchWorker(workerAddress) {
  return invokeAsAdmin('touch', [addressArg(workerAddress)]);
}

/** Builds and prepares (simulates + assembles footprint/auth) the worker's
 * OWN withdraw() or withdraw_to() call, with the worker's account as the
 * source, and returns it UNSIGNED. The backend never signs this — the
 * worker does, then it goes through the same fee-bump relay (sponsor.js),
 * whose invoked-function check matches this call byte for byte since the
 * args are built the same way. */
export async function buildWorkerWithdrawTx(workerAddress, amountStroops, beneficiaryAddress = null, timeoutSeconds = 3600) {
  const srv = getServer();
  const account = await withRetry(() => srv.getAccount(workerAddress), {
    attempts: 2,
    timeoutMs: 5_000,
    baseDelayMs: 200,
    label: 'getAccount(worker)',
  });
  const contract = new Contract(config.contractId);
  const op = beneficiaryAddress
    ? contract.call('withdraw_to', addressArg(workerAddress), addressArg(beneficiaryAddress), i128Arg(amountStroops))
    : contract.call('withdraw', addressArg(workerAddress), i128Arg(amountStroops));

  const tx = new TransactionBuilder(account, { fee: '1000000', networkPassphrase: config.networkPassphrase })
    .addOperation(op)
    .setTimeout(timeoutSeconds)
    .build();

  const prepared = await srv.prepareTransaction(tx);
  return prepared.toXDR();
}

/** Settles a single question on-chain as the platform admin. */
export async function resolveQuestion(
  questionId,
  matchingWorkerAddresses,
  losingWorkerAddresses = [],
  answerHash = computeAnswerHash('', ''),
) {
  return invokeAsAdmin('resolve', [
    u64Arg(questionId),
    vecOfAddresses(matchingWorkerAddresses),
    vecOfAddresses(losingWorkerAddresses),
    bytes32Arg(answerHash),
  ]);
}

/** Refunds a single question on-chain as the platform admin. */
export async function refundQuestion(questionId) {
  return invokeAsAdmin('refund', [u64Arg(questionId)]);
}

/** NOTE: resolveQuestionsBatch()/refundQuestionsBatch() were removed here.
 * They invoked contract methods `resolve_batch`/`refund_batch` that do not
 * exist in arbiter-contract's src/lib.rs (tracked by arbiter-contract#20,
 * "Add a batch_resolve() entry point", still open). They had zero callers
 * and would have failed with a Soroban host error at submission time the
 * first time anyone wired them up. Whoever implements arbiter-contract#20
 * should reintroduce a batch helper here matching the real on-chain
 * signature (per-question id/matching/losing triples, per-entry outcomes). */
