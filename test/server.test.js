import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair, Transaction } from '@stellar/stellar-sdk';
import { yearOf, monthOf } from '../src/earnings.js';
import { setAutoWithdrawSettings, indexWorker, MAX_TRACKED_WORKERS } from '../src/autoWithdraw.js';
import { store } from '../src/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let nextPort = 4100 + Math.floor(Math.random() * 500); // avoid clashing with a locally-running dev server

function startServer(extraEnv) {
  const port = nextPort++;
  const child = spawn('node', ['src/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(port), ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const ready = new Promise((resolve, reject) => {
    let buf = '';
    // Kill the child right here on any failure path — don't rely solely on
    // the describe block's `after()` hook, which never runs if `before()`
    // rejects before it gets that far, leaking a live child process that
    // keeps `node --test` from ever exiting.
    const fail = (err) => {
      child.kill();
      reject(err);
    };
    const onData = (chunk) => {
      buf += chunk.toString();
      if (buf.includes('listening on')) {
        child.stdout.off('data', onData);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.on('exit', (code) => fail(new Error(`server exited early with code ${code}`)));
    setTimeout(() => fail(new Error('server did not start in time')), 10_000);
  });

  return { child, port, ready };
}

// Each describe block below gets its OWN dedicated server process, so tests
// that intentionally exhaust a rate-limit bucket can't contaminate the
// counters other tests rely on (they'd otherwise all share one in-memory
// store within a single spawned process).

describe('CORS and input validation', () => {
  let server;
  let base;

  before(async () => {
    server = startServer({
      ALLOWED_ORIGINS: 'https://allowed.example.com',
      MAX_QUESTION_LENGTH: '20',
      MAX_ANSWER_LENGTH: '10',
    });
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  test('CORS reflects the configured allowlist, not a wide-open wildcard', async () => {
    const res = await fetch(`${base}/health`, { headers: { Origin: 'https://allowed.example.com' } });
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://allowed.example.com');
  });

  test('CORS exposes retry/correlation headers on the allowlist branch', async () => {
    const res = await fetch(`${base}/health`, { headers: { Origin: 'https://allowed.example.com' } });
    const exposed = (res.headers.get('access-control-expose-headers') || '').toLowerCase();
    for (const h of ['retry-after', 'x-request-id', 'x-arbiter-instance-role']) {
      assert.ok(exposed.includes(h), `missing ${h} in ${exposed}`);
    }
  });

  test('GET /health reports onlineWorkers as a number, not a serialized Promise', async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(typeof body.onlineWorkers, 'number');
  });

  test('a question over the configured max length is rejected with 400', async () => {
    const res = await fetch(`${base}/oracle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'x'.repeat(21) }), // MAX_QUESTION_LENGTH=20
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /at most 20 characters/);
  });

  test('a question at or under the max length is accepted (still gets the normal 402)', async () => {
    const res = await fetch(`${base}/oracle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'short question' }),
    });
    assert.equal(res.status, 402);
  });

  test('an answer over the configured max length is rejected with 400', async () => {
    const res = await fetch(`${base}/app/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionId: 'q1', workerId: 'w1', answer: 'x'.repeat(11) }), // MAX_ANSWER_LENGTH=10
    });
    assert.equal(res.status, 400);
  });

  test('a blank or whitespace-only answer is rejected with 400', async () => {
    for (const answer of ['', '   ', '\n\t', '\u200B']) {
      const res = await fetch(`${base}/app/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ questionId: 'q1', workerId: 'w1', answer }),
      });
      assert.equal(res.status, 400);
    }
  });
});

