import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Bridge } from '../src/bridge.mjs';
import { buildTaskCard, buildTopicRootPost, extractCardHeaderTitle, extractPostTitle, normalizeFeishuMarkdown, summarizeCardBody } from '../src/cards.mjs';

class FakeCodex extends EventEmitter {
  constructor() {
    super();
    this.calls = [];
    this.count = 0;
  }
  async call(method, params) {
    this.calls.push({ method, params });
    if (method === 'thread/start') return { thread: { id: `thread-${++this.count}` } };
    if (method === 'thread/resume') return { thread: { id: params.threadId, status: { type: 'idle' } } };
    if (method === 'turn/start') return { turn: { id: `turn-${this.count}-${this.calls.length}` } };
    return {};
  }
  respond() {}
  reject() {}
}

function setupCards(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-cards-'));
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
    secrets: ['SUPER_SECRET_TOKEN'],
    log: () => {},
    send: async (chat, text, uuid) => {
      const id = `msg_txt_${++seq}`;
      texts.push({ id, chat, text, uuid });
      return id;
    },
    sendCard: async (chat, card, uuid) => {
      const id = `msg_card_${++seq}`;
      cards.push({ id, chat, card, uuid });
      return id;
    },
    patchCard: async (messageId, card) => {
      patches.push({ messageId, card });
    },
  });
  let msgSeq = 0;
  const message = (text, extra = {}) => ({
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: {
      message_id: extra.id || `u_${++msgSeq}`,
      chat_id: extra.chat || 'dm',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text }),
      create_time: String(Date.now()),
      ...extra,
    },
  });
  return { bridge, codex, texts, cards, patches, message, dir };
}

test('progress updates patch the running card in-place without sending new messages', async t => {
  const { bridge, codex, texts, cards, patches, message } = setupCards(t);
  await bridge.receive(message('跑长任务'));
  assert.equal(texts.length, 0);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].card.header.template, 'blue');
  const cardId = cards[0].id;
  const threadId = codex.calls.find(c => c.method === 'turn/start').params.threadId;

  // Simulate multiple commentary & tool progress updates (forcing lastProgress older than throttle)
  const run = bridge.runtimeForThread(threadId);
  run.lastProgress = 0;
  await bridge.onNotification({
    method: 'item/completed',
    params: { threadId, item: { type: 'agentMessage', phase: 'commentary', text: '正在扫描仓库 SUPER_SECRET_TOKEN' } },
  });
  run.lastProgress = 0;
  await bridge.onNotification({
    method: 'item/started',
    params: { threadId, item: { type: 'commandExecution' } },
  });

  // Still only 1 card message created; progress updates patched it in-place and redacted secrets!
  assert.equal(cards.length, 1);
  assert.equal(texts.length, 0);
  assert.equal(patches.length, 2);
  assert.equal(patches[0].messageId, cardId);
  assert.ok(!JSON.stringify(patches[0].card).includes('SUPER_SECRET_TOKEN'));
  assert.ok(JSON.stringify(patches[0].card).includes('[已隐藏密钥]'));
  assert.equal(patches[1].messageId, cardId);
  assert.ok(JSON.stringify(patches[1].card).includes('工具操作 1 次'));

  // Fast completion while card is still at bottom flips the same card to green (1 card total!)
  await bridge.onNotification({
    method: 'item/completed',
    params: { threadId, item: { type: 'agentMessage', phase: 'final_answer', text: '全部检查通过。' } },
  });
  await bridge.onNotification({
    method: 'turn/completed',
    params: { threadId, turn: { status: 'completed' } },
  });
  assert.equal(cards.length, 1);
  assert.equal(patches.at(-1).messageId, cardId);
  assert.equal(patches.at(-1).card.header.template, 'green');
  assert.ok(JSON.stringify(patches.at(-1).card).includes('全部检查通过。'));
});

