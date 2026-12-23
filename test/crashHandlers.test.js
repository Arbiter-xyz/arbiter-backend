import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installCrashHandlers, toError, CRASH_EXIT_CODE } from '../src/crashHandlers.js';

const CRASH_HANDLERS_URL = new URL('../src/crashHandlers.js', import.meta.url).href;
const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Records every side effect into one ordered `calls` list. */
function harness({ drainImpl, timeoutMs = 1_000 } = {}) {
  const calls = [];
  const fatals = [];
  const errors = [];
  const proc = new EventEmitter();
  let resolveExited;
  const exited = new Promise((resolve) => {
    resolveExited = resolve;
  });
  const logger = {
    fatal(obj, msg) {
      calls.push('fatal');
      fatals.push({ obj, msg });
    },
    error(obj, msg) {
      calls.push('error');
      errors.push({ obj, msg });
    },
    flush(cb) {
      calls.push('flush');
      cb();
    },
  };
  const drain = async (kind, err) => {
    calls.push('drain');
    if (drainImpl) await drainImpl(kind, err);
  };
  const exitCodes = [];
  const exit = (code) => {
    calls.push('exit');
    exitCodes.push(code);
    resolveExited(code);
  };
  const handlers = installCrashHandlers({ logger, drain, exit, proc, timeoutMs, flushTimeoutMs: 200 });
  return { calls, fatals, errors, proc, exited, exitCodes, handlers };
}

test('unhandledRejection: logs fatal once with the error, drains, flushes, then exits 1', async () => {
  const h = harness();
  const boom = new Error('boom');
  h.proc.emit('unhandledRejection', boom, Promise.resolve());

  assert.equal(await h.exited, CRASH_EXIT_CODE);
  assert.deepEqual(h.calls, ['fatal', 'drain', 'flush', 'exit']);
  assert.equal(h.fatals.length, 1);
  assert.equal(h.fatals[0].msg, 'unhandled rejection');
  assert.equal(h.fatals[0].obj.err, boom);
  assert.equal(h.fatals[0].obj.kind, 'unhandledRejection');
  assert.equal(h.proc.exitCode, 1);
});

test('uncaughtException: same path, with its own message', async () => {
  const h = harness();
  h.proc.emit('uncaughtException', new TypeError('bad'));

  assert.equal(await h.exited, 1);
  assert.deepEqual(h.calls, ['fatal', 'drain', 'flush', 'exit']);
  assert.equal(h.fatals[0].msg, 'uncaught exception');
  assert.ok(h.fatals[0].obj.err instanceof TypeError);
});

test('drain receives the crash kind and the normalized error', async () => {
  let seen;
  const h = harness({
    drainImpl: (kind, err) => {
      seen = { kind, err };
    },
  });
  h.proc.emit('unhandledRejection', 'just a string');
  await h.exited;
  assert.equal(seen.kind, 'unhandledRejection');
  assert.ok(seen.err instanceof Error);
  assert.match(seen.err.message, /just a string/);
});

test('a drain that never settles is cut off at timeoutMs and the process still exits 1', async () => {
  const h = harness({ drainImpl: () => new Promise(() => {}), timeoutMs: 50 });
  const started = Date.now();
  h.proc.emit('uncaughtException', new Error('stuck'));

  assert.equal(await h.exited, 1);
  assert.ok(Date.now() - started < 1_000, 'exit must not wait for the hung drain');
  assert.deepEqual(h.calls, ['fatal', 'drain', 'error', 'flush', 'exit']);
  assert.match(h.errors[0].msg, /timed out/);
});

test('a drain that throws is logged and the process still exits 1', async () => {
  const h = harness({
    drainImpl: () => {
      throw new Error('drain broke');
    },
  });
  h.proc.emit('unhandledRejection', new Error('first'));

  assert.equal(await h.exited, 1);
  assert.deepEqual(h.calls, ['fatal', 'drain', 'error', 'flush', 'exit']);
  assert.equal(h.errors[0].obj.err.message, 'drain broke');
});

test('a second crash during the drain is logged but does not drain or exit twice', async () => {
  let releaseDrain;
  const h = harness({
    drainImpl: () =>
      new Promise((resolve) => {
        releaseDrain = resolve;
      }),
  });
  h.proc.emit('unhandledRejection', new Error('first'));
  await new Promise((r) => setImmediate(r));
  h.proc.emit('uncaughtException', new Error('second'));
  releaseDrain();

  assert.equal(await h.exited, 1);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(h.calls, ['fatal', 'drain', 'fatal', 'flush', 'exit']);
  assert.deepEqual(h.exitCodes, [1]);
  assert.deepEqual(
    h.fatals.map((f) => f.obj.err.message),
    ['first', 'second'],
  );
});

test('uninstall removes both listeners', () => {
  const h = harness();
  assert.equal(h.proc.listenerCount('unhandledRejection'), 1);
  assert.equal(h.proc.listenerCount('uncaughtException'), 1);
  h.handlers.uninstall();
  assert.equal(h.proc.listenerCount('unhandledRejection'), 0);
  assert.equal(h.proc.listenerCount('uncaughtException'), 0);
});

test('installCrashHandlers rejects a missing logger or drain', () => {
  const proc = new EventEmitter();
  assert.throws(() => installCrashHandlers({ drain: () => {}, proc }), TypeError);
  assert.throws(() => installCrashHandlers({ logger: { fatal() {} }, proc }), TypeError);
});

test('toError keeps Errors as-is and wraps anything else', () => {
  const e = new Error('x');
  assert.equal(toError(e), e);
  assert.match(toError(undefined).message, /undefined/);
  assert.match(toError({ code: 42 }).message, /code: 42/);
});

test('end to end: a real stray rejection writes one pino fatal line and exits 1 after draining', () => {
  const script = `
    import pino from 'pino';
    import { installCrashHandlers } from ${JSON.stringify(CRASH_HANDLERS_URL)};
    // Sync destination so the fatal line and DRAINED reach stdout in the
    // order they were written (pino's default stdout stream may buffer).
    const logger = pino({ base: null }, pino.destination({ dest: 1, sync: true }));
    installCrashHandlers({
      logger,
      timeoutMs: 2000,
      drain: async () => { process.stdout.write('DRAINED\\n'); },
    });
    Promise.reject(new Error('stray rejection'));
    setTimeout(() => {}, 10_000);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 10_000,
  });

  assert.equal(result.status, 1, `stderr: ${result.stderr}`);
  const lines = result.stdout.trim().split('\n');
  const fatalLines = lines.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)).filter((l) => l.level === 60);
  assert.equal(fatalLines.length, 1);
  assert.equal(fatalLines[0].msg, 'unhandled rejection');
  assert.equal(fatalLines[0].err.message, 'stray rejection');
  assert.match(fatalLines[0].err.stack, /stray rejection/);
  assert.ok(lines.indexOf('DRAINED') > lines.findIndex((l) => l.includes('"level":60')), 'drain runs after the fatal log');
});
