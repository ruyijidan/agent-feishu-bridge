import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Bridge } from '../src/bridge.mjs';

class FakeCodex extends EventEmitter {
  constructor() {
    super();
    this.calls = [];
    this.count = 0;
    this.routed = new Set();
  }
  isRoutedThread(id) { return this.routed.has(id); }
  async call(method, params) {
    this.calls.push({ method, params });
    if (method === 'thread/start') return { thread: { id: `thread-${++this.count}` } };
    if (method === 'thread/resume') return { thread: { id: params.threadId, status: { type: 'idle' } } };
    if (method === 'turn/start') return { turn: { id: `turn-${this.count}-${this.calls.length}` } };
    if (method === 'thread/turns/list') return this.nativeTurns || { data: [], nextCursor: null };
    return {};
  }
  respond() {}
  reject() {}
}

function setupGroups(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-groups-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, 'bridge.json'),
    JSON.stringify({ owner: { openId: 'ou_owner', chatId: 'dm' }, chats: {}, seen: {} })
  );
  const codex = new FakeCodex();
  const texts = [];
  const cards = [];
  const patches = [];
  let seq = 0;
  const bridge = new Bridge({
    codex,
    stateDir: dir,
    botId: 'ou_bot',
    log: () => {},
    send: async (chat, text, uuid, options) => {
      const id = `msg_txt_${++seq}`;
      texts.push({ id, chat, text, uuid, options });
      return id;
    },
    sendCard: async (chat, card, uuid, options) => {
      const id = `msg_card_${++seq}`;
      cards.push({ id, chat, card, uuid, options });
      return id;
    },
    patchCard: async (messageId, card) => {
      patches.push({ messageId, card });
    },
  });
  let msgSeq = 0;
  const msg = (text, { chat = 'dm', chatType = 'p2p', sender = 'ou_owner', mentionBot = false, rootId = null, id = null } = {}) => ({
    sender: { sender_type: 'user', sender_id: { open_id: sender } },
    message: {
      message_id: id || `m_${++msgSeq}`,
      chat_id: chat,
      chat_type: chatType,
      message_type: 'text',
      content: JSON.stringify({ text: mentionBot ? `@_user_1 ${text}` : text }),
      mentions: mentionBot ? [{ key: '@_user_1', id: { open_id: 'ou_bot' } }] : [],
      ...(rootId ? { root_id: rootId } : {}),
      create_time: String(Date.now()),
    },
  });
  return { bridge, codex, texts, cards, patches, msg, dir };
}

