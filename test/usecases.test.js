'use strict';

// Use cases: each test is a small, realistic flow across several nodes, run
// against the real Node-RED and NATS stack. They check what a user of the
// flow would see, not one node's internals.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Kvm } = require('@nats-io/kv');
const { Objm } = require('@nats-io/obj');
const { jetstreamManager } = require('@nats-io/jetstream');
const {
  ensureStackUp,
  deployFlow,
  deleteFlow,
  triggerInject,
  connectComms,
  connectDirectNats,
  subscribeOnceMsg,
  serverNode,
} = require('./lib/harness');

let seq = 0;
const uid = base => `${base}${Date.now().toString(36)}${seq++}`;

async function checkStack(t) {
  const skipReason = await ensureStackUp();
  if (skipReason) {
    t.skip(skipReason);
    return false;
  }
  return true;
}

async function ignoreFailure(promise) {
  try {
    return await promise;
  } catch {
    return undefined;
  }
}

const debugNode = id => ({
  id,
  type: 'debug',
  z: 'FLOW',
  active: true,
  tosidebar: true,
  console: false,
  complete: 'true',
  wires: [],
});

const injectNode = (id, wireTo, props, extra = {}) => ({
  id,
  type: 'inject',
  z: 'FLOW',
  props,
  repeat: '',
  once: false,
  payload: '',
  payloadType: 'str',
  wires: [[wireTo]],
  ...extra,
});

const catchNode = (id, scope, wireTo) => ({
  id,
  type: 'catch',
  z: 'FLOW',
  scope,
  uncaught: false,
  wires: [[wireTo]],
});

// Fires an inject node and waits for the message it causes on a debug node.
async function step(comms, injectId, debugId, timeoutMs = 10000) {
  const out = comms.waitForDebug(debugId, timeoutMs);
  await triggerInject(injectId);
  return out;
}

async function waitUntil(check, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await ignoreFailure(check())) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

test('use case: a machine setting is changed, deleted and set again; the reader sees the value and the last three changes', async t => {
  if (!(await checkStack(t))) return;

  const id = uid('uc-config-');
  const bucket = `uc_config_${id.replace(/-/g, '_')}`;
  const srv = `${id}srv`;
  const writer = `${id}writer`;
  const written = `${id}written`;
  const reader = `${id}reader`;
  const read = `${id}read`;
  const readNow = `${id}readnow`;

  const kvConfig = {
    server: srv,
    bucket,
    history: 10,
    maxAge: 0,
    maxBytes: 0,
    maxValueSize: 0,
    compression: false,
    replicas: 1,
    storage: 'memory',
    debug: false,
  };
  const change = (name, props) =>
    injectNode(`${id}${name}`, writer, [
      { p: 'key', v: 'pump-1', vt: 'str' },
      ...props,
    ]);

  const nodes = [
    serverNode(srv),
    {
      id: writer,
      type: 'nats-suite-kv-put',
      z: 'FLOW',
      ...kvConfig,
      operation: 'put',
      keyFrom: 'msg',
      valueFrom: 'payload',
      stringifyJSON: true,
      wires: [[written]],
    },
    debugNode(written),
    {
      id: reader,
      type: 'nats-suite-kv-get',
      z: 'FLOW',
      ...kvConfig,
      mode: 'get',
      keyFrom: 'msg',
      key: '',
      includeHistory: true,
      historyLimit: 3,
      ignoreDeletes: true,
      parseJSON: true,
      wires: [[read]],
    },
    debugNode(read),
    change('set50', [{ p: 'payload', v: '{"setpoint":50}', vt: 'json' }]),
    change('set55', [{ p: 'payload', v: '{"setpoint":55}', vt: 'json' }]),
    change('set60', [{ p: 'payload', v: '{"setpoint":60}', vt: 'json' }]),
    change('delete', [{ p: 'operation', v: 'delete', vt: 'str' }]),
    change('set65', [{ p: 'payload', v: '{"setpoint":65}', vt: 'json' }]),
    injectNode(readNow, reader, [{ p: 'key', v: 'pump-1', vt: 'str' }]),
  ];

  const comms = connectComms();
  let flowId;
  try {
    await comms.ready;
    const connected = comms.waitForStatus(srv, d => d.fill === 'green', 20000);
    flowId = await deployFlow(nodes);
    await connected;

    for (const name of ['set50', 'set55', 'set60', 'delete', 'set65']) {
      await step(comms, `${id}${name}`, written);
    }

    const current = await step(comms, readNow, read);
    assert.deepEqual(current.payload, { setpoint: 65 });
    assert.deepEqual(
      current._history.map(h => [h.operation, h.value]),
      [
        ['PUT', { setpoint: 60 }],
        ['DEL', ''],
        ['PUT', { setpoint: 65 }],
      ],
      'the three most recent changes, oldest first'
    );
  } finally {
    if (flowId) await ignoreFailure(deleteFlow(flowId));
    comms.close();
    const nc = await connectDirectNats();
    await ignoreFailure(
      (async () => (await new Kvm(nc).open(bucket)).destroy())()
    );
    await ignoreFailure(nc.close());
  }
});