test('concurrent or long tasks flip old card to compact summary and push 1 fresh final alert card', async t => {
  const { bridge, codex, cards, patches, message } = setupCards(t);
  await bridge.receive(message('新会话 任务A'));
  await bridge.receive(message('执行A'));
  const aCardId = cards[0].id;
  const aThread = codex.calls.at(-1).params.threadId;

  await bridge.receive(message('新会话 任务B'));
  await bridge.receive(message('执行B'));
  const bCardId = cards[1].id;
  assert.notEqual(aCardId, bCardId);

  // Now Task A finishes while Task B's card is below it -> A patches its old blue card AND pushes 1 green alert card!
  await bridge.onNotification({
    method: 'item/completed',
    params: { threadId: aThread, item: { type: 'agentMessage', phase: 'final_answer', text: '任务A最终交付结果' } },
  });
  await bridge.onNotification({
    method: 'turn/completed',
    params: { threadId: aThread, turn: { status: 'completed' } },
  });

  assert.equal(patches.at(-1).messageId, aCardId);
  assert.equal(patches.at(-1).card.header.template, 'green');
  assert.equal(cards.length, 3);
  assert.equal(cards[2].card.header.template, 'green');
  assert.ok(JSON.stringify(cards[2].card).includes('任务A最终交付结果'));

  // Quoting/replying to the green card routes straight back to Task A!
  const replyMsg = message('继续追问A', { parent_id: cards[2].id });
  await bridge.receive(replyMsg);
  assert.equal(codex.calls.at(-1).params.threadId, aThread);
});

test('failed turns always push a red alert card and extractCardHeaderTitle parses interactive cards', async t => {
  const { bridge, codex, cards, patches, message } = setupCards(t);
  await bridge.receive(message('触发失败'));
  const threadId = codex.calls.at(-1).params.threadId;
  await bridge.onNotification({
    method: 'turn/completed',
    params: { threadId, turn: { status: 'failed', error: { message: '编译失败 exit 2' } } },
  });
  assert.equal(patches.at(-1).card.header.template, 'red');
  assert.equal(cards.at(-1).card.header.template, 'red');
  assert.ok(JSON.stringify(cards.at(-1).card).includes('编译失败 exit 2'));

  const { card } = buildTaskCard({ label: '后端服务', sessionId: 'api01', status: 'completed', body: 'ok' });
  assert.equal(card.schema, '2.0');
  assert.equal(extractCardHeaderTitle(JSON.stringify(card)), '【后端服务 · api01】');
  assert.equal(extractCardHeaderTitle(JSON.stringify({ title: '【后端服务 · api01】', elements: [] })), '【后端服务 · api01】');
});

test('Card 2.0 preserves full file:// paths, headings, numbered lists, and inline code', () => {
  const input = [
    '对比视频：[demo.mp4](file:///Users/dev/Downloads/demo.mp4)',
    '日志摘要：[构建日志](file:///tmp/build.log#L10-L20)',
    '### 实测变化',
    '1. 第一项 `LPIPS + Gram` 清晰度提升',
    '   - 子项 A',
    '   - 子项 B',
  ].join('\n');
  const normalized = normalizeFeishuMarkdown(input);
  assert.ok(normalized.includes('`/Users/dev/Downloads/demo.mp4`'));
  assert.ok(normalized.includes('构建日志（`/tmp/build.log#L10-L20`）'));
  assert.ok(normalized.includes('### 实测变化'));
  assert.ok(normalized.includes('1. 第一项 `LPIPS + Gram` 清晰度提升'));

  const { card } = buildTaskCard({ label: '渲染任务', sessionId: 'r01', status: 'completed', body: input });
  assert.equal(card.schema, '2.0');
  assert.ok(Array.isArray(card.body.elements));
  const serialized = JSON.stringify(card);
  assert.ok(serialized.includes('/Users/dev/Downloads/demo.mp4'));
  assert.ok(!serialized.includes('file:///'));
});

