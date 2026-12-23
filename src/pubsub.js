import { store } from './store.js';

const getClient = () => store.getClient();

/**
 * Pub/sub abstraction mirroring store.js's Memory/Redis split.
 *
 * When REDIS_URL is unset we fall back to an in-process emitter so that
 * single-instance behavior (and the existing test suite) is unaffected.
 * When Redis is configured, a dedicated duplicated connection is used for
 * pub/sub so it never blocks the main client's command pipeline.
 *
 * Delivery semantics differ on purpose: MemoryPubSub.publish() delivers
 * synchronously before it returns, RedisPubSub.publish() delivers
 * asynchronously after the Redis round trip. Callers must not rely on
 * either ordering.
 *
 * Reviewed in #312. Fixed then:
 *   - an unsubscribe handle called twice, or after its channel had been
 *     emptied and re-subscribed, deleted the channel's *new* handler set
 *     (and, on Redis, sent UNSUBSCRIBE), so a live subscriber went dark;
 *   - a handler subscribed from inside another handler received the
 *     message already being dispatched;
 *   - close() on a client without duplicate() quit the shared store client.
 */

/** Calls every handler in a snapshot of `set` with `payload`, isolating
 * handler errors so one bad subscriber can't break the others. */
function dispatch(set, payload) {
  for (const handler of [...set]) {
    try {
      handler(payload);
    } catch (err) {
      // A misbehaving subscriber must not break the publisher.
      console.error('[pubsub] handler error', err);
    }
  }
}

/** Adds `handler` under `channel` in `handlers`, calling `onFirst` when the
 * channel had no handlers. Returns an idempotent unsubscribe that only
 * removes this handler and only calls `onLast` if the set it belongs to is
 * still the channel's live set. */
function addHandler(handlers, channel, handler, { onFirst, onLast }) {
  if (typeof handler !== 'function') throw new TypeError('pubsub handler must be a function');
  let set = handlers.get(channel);
  if (!set) {
    set = new Set();
    handlers.set(channel, set);
    onFirst?.();
  }
  set.add(handler);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    set.delete(handler);
    if (set.size === 0 && handlers.get(channel) === set) {
      handlers.delete(channel);
      onLast?.();
    }
  };
}

const serialize = (message) => (typeof message === 'string' ? message : JSON.stringify(message));

export class MemoryPubSub {
  constructor() {
    this.handlers = new Map();
  }

  subscribe(channel, handler) {
    return addHandler(this.handlers, channel, handler, {});
  }

  publish(channel, message) {
    const set = this.handlers.get(channel);
    if (!set) return;
    dispatch(set, serialize(message));
  }

  async close() {
    this.handlers.clear();
  }
}

export class RedisPubSub {
  /** @param {object} [client] ioredis-compatible client; defaults to the
   * store's. Injectable for tests. */
  constructor(client = getClient()) {
    const base = client;
    if (!base) {
      throw new Error('RedisPubSub requires a configured Redis client');
    }
    // Dedicated connection: a subscribed client cannot issue normal commands.
    this.sub = typeof base.duplicate === 'function' ? base.duplicate() : base;
    this.pub = base;
    this.ownsSub = this.sub !== base;
    this.handlers = new Map();
    this.closed = false;
    this.sub.on('message', (channel, message) => {
      const set = this.handlers.get(channel);
      if (!set) return;
      dispatch(set, message);
    });
    // A dropped subscriber connection silently stops delivering messages.
    // Re-subscribe every active channel once the connection is back so
    // cross-instance routing recovers instead of going dark until restart.
    // (ioredis also auto-resubscribes; SUBSCRIBE is idempotent, so doing
    // both is harmless and covers clients configured without it.)
    this.sub.on('error', (err) => {
      console.error('[pubsub] subscriber connection error', err);
    });
    this.sub.on('ready', () => {
      this.resubscribeAll();
    });
  }

  resubscribeAll() {
    if (this.closed) return;
    for (const channel of this.handlers.keys()) {
      this.sub.subscribe(channel).catch((err) => {
        console.error('[pubsub] resubscribe error', err);
      });
    }
  }

  subscribe(channel, handler) {
    return addHandler(this.handlers, channel, handler, {
      onFirst: () => {
        this.sub.subscribe(channel).catch((err) => {
          console.error('[pubsub] subscribe error', err);
        });
      },
      onLast: () => {
        if (this.closed) return;
        this.sub.unsubscribe(channel).catch(() => {});
      },
    });
  }

  publish(channel, message) {
    this.pub.publish(channel, serialize(message)).catch((err) => {
      console.error('[pubsub] publish error', err);
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.handlers.clear();
    // Without duplicate() the "subscriber" is the store's own client; quitting
    // it would take the whole store down.
    if (!this.ownsSub) return;
    try {
      await this.sub.quit();
    } catch (err) {
      console.error('[pubsub] close error', err);
    }
  }
}

let instance = null;

export function getPubSub() {
  if (instance) return instance;
  instance = process.env.REDIS_URL ? new RedisPubSub() : new MemoryPubSub();
  return instance;
}