test('use case: a drop box downloads every uploaded document with its metadata, including updates, and ignores deletes', async t => {
  if (!(await checkStack(t))) return;

  const id = uid('uc-dropbox-');
  const bucket = `uc_dropbox_${id.replace(/-/g, '_')}`;
  const srv = `${id}srv`;
  const upload = `${id}upload`;
  const uploaded = `${id}uploaded`;
  const watch = `${id}watch`;
  const download = `${id}download`;
  const downloaded = `${id}downloaded`;

  const store = { server: srv, bucket, storage: 'memory', replicas: 1 };
  const nodes = [
    serverNode(srv),
    {
      id: upload,
      type: 'nats-suite-object-put',
      z: 'FLOW',
      ...store,
      operation: 'put',
      nameFrom: 'msg',
      dataFrom: 'payload',
      contentType: 'text/csv',
      wires: [[uploaded]],
    },
    debugNode(uploaded),
    {
      id: watch,
      type: 'nats-suite-object-get',
      z: 'FLOW',
      ...store,
      operation: 'watch',
      watchIgnoreDeletes: true,
      watchIncludeHistory: false,
      wires: [[download]],
    },
    // The watch event names the object; this node downloads it.
    {
      id: download,
      type: 'nats-suite-object-get',
      z: 'FLOW',
      ...store,
      nameFrom: 'msg',
      outputFormat: 'string',
      wires: [[downloaded]],
    },
    debugNode(downloaded),
    injectNode(`${id}v1`, upload, [
      { p: 'objectName', v: 'report.csv', vt: 'str' },
      { p: 'payload', v: 'month,revenue\njan,100\n', vt: 'str' },
      {
        p: 'metadata',
        v: '{"X-Uploaded-By":"alice","X-Tags":["finance","q4"]}',
        vt: 'json',
      },
    ]),
    injectNode(`${id}v2`, upload, [
      { p: 'objectName', v: 'report.csv', vt: 'str' },
      { p: 'payload', v: 'month,revenue\njan,100\nfeb,120\n', vt: 'str' },
      { p: 'metadata', v: '{"X-Uploaded-By":"bob"}', vt: 'json' },
    ]),
    injectNode(`${id}del`, upload, [
      { p: 'operation', v: 'delete', vt: 'str' },
      { p: 'objectName', v: 'report.csv', vt: 'str' },
    ]),
    injectNode(`${id}other`, upload, [
      { p: 'objectName', v: 'other.csv', vt: 'str' },
      { p: 'payload', v: 'a,b\n', vt: 'str' },
    ]),
  ];

  const comms = connectComms();
  let flowId;
  try {
    await comms.ready;
    const watching = comms.waitForStatus(
      watch,
      d => d.text === 'watching',
      20000
    );
    flowId = await deployFlow(nodes);
    await watching;

    const first = await step(comms, `${id}v1`, downloaded);
    assert.equal(first.operation, 'GET');
    assert.equal(first.objectName, 'report.csv');
    assert.equal(first.payload, 'month,revenue\njan,100\n');
    assert.equal(first.info.size, Buffer.byteLength(first.payload));
    assert.deepEqual(first.metadata, {
      'X-Uploaded-By': 'alice',
      'X-Tags': ['finance', 'q4'],
      'content-type': 'text/csv',
    });

    const update = await step(comms, `${id}v2`, downloaded);
    assert.equal(update.payload, 'month,revenue\njan,100\nfeb,120\n');
    assert.deepEqual(update.metadata, {
      'X-Uploaded-By': 'bob',
      'content-type': 'text/csv',
    });

    await step(comms, `${id}del`, uploaded);
    // A delete would reach the downloader first and fail there; the next
    // download must be the next upload.
    const next = await step(comms, `${id}other`, downloaded);
    assert.equal(next.objectName, 'other.csv');
    assert.equal(next.payload, 'a,b\n');
    assert.equal(next.error, undefined);
  } finally {
    if (flowId) await ignoreFailure(deleteFlow(flowId));
    comms.close();
    const nc = await connectDirectNats();
    await ignoreFailure(
      (async () => (await new Objm(nc).open(bucket)).destroy())()
    );
    await ignoreFailure(nc.close());
  }
});

