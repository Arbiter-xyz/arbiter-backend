import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { MemoryPubSub, RedisPubSub, getPubSub } from '../src/pubsub.js';

const REDIS_URL = process.env.REDIS_URL;
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Silences the module's console.error during a test that triggers it on
 * purpose, and returns what was logged. */
function captureConsoleError(t) {
  const original = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  t.after(() => {
    console.error = original;
  });
  return logged;
}

// ---------------------------------------------------------------------------
// MemoryPubSub
// ---------------------------------------------------------------------------

test('MemoryPubSub delivers to every subscriber of a channel and only that channel', () => {
  const ps = new MemoryPubSub();
  const a = [];
  const b = [];
  const other = [];
  ps.subscribe('ch', (m) => a.push(m));
  ps.subscribe('ch', (m) => b.push(m));
  ps.subscribe('other', (m) => other.push(m));

  ps.publish('ch', 'hello');
  assert.deepEqual(a, ['hello']);
  assert.deepEqual(b, ['hello']);
  assert.deepEqual(other, []);
});

test('MemoryPubSub JSON-serializes non-string messages, matching the Redis wire format', () => {
  const ps = new MemoryPubSub();
  const got = [];
  ps.subscribe('ch', (m) => got.push(m));
  ps.publish('ch', { questionId: 'q1', answer: 'yes' });
  assert.deepEqual(got, ['{"questionId":"q1","answer":"yes"}']);
  assert.deepEqual(JSON.parse(got[0]), { questionId: 'q1', answer: 'yes' });
});

test('MemoryPubSub publish with no subscribers is a no-op', () => {
  const ps = new MemoryPubSub();
  assert.doesNotThrow(() => ps.publish('nobody', 'x'));
});

test('MemoryPubSub unsubscribe stops delivery and drops the empty channel', () => {
  const ps = new MemoryPubSub();
  const got = [];
  const off = ps.subscribe('ch', (m) => got.push(m));
  ps.publish('ch', '1');
  off();
  ps.publish('ch', '2');
  assert.deepEqual(got, ['1']);
  assert.equal(ps.handlers.has('ch'), false);
});

test('MemoryPubSub unsubscribe is idempotent and never removes a later subscriber (#312)', () => {
  const ps = new MemoryPubSub();
  const offA = ps.subscribe('ch', () => {});
  offA();
  const got = [];
  ps.subscribe('ch', (m) => got.push(m));
  offA(); // stale handle from the old, already-emptied set
  ps.publish('ch', 'still here');
  assert.deepEqual(got, ['still here']);
});

test('MemoryPubSub the same function subscribed twice is delivered once (set semantics)', () => {
  const ps = new MemoryPubSub();
  const got = [];
  const h = (m) => got.push(m);
  ps.subscribe('ch', h);
  ps.subscribe('ch', h);
  ps.publish('ch', 'x');
  assert.deepEqual(got, ['x']);
});

test('MemoryPubSub a throwing handler does not stop other handlers or the publisher', (t) => {
  const logged = captureConsoleError(t);
  const ps = new MemoryPubSub();
  const got = [];
  ps.subscribe('ch', () => {
    throw new Error('bad subscriber');
  });
  ps.subscribe('ch', (m) => got.push(m));
  assert.doesNotThrow(() => ps.publish('ch', 'x'));
  assert.deepEqual(got, ['x']);
  assert.equal(logged.length, 1);
});

test('MemoryPubSub a handler that unsubscribes itself mid-dispatch does not skip the others', () => {
  const ps = new MemoryPubSub();
  const got = [];
  const offSelf = ps.subscribe('ch', () => {
    got.push('self');
    offSelf();
  });
  ps.subscribe('ch', () => got.push('other'));
  ps.publish('ch', 'x');
  ps.publish('ch', 'y');
  assert.deepEqual(got, ['self', 'other', 'other']);
});

test('MemoryPubSub a handler added mid-dispatch does not receive the in-flight message (#312)', () => {
  const ps = new MemoryPubSub();
  const late = [];
  let added = false;
  ps.subscribe('ch', () => {
    if (!added) {
      added = true;
      ps.subscribe('ch', (m) => late.push(m));
    }
  });
  ps.publish('ch', 'first');
  ps.publish('ch', 'second');
  assert.deepEqual(late, ['second']);
});

test('MemoryPubSub rejects a non-function handler', () => {
  const ps = new MemoryPubSub();
  assert.throws(() => ps.subscribe('ch', 'not a function'), TypeError);
});

test('MemoryPubSub close drops every subscription', async () => {
  const ps = new MemoryPubSub();
  const got = [];
  ps.subscribe('ch', (m) => got.push(m));
  await ps.close();
  ps.publish('ch', 'x');
  assert.deepEqual(got, []);
});

