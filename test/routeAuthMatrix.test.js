import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '../src/server.js');

// A real Stellar G-address so the test-string bypass in workerAuth does not apply.
const REAL_G_ADDRESS = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';

// Routes that are intentionally reachable without credentials.
const PUBLIC_ROUTES = new Set([
  'GET /',
  'GET /health',
  'GET /healthz',
  'GET /ready',
  'GET /live',
  'GET /metrics',
  'GET /stats',
  'GET /leaderboard',
  'GET /vapid-public-key',
  'GET /oracle',
  'POST /oracle',
  'POST /oracle/challenge',
  'POST /oracle/verify',
  'GET /oracle/job/:jobId',
  'POST /oracle/job/:jobId/cancel',
  'POST /sandbox/challenge',
  'POST /sandbox/fulfill',
  'POST /workers/connect',
  'POST /workers/disconnect',
  'GET /workers/:workerId/reputation',
  'POST /workers/:workerId/answer',
  'GET /workers/:workerId/dashboard',
  'GET /workers/:workerId/gamification',
  'GET /gamification/badges',
  'GET /gamification/leaderboard',
  'GET /questions/:questionId',
  'GET /questions/:questionId/provenance',
  'POST /questions/validate',
  'GET /payer/:payer/questions',
  'GET /payer/:payer/summary',
  'GET /payer/:payer/spend',
  'GET /metered/balance',
  'POST /metered/ask',
  'GET /metered/deposit-instructions',
  'POST /sponsor/onboard',
  'POST /sponsor/onboard/finalize',
  'POST /sponsor/payment',
  'POST /sponsor/stake',
  'POST /sponsor/withdraw',
  'POST /sponsor/withdraw-to',
  'POST /sponsor/withdraw-balance',
  'GET /referrals/lookup/:code',
  'POST /referrals/redeem',
  'GET /referrals/:address/summary',
  'GET /referrals/:address/code',
  'GET /referrals',
  'GET /anchor/config',
  'POST /anchor/report',
  'POST /billing/webhook',
  'GET /billing/account',
  'GET /billing/account/balance',
  'POST /billing/account/checkout',
  'POST /billing/account/rotate-key',
  'GET /billing/account/credit',
  'POST /billing/account/reserve',
  'POST /billing/account/settle',
  'GET /teams',
  'POST /teams',
  'GET /teams/:teamId',
  'PATCH /teams/:teamId',
  'DELETE /teams/:teamId',
  'POST /teams/:teamId/members',
  'PATCH /teams/:teamId/members/:memberId',
  'DELETE /teams/:teamId/members/:memberId',
  'GET /webhooks',
  'POST /webhooks',
  'DELETE /webhooks/:webhookId',
  'GET /auto-withdraw',
  'PUT /auto-withdraw',
  'DELETE /auto-withdraw',
  'POST /auto-withdraw/check',
  'POST /auto-withdraw/submit',
  'GET /tax/profile',
  'PUT /tax/profile',
  'GET /tax/summary',
  'GET /tax/years',
  'GET /tax/summary.csv',
  'GET /pools/:poolId',
  'POST /pools/:poolId/workers',
  'DELETE /pools/:poolId/workers',
  'GET /admin/transactions',
  'GET /admin/workers',
  'GET /admin/payers',
  'GET /admin/treasury',
  'GET /admin/fee-revenue',
  'GET /admin/anchor-payouts',
  'GET /admin/anchor-kyc',
  'GET /admin/referral-earnings',
  'GET /admin/read-replica',
  'GET /admin/payment-reversals',
  'GET /admin/collusion',
  'POST /admin/collusion/clear',
  'GET /admin/maintenance-windows',
  'POST /admin/maintenance-windows',
  'DELETE /admin/maintenance-windows/:windowId',
  'GET /admin/dispatch-pause',
  'POST /admin/faults',
]);