test('use case: a relay flow forwards a request with its tracing headers intact and adds its own', async t => {
  if (!(await checkStack(t))) return;

  const id = uid('uc-relay-');
  const inbound = `uc.relay.in.${id}`;
  const outbound = `uc.relay.out.${id}`;
  const srv = `${id}srv`;
  const gateway = `${id}gateway`;
  const relayIn = `${id}relayin`;
  const relayOut = `${id}relayout`;

  const publishNode = (nodeId, subject, headers) => ({
    id: nodeId,
    type: 'nats-suite-publish',
    z: 'FLOW',
    server: srv,
    debug: false,
    mode: 'publish',
    dataformat: 'json',
    datapointid: subject,
    enableTopicOverride: false,
    enableHeaders: true,
    headers: JSON.stringify(headers),
    outputs: 0,
    wires: [],
  });

  const nodes = [
    serverNode(srv),
    publishNode(gateway, inbound, { 'X-Origin': 'gateway' }),
    {
      id: relayIn,
      type: 'nats-suite-subscribe',
      z: 'FLOW',
      server: srv,
      debug: false,
      dataformat: 'json',
      datapointid: inbound,
      subscriptionMode: 'static',
      queueGroup: '',
      wires: [[relayOut]],
    },
    publishNode(relayOut, outbound, { 'X-Hop': 'relay' }),
    injectNode(`${id}send`, gateway, [
      { p: 'payload', v: '{"order":42}', vt: 'json' },
      {
        p: 'headers',
        v: '{"traceparent":"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01","X-Tags":["a","b"],"__proto__":"p"}',
        vt: 'json',
      },
    ]),
  ];

  const comms = connectComms();
  const directNc = await connectDirectNats();
  let flowId;
  try {
    await comms.ready;
    const relayReady = comms.waitForStatus(
      relayIn,
      d => d.fill === 'green',
      15000
    );
    flowId = await deployFlow(nodes);
    await relayReady;

    const received = subscribeOnceMsg(directNc, outbound, 8000);
    await directNc.flush();
    await triggerInject(`${id}send`);
    const msg = await received;

    assert.deepEqual(JSON.parse(Buffer.from(msg.data).toString('utf8')), {
      order: 42,
    });
    // A Map compares by name and value, in any order.
    assert.deepEqual(
      new Map(msg.headers),
      new Map([
        ['X-Hop', ['relay']],
        ['X-Origin', ['gateway']],
        ['X-Tags', ['a', 'b']],
        ['__proto__', ['p']],
        [
          'traceparent',
          ['00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'],
        ],
      ])
    );
  } finally {
    if (flowId) await ignoreFailure(deleteFlow(flowId));
    comms.close();
    await ignoreFailure(directNc.close());
  }
});