test('getPubSub falls back to a MemoryPubSub singleton when REDIS_URL is unset', { skip: Boolean(REDIS_URL) }, () => {
  const a = getPubSub();
  assert.ok(a instanceof MemoryPubSub);
  assert.equal(getPubSub(), a);
});

// ---------------------------------------------------------------------------
// RedisPubSub against an in-memory fake of the ioredis surface it uses
// ---------------------------------------------------------------------------

/** One fake Redis server: routes PUBLISH to every connection subscribed to
 * the channel, asynchronously like the real thing. */
class FakeRedisServer {
  constructor() {
    this.connections = new Set();
  }

  connect() {
    return new FakeRedisConnection(this);
  }
}

class FakeRedisConnection extends EventEmitter {
  constructor(server) {
    super();
    this.server = server;
    this.channels = new Set();
    this.calls = [];
    this.quitCalls = 0;
    this.duplicates = [];
    server.connections.add(this);
  }

  duplicate() {
    const dup = this.server.connect();
    this.duplicates.push(dup);
    return dup;
  }

  async subscribe(channel) {
    this.calls.push(['subscribe', channel]);
    this.channels.add(channel);
    return this.channels.size;
  }

  async unsubscribe(channel) {
    this.calls.push(['unsubscribe', channel]);
    this.channels.delete(channel);
    return this.channels.size;
  }

  async publish(channel, message) {
    this.calls.push(['publish', channel, message]);
    let receivers = 0;
    for (const conn of this.server.connections) {
      if (conn.channels.has(channel)) {
        receivers += 1;
        setImmediate(() => conn.emit('message', channel, message));
      }
    }
    return receivers;
  }

  async quit() {
    this.quitCalls += 1;
    this.server.connections.delete(this);
    return 'OK';
  }

  /** Simulates a dropped-and-restored connection: the server forgets this
   * connection's subscriptions, then the client reports ready again. */
  simulateReconnect() {
    this.channels.clear();
    this.emit('error', new Error('ECONNRESET'));
    this.emit('ready');
  }
}

test('RedisPubSub refuses to start without a Redis client', () => {
  assert.throws(() => new RedisPubSub(null), /requires a configured Redis client/);
});

test('RedisPubSub subscribes on a duplicated connection and publishes on the base one', () => {
  const base = new FakeRedisServer().connect();
  const ps = new RedisPubSub(base);
  assert.equal(base.duplicates.length, 1);
  assert.equal(ps.sub, base.duplicates[0]);
  assert.equal(ps.pub, base);

  ps.subscribe('ch', () => {});
  ps.publish('ch', 'x');
  assert.deepEqual(ps.sub.calls, [['subscribe', 'ch']]);
  assert.deepEqual(base.calls, [['publish', 'ch', 'x']]);
});

test('RedisPubSub routes a message published by one instance to a subscriber on another', async () => {
  const server = new FakeRedisServer();
  const owner = new RedisPubSub(server.connect());
  const other = new RedisPubSub(server.connect());
  const got = [];
  owner.subscribe('answers:q1', (m) => got.push(m));
  await tick();

  other.publish('answers:q1', { questionId: 'q1', workerId: 'w1', answer: 'yes' });
  await tick();
  await tick();
  assert.deepEqual(got.map((m) => JSON.parse(m)), [{ questionId: 'q1', workerId: 'w1', answer: 'yes' }]);
});

test('RedisPubSub sends SUBSCRIBE once per channel and UNSUBSCRIBE only when the last handler leaves', () => {
  const base = new FakeRedisServer().connect();
  const ps = new RedisPubSub(base);
  const off1 = ps.subscribe('ch', () => {});
  const off2 = ps.subscribe('ch', () => {});
  assert.deepEqual(ps.sub.calls, [['subscribe', 'ch']]);
  off1();
  assert.deepEqual(ps.sub.calls, [['subscribe', 'ch']]);
  off2();
  assert.deepEqual(ps.sub.calls, [
    ['subscribe', 'ch'],
    ['unsubscribe', 'ch'],
  ]);
});

test('RedisPubSub stale unsubscribe handle does not UNSUBSCRIBE a newer subscriber (#312)', async () => {
  const server = new FakeRedisServer();
  const ps = new RedisPubSub(server.connect());
  const publisher = server.connect();
  const offOld = ps.subscribe('ch', () => {});
  offOld();
  const got = [];
  ps.subscribe('ch', (m) => got.push(m));
  offOld();
  offOld();

  assert.deepEqual(ps.sub.calls, [
    ['subscribe', 'ch'],
    ['unsubscribe', 'ch'],
    ['subscribe', 'ch'],
  ]);
  await tick();
  await publisher.publish('ch', 'delivered');
  await tick();
  assert.deepEqual(got, ['delivered']);
});

