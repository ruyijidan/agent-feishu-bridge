import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Bridge } from '../src/bridge.mjs';
import { writePrivate } from '../src/config.mjs';

test('native completion polling recovers missed final replies in order and persists only delivered turns', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-replies-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const session = { id: 'chat-monitor', name: 'Mac monitor', threadId: 'mac-thread' };
  const checkpoint = { threadId: session.threadId, turnId: 'previous' };
  writePrivate(path.join(dir, 'bridge.json'), {
    owner: { chatId: 'dm' }, chats: {}, sessions: { dm: { [session.id]: session } }
  });
  writePrivate(path.join(dir, 'native-replies.json'), { [session.id]: checkpoint });
  const turn = id => ({
    id, status: 'completed', completedAt: 100,
    items: [
      { type: 'agentMessage', phase: 'commentary', text: 'progress' },
      { type: 'agentMessage', phase: 'final_answer', text: id }
    ]
  });
  const codex = new EventEmitter();
  codex.isRoutedThread = id => id === session.threadId;
  codex.call = async (_, { cursor }) => cursor
    ? { data: [turn('previous')], nextCursor: null }
    : { data: [{ id: 'active', completedAt: null }, turn('newest'), turn('missed')], nextCursor: 'next' };
  const delivered = [];
  const attempted = [];
  let fail = true;
  const bridge = new Bridge({ codex, stateDir: dir, log: () => {},
    send: async (chat, text, uuid) => {
      attempted.push(uuid);
      assert.equal(chat, 'dm');
      if (text.endsWith('newest') && fail) throw new Error('transient send failure');
      delivered.push(text);
    }
  });
  const run = { chat: 'dm', sessionId: session.id, threadId: session.threadId, turnId: 'newest', busy: true, finals: ['live copy'] };
  bridge.runtime.set('run', run);
  await bridge.onNotification({ method: 'turn/completed', params: { threadId: session.threadId, turn: turn('newest') } });
  assert.equal(run.busy, false);
  assert.equal(delivered.length, 0);
  await bridge.pollNativeReplies();
  assert.deepEqual(delivered, ['【Mac monitor · chat-monitor】\nmissed']);
  assert.equal(bridge.nativeReplies[session.id].turnId, 'missed');
  fail = false;
  await Promise.all([bridge.pollNativeReplies(), bridge.pollNativeReplies()]);
  await bridge.pollNativeReplies();
  assert.deepEqual(delivered, ['【Mac monitor · chat-monitor】\nmissed', '【Mac monitor · chat-monitor】\nnewest']);
  assert.equal(attempted.length, 3);
  assert.equal(attempted[1], attempted[2]);
  const fresh = new Bridge({ codex, stateDir: dir, send: async () => assert.fail('duplicate after restart') });
  await fresh.pollNativeReplies();
  assert.equal(fresh.nativeReplies[session.id].turnId, 'newest');
});