test('Scheme 1 Topic Group: one topic per isolated task with in-thread cards and zero-@ follow-ups', async t => {
  const { bridge, codex, texts, cards, patches, msg } = setupGroups(t);
  // Pre-create an existing DM session to verify cross-binding too
  const gemini = bridge.createSession('dm', 'Gemini网页版');
  gemini.id = 'gemini-dev';
  bridge.sessions.dm['gemini-dev'] = gemini;
  delete bridge.sessions.dm.default;
  gemini.threadId = 'thread-gemini-shared';
  bridge.select('dm', gemini);

  // Enable topic mode in a topic group (requires @bot first time)
  await bridge.receive(msg('开启话题模式', { chat: 'grp_topic', chatType: 'group', mentionBot: true, id: 'setup_root' }));
  assert.match(texts.at(-1).text, /已开启「话题群模式」/);
  assert.equal(texts.at(-1).options?.replyTo, 'setup_root');
  assert.equal(texts.at(-1).options?.replyInThread, true);

  // Non-owner messages are still strictly ignored even with autoReply enabled!
  await bridge.receive(msg('我是路人', { chat: 'grp_topic', chatType: 'group', sender: 'ou_stranger', id: 'stranger_topic' }));
  assert.equal(cards.length, 0);

  // Topic 1: Owner starts a new top-level topic WITHOUT @bot -> auto-creates dedicated session & replies in-thread!
  await bridge.receive(msg('重构构建脚本', { chat: 'grp_topic', chatType: 'group', id: 'topic_1' }));
  assert.equal(cards.length, 1);
  assert.equal(cards[0].chat, 'grp_topic');
  assert.equal(cards[0].options?.replyTo, 'topic_1');
  assert.equal(cards[0].options?.replyInThread, true);
  assert.equal(cards[0].card.header.template, 'blue');
  const t1Thread = codex.calls.at(-1).params.threadId;

  // Topic 2: Owner opens a second topic bound to existing DM session "gemini-dev"
  await bridge.receive(msg('gemini-dev 看下 GPU', { chat: 'grp_topic', chatType: 'group', id: 'topic_2' }));
  assert.equal(cards.length, 2);
  assert.equal(cards[1].options?.replyTo, 'topic_2');
  assert.equal(cards[1].options?.replyInThread, true);
  assert.equal(codex.calls.at(-1).params.threadId, 'thread-gemini-shared');
  assert.equal(codex.calls.at(-1).params.input[0].text, '看下 GPU');

  // Complete Topic 1 -> because Topic 1's card is STILL at bottom of Topic 1 stream, fast completion flips it in-place to green!
  await bridge.onNotification({ method: 'item/completed', params: { threadId: t1Thread, item: { type: 'agentMessage', phase: 'final_answer', text: '重构完成' } } });
  await bridge.onNotification({ method: 'turn/completed', params: { threadId: t1Thread, turn: { status: 'completed' } } });
  assert.equal(patches.at(-1).messageId, cards[0].id);
  assert.equal(patches.at(-1).card.header.template, 'green');

  // Follow-up reply inside Topic 2 (root_id = 'topic_2', NO @bot, NO prefix) routes straight to thread-gemini-shared!
  await bridge.onNotification({ method: 'turn/completed', params: { threadId: 'thread-gemini-shared', turn: { status: 'completed' } } });
  await bridge.receive(msg('继续查磁盘', { chat: 'grp_topic', chatType: 'group', rootId: 'topic_2', id: 'topic_2_r2' }));
  assert.equal(codex.calls.at(-1).params.threadId, 'thread-gemini-shared');
  assert.equal(codex.calls.at(-1).params.input[0].text, '继续查磁盘');
  assert.equal(cards.at(-1).options?.replyTo, 'topic_2');
});

test('Scheme 2 Dedicated Group: 1:1 binding, zero-@ input, isolated cards, and native AGY reply routing', async t => {
  const { bridge, codex, texts, cards, msg } = setupGroups(t);
  const agy = bridge.createSession('dm', '本地AGY');
  agy.id = 'agy-dev';
  bridge.sessions.dm['agy-dev'] = agy;
  delete bridge.sessions.dm.default;
  agy.threadId = 'thread-agy-1';
  codex.routed.add('thread-agy-1');
  bridge.select('dm', agy);

  // Bind dedicated group to existing DM session "agy-dev"
  await bridge.receive(msg('绑定群 agy-dev', { chat: 'grp_agy', chatType: 'group', mentionBot: true }));
  assert.match(texts.at(-1).text, /已绑定为【本地AGY · agy-dev】专属群/);

  // Owner sends directly in dedicated group WITHOUT @bot -> routes to thread-agy-1 and sends card to grp_agy (NOT dm!)
  await bridge.receive(msg('检查测试', { chat: 'grp_agy', chatType: 'group' }));
  assert.equal(codex.calls.at(-1).params.threadId, 'thread-agy-1');
  assert.equal(cards.at(-1).chat, 'grp_agy');
  assert.equal(cards.at(-1).options, undefined);

  // Native terminal progress/reply for agy-dev automatically routes to the bound dedicated group grp_agy!
  bridge.nativeReplies['agy-dev'] = { threadId: 'thread-agy-1', turnId: 'turn-0' };
  codex.nativeTurns = {
    data: [
      { id: 'turn-1', status: 'completed', completedAt: 1700000000, items: [{ type: 'agentMessage', phase: 'final_answer', text: '原生终端已完成' }] },
      { id: 'turn-0', status: 'completed', completedAt: 1699999900, items: [] },
    ],
    nextCursor: null,
  };
  await bridge.pollNativeReplies();
  assert.equal(cards.at(-1).chat, 'grp_agy');
  assert.equal(cards.at(-1).card.header.template, 'green');
  assert.ok(JSON.stringify(cards.at(-1).card).includes('原生终端已完成'));

  // Unbinding restores @bot requirement
  await bridge.receive(msg('解绑群', { chat: 'grp_agy', chatType: 'group' }));
  assert.match(texts.at(-1).text, /已解除本群绑定/);
  const beforeCalls = codex.calls.length;
  await bridge.receive(msg('这条没有@应该被忽略', { chat: 'grp_agy', chatType: 'group' }));
  assert.equal(codex.calls.length, beforeCalls);
});