test('RedisPubSub ignores messages for channels it has no handlers for', async () => {
  const base = new FakeRedisServer().connect();
  const ps = new RedisPubSub(base);
  const got = [];
  ps.subscribe('mine', (m) => got.push(m));
  ps.sub.emit('message', 'not-mine', 'x');
  ps.sub.emit('message', 'mine', 'y');
  assert.deepEqual(got, ['y']);
});

test('RedisPubSub a throwing handler does not stop other handlers', (t) => {
  const logged = captureConsoleError(t);
  const ps = new RedisPubSub(new FakeRedisServer().connect());
  const got = [];
  ps.subscribe('ch', () => {
    throw new Error('bad');
  });
  ps.subscribe('ch', (m) => got.push(m));
  ps.sub.emit('message', 'ch', 'x');
  assert.deepEqual(got, ['x']);
  assert.equal(logged.length, 1);
});

test('RedisPubSub re-subscribes every active channel after a reconnect', async (t) => {
  captureConsoleError(t);
  const server = new FakeRedisServer();
  const ps = new RedisPubSub(server.connect());
  const publisher = server.connect();
  const got = [];
  ps.subscribe('a', (m) => got.push(`a:${m}`));
  ps.subscribe('b', (m) => got.push(`b:${m}`));
  const offC = ps.subscribe('c', () => {});
  offC();
  await tick();

  ps.sub.simulateReconnect();
  await tick();
  assert.deepEqual([...ps.sub.channels].sort(), ['a', 'b'], 'only live channels are restored');

  await publisher.publish('a', '1');
  await publisher.publish('b', '2');
  await tick();
  assert.deepEqual(got.sort(), ['a:1', 'b:2']);
});

test('RedisPubSub logs, rather than throws, when SUBSCRIBE or PUBLISH fails', async (t) => {
  const logged = captureConsoleError(t);
  const base = new FakeRedisServer().connect();
  const ps = new RedisPubSub(base);
  ps.sub.subscribe = async () => {
    throw new Error('subscribe failed');
  };
  base.publish = async () => {
    throw new Error('publish failed');
  };
  assert.doesNotThrow(() => ps.subscribe('ch', () => {}));
  assert.doesNotThrow(() => ps.publish('ch', 'x'));
  await tick();
  const messages = logged.map((args) => args[0]);
  assert.ok(messages.includes('[pubsub] subscribe error'));
  assert.ok(messages.includes('[pubsub] publish error'));
});

test('RedisPubSub close quits only its own subscriber connection, once, and stops resubscribing', async () => {
  const base = new FakeRedisServer().connect();
  const ps = new RedisPubSub(base);
  ps.subscribe('ch', () => {});
  const sub = ps.sub;
  await ps.close();
  await ps.close();
  assert.equal(sub.quitCalls, 1);
  assert.equal(base.quitCalls, 0, 'the shared store client stays open');

  const before = sub.calls.length;
  sub.emit('ready');
  assert.equal(sub.calls.length, before, 'no resubscribe after close');
});

test('RedisPubSub close never quits the store client when duplicate() is unavailable (#312)', async () => {
  const base = new FakeRedisServer().connect();
  base.duplicate = undefined;
  const ps = new RedisPubSub(base);
  assert.equal(ps.sub, base);
  await ps.close();
  assert.equal(base.quitCalls, 0);
});

// ---------------------------------------------------------------------------
// Real Redis (CI's redis job). Skipped when REDIS_URL is unset.
// ---------------------------------------------------------------------------

test('RedisPubSub delivers across two real Redis connections', { skip: !REDIS_URL }, async () => {
  const { default: Redis } = await import('ioredis');
  const a = new Redis(REDIS_URL);
  const b = new Redis(REDIS_URL);
  const owner = new RedisPubSub(a);
  const other = new RedisPubSub(b);
  const channel = `pubsub-test:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  try {
    const received = new Promise((resolve) => {
      owner.subscribe(channel, resolve);
    });
    // Wait until the SUBSCRIBE has reached the server.
    for (let i = 0; i < 50; i += 1) {
      const [, count] = await b.pubsub('NUMSUB', channel);
      if (Number(count) > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    other.publish(channel, { hello: 'world' });
    assert.deepEqual(JSON.parse(await received), { hello: 'world' });
  } finally {
    await owner.close();
    await other.close();
    a.disconnect();
    b.disconnect();
  }
});
