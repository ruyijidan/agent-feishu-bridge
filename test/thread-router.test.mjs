import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ThreadRouter } from '../src/thread-router.mjs';

test('routes only the bound thread and isolates overlapping request IDs', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-thread-route-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const endpointFile = path.join(dir, 'endpoint');
  fs.writeFileSync(endpointFile, path.join(dir, 'mac-000000000001.sock') + '\n');
  const client = label => Object.assign(new EventEmitter(), {
    start: async () => {},
    call: async () => label,
    respond(id, value) { this.response = { id, value }; },
    close() {},
  });
  const primary = client('server');
  const mac = client('Mac');
  const router = new ThreadRouter(primary, { threadIds: ['local-thread', 'performance-thread'], endpointFile, createClient: () => mac });
  assert.equal(await router.call('thread/start', {}), 'server');
  assert.equal(await router.call('thread/read', { threadId: 'other-thread' }), 'server');
  assert.equal(await router.call('thread/read', { threadId: 'local-thread' }), 'Mac');

  assert.equal(await router.call('thread/read', { threadId: 'performance-thread' }), 'Mac');
  const received = [];
  router.on('notification', message => received.push(message.params.threadId));
  for (const threadId of ['local-thread', 'unbound', 'performance-thread']) {
    mac.emit('notification', { method: 'turn/completed', params: { threadId } });
  }
  assert.deepEqual(received, ['local-thread', 'performance-thread']);

  const requests = [];
  router.on('request', r => requests.push(r.id));
  primary.emit('request', { id: 7, params: { threadId: 'other-thread' } });
  mac.emit('request', { id: 7, params: { threadId: 'unbound' } });
  mac.emit('request', { id: 7, params: { threadId: 'local-thread' } });
  assert.deepEqual(requests, [7, 'mac:1']);
  router.respond(7, 'primary');
  router.respond('mac:1', 'bound');
  assert.deepEqual(primary.response, { id: 7, value: 'primary' });
  assert.deepEqual(mac.response, { id: 7, value: 'bound' });
});

test('routes dynamic threadPrefix threads to relay while keeping other threads on primary', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-thread-prefix-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const endpointFile = path.join(dir, 'endpoint');
  fs.writeFileSync(endpointFile, path.join(dir, 'gdev-000000000002.sock') + '\n');
  const client = label => Object.assign(new EventEmitter(), {
    start: async () => {},
    call: async () => label,
    respond() {},
    close() {},
  });
  const primary = client('codex');
  const relay = client('gdev-relay');
  const router = new ThreadRouter(primary, { routeName: 'gdev', threadIds: ['fixed-id'], threadPrefix: 'gdev:', endpointFile, createClient: () => relay });

  assert.equal(await router.call('thread/read', { threadId: 'other-thread' }), 'codex');
  assert.equal(await router.call('thread/read', { threadId: 'fixed-id' }), 'gdev-relay');
  assert.equal(await router.call('thread/read', { threadId: 'gdev:topic_1' }), 'gdev-relay');
  assert.equal(await router.call('gdev/events/poll', { threadId: 'gdev:control' }), 'gdev-relay');

  const received = [];
  router.on('notification', message => received.push(`${message.method}:${message.params.threadId}`));
  relay.emit('notification', { method: 'gdev/titleBound', params: { threadId: 'gdev:topic_1', geminiTitle: 'Disk Check' } });
  relay.emit('notification', { method: 'gdev/events/ready', params: { threadId: 'gdev:control' } });
  relay.emit('notification', { method: 'turn/completed', params: { threadId: 'unbound' } });
  assert.deepEqual(received, ['gdev/titleBound:gdev:topic_1', 'gdev/events/ready:gdev:control']);
});