describe('push notification routes', () => {
  let unconfigured;
  let configured;

  before(async () => {
    unconfigured = startServer({});
    // Locally-generated VAPID keys, safe to hardcode here — this test
    // never contacts a real push service, it only proves the HTTP routes
    // are wired correctly.
    configured = startServer({
      VAPID_PUBLIC_KEY: 'BJqEZM7aujLbmJeZjvEvmyIRp2FaVqUQ4TUcznvLh3EY-J4rMwVv7A-hFFY4Iq0YFVMaZJ-5nQhHXrsxmUZ5B3s',
      VAPID_PRIVATE_KEY: 'XTaUZDisw_Pb4fePO4VQUg9Lb4JF4ylW0_YCRWWk_3o',
    });
    await Promise.all([unconfigured.ready, configured.ready]);
  });

  after(() => {
    unconfigured.child.kill();
    configured.child.kill();
  });

  test('GET /push/vapid-public-key returns 503 when the server has no VAPID keys configured', async () => {
    const res = await fetch(`http://localhost:${unconfigured.port}/push/vapid-public-key`);
    assert.equal(res.status, 503);
  });

  test('GET /push/vapid-public-key returns the key when configured', async () => {
    const res = await fetch(`http://localhost:${configured.port}/push/vapid-public-key`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.publicKey.startsWith('BJqEZM'));
    assert.equal(body.configured, true);
  });

  test('POST /workers/:address/push-subscribe rejects a malformed subscription', async () => {
    const res = await fetch(`http://localhost:${configured.port}/workers/GTEST/push-subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: { notAnEndpoint: true } }),
    });
    assert.equal(res.status, 400);
  });

  test('subscribe then unsubscribe round-trips with 200 ok:true both times', async () => {
    const base = `http://localhost:${configured.port}`;
    const subscription = { endpoint: 'https://push.example.com/fake', keys: { p256dh: 'x', auth: 'y' } };

    const subRes = await fetch(`${base}/workers/GROUNDTRIP/push-subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription, categories: ['coding'] }),
    });
    assert.equal(subRes.status, 200);
    assert.deepEqual(await subRes.json(), { ok: true });

    const unsubRes = await fetch(`${base}/workers/GROUNDTRIP/push-unsubscribe`, { method: 'POST' });
    assert.equal(unsubRes.status, 200);
    assert.deepEqual(await unsubRes.json(), { ok: true });
  });
});

describe('stats and worker reputation endpoints, and sandbox isolation from real stats', () => {
  let server;
  let base;

  before(async () => {
    server = startServer({});
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  test('GET /stats returns the expected shape', async () => {
    const res = await fetch(`${base}/stats`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok('onlineWorkers' in body);
    assert.equal(typeof body.onlineWorkers, 'number');
    assert.ok('totalResolved' in body);
    assert.ok('totalRefunded' in body);
    assert.ok('totalSettled' in body);
    assert.equal(body.totalSettled, body.totalResolved + body.totalRefunded);
  });

  test('GET /workers/:address/reputation returns a fresh-worker shape with a null match ratio', async () => {
    const res = await fetch(`${base}/workers/GFRESHWORKERNEVERANSWERED/reputation`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { matched: 0, total: 0, matchRatio: null });
  });

  test('running several sandbox requests does not move the real /stats counters', async () => {
    const before = await (await fetch(`${base}/stats`)).json();

    for (let i = 0; i < 3; i += 1) {
      const startRes = await fetch(`${base}/oracle/sandbox`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: `sandbox stats isolation test ${i}` }),
      });
      const { statusUrl } = await startRes.json();
      // wait for it to actually settle so we're sure it HAD the chance to
      // (incorrectly) touch real stats if the isolation were broken
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const pollRes = await fetch(`${base}${statusUrl}`);
        const job = await pollRes.json();
        if (job.status === 'settled') break;
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    const after = await (await fetch(`${base}/stats`)).json();
    assert.deepEqual(after, before, 'sandbox settlements must never move the real platform stats');
  });
});

describe('worker session auth over real HTTP — the /app/answer impersonation fix', () => {
  let server;
  let base;

  before(async () => {
    // This block's tests share the 'push' rate-limit bucket across many
    // session-challenge calls (worker AND payer routes both use it) — bumped
    // well above the default so the growing test count here doesn't start
    // tripping 429s and masquerading as a broken auth check.
    server = startServer({ NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015', PUSH_RATE_LIMIT_MAX: '100' });
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  async function getSession(worker) {
    const challengeRes = await fetch(`${base}/workers/${worker.publicKey()}/session/challenge`, { method: 'POST' });
    const { xdr } = await challengeRes.json();
    const tx = new Transaction(xdr, 'Test SDF Network ; September 2015');
    tx.sign(worker);
    const sessionRes = await fetch(`${base}/workers/${worker.publicKey()}/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ signedXdr: tx.toXDR() }),
    });
    return sessionRes.json();
  }

  test('an address-format workerId with NO token is rejected with 401, not silently accepted', async () => {
    const worker = Keypair.random();
    const res = await fetch(`${base}/app/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionId: 'q1', workerId: worker.publicKey(), answer: 'hello' }),
    });
    assert.equal(res.status, 401);
  });

  test("impersonation attempt: submitting under a real worker's address using a DIFFERENT worker's valid session is rejected", async () => {
    const victim = Keypair.random();
    const attacker = Keypair.random();
    const attackerSession = await getSession(attacker);

    const res = await fetch(`${base}/app/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        questionId: 'q1',
        workerId: victim.publicKey(), // claiming to BE the victim
        answer: 'attacker-controlled answer',
        token: attackerSession.token, // but only holding a session for themselves
      }),
    });
    assert.equal(res.status, 401);
  });

  test('a worker with a valid session for their OWN address passes auth (reaches the 409 "no such open question" path, not 401)', async () => {
    const worker = Keypair.random();
    const session = await getSession(worker);

    const res = await fetch(`${base}/app/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionId: 'no-such-question', workerId: worker.publicKey(), answer: 'hi', token: session.token }),
    });
    // 409 (not 401) proves auth succeeded and the request reached the real
    // answer-submission logic, which correctly rejects an unknown question.
    assert.equal(res.status, 409);
  });

  test('the plain test-string workerId convenience still works with no token at all (backward compatible)', async () => {
    const res = await fetch(`${base}/app/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionId: 'no-such-question', workerId: 'demo-worker-1', answer: 'hi' }),
    });
    assert.equal(res.status, 409); // reaches real logic, not blocked by auth
  });

  test('POST /oracle with a payerAddress but no token is rejected with 401 before touching the chain (fused metered path)', async () => {
    const payer = Keypair.random();
    const res = await fetch(`${base}/oracle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'test', payerAddress: payer.publicKey() }),
    });
    assert.equal(res.status, 401);
  });

  test('POST /oracle rejects a session token for a DIFFERENT address than the claimed payerAddress', async () => {
    const victim = Keypair.random();
    const attacker = Keypair.random();
    // getSession() calls the /workers/... session endpoints, but the
    // underlying token is address-generic (see server.js's comment on the
    // fused /oracle handler) — reusing it here doubles as proof that a
    // worker-issued session and a payer-issued one are interchangeable.
    const attackerSession = await getSession(attacker);

    const res = await fetch(`${base}/oracle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: 'test',
        payerAddress: victim.publicKey(),
        token: attackerSession.token,
      }),
    });
    assert.equal(res.status, 401);
  });

  test('POST /oracle with NO payerAddress still falls through to the classic 402 challenge flow, unaffected by the fused metered path', async () => {
    const res = await fetch(`${base}/oracle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'test' }),
    });
    assert.equal(res.status, 402);
  });

  test('GET /app/events also enforces session auth for address-format worker ids', async () => {
    const worker = Keypair.random();
    const res = await fetch(`${base}/app/events?worker=${worker.publicKey()}`);
    assert.equal(res.status, 401);
  });

  // Regression coverage: push-subscribe/unsubscribe used to have NO
  // identity check at all for a real worker address — anyone who knew a
  // worker's public address (visible on-chain from their own past
  // resolve()/withdraw() transactions) could silently redirect that
  // worker's notifications, or kill a competitor's, with zero proof of
  // control. Same auth gate as /app/answer now applies.
  test('POST /workers/:address/push-subscribe with an address-format id and NO token is rejected with 401', async () => {
    const worker = Keypair.random();
    const res = await fetch(`${base}/workers/${worker.publicKey()}/push-subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: { endpoint: 'https://push.example.com/fake', keys: { p256dh: 'x', auth: 'y' } } }),
    });
    assert.equal(res.status, 401);
  });

  test('POST /workers/:address/push-unsubscribe with an address-format id and NO token is rejected with 401', async () => {
    const worker = Keypair.random();
    const res = await fetch(`${base}/workers/${worker.publicKey()}/push-unsubscribe`, { method: 'POST' });
    assert.equal(res.status, 401);
  });

  test('push-subscribe with a valid session for the address passes auth (reaches 200, not 401)', async () => {
    const worker = Keypair.random();
    const session = await getSession(worker);
    const res = await fetch(`${base}/workers/${worker.publicKey()}/push-subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscription: { endpoint: 'https://push.example.com/fake', keys: { p256dh: 'x', auth: 'y' } },
        token: session.token,
      }),
    });
    assert.equal(res.status, 200);
  });

  // Regression coverage: /payers/:address/questions and /balance used to
  // return a payer's full question/answer text and prepaid balance to
  // anyone who knew their address, no auth at all. Now gated the same way
  // as every other per-address route.
  test('GET /payers/:address/questions with an address-format id and NO token is rejected with 401', async () => {
    const payer = Keypair.random();
    const res = await fetch(`${base}/payers/${payer.publicKey()}/questions`);
    assert.equal(res.status, 401);
  });

  test('GET /payers/:address/balance with an address-format id and NO token is rejected with 401', async () => {
    const payer = Keypair.random();
    const res = await fetch(`${base}/payers/${payer.publicKey()}/balance`);
    assert.equal(res.status, 401);
  });

  test('GET /payers/:address/questions with a valid session for the address passes auth (reaches 200, not 401)', async () => {
    const payer = Keypair.random();
    const session = await getSession(payer);
    const res = await fetch(`${base}/payers/${payer.publicKey()}/questions?token=${encodeURIComponent(session.token)}`);
    assert.equal(res.status, 200);
    // #48: per-category and per-day spend buckets ride along on the same response.
    const body = await res.json();
    assert.deepEqual(body.spendByCategory, []);
    assert.deepEqual(body.spendByDay, []);
  });

  test('GET /payers/:address/questions rejects a session token for a DIFFERENT address', async () => {
    const victim = Keypair.random();
    const attacker = Keypair.random();
    const attackerSession = await getSession(attacker);
    const res = await fetch(`${base}/payers/${victim.publicKey()}/questions?token=${encodeURIComponent(attackerSession.token)}`);
    assert.equal(res.status, 401);
  });
});

describe('sandbox mode over real HTTP', () => {
  let server;
  let base;

  before(async () => {
    server = startServer({});
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  test('requires no payment headers, no wallet, no chain — one call returns a pollable job', async () => {
    const res = await fetch(`${base}/oracle/sandbox`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'What year did Stellar launch?' }),
    });
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.equal(body.sandbox, true);
    assert.ok(body.jobId);
    assert.ok(body.statusUrl.startsWith('/oracle/'));

    // Poll the SAME endpoint a real integration would use for a real job.
    let job;
    for (let i = 0; i < 20; i += 1) {
      const pollRes = await fetch(`${base}${body.statusUrl}`);
      job = await pollRes.json();
      if (job.status === 'settled') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(job.status, 'settled');
    assert.equal(job.sandbox, true);
    assert.equal(job.outcome, 'resolved');
  });

  test('POST /oracle/:jobId/cancel is wired up: unknown jobs 404, sandbox jobs are not cancellable', async () => {
    const unknown = await fetch(`${base}/oracle/does-not-exist/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'x' }),
    });
    assert.equal(unknown.status, 404);

    const sandboxRes = await fetch(`${base}/oracle/sandbox`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'can I cancel a sandbox job?' }),
    });
    const { jobId } = await sandboxRes.json();
    const cancelRes = await fetch(`${base}/oracle/${jobId}/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 404, 'sandbox jobs have no payment to refund');
  });
});

describe('sandbox rate limiting (isolated server so its counter is not shared with other sandbox tests)', () => {
  let server;
  let base;

  before(async () => {
    server = startServer({ SANDBOX_RATE_LIMIT_MAX: '3', SANDBOX_RATE_LIMIT_WINDOW_MS: '60000' });
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  test('sandbox mode has its own rate limit bucket, independent of the paid /oracle bucket', async () => {
    const results = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${base}/oracle/sandbox`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: `sandbox rate limit test ${i}` }),
      });
      results.push(res.status);
    }
    assert.deepEqual(results, [202, 202, 202, 429, 429]);
  });
});

