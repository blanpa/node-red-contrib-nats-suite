'use strict';

// Unit tests for the pure lib/ helpers extracted in Step 5 - no NATS, no
// Docker, no Node-RED runtime. attachStatus/resolveServer are exercised
// against minimal fake node/RED/config-node objects rather than a real
// deployed node, per the skill's "test the right layer" guidance.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveServer } = require('../lib/connect');
const { attachStatus } = require('../lib/status');
const { toPayload, fromMsg } = require('../lib/payload');
const { parseDuration, parseSize } = require('../lib/duration');
const { fromNats, toNats, objectInfo } = require('../lib/headers');
const { once } = require('../lib/once');
const { requestedOperation } = require('../lib/operation');
const { headers: natsHeaders } = require('@nats-io/nats-core');

function fakeNode() {
  return {
    errors: [],
    statuses: [],
    error(msg) {
      this.errors.push(msg);
    },
    status(s) {
      this.statuses.push(s);
    },
  };
}

// --- lib/connect.js ------------------------------------------------------

test('resolveServer: no config.server -> errors, paints no-server, returns undefined', () => {
  const node = fakeNode();
  const RED = { nodes: { getNode: () => null } };
  const result = resolveServer(RED, node, {});
  assert.equal(result, undefined);
  assert.equal(node.errors.length, 1);
  assert.deepEqual(node.statuses[0], {
    fill: 'red',
    shape: 'ring',
    text: 'no server',
  });
});

test('resolveServer: config.server set but RED.nodes.getNode() returns null -> errors, paints not-found', () => {
  const node = fakeNode();
  const RED = { nodes: { getNode: () => null } };
  const result = resolveServer(RED, node, { server: 'srv1' });
  assert.equal(result, undefined);
  assert.equal(node.errors.length, 1);
  assert.deepEqual(node.statuses[0], {
    fill: 'red',
    shape: 'ring',
    text: 'server not found',
  });
});

test('resolveServer: server resolves -> returns the config node, no error/status painted', () => {
  const node = fakeNode();
  const serverConfig = { id: 'srv1' };
  const RED = {
    nodes: { getNode: id => (id === 'srv1' ? serverConfig : null) },
  };
  const result = resolveServer(RED, node, { server: 'srv1' });
  assert.equal(result, serverConfig);
  assert.equal(node.errors.length, 0);
  assert.equal(node.statuses.length, 0);
});

// --- lib/status.js --------------------------------------------------------

function fakeServerConfig() {
  let listener;
  return {
    addStatusListener(l) {
      listener = l;
    },
    removeStatusListener(l) {
      assert.equal(
        l,
        listener,
        'detach must remove the same listener that was added'
      );
      listener = null;
    },
    emit(statusInfo) {
      listener(statusInfo);
    },
    get attached() {
      return listener != null;
    },
  };
}

test('attachStatus: default paint for connected/disconnected/connecting, both string and object status forms', () => {
  const node = fakeNode();
  const cfg = fakeServerConfig();
  attachStatus(node, cfg);

  cfg.emit('connected');
  assert.deepEqual(node.statuses.at(-1), {
    fill: 'green',
    shape: 'dot',
    text: 'connected',
  });

  cfg.emit({ status: 'disconnected', reconnectAttempts: 3 });
  assert.deepEqual(node.statuses.at(-1), {
    fill: 'red',
    shape: 'ring',
    text: 'disconnected',
  });

  cfg.emit('connecting');
  assert.deepEqual(node.statuses.at(-1), {
    fill: 'yellow',
    shape: 'ring',
    text: 'connecting',
  });
});

test('attachStatus: unrecognized status is silently ignored (no paint, no throw)', () => {
  const node = fakeNode();
  const cfg = fakeServerConfig();
  attachStatus(node, cfg);
  cfg.emit('slowConsumer');
  assert.equal(node.statuses.length, 0);
});