test('missing relay unix socket rejects cleanly without uncaught readline error and recovers when socket comes back', async t => {
  const { Codex } = await import('../src/codex.mjs');
  const net = await import('node:net');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-missing-relay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sockPath = path.join(dir, 'mac-cd26acf2c633.sock');
  const endpointFile = path.join(dir, 'mac-thread.endpoint');
  fs.writeFileSync(endpointFile, `${sockPath}\n`);

  let uncaught = null;
  const onUncaught = err => { uncaught = err; };
  process.on('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));

  const primary = Object.assign(new EventEmitter(), {
    call: async () => 'primary-ok',
    respond() {},
    reject() {},
    close() {},
  });
  const router = new ThreadRouter(primary, {
    routeName: 'mac',
    threadIds: ['mac-thread-1'],
    endpointFile,
    cwd: dir,
  });
  t.after(() => router.close());

  await assert.rejects(
    () => router.call('thread/resume', { threadId: 'mac-thread-1' }, 3000),
    /mac 会话中继不可用.*ENOENT/
  );
  await new Promise(r => setTimeout(r, 30));
  assert.equal(uncaught, null);
  assert.equal(await router.call('thread/read', { threadId: 'local-thread' }), 'primary-ok');

  const server = net.createServer(conn => {
    conn.on('data', chunk => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && msg.method === 'initialize') {
          conn.write(JSON.stringify({ id: msg.id, result: { serverInfo: { name: 'fake-mac' } } }) + '\n');
        } else if (msg.id !== undefined && msg.method === 'thread/read') {
          conn.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'mac-thread-1', status: { type: 'idle' } } } }) + '\n');
        }
      }
    });
  });
  await new Promise(resolve => server.listen(sockPath, resolve));
  t.after(() => server.close());

  const recovered = await router.call('thread/read', { threadId: 'mac-thread-1' }, 3000);
  assert.equal(recovered.thread.status.type, 'idle');
  assert.equal(uncaught, null);
});

test('rotates away from half-open stale relay socket as soon as endpointFile points to a new socket', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-rotate-relay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sock1 = path.join(dir, 'mac-111111111111.sock');
  const sock2 = path.join(dir, 'mac-222222222222.sock');
  const endpointFile = path.join(dir, 'mac-thread.endpoint');
  fs.writeFileSync(endpointFile, `${sock1}\n`);

  const created = [];
  const makeFakeClient = socketPath => {
    const c = Object.assign(new EventEmitter(), {
      socketPath,
      closed: false,
      start: async () => {},
      call: async () => `from:${path.basename(socketPath)}`,
      respond() {},
      reject() {},
      close() {
        this.closed = true;
        this.emit('fatal', new Error('closed'));
      },
    });
    created.push(c);
    return c;
  };

  const primary = Object.assign(new EventEmitter(), { call: async () => 'primary', respond() {}, reject() {}, close() {} });
  const router = new ThreadRouter(primary, {
    routeName: 'mac',
    threadIds: ['mac-thread-1'],
    endpointFile,
    createClient: makeFakeClient,
  });

  const disconnected = [];
  router.on('threadDisconnected', tid => disconnected.push(tid));

  assert.equal(await router.call('thread/read', { threadId: 'mac-thread-1' }), 'from:mac-111111111111.sock');
  assert.equal(created.length, 1);

  // Relay reconnects over a new network and updates endpointFile while old socket stays half-open (no fatal emitted!)
  fs.writeFileSync(endpointFile, `${sock2}\n`);

  assert.equal(await router.call('thread/read', { threadId: 'mac-thread-1' }), 'from:mac-222222222222.sock');
  assert.equal(created.length, 2);
  assert.equal(created[0].closed, true);
  assert.equal(created[1].closed, false);
  assert.deepEqual(disconnected, ['mac-thread-1']);

  // Late fatal/notification from stale client must not clobber the active new client
  created[0].emit('fatal', new Error('late-eof'));
  assert.equal(await router.call('thread/read', { threadId: 'mac-thread-1' }), 'from:mac-222222222222.sock');
  assert.equal(created.length, 2);
});
