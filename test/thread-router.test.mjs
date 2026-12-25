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