test('attachStatus: a per-state handler overrides the default paint entirely', () => {
  const node = fakeNode();
  const cfg = fakeServerConfig();
  const seen = [];
  attachStatus(node, cfg, {
    connected: statusInfo => seen.push(statusInfo),
  });

  cfg.emit({ status: 'connected', reconnectAttempts: 0 });
  assert.deepEqual(seen, [{ status: 'connected', reconnectAttempts: 0 }]);
  assert.equal(
    node.statuses.length,
    0,
    'default paint must not run when a handler is provided'
  );

  // States without a handler still fall back to the default paint.
  cfg.emit('disconnected');
  assert.deepEqual(node.statuses.at(-1), {
    fill: 'red',
    shape: 'ring',
    text: 'disconnected',
  });
});

test('attachStatus: detach() removes the listener from the config node', () => {
  const node = fakeNode();
  const cfg = fakeServerConfig();
  const detach = attachStatus(node, cfg);
  assert.equal(cfg.attached, true);
  detach();
  assert.equal(cfg.attached, false);
});

// --- lib/payload.js ---------------------------------------------------------

test('toPayload: Uint8Array passes through untouched', () => {
  const bytes = new Uint8Array([1, 2, 3]);
  assert.equal(toPayload(bytes), bytes);
});

test('toPayload: object is JSON-stringified', () => {
  assert.equal(toPayload({ a: 1 }), '{"a":1}');
});

test('toPayload: string and number are coerced with String()', () => {
  assert.equal(toPayload('hello'), 'hello');
  assert.equal(toPayload(42), '42');
});

function fakeMsg({ string, json, data }) {
  return {
    string: () => (string instanceof Error ? throwIt(string) : string),
    json: () => (json instanceof Error ? throwIt(json) : json),
    data,
  };
}
function throwIt(err) {
  throw err;
}

test('fromMsg: json mode calls msg.json() and propagates a parse failure', () => {
  assert.equal(fromMsg(fakeMsg({ json: { a: 1 } }), 'json').a, 1);
  assert.throws(
    () => fromMsg(fakeMsg({ json: new SyntaxError('bad json') }), 'json'),
    SyntaxError
  );
});

test('fromMsg: string mode calls msg.string()', () => {
  assert.equal(fromMsg(fakeMsg({ string: 'hello' }), 'string'), 'hello');
});

test('fromMsg: buffer mode returns msg.data untouched', () => {
  const data = new Uint8Array([9]);
  assert.equal(fromMsg(fakeMsg({ data }), 'buffer'), data);
});

test('fromMsg: auto mode parses JSON when possible, falls back to the raw string, never throws', () => {
  assert.deepEqual(fromMsg(fakeMsg({ string: '{"a":1}' }), 'auto'), { a: 1 });
  assert.equal(fromMsg(fakeMsg({ string: 'not json' }), 'auto'), 'not json');
  assert.equal(fromMsg(fakeMsg({ string: '' }), 'auto'), '');
});

test('fromMsg: an unrecognized format behaves like auto', () => {
  assert.deepEqual(fromMsg(fakeMsg({ string: '{"a":1}' }), 'nonsense'), {
    a: 1,
  });
});

// --- lib/duration.js ---------------------------------------------------------

test('parseDuration: converts s/m/h/d to nanoseconds', () => {
  assert.equal(parseDuration('30s'), 30 * 1e9);
  assert.equal(parseDuration('5m'), 5 * 60 * 1e9);
  assert.equal(parseDuration('2h'), 2 * 3600 * 1e9);
  assert.equal(parseDuration('1d'), 86400 * 1e9);
});

test('parseDuration: missing or malformed input returns 0', () => {
  assert.equal(parseDuration(''), 0);
  assert.equal(parseDuration(undefined), 0);
  assert.equal(parseDuration('not-a-duration'), 0);
  assert.equal(parseDuration('30x'), 0);
});