test('use case: a bounded job queue rejects the job that does not fit, and accepts again after the queue is cleared', async t => {
  if (!(await checkStack(t))) return;

  const id = uid('uc-queue-');
  const streamName = `UC_QUEUE_${id.replace(/-/g, '_')}`;
  const subject = `uc.queue.${id}`;
  const srv = `${id}srv`;
  const queue = `${id}queue`;
  const accepted = `${id}accepted`;
  const rejected = `${id}rejected`;

  const job = n =>
    injectNode(`${id}job${n}`, queue, [
      { p: 'payload', v: `job-${n}`, vt: 'str' },
    ]);

  const nodes = [
    serverNode(srv),
    {
      id: queue,
      type: 'nats-suite-stream-publisher',
      z: 'FLOW',
      server: srv,
      streamName,
      subjectPattern: subject,
      defaultSubject: subject,
      retention: 'limits',
      maxMessages: 3,
      maxAge: '24h',
      maxBytes: -1,
      discard: 'new',
      duplicateWindow: '2m',
      storage: 'memory',
      replicas: 1,
      operation: 'publish',
      createOnInit: true,
      debug: false,
      wires: [[accepted]],
    },
    debugNode(accepted),
    catchNode(`${id}catch`, [queue], rejected),
    debugNode(rejected),
    job(1),
    job(2),
    job(3),
    job(4),
    job(5),
    injectNode(`${id}clear`, queue, [
      { p: 'operation', v: 'purge', vt: 'str' },
    ]),
  ];

  const comms = connectComms();
  const directNc = await connectDirectNats();
  let flowId;
  try {
    await comms.ready;
    const created = comms.waitForStatus(
      queue,
      d => d.text === `stream ${streamName} created`,
      15000
    );
    flowId = await deployFlow(nodes);
    await created;

    for (const n of [1, 2, 3]) {
      const ok = await step(comms, `${id}job${n}`, accepted);
      assert.equal(ok.payload, `job-${n}`, `job ${n} is accepted`);
    }

    const full = await step(comms, `${id}job4`, rejected);
    assert.equal(full.payload, 'job-4', 'Catch gets the rejected job');
    assert.match(full.error.message, /maximum messages exceeded/);

    const jsm = await jetstreamManager(directNc);
    assert.equal((await jsm.streams.info(streamName)).state.messages, 3);
    const stored = [];
    for (const seqNo of [1, 2, 3]) {
      const m = await jsm.streams.getMessage(streamName, { seq: seqNo });
      stored.push(m.string());
    }
    assert.deepEqual(stored, ['job-1', 'job-2', 'job-3'], 'no job was dropped');

    await step(comms, `${id}clear`, accepted);
    const again = await step(comms, `${id}job5`, accepted);
    assert.equal(again.payload, 'job-5', 'room again after clearing');
    assert.equal((await jsm.streams.info(streamName)).state.messages, 1);
  } finally {
    if (flowId) await ignoreFailure(deleteFlow(flowId));
    comms.close();
    await ignoreFailure(
      (async () =>
        (await jetstreamManager(directNc)).streams.delete(streamName))()
    );
    await ignoreFailure(directNc.close());
  }
});

test('use case: readings that arrive the moment the flow starts are all stored, with one bucket open', async t => {
  if (!(await checkStack(t))) return;

  const id = uid('uc-startup-');
  const bucket = `uc_startup_${id.replace(/-/g, '_')}`;
  const srv = `${id}srv`;
  const sensors = `${id}sensors`;
  const store = `${id}store`;
  const readings = 30;

  const nodes = [
    serverNode(srv),
    // Fires on deploy, while the connection may still be coming up.
    injectNode(sensors + 'tick', sensors, [{ p: 'payload' }], {
      once: true,
      onceDelay: 0.1,
    }),
    {
      id: sensors,
      type: 'function',
      z: 'FLOW',
      name: '',
      func: `for (let i = 0; i < ${readings}; i++) node.send({ key: 'sensor-' + i, payload: { celsius: 20 + i } });\nreturn null;`,
      outputs: 1,
      noerr: 0,
      initialize: '',
      finalize: '',
      libs: [],
      wires: [[store]],
    },
    {
      id: store,
      type: 'nats-suite-kv-put',
      z: 'FLOW',
      server: srv,
      bucket,
      history: 1,
      maxAge: 0,
      maxBytes: 0,
      maxValueSize: 0,
      compression: false,
      replicas: 1,
      storage: 'memory',
      operation: 'put',
      keyFrom: 'msg',
      valueFrom: 'payload',
      stringifyJSON: true,
      debug: false,
      wires: [[]],
    },
  ];

  const spyNc = await connectDirectNats();
  const creates = spyNc.subscribe(`$JS.API.STREAM.CREATE.KV_${bucket}`);
  let createCount = 0;
  const counting = (async () => {
    for await (const m of creates) {
      void m;
      createCount++;
    }
  })();
  await spyNc.flush();

  let flowId;
  try {
    flowId = await deployFlow(nodes);

    let kv;
    await waitUntil(
      async () => {
        kv ??= await new Kvm(spyNc).open(bucket);
        return (await kv.status()).values === readings;
      },
      15000,
      `${readings} readings in ${bucket}`
    );
    await spyNc.flush();

    assert.equal(createCount, 1, 'one bucket open for the whole burst');
    assert.deepEqual((await kv.get('sensor-7')).json(), { celsius: 27 });
  } finally {
    if (flowId) await ignoreFailure(deleteFlow(flowId));
    creates.unsubscribe();
    await counting;
    await ignoreFailure(
      (async () => (await new Kvm(spyNc).open(bucket)).destroy())()
    );
    await ignoreFailure(spyNc.close());
  }
});