test('Gemini Topic Group: concurrent prefixed topics, titleBound sync, and auto-created web topics', async t => {
  const { bridge, codex, cards, msg } = setupGroups(t);
  codex.routed.add('gdev:control');
  const gdevEvents = [];
  const boundTopics = [];
  const ackedIds = [];
  const origCall = codex.call.bind(codex);
  codex.call = async (method, params = {}) => {
    if (method === 'gdev/events/poll') return { events: [...gdevEvents] };
    if (method === 'gdev/events/ack') {
      ackedIds.push(...(params.eventIds || []));
      for (const id of params.eventIds || []) {
        const idx = gdevEvents.findIndex(e => e.id === id);
        if (idx >= 0) gdevEvents.splice(idx, 1);
      }
      return { remaining: gdevEvents.length };
    }
    if (method === 'gdev/bindTopic') {
      boundTopics.push({ threadId: params.threadId, geminiTitle: params.geminiTitle });
      return { ok: true };
    }
    return origCall(method, params);
  };

  bridge.bindGroup({ chatId: 'grp_gemini', mode: 'topic', defaultThreadPrefix: 'gdev:' });

  // Open two concurrent Gemini topics directly in grp_gemini
  await bridge.receive(msg('分析磁盘占用', { chat: 'grp_gemini', chatType: 'group', id: 'g_top_1' }));
  await bridge.receive(msg('检查显存日志', { chat: 'grp_gemini', chatType: 'group', id: 'g_top_2' }));
  const starts = codex.calls.filter(c => c.method === 'turn/start');
  assert.equal(starts.length, 2);
  assert.equal(starts[0].params.threadId, 'gdev:g_top_1');
  assert.equal(starts[1].params.threadId, 'gdev:g_top_2');
  assert.equal(cards[0].options?.replyTo, 'g_top_1');
  assert.equal(cards[1].options?.replyTo, 'g_top_2');

  // Relay binds real Gemini title for Topic 1
  await bridge.onNotification({ method: 'gdev/titleBound', params: { threadId: 'gdev:g_top_1', geminiTitle: '磁盘空间深度分析' } });
  const top1Ref = bridge.groupBindings.grp_gemini.topics.g_top_1;
  assert.equal(bridge.sessions.grp_gemini[top1Ref.sessionId].name, '磁盘空间深度分析');

  // A brand-new web/Gemini.app task finishes -> pollGdevTopicEvents auto-creates a new top-level topic and binds it!
  gdevEvents.push({
    id: 'evt-web-1',
    type: 'reply',
    threadId: null,
    geminiTitle: '网页任务-模型推理加速',
    modelLabel: 'Carbon 高',
    userPrompt: '如何导出 TensorRT',
    answer: '使用 trtexec FP16 导出即可。',
  });
  await bridge.pollGdevTopicEvents();
  assert.deepEqual(ackedIds, ['evt-web-1']);
  const webCard = cards.at(-1);
  assert.equal(webCard.chat, 'grp_gemini');
  assert.equal(webCard.options, undefined); // top-level new topic!
  assert.match(webCard.card.header.title.content, /网页任务-模型推理加速/);
  assert.equal(boundTopics.length, 1);
  assert.equal(boundTopics[0].threadId, `gdev:${webCard.id}`);
  assert.equal(boundTopics[0].geminiTitle, '网页任务-模型推理加速');

  // A follow-up reply from web for the same conversation routes INSIDE the existing topic!
  gdevEvents.push({
    id: 'evt-web-2',
    type: 'reply',
    threadId: `gdev:${webCard.id}`,
    geminiTitle: '网页任务-模型推理加速',
    modelLabel: 'Carbon 高',
    userPrompt: '再看下延迟',
    answer: '实测 12ms / frame。',
  });
  await bridge.pollGdevTopicEvents();
  const followCard = cards.at(-1);
  assert.equal(followCard.options?.replyTo, webCard.id);
  assert.equal(followCard.options?.replyInThread, true);
});