test('parseSize: converts KB/MB/GB/B (case-insensitive) to bytes, bare number defaults to bytes', () => {
  assert.equal(parseSize('100'), 100);
  assert.equal(parseSize('100B'), 100);
  assert.equal(parseSize('512KB'), 512 * 1024);
  assert.equal(parseSize('10MB'), 10 * 1024 * 1024);
  assert.equal(parseSize('1GB'), 1024 * 1024 * 1024);
  assert.equal(parseSize('1gb'), 1024 * 1024 * 1024);
});

test('parseSize: missing or malformed input returns undefined (caller skips the field)', () => {
  assert.equal(parseSize(''), undefined);
  assert.equal(parseSize(undefined), undefined);
  assert.equal(parseSize('1TB'), undefined);
  assert.equal(parseSize('big'), undefined);
});

// --- lib/webcrypto ----------------------------------------------------------

test('webcrypto: requiring the shim guarantees a global Web Crypto with subtle.digest (Node 18 has none by default)', async () => {
  const webcrypto = require('../lib/webcrypto');
  assert.equal(typeof globalThis.crypto, 'object');
  assert.equal(webcrypto, globalThis.crypto);
  assert.equal(typeof globalThis.crypto.subtle.digest, 'function');
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode('abc')
  );
  assert.equal(
    Buffer.from(digest).toString('hex'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  );
});

// --- lib/headers -----------------------------------------------------------

test('fromNats: MsgHdrs -> plain object, one value a string, several an array, "__proto__" an own key', () => {
  const h = natsHeaders();
  h.set('X-One', 'a');
  h.append('X-Multi', '1');
  h.append('X-Multi', '2');
  h.set('__proto__', 'p');
  const obj = fromNats(h);
  assert.equal(Object.getPrototypeOf(obj), Object.prototype);
  assert.deepEqual(
    obj,
    Object.fromEntries([
      ['X-One', 'a'],
      ['X-Multi', ['1', '2']],
      ['__proto__', 'p'],
    ])
  );
});

test('fromNats: the plain {name: values[]} record of object-store watch/list entries', () => {
  assert.deepEqual(
    fromNats({ 'content-type': ['text/plain'], 'X-Multi': ['1', '2'] }),
    { 'content-type': 'text/plain', 'X-Multi': ['1', '2'] }
  );
  assert.deepEqual(fromNats(undefined), {});
});

test('toNats: own keys only, array values as several values, nothing to send -> undefined', () => {
  const input = JSON.parse('{"X-One":1,"X-Multi":["a","b"],"__proto__":"p"}');
  const h = toNats(input);
  assert.equal(h.get('X-One'), '1');
  assert.deepEqual(h.values('X-Multi'), ['a', 'b']);
  assert.equal(h.get('__proto__'), 'p');
  assert.equal(toNats(Object.create({ inherited: 'x' })), undefined);
  assert.equal(toNats({}), undefined);
  assert.equal(toNats(undefined), undefined);
  assert.equal(toNats('not an object'), undefined);
});

test('toNats: empty arrays send nothing; other keys are kept', () => {
  assert.equal(toNats({ 'X-Empty': [] }), undefined);
  const h = toNats({ 'X-Empty': [], 'X-Kept': 'v' });
  assert.deepEqual([...h], [['X-Kept', ['v']]]);
});

test('toNats: invalid header names and CR/LF in values throw instead of being sent', () => {
  assert.throws(() => toNats({ 'bad name': 'v' }), /not a valid character/);
  assert.throws(() => toNats({ 'a:b': 'v' }), /not a valid character/);
  assert.throws(
    () => toNats({ 'X-Safe': 'a\r\nX-Injected: yes' }),
    /cannot contain \\r or \\n/
  );
});