// --- Chained nodes: the label a node writes into msg.operation ('GET',
// 'PUT', ...) reaches the next node with the msg. It must not be read there
// as that node's operation.

test('use case: a visit counter reads, increments, writes and reads back its value through chained KV nodes', async t => {
  if (!(await checkStack(t))) return;

  const id = uid('uc-counter-');
  const bucket = `uc_counter_${id.replace(/-/g, '_')}`;
  const srv = `${id}srv`;
  const read = `${id}read`;
  const increment = `${id}inc`;
  const write = `${id}write`;
  const readBack = `${id}readback`;
  const result = `${id}result`;

  const kvConfig = {
    server: srv,
    bucket,
    history: 1,
    maxAge: 0,
    maxBytes: 0,
    maxValueSize: 0,
    compression: false,
    replicas: 1,
    storage: 'memory',
    debug: false,
  };
  const kvGet = (nodeId, wireTo) => ({
    id: nodeId,
    type: 'nats-suite-kv-get',
    z: 'FLOW',
    ...kvConfig,
    mode: 'get',
    keyFrom: 'msg',
    key: '',
    includeHistory: false,
    historyLimit: 1,
    ignoreDeletes: true,
    parseJSON: true,
    wires: [[wireTo]],
  });

  const nodes = [
    serverNode(srv),
    injectNode(`${id}visit`, read, [{ p: 'key', v: 'visits', vt: 'str' }]),
    kvGet(read, increment),
    {
      id: increment,
      type: 'function',
      z: 'FLOW',
      name: '',
      func: 'msg.payload = (msg.payload || 0) + 1;\nreturn msg;',
      outputs: 1,
      noerr: 0,
      initialize: '',
      finalize: '',
      libs: [],
      wires: [[write]],
    },
    {
      id: write,
      type: 'nats-suite-kv-put',
      z: 'FLOW',
      ...kvConfig,
      operation: 'put',
      keyFrom: 'msg',
      valueFrom: 'payload',
      stringifyJSON: true,
      wires: [[readBack]],
    },
    kvGet(readBack, result),
    debugNode(result),
  ];

  const comms = connectComms();
  let flowId;
  try {
    await comms.ready;
    const connected = comms.waitForStatus(srv, d => d.fill === 'green', 20000);
    flowId = await deployFlow(nodes);
    await connected;

    for (const expected of [1, 2, 3]) {
      const visit = await step(comms, `${id}visit`, result);
      assert.equal(visit.payload, expected, `visit ${expected}`);
      assert.equal(visit.operation, 'GET');
    }
  } finally {
    if (flowId) await ignoreFailure(deleteFlow(flowId));
    comms.close();
    const nc = await connectDirectNats();
    await ignoreFailure(
      (async () => (await new Kvm(nc).open(bucket)).destroy())()
    );
    await ignoreFailure(nc.close());
  }
});