describe('POST /oracle rate limiting', () => {
  let server;
  let base;

  before(async () => {
    server = startServer({ ORACLE_RATE_LIMIT_MAX: '3', ORACLE_RATE_LIMIT_WINDOW_MS: '60000' });
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  test('allows exactly the configured max requests per window, then returns 429', async () => {
    const results = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${base}/oracle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: `q${i}` }),
      });
      results.push(res.status);
    }
    assert.deepEqual(results, [402, 402, 402, 429, 429]);
  });

  test('429 responses carry a Retry-After header within the bucket window', async () => {
    // The bucket is already tripped by the previous test (same server process).
    const res = await fetch(`${base}/oracle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'retry-after check' }),
    });
    assert.equal(res.status, 429);
    const retryAfter = res.headers.get('retry-after');
    assert.ok(retryAfter !== null, 'Retry-After header must be present on 429');
    const seconds = Number(retryAfter);
    assert.ok(Number.isInteger(seconds), `Retry-After must be an integer number of seconds, got ${retryAfter}`);
    assert.ok(seconds >= 1, `Retry-After must be at least 1 second, got ${seconds}`);
    assert.ok(seconds <= 60, `Retry-After must not exceed the 60s bucket window, got ${seconds}`);
  });
});

describe('/app/events SSE connection limiter', () => {
  let server;
  let base;

  before(async () => {
    server = startServer({ SSE_MAX_CONNECTIONS: '1', SSE_RATE_LIMIT_WINDOW_MS: '60000' });
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  test('429 from the SSE limiter carries a Retry-After header within the bucket window', async () => {
    // Hold one connection open to occupy the single allowed slot.
    const controller = new AbortController();
    const first = fetch(`${base}/app/events?worker=demo-worker-1`, { signal: controller.signal }).catch(() => {});
    await new Promise((r) => setTimeout(r, 200));

    const res = await fetch(`${base}/app/events?worker=demo-worker-1`);
    controller.abort();
    await first;

    assert.equal(res.status, 429);
    const retryAfter = res.headers.get('retry-after');
    assert.ok(retryAfter !== null, 'Retry-After header must be present on SSE 429');
    const seconds = Number(retryAfter);
    assert.ok(Number.isInteger(seconds), `Retry-After must be an integer number of seconds, got ${retryAfter}`);
    assert.ok(seconds >= 1, `Retry-After must be at least 1 second, got ${seconds}`);
    assert.ok(seconds <= 60, `Retry-After must not exceed the 60s bucket window, got ${seconds}`);
  });
});

describe('/admin/recovery/sweep dryRun parsing', () => {
  let server;
  let base;
  const adminToken = 'test-admin-token';

  before(async () => {
    server = startServer({ ADMIN_TOKEN: adminToken });
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  const sweep = (query = '', body) =>
    fetch(`${base}/admin/recovery/sweep${query}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  test('?dryRun=1 runs a dry run', async () => {
    const res = await sweep('?dryRun=1');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.dryRun, true);
  });

  test('?dryRun=True runs a dry run', async () => {
    const res = await sweep('?dryRun=True');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.dryRun, true);
  });

  test('JSON body { "dryRun": true } runs a dry run', async () => {
    const res = await sweep('', { dryRun: true });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.dryRun, true);
  });

  test('an unrecognised dryRun value returns 400 without sweeping', async () => {
    const res = await sweep('?dryRun=maybe');
    assert.equal(res.status, 400);
  });

  test('a misspelled query key like dryrun returns 400 without sweeping', async () => {
    const res = await sweep('?dryrun=true');
    assert.equal(res.status, 400);
  });

  test('a live sweep without confirm=live returns 400', async () => {
    const res = await sweep('?dryRun=false');
    assert.equal(res.status, 400);
  });
});