test('Gemini Topic Group with sendPost: opens clean post root, persists binding before in-thread @owner card, and preserves 🔧 binding', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-topic-post-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, 'bridge.json'),
    JSON.stringify({ owner: { openId: 'ou_owner', chatId: 'dm' }, chats: {}, seen: {} })
  );
  const codex = new FakeCodex();
  codex.routed.add('gdev:control');
  const gdevEvents = [];
  const boundTopics = [];
  const posts = [];
  const cards = [];
  let seq = 0;
  let topicPersistedBeforeCard = false;

  const origCall = codex.call.bind(codex);
  codex.call = async (method, params = {}) => {
    if (method === 'gdev/events/poll') return { events: [...gdevEvents] };
    if (method === 'gdev/events/ack') {
      for (const id of params.eventIds || []) {
        const idx = gdevEvents.findIndex(e => e.id === id);
        if (idx >= 0) gdevEvents.splice(idx, 1);
      }
      return { remaining: gdevEvents.length };
    }
    if (method === 'gdev/bindTopic') {
      boundTopics.push(params);
      return { ok: true };
    }
    return origCall(method, params);
  };

  const bridge = new Bridge({
    codex,
    stateDir: dir,
    secrets: ['TOP_SECRET_KEY'],
    botId: 'ou_bot',
    log: () => {},
    send: async () => `msg_txt_${++seq}`,
    sendPost: async (chat, post, uuid, options) => {
      const id = `msg_post_${++seq}`;
      posts.push({ id, chat, post, uuid, options });
      return id;
    },
    sendCard: async (chat, card, uuid, options) => {
      const id = `msg_card_${++seq}`;
      const savedDisk = JSON.parse(fs.readFileSync(path.join(dir, 'bridge.json'), 'utf8'));
      if (posts[0] && savedDisk.groupBindings?.grp_gemini?.topics?.[posts[0].id]?.convId === 'c_conv_001') {
        topicPersistedBeforeCard = true;
      }
      cards.push({ id, chat, card, uuid, options });
      return id;
    },
    patchCard: async () => {},
  });

  bridge.bindGroup({ chatId: 'grp_gemini', mode: 'topic', defaultThreadPrefix: 'gdev:' });

  gdevEvents.push({
    id: 'evt-post-1',
    type: 'reply',
    threadId: null,
    convId: 'c_conv_001',
    geminiTitle: '🔧 访问开发设备',
    modelLabel: 'Carbon 高',
    userPrompt: '### 检查 SSH 连通性',
    answer: '### **通道结果**\n| 项目 | 状态 |\n| --- | --- |\n| `ssh` | **已连通** TOP_SECRET_KEY |',
  });

  await bridge.pollGdevTopicEvents();

  assert.equal(posts.length, 1);
  assert.equal(posts[0].chat, 'grp_gemini');
  assert.equal(posts[0].options, undefined);
  assert.equal(posts[0].post.zh_cn.title, '访问开发设备');
  assert.ok(JSON.stringify(posts[0].post).includes('🔧 '));

  assert.equal(topicPersistedBeforeCard, true);
  assert.equal(boundTopics.length, 1);
  assert.equal(boundTopics[0].threadId, `gdev:${posts[0].id}`);
  assert.equal(boundTopics[0].convId, 'c_conv_001');
  assert.equal(boundTopics[0].geminiTitle, '🔧 访问开发设备');

  assert.equal(cards.length, 1);
  assert.equal(cards[0].options?.replyTo, posts[0].id);
  assert.equal(cards[0].options?.replyInThread, true);
  assert.equal(cards[0].card.header.title.content, '访问开发设备');
  assert.ok(cards[0].card.body.elements[0].content.includes('<at id="ou_owner"></at>'));
  assert.ok(cards[0].card.body.elements.at(-1).content.includes('🔧 '));

  const summary = cards[0].card.config?.summary?.content || '';
  assert.ok(summary.startsWith('通道结果 项目 状态 ssh 已连通'));
  assert.ok(!summary.includes('TOP_SECRET_KEY'));
  assert.ok(!summary.includes('###'));
  assert.ok(!summary.includes('|'));

  // Follow-up reply for same convId routes in-thread to posts[0].id without opening a new post
  gdevEvents.push({
    id: 'evt-post-2',
    type: 'reply',
    threadId: null,
    convId: 'c_conv_001',
    geminiTitle: '🔧 访问开发设备',
    modelLabel: 'Carbon 高',
    userPrompt: '继续检查磁盘',
    answer: '磁盘剩余空间充足。',
  });
  await bridge.pollGdevTopicEvents();
  assert.equal(posts.length, 1);
  assert.equal(cards.length, 2);
  assert.equal(cards[1].options?.replyTo, posts[0].id);
  assert.equal(cards[1].options?.replyInThread, true);

  // Different convId with identical title must NOT hijack posts[0] — must create its own 1:1 topic
  gdevEvents.push({
    id: 'evt-post-3',
    type: 'reply',
    threadId: null,
    convId: 'c_conv_002',
    geminiTitle: '🔧 访问开发设备',
    modelLabel: 'Carbon 高',
    userPrompt: '新对话测试',
    answer: '这是第二个独立对话的回复。',
  });
  await bridge.pollGdevTopicEvents();
  assert.equal(posts.length, 2);
  assert.equal(cards.length, 3);
  assert.equal(cards[2].options?.replyTo, posts[1].id);
  assert.notEqual(posts[1].id, posts[0].id);

  // Renamed title for c_conv_001 still routes to posts[0] and syncs stored title
  gdevEvents.push({
    id: 'evt-post-4',
    type: 'reply',
    threadId: null,
    convId: 'c_conv_001',
    geminiTitle: '🔧 访问开发设备-续',
    modelLabel: 'Carbon 高',
    userPrompt: '继续',
    answer: '已同步最新标题。',
  });
  await bridge.pollGdevTopicEvents();
  assert.equal(posts.length, 2);
  assert.equal(cards.length, 4);
  assert.equal(cards[3].options?.replyTo, posts[0].id);
  assert.equal(bridge.groupBindings.grp_gemini.topics[posts[0].id].geminiTitle, '🔧 访问开发设备-续');
});