// Table of protected routes: { method, path, body?, expect }.
// `expect` is the status code for an anonymous request; wrong-credential
// requests must also be 4xx (never 200/202/5xx).
const PROTECTED_ROUTES = [
  { method: 'GET', path: '/teams', expect: 401 },
  { method: 'POST', path: '/teams', body: { name: 'x' }, expect: 401 },
  { method: 'GET', path: '/teams/team-1', expect: 401 },
  { method: 'PATCH', path: '/teams/team-1', body: { name: 'y' }, expect: 401 },
  { method: 'DELETE', path: '/teams/team-1', expect: 401 },
  { method: 'POST', path: '/teams/team-1/members', body: { address: REAL_G_ADDRESS }, expect: 401 },
  { method: 'PATCH', path: '/teams/team-1/members/m1', body: { role: 'admin' }, expect: 401 },
  { method: 'DELETE', path: '/teams/team-1/members/m1', expect: 401 },
  { method: 'GET', path: '/webhooks', expect: 401 },
  { method: 'POST', path: '/webhooks', body: { url: 'https://example.com/hook' }, expect: 401 },
  { method: 'DELETE', path: '/webhooks/wh-1', expect: 401 },
  { method: 'GET', path: '/auto-withdraw', expect: 401 },
  { method: 'PUT', path: '/auto-withdraw', body: { enabled: true }, expect: 401 },
  { method: 'DELETE', path: '/auto-withdraw', expect: 401 },
  { method: 'POST', path: '/auto-withdraw/check', expect: 401 },
  { method: 'POST', path: '/auto-withdraw/submit', expect: 401 },
  { method: 'GET', path: '/tax/profile', expect: 401 },
  { method: 'PUT', path: '/tax/profile', body: { country: 'US' }, expect: 401 },
  { method: 'GET', path: '/tax/summary', expect: 401 },
  { method: 'GET', path: '/tax/years', expect: 401 },
  { method: 'GET', path: '/tax/summary.csv', expect: 401 },
  { method: 'GET', path: '/billing/account', expect: 401 },
  { method: 'GET', path: '/billing/account/balance', expect: 401 },
  { method: 'POST', path: '/billing/account/checkout', body: {}, expect: 401 },
  { method: 'POST', path: '/billing/account/rotate-key', expect: 401 },
  { method: 'GET', path: '/billing/account/credit', expect: 401 },
  { method: 'POST', path: '/billing/account/reserve', body: {}, expect: 401 },
  { method: 'POST', path: '/billing/account/settle', body: {}, expect: 401 },
  { method: 'POST', path: '/anchor/report', body: {}, expect: 401 },
  { method: 'GET', path: '/pools/pool-1', expect: 401 },
  { method: 'POST', path: '/pools/pool-1/workers', body: { workers: [REAL_G_ADDRESS] }, expect: 401 },
  { method: 'DELETE', path: '/pools/pool-1/workers', body: { workers: [REAL_G_ADDRESS] }, expect: 401 },
  // Admin routes: no token -> 401, wrong token -> 401/403.
  { method: 'GET', path: '/admin/transactions', expect: 401, admin: true },
  { method: 'GET', path: '/admin/workers', expect: 401, admin: true },
  { method: 'GET', path: '/admin/payers', expect: 401, admin: true },
  { method: 'GET', path: '/admin/treasury', expect: 401, admin: true },
  { method: 'GET', path: '/admin/fee-revenue', expect: 401, admin: true },
  { method: 'GET', path: '/admin/anchor-payouts', expect: 401, admin: true },
  { method: 'GET', path: '/admin/anchor-kyc', expect: 401, admin: true },
  { method: 'GET', path: '/admin/referral-earnings', expect: 401, admin: true },
  { method: 'GET', path: '/admin/read-replica', expect: 401, admin: true },
  { method: 'GET', path: '/admin/payment-reversals', expect: 401, admin: true },
  { method: 'GET', path: '/admin/collusion', expect: 401, admin: true },
  { method: 'POST', path: '/admin/collusion/clear', body: {}, expect: 401, admin: true },
  { method: 'GET', path: '/admin/maintenance-windows', expect: 401, admin: true },
  { method: 'POST', path: '/admin/maintenance-windows', body: {}, expect: 401, admin: true },
  { method: 'DELETE', path: '/admin/maintenance-windows/w1', expect: 401, admin: true },
  { method: 'GET', path: '/admin/dispatch-pause', expect: 401, admin: true },
  { method: 'POST', path: '/admin/faults', body: {}, expect: 401, admin: true },
];

// Parse route paths from server.js so a newly added route that is neither in
// PROTECTED_ROUTES nor PUBLIC_ROUTES fails the meta-assertion.
function parseServerRoutes() {
  const src = fs.readFileSync(SERVER_PATH, 'utf8');
  const routes = new Set();
  const re = /app\.(get|post|put|patch|delete)\(\s*['"`]([^'"`]+)['"`]/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    routes.add(`${m[1].toUpperCase()} ${m[2]}`);
  }
  return routes;
}

let server;
let baseUrl;

before(async () => {
  // Spawn the server the same way server.test.js does, using the memory store
  // and no network. Importing server.js starts it on config.port.
  process.env.STORE = process.env.STORE || 'memory';
  process.env.NODE_ENV = 'test';
  const mod = await import('../src/server.js');
  server = mod.server || mod.default;
  const port = server?.address?.()?.port || process.env.PORT || 3000;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  if (server && typeof server.close === 'function') {
    await new Promise((resolve) => server.close(resolve));
  }
});

async function request(method, routePath, { body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return res.status;
}

describe('route auth matrix', () => {
  it('rejects anonymous calls to every protected route', async () => {
    for (const row of PROTECTED_ROUTES) {
      const status = await request(row.method, row.path, { body: row.body });
      assert.ok(
        status >= 400 && status < 500,
        `${row.method} ${row.path} anonymous expected 4xx, got ${status}`,
      );
      if (row.expect) {
        assert.equal(
          status,
          row.expect,
          `${row.method} ${row.path} anonymous expected ${row.expect}, got ${status}`,
        );
      }
    }
  });

  it('rejects wrong credentials on every protected route', async () => {
    for (const row of PROTECTED_ROUTES) {
      const headers = row.admin
        ? { authorization: 'Bearer garbage-admin-token' }
        : { authorization: 'Bearer garbage-session-token', 'x-api-key': 'garbage-api-key' };
      const status = await request(row.method, row.path, { body: row.body, headers });
      assert.ok(
        status >= 400 && status < 500,
        `${row.method} ${row.path} wrong-cred expected 4xx, got ${status}`,
      );
    }
  });

  it('every route in server.js is either protected or explicitly public', () => {
    const routes = parseServerRoutes();
    const protectedKeys = new Set(PROTECTED_ROUTES.map((r) => `${r.method} ${r.path}`));
    const missing = [];
    for (const route of routes) {
      if (!protectedKeys.has(route) && !PUBLIC_ROUTES.has(route)) {
        missing.push(route);
      }
    }
    assert.deepEqual(
      missing,
      [],
      `Routes neither in PROTECTED_ROUTES nor PUBLIC_ROUTES: ${missing.join(', ')}`,
    );
  });
});