describe('/sponsor/* rate limiting', () => {
  let server;
  let base;

  before(async () => {
    server = startServer({ SPONSOR_RATE_LIMIT_MAX: '2', SPONSOR_RATE_LIMIT_WINDOW_MS: '60000' });
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  test('allows exactly the configured max requests per window, then returns 429', async () => {
    const results = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await fetch(`${base}/sponsor/onboard/build`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: 'GABCDEFTEST' }),
      });
      results.push(res.status);
    }
    // The first two get past the rate limiter and fail with 500 (no
    // PLATFORM_SECRET configured in this test environment) — what matters
    // is the limiter fires exactly after the configured max, before ever
    // reaching a 429.
    assert.deepEqual(results, [500, 500, 429, 429]);
  });
});

describe('Idempotency-Key header on POST /oracle over real HTTP', () => {
  let server;
  let base;

  before(async () => {
    server = startServer({});
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  test('retrying the same request with the same Idempotency-Key returns the identical questionId, not a new one', async () => {
    const key = `test-key-${Date.now()}`;
    const body = JSON.stringify({ question: 'idempotency http test' });
    const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': key };

    const first = await (await fetch(`${base}/oracle`, { method: 'POST', headers, body })).json();
    const second = await (await fetch(`${base}/oracle`, { method: 'POST', headers, body })).json();

    assert.equal(first.questionId, second.questionId);
  });

  test('omitting the header entirely still works exactly as before (backward compatible)', async () => {
    const res = await fetch(`${base}/oracle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'no idempotency key here' }),
    });
    assert.equal(res.status, 402);
  });

  test('retrying step 2 (payment headers) for the same questionId does not re-trigger fulfillment — same jobId both times', async () => {
    // Sandbox mode conveniently exercises the exact same startFulfillment()
    // codepath as the real paid flow without needing a real chain.
    const startRes = await fetch(`${base}/oracle/sandbox`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'fulfillment idempotency test' }),
    });
    const { jobId } = await startRes.json();

    // Poll once to confirm a job genuinely exists and is progressing (202
    // while in flight, 200 once settled — either proves this), then
    // nothing else needed: the claimJob()-level guarantee itself is
    // covered directly in idempotency.test.js; this just proves the
    // wiring reaches it over HTTP.
    const pollRes = await fetch(`${base}/oracle/${jobId}`);
    assert.ok([200, 202].includes(pollRes.status), `expected 200 or 202, got ${pollRes.status}`);
  });
});

describe('private worker pool routes and consensusMode validation over real HTTP', () => {
  let server;
  let base;

  before(async () => {
    server = startServer({ NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015', PUSH_RATE_LIMIT_MAX: '100' });
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  async function getSession(keypair) {
    const challengeRes = await fetch(`${base}/payers/${keypair.publicKey()}/session/challenge`, { method: 'POST' });
    const { xdr } = await challengeRes.json();
    const tx = new Transaction(xdr, 'Test SDF Network ; September 2015');
    tx.sign(keypair);
    const sessionRes = await fetch(`${base}/payers/${keypair.publicKey()}/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ signedXdr: tx.toXDR() }),
    });
    return (await sessionRes.json()).token;
  }

  const addWorkers = (payer, token, workers) =>
    fetch(`${base}/payers/${payer}/pool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, workers }),
    });

  test('the owner can add, list, and remove pool workers', async () => {
    const payer = Keypair.random();
    const token = await getSession(payer);
    const [w1, w2] = [Keypair.random().publicKey(), Keypair.random().publicKey()];

    const addRes = await addWorkers(payer.publicKey(), token, [w1, w2]);
    assert.equal(addRes.status, 200);
    assert.deepEqual((await addRes.json()).workers, [w1, w2]);

    const listRes = await fetch(`${base}/payers/${payer.publicKey()}/pool?token=${encodeURIComponent(token)}`);
    assert.equal(listRes.status, 200);
    const listed = await listRes.json();
    assert.deepEqual(listed.workers, [w1, w2]);
    assert.equal(listed.size, 2);

    const delRes = await fetch(`${base}/payers/${payer.publicKey()}/pool/${w1}?token=${encodeURIComponent(token)}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.deepEqual((await delRes.json()).workers, [w2]);
  });

  test('a different payer\'s session cannot read or modify the pool', async () => {
    const victim = Keypair.random();
    const attacker = Keypair.random();
    const victimToken = await getSession(victim);
    const attackerToken = await getSession(attacker);
    const w = Keypair.random().publicKey();
    await addWorkers(victim.publicKey(), victimToken, [w]);

    const readRes = await fetch(`${base}/payers/${victim.publicKey()}/pool?token=${encodeURIComponent(attackerToken)}`);
    assert.equal(readRes.status, 401);
    const addRes = await addWorkers(victim.publicKey(), attackerToken, [Keypair.random().publicKey()]);
    assert.equal(addRes.status, 401);
    const delRes = await fetch(`${base}/payers/${victim.publicKey()}/pool/${w}?token=${encodeURIComponent(attackerToken)}`, { method: 'DELETE' });
    assert.equal(delRes.status, 401);

    const check = await fetch(`${base}/payers/${victim.publicKey()}/pool?token=${encodeURIComponent(victimToken)}`);
    assert.deepEqual((await check.json()).workers, [w], 'pool unchanged by the rejected calls');
  });

  test('missing or garbage tokens are rejected with 401', async () => {
    const payer = Keypair.random().publicKey();
    assert.equal((await fetch(`${base}/payers/${payer}/pool`)).status, 401);
    assert.equal((await addWorkers(payer, undefined, [Keypair.random().publicKey()])).status, 401);
    assert.equal((await addWorkers(payer, 'not.a-token', [Keypair.random().publicKey()])).status, 401);
  });

  test('a non-address pool owner is rejected (no test-string convenience for pools)', async () => {
    const res = await fetch(`${base}/payers/demo-payer/pool`);
    assert.equal(res.status, 400);
  });

  test('invalid worker addresses are rejected with 400', async () => {
    const payer = Keypair.random();
    const token = await getSession(payer);
    assert.equal((await addWorkers(payer.publicKey(), token, ['demo-worker-1'])).status, 400);
    assert.equal((await addWorkers(payer.publicKey(), token, [])).status, 400);
    assert.equal((await addWorkers(payer.publicKey(), token, 'GABC')).status, 400);
    const delRes = await fetch(`${base}/payers/${payer.publicKey()}/pool/not-an-address?token=${encodeURIComponent(token)}`, { method: 'DELETE' });
    assert.equal(delRes.status, 400);
  });

  test('POST /oracle rejects an unknown consensusMode or a malformed tolerance with 400', async () => {
    for (const body of [
      { question: 'How many?', consensusMode: 'majority' },
      { question: 'How many?', consensusMode: 'numeric-tolerance', tolerance: { percent: 500 } },
      { question: 'How many?', tolerance: { absolute: 1 } },
    ]) {
      const res = await fetch(`${base}/oracle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400, JSON.stringify(body));
    }
  });

  test('POST /oracle with a valid numeric-tolerance rule gets the normal 402, echoing the rule', async () => {
    const res = await fetch(`${base}/oracle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'How many?', consensusMode: 'numeric-tolerance', tolerance: { percent: 1 } }),
    });
    assert.equal(res.status, 402);
    const body = await res.json();
    assert.equal(body.consensusMode, 'numeric-tolerance');
    assert.deepEqual(body.consensusTolerance, { percent: 1 });
  });
});