test('Card 2.0 attaches @owner mention on terminal/attention cards only and ignores unsafe IDs', () => {
  const doneCard = buildTaskCard({ label: '任务', sessionId: 's1', status: 'completed', body: 'ok', mentionOpenId: 'ou_abc123' }).card;
  assert.ok(doneCard.body.elements[0].content.includes('<at id="ou_abc123"></at>'));

  const runCard = buildTaskCard({ label: '任务', sessionId: 's1', status: 'running', body: 'working', mentionOpenId: 'ou_abc123' }).card;
  assert.ok(!JSON.stringify(runCard).includes('<at id='));

  const badCard = buildTaskCard({ label: '任务', sessionId: 's1', status: 'completed', body: 'ok', mentionOpenId: 'ou_bad"><script>' }).card;
  assert.ok(!JSON.stringify(badCard).includes('<at id='));
});

test('Card 2.0 populates clean plain-text config.summary.content strictly from sanitized body', async t => {
  const mdBody = [
    '<at id="ou_abc123">张三</at>',
    '### **服务连通性报告**',
    '',
    '| 项目 | 状态 |',
    '| :--- | :--- |',
    '| `ssh-tunnel` | **已连通**（延迟 1.2ms，含连续多行详细描述以确保超过六十个字符截断验证能够完整覆盖到位） |',
  ].join('\n');

  const { card } = buildTaskCard({
    label: '🔧 部署巡检',
    sessionId: 'b0318b6a',
    status: 'completed',
    body: mdBody,
    promptPreview: '### 未脱敏提示词不应进入summary',
    mentionOpenId: 'ou_abc123',
  });

  const summary = card.config?.summary?.content;
  assert.equal(typeof summary, 'string');
  assert.ok(summary.startsWith('服务连通性报告 项目 状态 ssh-tunnel 已连通'));
  assert.ok(Array.from(summary).length <= 61);
  assert.ok(summary.endsWith('…'));
  for (const token of ['#', '**', '`', '|', '\n', '<at', '张三', '未脱敏提示词']) {
    assert.ok(!summary.includes(token), `summary must not contain ${token}: ${summary}`);
  }

  // Verify Bridge redacts secrets before building summary
  const { bridge, codex, cards, message } = setupCards(t);
  await bridge.receive(message('检查密钥脱敏'));
  const threadId = codex.calls.find(c => c.method === 'turn/start').params.threadId;
  await bridge.onNotification({
    method: 'item/completed',
    params: { threadId, item: { type: 'agentMessage', phase: 'final_answer', text: '### **令牌结果**\n`SUPER_SECRET_TOKEN`' } },
  });
  await bridge.onNotification({
    method: 'turn/completed',
    params: { threadId, turn: { status: 'completed' } },
  });
  const finalSummary = cards.at(-1)?.card?.config?.summary?.content || '';
  assert.ok(!finalSummary.includes('SUPER_SECRET_TOKEN'));
});

test('Topic mode strips brackets/ID and moves 🔧 + short sessionId to footer while DM keeps classic header', () => {
  const topicCard = buildTaskCard({
    label: '🔧 访问开发设备',
    sessionId: 'b0318b6a',
    status: 'completed',
    body: 'SSH 免密通道已就绪。',
    mentionOpenId: 'ou_abc123',
    topicMode: true,
  }).card;
  assert.equal(topicCard.header.title.content, '访问开发设备');
  assert.ok(topicCard.body.elements[0].content.includes('<at id="ou_abc123"></at>'));
  const footer = topicCard.body.elements.at(-1).content;
  assert.ok(footer.includes('🔧 b0318b6a'));

  const dmCard = buildTaskCard({
    label: '🔧 访问开发设备',
    sessionId: 'b0318b6a',
    status: 'completed',
    body: 'SSH 免密通道已就绪。',
  }).card;
  assert.equal(dmCard.header.title.content, '【🔧 访问开发设备 · b0318b6a】');

  const post = buildTopicRootPost({
    label: '🔧 访问开发设备',
    sessionId: 'b0318b6a',
    promptPreview: '### **测试连接**',
    modelLabel: 'Pro',
  });
  assert.equal(post.zh_cn.title, '访问开发设备');
  assert.equal(extractPostTitle(JSON.stringify(post)), '访问开发设备');
  assert.equal(extractPostTitle('{"title":"展开标题","content":[]}'), '展开标题');
  assert.equal(extractPostTitle('not-json'), null);
  assert.equal(summarizeCardBody('### **A** | `B`'), 'A B');
});