test('use case: every setting written to KV is also recorded in an audit stream', async t => {
  if (!(await checkStack(t))) return;

  const id = uid('uc-audit-');
  const bucket = `uc_audit_${id.replace(/-/g, '_')}`;
  const streamName = `UC_AUDIT_${id.replace(/-/g, '_')}`;
  const subject = `uc.audit.${id}`;
  const srv = `${id}srv`;
  const write = `${id}write`;
  const audit = `${id}audit`;
  const recorded = `${id}recorded`;

  const nodes = [
    serverNode(srv),
    injectNode(`${id}set`, write, [
      { p: 'key', v: 'pump-1', vt: 'str' },
      { p: 'payload', v: '{"setpoint":70}', vt: 'json' },
    ]),
    {
      id: write,
      type: 'nats-suite-kv-put',
      z: 'FLOW',
      server: srv,
      bucket,
      history: 1,
      maxAge: 0,
      maxBytes: 0,
      maxValueSize: 0,
      compression: false,
      replicas: 1,
      storage: 'memory',
      operation: 'put',
      keyFrom: 'msg',
      valueFrom: 'payload',
      stringifyJSON: true,
      debug: false,
      wires: [[audit]],
    },
    {
      id: audit,
      type: 'nats-suite-stream-publisher',
      z: 'FLOW',
      server: srv,
      streamName,
      subjectPattern: subject,
      defaultSubject: subject,
      retention: 'limits',
      maxMessages: -1,
      maxAge: '24h',
      maxBytes: -1,
      duplicateWindow: '2m',
      storage: 'memory',
      replicas: 1,
      operation: 'publish',
      createOnInit: true,
      debug: false,
      wires: [[recorded]],
    },
    debugNode(recorded),
  ];

  const comms = connectComms();
  const directNc = await connectDirectNats();
  let flowId;
  try {
    await comms.ready;
    const created = comms.waitForStatus(
      audit,
      d => d.text === `stream ${streamName} created`,
      15000
    );
    flowId = await deployFlow(nodes);
    await created;

    const done = await step(comms, `${id}set`, recorded);
    assert.equal(done.key, 'pump-1');

    const jsm = await jetstreamManager(directNc);
    const entry = await jsm.streams.getMessage(streamName, { seq: 1 });
    assert.deepEqual(entry.json(), { setpoint: 70 });
  } finally {
    if (flowId) await ignoreFailure(deleteFlow(flowId));
    comms.close();
    await ignoreFailure(
      (async () =>
        (await jetstreamManager(directNc)).streams.delete(streamName))()
    );
    await ignoreFailure(
      (async () => (await new Kvm(directNc).open(bucket)).destroy())()
    );
    await ignoreFailure(directNc.close());
  }
});

test("use case: after an upload, the next node runs its own configured operation (a listing), not the upload's label", async t => {
  if (!(await checkStack(t))) return;

  const id = uid('uc-uploadlist-');
  const bucket = `uc_uploadlist_${id.replace(/-/g, '_')}`;
  const srv = `${id}srv`;
  const upload = `${id}upload`;
  const list = `${id}list`;
  const listed = `${id}listed`;
  const store = { server: srv, bucket, storage: 'memory', replicas: 1 };

  const nodes = [
    serverNode(srv),
    injectNode(`${id}send`, upload, [
      { p: 'objectName', v: 'a.txt', vt: 'str' },
      { p: 'payload', v: 'a', vt: 'str' },
    ]),
    {
      id: upload,
      type: 'nats-suite-object-put',
      z: 'FLOW',
      ...store,
      operation: 'put',
      nameFrom: 'msg',
      dataFrom: 'payload',
      contentType: '',
      wires: [[list]],
    },
    {
      id: list,
      type: 'nats-suite-object-get',
      z: 'FLOW',
      ...store,
      operation: 'list',
      nameFrom: 'msg',
      outputFormat: 'string',
      wires: [[listed]],
    },
    debugNode(listed),
  ];

  const comms = connectComms();
  let flowId;
  try {
    await comms.ready;
    const connected = comms.waitForStatus(srv, d => d.fill === 'green', 20000);
    flowId = await deployFlow(nodes);
    await connected;

    const out = await step(comms, `${id}send`, listed);
    assert.equal(out.operation, 'LIST');
    assert.deepEqual(
      out.payload.map(o => o.name),
      ['a.txt']
    );
  } finally {
    if (flowId) await ignoreFailure(deleteFlow(flowId));
    comms.close();
    const nc = await connectDirectNats();
    await ignoreFailure(
      (async () => (await new Objm(nc).open(bucket)).destroy())()
    );
    await ignoreFailure(nc.close());
  }
});
