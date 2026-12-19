// Must be the first import: config.js freezes config.admin at import time.
import './helpers/admin-test-env.js';

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { requireAdmin } from '../src/adminAuth.js';
import { mountWorkerRiskRoutes } from '../src/workerRisk.js';
import { getWorkerRisk } from '../src/admin.js';
import { recordOutcome } from '../src/dispatch.js';

// #122 — GET /admin/workers/:address/risk with an admin token configured.
// The unconfigured (503) case lives in workerRisk.test.js.

const TOKEN = process.env.ADMIN_TOKEN;
const uniqueId = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

async function withApp(getRisk, fn) {
  const app = express();
  mountWorkerRiskRoutes(app, requireAdmin, { getWorkerRisk: getRisk });
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const auth = (token = TOKEN) => ({ headers: { authorization: `Bearer ${token}` } });

test('returns 401 without a bearer token or with a wrong one, and never scores', async () => {
  let called = 0;
  await withApp(
    async () => {
      called += 1;
      return {};
    },
    async (base) => {
      assert.equal((await fetch(`${base}/admin/workers/GABC/risk`)).status, 401);
      assert.equal((await fetch(`${base}/admin/workers/GABC/risk`, auth('wrong-token'))).status, 401);
    },
  );
  assert.equal(called, 0);
});

test('accepts every configured admin token', async () => {
  await withApp(
    async (id) => ({ workerId: id, score: 0 }),
    async (base) => {
      for (const token of [TOKEN, 'tokenA', 'tokenB']) {
        assert.equal((await fetch(`${base}/admin/workers/GABC/risk`, auth(token))).status, 200);
      }
    },
  );
});

test('returns the scorer result for the requested worker', async () => {
  const seen = [];
  await withApp(
    async (id) => {
      seen.push(id);
      return { workerId: id, score: 42, level: 'medium', flagged: false };
    },
    async (base) => {
      const res = await fetch(`${base}/admin/workers/GWORKER/risk`, auth());
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { workerId: 'GWORKER', score: 42, level: 'medium', flagged: false });
    },
  );
  assert.deepEqual(seen, ['GWORKER']);
});

test('returns 404 for an unknown worker, 400 for an over-long id, 500 if scoring throws', async () => {
  await withApp(
    async (id) => {
      if (id === 'boom') throw new Error('store down');
      return null;
    },
    async (base) => {
      const unknown = await fetch(`${base}/admin/workers/GNOBODY/risk`, auth());
      assert.equal(unknown.status, 404);
      const long = await fetch(`${base}/admin/workers/${'G'.repeat(200)}/risk`, auth());
      assert.equal(long.status, 400);
      const failed = await fetch(`${base}/admin/workers/boom/risk`, auth());
      assert.equal(failed.status, 500);
      assert.deepEqual(await failed.json(), { error: 'failed to compute worker risk' }, 'no internal detail leaked');
    },
  );
});

test('end to end with the real getWorkerRisk', async () => {
  const workerId = uniqueId('worker');
  for (let i = 0; i < 6; i += 1) await recordOutcome(workerId, true);
  await withApp(getWorkerRisk, async (base) => {
    const res = await fetch(`${base}/admin/workers/${workerId}/risk`, auth());
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.workerId, workerId);
    assert.equal(body.score, 0);
    assert.equal(body.level, 'low');
    assert.equal(body.flagged, false);
    assert.equal(body.informationalOnly, true);
    assert.equal(body.signals.matchRatio.total, 6);

    assert.equal((await fetch(`${base}/admin/workers/${uniqueId('ghost')}/risk`, auth())).status, 404);
  });
});
