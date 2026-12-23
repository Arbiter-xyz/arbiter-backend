import { describe, it, expect, vi } from 'vitest';
import { requireWorkerSession } from './workerSettings.js';

function mockRes() {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
}

const ADDRESS = '0x1234567890123456789012345678901234567890';

describe('requireWorkerSession', () => {
  it('accepts a Bearer token matching the session', () => {
    const req = { headers: { authorization: `Bearer ${ADDRESS}` }, session: { workerAddress: ADDRESS } };
    const res = mockRes();
    const next = vi.fn();
    requireWorkerSession(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(req.workerAddress).toBe(ADDRESS);
  });

  it('accepts a body token matching the session', () => {
    const req = { headers: {}, body: { workerAddress: ADDRESS }, session: { workerAddress: ADDRESS } };
    const res = mockRes();
    const next = vi.fn();
    requireWorkerSession(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  it('accepts a query token matching the session', () => {
    const req = { headers: {}, query: { workerAddress: ADDRESS }, session: { workerAddress: ADDRESS } };
    const res = mockRes();
    const next = vi.fn();
    requireWorkerSession(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  it('rejects a non-address id with 400', () => {
    const req = { headers: { authorization: 'Bearer not-an-address' }, session: { workerAddress: ADDRESS } };
    const res = mockRes();
    const next = vi.fn();
    requireWorkerSession(req, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects a mismatched token with 401', () => {
    const other = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
    const req = { headers: { authorization: `Bearer ${other}` }, session: { workerAddress: ADDRESS } };
    const res = mockRes();
    const next = vi.fn();
    requireWorkerSession(req, res, next);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });
});