test('objectInfo: exactly the documented fields, never the client internals', () => {
  const info = objectInfo({
    name: 'a.txt',
    bucket: 'b',
    nuid: 'N',
    size: 5,
    chunks: 1,
    digest: 'SHA-256=x',
    mtime: '2026-01-01T00:00:00Z',
    revision: 7,
    options: { max_chunk_size: 131072 },
    metadata: { k: 'v' },
    headers: { 'content-type': ['text/plain'] },
    info: { leaked: true },
    hdrs: { leaked: true },
  });
  assert.deepEqual(info, {
    name: 'a.txt',
    description: undefined,
    bucket: 'b',
    nuid: 'N',
    size: 5,
    chunks: 1,
    digest: 'SHA-256=x',
    mtime: '2026-01-01T00:00:00Z',
    deleted: false,
    revision: 7,
    options: { max_chunk_size: 131072 },
    metadata: { k: 'v' },
    headers: { 'content-type': 'text/plain' },
  });
  assert.equal(objectInfo({ name: 'gone', deleted: true }).deleted, true);
});

test('objectInfo: reads getter-backed ObjectInfo fields that a spread would miss', () => {
  const h = natsHeaders();
  h.set('content-type', 'text/plain');
  class GetterInfo {
    #raw = { name: 'a.txt', size: 2, chunks: 1, bucket: 'b', deleted: false };
    get name() {
      return this.#raw.name;
    }
    get size() {
      return this.#raw.size;
    }
    get chunks() {
      return this.#raw.chunks;
    }
    get bucket() {
      return this.#raw.bucket;
    }
    get deleted() {
      return this.#raw.deleted;
    }
    get headers() {
      return h;
    }
  }
  const info = objectInfo(new GetterInfo());
  assert.equal(info.name, 'a.txt');
  assert.equal(info.size, 2);
  assert.equal(info.chunks, 1);
  assert.equal(info.bucket, 'b');
  assert.equal(info.deleted, false);
  assert.deepEqual(info.headers, { 'content-type': 'text/plain' });
});

// --- lib/once ----------------------------------------------------------------

test('once: concurrent callers share one open, later callers get the cached result', async () => {
  let opens = 0;
  const get = once(async () => {
    opens++;
    await new Promise(resolve => setTimeout(resolve, 10));
    return { store: opens };
  });
  const results = await Promise.all([get(), get(), get()]);
  assert.equal(opens, 1);
  assert.ok(results.every(r => r === results[0]));
  assert.equal(await get(), results[0]);
  assert.equal(opens, 1);
});

test('once: a failed open is not cached, the next call opens again', async () => {
  let opens = 0;
  const get = once(async () => {
    opens++;
    if (opens === 1) throw new Error('bucket not ready');
    return 'store';
  });
  await assert.rejects(get(), /bucket not ready/);
  assert.equal(await get(), 'store');
  assert.equal(opens, 2);
});

test('once: reset() forgets the result, and a stale failure cannot clear a newer open', async () => {
  let opens = 0;
  let failFirst;
  const get = once(
    () =>
      new Promise((resolve, reject) => {
        opens++;
        if (opens === 1) failFirst = reject;
        else resolve(`store${opens}`);
      })
  );
  const first = get();
  get.reset();
  const second = get();
  failFirst(new Error('late failure'));
  await assert.rejects(first, /late failure/);
  assert.equal(await second, 'store2');
  assert.equal(await get(), 'store2', 'the late failure kept the newer open');
  assert.equal(opens, 2);
});

// --- lib/operation -------------------------------------------------------------

test('requestedOperation: lower-case requests pass, upper-case result labels and non-strings do not', () => {
  for (const op of ['get', 'bucket-create', 'get-message', 'Get', 'gte']) {
    assert.equal(requestedOperation({ operation: op }), op, op);
  }
  for (const op of ['GET', 'PUT', 'DEL', 'LIST', 'WATCH', 'BUCKET-LIST']) {
    assert.equal(requestedOperation({ operation: op }), undefined, op);
  }
  for (const op of [undefined, null, '', 42, {}, ['get']]) {
    assert.equal(requestedOperation({ operation: op }), undefined, String(op));
  }
});
