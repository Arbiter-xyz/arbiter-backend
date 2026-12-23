import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import { xdr } from '@stellar/stellar-sdk';

vi.mock('../src/stellarClient.js', () => ({
  getServer: vi.fn(),
}));

import { getServer } from '../src/stellarClient.js';
import {
  checkContractVersion,
  fetchDeployedWasmHash,
  hashWasm,
} from '../src/contractVersionCheck.js';

const CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function wasmContractDataEntry(hexHash) {
  const wasmHash = Buffer.from(hexHash, 'hex');
  const executable = xdr.ContractExecutable.contractExecutableWasm(wasmHash);
  const instance = new xdr.ScContractInstance({
    executable,
    storage: [],
  });
  return {
    val: xdr.ScVal.scvContractInstance(instance),
  };
}

function assetContractDataEntry() {
  const executable = xdr.ContractExecutable.contractExecutableStellarAsset();
  const instance = new xdr.ScContractInstance({
    executable,
    storage: [],
  });
  return {
    val: xdr.ScVal.scvContractInstance(instance),
  };
}

describe('checkContractVersion', () => {
  it('skips when no compatible hash is configured', async () => {
    const fetchHash = vi.fn();
    const res = await checkContractVersion({
      contractId: CONTRACT_ID,
      compatibleContractWasmHash: '',
      fetchHash,
    });
    expect(res).toEqual({ ok: true, skipped: true, reason: expect.any(String) });
    expect(fetchHash).not.toHaveBeenCalled();
  });

  it('fails when contractId is missing', async () => {
    const fetchHash = vi.fn();
    const res = await checkContractVersion({
      contractId: '',
      compatibleContractWasmHash: HASH_A,
      fetchHash,
    });
    expect(res.ok).toBe(false);
    expect(res.skipped).toBe(false);
    expect(fetchHash).not.toHaveBeenCalled();
  });

  it('matches hashes case-insensitively', async () => {
    const fetchHash = vi.fn().mockResolvedValue(HASH_A.toUpperCase());
    const res = await checkContractVersion({
      contractId: CONTRACT_ID,
      compatibleContractWasmHash: HASH_A,
      fetchHash,
    });
    expect(res.ok).toBe(true);
    expect(res.skipped).toBe(false);
  });

  it('reports mismatch with both hashes in reason', async () => {
    const fetchHash = vi.fn().mockResolvedValue(HASH_B);
    const res = await checkContractVersion({
      contractId: CONTRACT_ID,
      compatibleContractWasmHash: HASH_A,
      fetchHash,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain(HASH_A);
    expect(res.reason).toContain(HASH_B);
  });

  it('does not throw when fetchHash rejects', async () => {
    const fetchHash = vi.fn().mockRejectedValue(new Error('rpc down'));
    const res = await checkContractVersion({
      contractId: CONTRACT_ID,
      compatibleContractWasmHash: HASH_A,
      fetchHash,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('rpc down');
  });

  it('times out when fetchHash does not resolve within timeoutMs', async () => {
    const fetchHash = vi.fn().mockImplementation(() => new Promise(() => {
      // Never resolves
    }));
    const res = await checkContractVersion({
      contractId: CONTRACT_ID,
      compatibleContractWasmHash: HASH_A,
      fetchHash,
      timeoutMs: 10,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('timed out');
  });
});

describe('fetchDeployedWasmHash', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the wasm hash for a wasm executable', async () => {
    getServer.mockReturnValue({
      getContractData: vi.fn().mockResolvedValue({
        entries: [wasmContractDataEntry(HASH_A)],
      }),
    });
    await expect(fetchDeployedWasmHash(CONTRACT_ID)).resolves.toBe(HASH_A);
  });

  it('returns null for a stellar-asset executable', async () => {
    getServer.mockReturnValue({
      getContractData: vi.fn().mockResolvedValue({
        entries: [assetContractDataEntry()],
      }),
    });
    await expect(fetchDeployedWasmHash(CONTRACT_ID)).resolves.toBeNull();
  });
});

describe('hashWasm', () => {
  it('matches sha256 of a known buffer', () => {
    const buf = Buffer.from('arbiter-wasm-test');
    const expected = createHash('sha256').update(buf).digest('hex');
    expect(hashWasm(buf)).toBe(expected);
  });
});