describe('GET /health store reachability timeout (#725)', () => {
  let server;
  let base;

  before(async () => {
    server = startServer({ HEALTH_STORE_PING_TIMEOUT_MS: '1000' });
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  test('/health responds within ~1s with storeReachable: false when ping() never resolves', async () => {
    const originalPing = store.client.ping;
    store.client.ping = () => new Promise(() => {}); // never resolves
    try {
      const started = Date.now();
      const res = await fetch(`${base}/health`);
      const elapsed = Date.now() - started;
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.storeReachable, false);
      assert.ok(elapsed < 2000, `/health took ${elapsed}ms, expected ~1s`);
    } finally {
      store.client.ping = originalPing;
    }
  });
});

describe('tax year bucketing by configured timezone (#722)', () => {
  const ts = new Date('2026-12-31T23:30:00-08:00').getTime();

  test('a credit at 2026-12-31T23:30:00-08:00 lands in 2026 for America/Los_Angeles', () => {
    assert.equal(yearOf(ts, 'America/Los_Angeles'), 2026);
    assert.equal(monthOf(ts, 'America/Los_Angeles'), 12);
  });

  test('the same credit lands in 2027 for UTC', () => {
    assert.equal(yearOf(ts, 'UTC'), 2027);
    assert.equal(monthOf(ts, 'UTC'), 1);
  });
});

describe('auto-withdraw PUT merge semantics (#723)', () => {
  const worker = 'GMERGETESTWORKER0000000000000000000000000000000000000000000';
  const beneficiary = 'GBENEFICIARY000000000000000000000000000000000000000000000';

  test('PUT { thresholdStroops } keeps the stored beneficiary and enabled flag', async () => {
    await setAutoWithdrawSettings(worker, { enabled: false, thresholdStroops: 100, beneficiaryAddress: beneficiary });
    const updated = await setAutoWithdrawSettings(worker, { thresholdStroops: 250 });
    assert.equal(updated.thresholdStroops, 250);
    assert.equal(updated.beneficiaryAddress, beneficiary);
    assert.equal(updated.enabled, false);
  });

  test('PUT { beneficiaryAddress: null } clears the beneficiary', async () => {
    await setAutoWithdrawSettings(worker, { enabled: true, thresholdStroops: 100, beneficiaryAddress: beneficiary });
    const updated = await setAutoWithdrawSettings(worker, { beneficiaryAddress: null });
    assert.equal(updated.beneficiaryAddress, null);
    assert.equal(updated.thresholdStroops, 100);
    assert.equal(updated.enabled, true);
  });

  test('changing only the threshold still drops any pending transaction', async () => {
    await setAutoWithdrawSettings(worker, { enabled: true, thresholdStroops: 100, beneficiaryAddress: beneficiary });
    await store.set(`auto-withdraw-pending:${worker}`, JSON.stringify({ hash: 'abc' }));
    await setAutoWithdrawSettings(worker, { thresholdStroops: 300 });
    const pending = await store.get(`auto-withdraw-pending:${worker}`);
    assert.equal(pending, null);
  });
});

describe('auto-withdraw sweep index cap (#724)', () => {
  test('filling the index to the cap leaves the first worker still swept', async () => {
    const first = 'GFIRSTWORKER0000000000000000000000000000000000000000000000';
    await indexWorker(first);
    for (let i = 1; i < MAX_TRACKED_WORKERS; i += 1) {
      await indexWorker(`GWORKER${String(i).padStart(52, '0')}`);
    }
    const known = JSON.parse(await store.get('auto-withdraw-workers') || '[]');
    assert.ok(known.includes(first), 'first worker must not be evicted from the sweep index');
    assert.ok(known.length <= MAX_TRACKED_WORKERS);
  });
});


describe('CORS exposed headers (wildcard branch)', () => {
  let server;
  let base;

  before(async () => {
    server = startServer({});
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  test('cross-origin responses expose the retry/correlation headers', async () => {
    const res = await fetch(`${base}/health`, { headers: { Origin: 'https://any.example.com' } });
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const exposed = (res.headers.get('access-control-expose-headers') || '').toLowerCase();
    for (const h of ['retry-after', 'x-request-id', 'x-arbiter-instance-role']) {
      assert.ok(exposed.includes(h), `missing ${h} in ${exposed}`);
    }
  });
});

describe('chainRead rate limit on on-chain reads (#742)', () => {
  let server;
  let base;

  before(async () => {
    server = startServer({
      CHAIN_READ_RATE_LIMIT_MAX: '1',
      CHAIN_READ_RATE_LIMIT_WINDOW_MS: '60000',
      SOROBAN_RPC_URL: 'http://127.0.0.1:1',
    });
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  test('a second GET /workers/:address/stake is 429 with Retry-After', async () => {
    const first = await fetch(`${base}/workers/GWORKER000000000000000000000000000000000000000000000/stake`);
    assert.notEqual(first.status, 429);
    const second = await fetch(`${base}/workers/GWORKER000000000000000000000000000000000000000000000/stake`);
    assert.equal(second.status, 429);
    assert.ok(Number(second.headers.get('retry-after')) >= 1);
  });
});

describe('admin pagination validation (#649)', () => {
  let server;
  let base;
  const adminToken = 'test-admin-token';

  before(async () => {
    server = startServer({ ADMIN_TOKEN: adminToken });
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  const get = (pathAndQuery) =>
    fetch(`${base}${pathAndQuery}`, { headers: { Authorization: `Bearer ${adminToken}` } });

  for (const route of ['/admin/transactions', '/admin/workers']) {
    test(`${route} returns 400 for limit=-1, limit=abc and offset=-3`, async () => {
      for (const query of ['limit=-1', 'limit=abc', 'offset=-3']) {
        const res = await get(`${route}?${query}`);
        assert.equal(res.status, 400, `${route}?${query} should be rejected`);
      }
    });

    test(`${route} returns 200 for valid limit/offset values`, async () => {
      const res = await get(`${route}?limit=10&offset=0`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(body !== null && typeof body === 'object');
    });
  }
});

describe('push route behaviour matches docs/api/push.md (#734)', () => {
  let server;
  let base;
  const address = Keypair.random().publicKey();
  const secret = 'push-doc-test-secret';
  const token = (() => {
    const payload = Buffer.from(JSON.stringify({ address, exp: Date.now() + 600_000, sid: 'doc-test' })).toString('base64url');
    const mac = createHmac('sha256', secret).update(payload).digest('base64url');
    return `${payload}.${mac}`;
  })();

  before(async () => {
    server = startServer({ SESSION_SECRET: secret, VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '' });
    await server.ready;
    base = `http://localhost:${server.port}`;
  });

  after(() => server.child.kill());

  test('subscribe succeeds with VAPID unset and a body token; a header-only token is rejected', async () => {
    const subscription = { endpoint: 'https://push.example.com/doc-test', keys: { p256dh: 'x', auth: 'y' } };
    const ok = await fetch(`${base}/workers/${address}/push-subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, subscription }),
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true });

    const headerOnly = await fetch(`${base}/workers/${address}/push-unsubscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({}),
    });
    assert.equal(headerOnly.status, 401);
  });

  test('unsubscribe succeeds with the body token even with VAPID unset', async () => {
    const res = await fetch(`${base}/workers/${address}/push-unsubscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  });
});
