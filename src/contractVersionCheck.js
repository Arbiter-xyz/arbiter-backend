import { createHash } from 'node:crypto';
import { config } from './config.js';
import { getServer } from './stellarClient.js';

/**
 * Computes the lowercase hex SHA-256 of a wasm buffer. Used to compare the
 * locally-built contract artifact against the hash of the wasm actually
 * deployed on-chain at boot (#707).
 */
export function hashWasm(wasm) {
  return createHash('sha256').update(wasm).digest('hex').toLowerCase();
}

/**
 * Fetches the SHA-256 hash of the wasm executable currently deployed for
 * `contractId` from the configured Soroban RPC endpoint. Returns null when
 * the contract has no wasm executable (e.g. a stellar-asset contract) or the
 * RPC call fails.
 */
export async function fetchDeployedWasmHash(contractId) {
  // getContractInstance() (stellar-sdk 17) does the instance-key lookup and
  // unwraps LedgerEntryData -> ScVal -> ScContractInstance. The previous
  // code destructured `{ entries }` from getContractData(), which returns a
  // single entry, so it never found an executable and the check always
  // reported "no wasm executable" (#228).
  const instance = await getServer().getContractInstance(contractId);
  return wasmHashFromInstance(instance);
}

/**
 * Lowercase hex wasm hash of an `xdr.ScContractInstance`, or null when its
 * executable isn't a wasm (e.g. a Stellar Asset Contract). Pure, so the XDR
 * handling is testable without an RPC endpoint.
 */
export function wasmHashFromInstance(instance) {
  const executable = instance?.executable;
  if (!executable || executable.type !== 'contractExecutableWasm') return null;
  // xdr.Hash wraps its 32 bytes in `.value`.
  const bytes = executable.wasmHash?.value ?? executable.wasmHash;
  if (!bytes) return null;
  return Buffer.from(bytes).toString('hex').toLowerCase();
}

/**
 * Startup check that the deployed contract's wasm hash matches the hash the
 * backend was built against. Never throws: returns `{ ok, skipped, reason }`
 * so boot can log an error and continue.
 */
export async function checkContractVersion({
  contractId,
  compatibleContractWasmHash,
  fetchHash = fetchDeployedWasmHash,
  timeoutMs = 10_000,
}) {
  if (!compatibleContractWasmHash) {
    return { ok: true, skipped: true, reason: 'no compatible contract wasm hash configured' };
  }
  if (!contractId) {
    return { ok: false, skipped: false, reason: 'no contract id configured' };
  }
  let deployedHash;
  try {
    deployedHash = await Promise.race([
      fetchHash(contractId),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), timeoutMs)),
    ]);
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      reason: `failed to fetch deployed wasm hash: ${err?.message || err}`,
    };
  }
  if (!deployedHash) {
    return {
      ok: false,
      skipped: false,
      reason: `contract ${contractId} has no wasm executable`,
    };
  }
  const expected = String(compatibleContractWasmHash).toLowerCase();
  const actual = String(deployedHash).toLowerCase();
  if (expected === actual) {
    return { ok: true, skipped: false, reason: 'deployed contract wasm hash matches' };
  }
  return {
    ok: false,
    skipped: false,
    reason: `deployed contract wasm hash mismatch: expected ${expected}, got ${actual}`,
  };
}

export async function runStartupContractVersionCheck() {
  return checkContractVersion({
    contractId: config.contractId,
    compatibleContractWasmHash: config.compatibleContractWasmHash,
  });
}