test('gdev topic guards clean topic titles against temporary prompt snippets and trusts explicit threadId rebinds', async () => {
  const { isTemporaryTopicTitle, sanitizeTopicTitle } = await import('../src/cards.mjs');
  assert.equal(isTemporaryTopicTitle('🔧 小米8性能测试规划'), false);
  assert.equal(isTemporaryTopicTitle('🔧 @Server36 这是从原对话「小米8性能测试规划（旧归档）」完整无损迁移过来的续跑对话…'), true);
  assert.equal(isTemporaryTopicTitle('请按需使用 Server36 的工具处理以下请求：检查状态'), true);
  const cleaned = sanitizeTopicTitle('🔧 @Server36 这是从原对话「小米8性能测试规划（旧归档）」完整无损迁移过来的续跑对话…');
  assert.ok(cleaned.startsWith('🔧 '));
  assert.ok(!cleaned.includes('@Server36'));
  assert.ok(cleaned.length <= 32);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-gdev-title-guard-'));
  const posts = [];
  const cards = [];
  const gdevEvents = [];
  const codex = {
    on() {},
    isRoutedThread: () => true,
    call: async (method, params) => {
      if (method === 'gdev/events/poll') return { events: gdevEvents.splice(0) };
      if (method === 'gdev/events/ack' || method === 'gdev/bindTopic') return { ok: true };
      return {};
    },
  };
  const bridge = new Bridge({
    codex,
    send: async () => [],
    sendCard: async (chat, card, uuid, options) => {
      const id = `om_card_${cards.length + 1}`;
      cards.push({ id, chat, card, options });
      return id;
    },
    sendPost: async (chat, post, uuid, options) => {
      const id = `om_post_${posts.length + 1}`;
      posts.push({ id, chat, post, options });
      return id;
    },
    stateDir: dir,
    botId: 'bot_1',
    log: () => {},
  });
  bridge.state.owner = { openId: 'ou_owner' };
  bridge.bindGroup({ chatId: 'grp_gemini', mode: 'topic', defaultThreadPrefix: 'gdev:' });
  bridge.groupBindings.grp_gemini.topics.om_existing_root = {
    sourceChat: 'grp_gemini', sessionId: 'sess_orig', geminiTitle: '🔧 小米8性能测试规划', convId: 'c_old_conv',
  };
  bridge.sessions.grp_gemini = {
    sess_orig: { id: 'sess_orig', name: '🔧 小米8性能测试规划', threadId: 'gdev:om_existing_root' },
  };

  // 1. Rebound event carrying existing threadId + new convId + temporary prompt snippet:
  //    must route to om_existing_root, update convId to c_new_conv, NOT spawn a duplicate topic, and NOT overwrite clean title!
  gdevEvents.push({
    id: 'evt-rebind-1',
    type: 'reply',
    threadId: 'gdev:om_existing_root',
    convId: 'c_new_conv',
    geminiTitle: '🔧 @Server36 这是从原对话「小米8性能测试规划（旧归档）」完整无损迁移过来的续跑对话…',
    modelLabel: 'Carbon 高',
    userPrompt: '继续',
    answer: '新对话已接管完成。',
  });
  await bridge.pollGdevTopicEvents();
  assert.equal(posts.length, 0);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].options?.replyTo, 'om_existing_root');
  assert.equal(bridge.groupBindings.grp_gemini.topics.om_existing_root.convId, 'c_new_conv');
  assert.equal(bridge.groupBindings.grp_gemini.topics.om_existing_root.geminiTitle, '🔧 小米8性能测试规划');
  assert.equal(bridge.sessions.grp_gemini.sess_orig.name, '🔧 小米8性能测试规划');

  // 2. gdev/titleBound with temporary snippet must NOT overwrite clean name
  await bridge.onNotification({
    method: 'gdev/titleBound',
    params: { threadId: 'gdev:om_existing_root', geminiTitle: '🔧 @Server36 超长临时首句标题这是从原对话完整迁移过来的内容…' },
  });
  assert.equal(bridge.sessions.grp_gemini.sess_orig.name, '🔧 小米8性能测试规划');

  // 3. Brand-new unbound event with temporary prompt snippet must sanitize Feishu root post title
  gdevEvents.push({
    id: 'evt-new-temp-1',
    type: 'reply',
    threadId: null,
    convId: 'c_brand_new',
    geminiTitle: '🔧 @Server36 请帮我分析最新的抖音安装包并对比模型变化情况不要漏掉任何细节…',
    modelLabel: 'Carbon 高',
    userPrompt: '@Server36 请帮我分析',
    answer: '分析完成。',
  });
  await bridge.pollGdevTopicEvents();
  assert.equal(posts.length, 1);
  assert.ok(!posts[0].post.zh_cn.title.includes('@Server36'));
  assert.ok(posts[0].post.zh_cn.title.length <= 28);
});
