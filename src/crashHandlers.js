import { inspect } from 'node:util';

/**
 * Process-level safety net for unhandledRejection / uncaughtException (#718).
 *
 * Without these, Node's default `--unhandled-rejections=throw` kills the
 * process on the first stray rejection from a fire-and-forget promise: no
 * structured pino line, no fulfillmentDrain wait for in-flight quorums, and
 * no flush of the async log transport. This logs the error once at `fatal`,
 * runs the caller's drain with a hard deadline, flushes the logger (also
 * bounded), then exits non-zero.
 *
 * This is the last line of defense, not a substitute for awaiting promises:
 * every path that reaches it is a bug to fix at its source.
 *
 * Everything with a side effect is injectable so the handler can be unit
 * tested without booting the app or touching the real process.
 */

export const DEFAULT_CRASH_DRAIN_TIMEOUT_MS = 15_000;
export const DEFAULT_CRASH_FLUSH_TIMEOUT_MS = 2_000;
export const CRASH_EXIT_CODE = 1;

const MESSAGES = Object.freeze({
  unhandledRejection: 'unhandled rejection',
  uncaughtException: 'uncaught exception',
});

/** pino's `err` serializer only expands real Errors. A rejection with a
 * string, object or undefined would otherwise log as an opaque value with no
 * stack, so wrap anything that isn't an Error. */
export function toError(reason) {
  if (reason instanceof Error) return reason;
  return new Error(`non-error value thrown: ${inspect(reason, { depth: 2, breakLength: Infinity })}`);
}

/** Resolves to { status: 'ok' | 'error' | 'timeout', error? } and never
 * rejects, so the crash path always reaches exit(). */
function settleWithin(promise, timeoutMs) {
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: 'timeout' }), timeoutMs);
  });
  const work = Promise.resolve(promise).then(
    () => ({ status: 'ok' }),
    (error) => ({ status: 'error', error }),
  );
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

function flushLogger(logger) {
  return new Promise((resolve) => {
    if (typeof logger.flush !== 'function') return resolve();
    try {
      logger.flush(() => resolve());
    } catch {
      resolve();
    }
  });
}

/**
 * Registers unhandledRejection and uncaughtException handlers on `proc`.
 *
 * @param {object} opts
 * @param {object} opts.logger pino-compatible logger (needs fatal/error; flush optional)
 * @param {(kind: string, err: Error) => unknown} opts.drain drains in-flight
 *   work; may return a promise. Must not call process.exit itself.
 * @param {number} [opts.timeoutMs] hard cap on the drain
 * @param {number} [opts.flushTimeoutMs] hard cap on the log flush
 * @param {(code: number) => void} [opts.exit] defaults to process.exit
 * @param {NodeJS.EventEmitter & { exitCode?: number }} [opts.proc] defaults to process
 * @returns {{ handleCrash: (kind: string, reason: unknown) => Promise<void>, uninstall: () => void }}
 */
export function installCrashHandlers({
  logger,
  drain,
  timeoutMs = DEFAULT_CRASH_DRAIN_TIMEOUT_MS,
  flushTimeoutMs = DEFAULT_CRASH_FLUSH_TIMEOUT_MS,
  exit = (code) => process.exit(code),
  proc = process,
} = {}) {
  if (!logger || typeof logger.fatal !== 'function') {
    throw new TypeError('installCrashHandlers requires a logger with a fatal() method');
  }
  if (typeof drain !== 'function') {
    throw new TypeError('installCrashHandlers requires a drain function');
  }

  let crashing = null;

  function handleCrash(kind, reason) {
    const err = toError(reason);
    // Every distinct crash event is logged exactly once. A second one that
    // arrives while the first is draining is logged but doesn't restart the
    // drain or delay the exit.
    try {
      logger.fatal({ err, kind }, MESSAGES[kind] || kind);
    } catch {
      // A broken logger must not stop the process from exiting.
    }
    if (crashing) return crashing;

    // If the event loop empties before exit() runs, Node still exits
    // non-zero.
    proc.exitCode = CRASH_EXIT_CODE;
    crashing = (async () => {
      try {
        const outcome = await settleWithin(
          Promise.resolve().then(() => drain(kind, err)),
          timeoutMs,
        );
        if (outcome.status === 'timeout') {
          logger.error({ kind, timeoutMs }, 'crash drain timed out; exiting with work still in flight');
        } else if (outcome.status === 'error') {
          logger.error({ kind, err: toError(outcome.error) }, 'crash drain failed; exiting anyway');
        }
      } catch {
        // Logging failures are irrelevant at this point; fall through to exit.
      } finally {
        await settleWithin(flushLogger(logger), flushTimeoutMs);
        exit(CRASH_EXIT_CODE);
      }
    })();
    return crashing;
  }

  const onRejection = (reason) => {
    handleCrash('unhandledRejection', reason);
  };
  const onException = (err) => {
    handleCrash('uncaughtException', err);
  };
  proc.on('unhandledRejection', onRejection);
  proc.on('uncaughtException', onException);

  return {
    handleCrash,
    uninstall() {
      proc.off('unhandledRejection', onRejection);
      proc.off('uncaughtException', onException);
    },
  };
}
