import crypto from 'node:crypto';
import path from 'node:path';
import { readJson, writePrivate, redact, splitText, workspace } from './config.mjs';
import { detectSessions } from './remote-watches.mjs';
import { MAX_CARD_BODY_BYTES, buildTaskCard, buildTopicRootPost, parseTopicLabel, isTemporaryTopicTitle, sanitizeTopicTitle } from './cards.mjs';
import { resolveHostAlias } from './ssh.mjs';

export const HELP = `Codex 执行服务已连接，项目在开发服务器上执行。
直接发送任务，例如：查看 36 上 digital_server 的当前分支和修改状态。

/status 或 状态：查看任务状态
/stop 或 停止：中断当前任务
/sessions 或 会话列表：查看全部会话
/new 名称 或 新会话 名称：创建并切换独立会话
/use 名称或ID 或 切换 名称或ID：切换会话，后台任务继续
也可直接发送“会话名称 指令”，或引用该会话的机器人消息回复
/rename 名称 或 重命名 名称：修改当前会话名称
/task 会话ID 指令：向指定会话发任务，无需切换
/stop 会话ID：停止指定会话的当前轮次
/watch 服务器 会话JSONL绝对路径：监听已有远程会话
/watches 或 监听列表：查看监听ID和目标
/unwatch 监听ID 或 取消监听 监听ID：取消结果监听
/help 或 帮助：显示说明
执行模式：直接执行，不启用人工或模型审批
回答 编号 你的答案：回答 Codex 的问题

群聊空间隔离（可叠加交互卡片）：
/topic 或 开启话题模式：在话题群启用「一话题一任务」（新话题自动建会话或 绑定 <会话ID>）
/bind <会话ID或名称> 或 绑定群 <会话ID或名称>：把普通群绑定为某任务专属群
/bind 新建 <名称> 或 绑定群 新建 <名称>：新建独立会话并绑定到本群
/unbind 或 解绑群：解除本群绑定；/group 或 群状态：查看当前群绑定

普通文字发给当前选中的会话；各会话独立保留上下文，可以同时执行。未绑定群聊需 @ 机器人。`;

export function extractText(message) {
  if (message.message_type !== 'text') return null;
  let text; try { text = JSON.parse(message.content).text; } catch { return null; }
  if (typeof text !== 'string') return null;
  for (const mention of message.mentions || []) if (mention.key) text = text.split(mention.key).join('');
  return text.trim();
}

export class Bridge {
  constructor({ codex, send, sendCard = null, sendPost = null, patchCard = null, stateDir, secrets = [], botId, log = console.log, location = '本机 Mac', executorId = 'default', executorLabel = '当前 Codex 执行端', resolveReply = null }) {
    this.codex = codex; this.sendRaw = send; this.sendCardRaw = sendCard; this.sendPostRaw = sendPost; this.patchCardRaw = patchCard; this.stateDir = stateDir; this.secrets = secrets; this.botId = botId; this.log = log;
    this.lastChatMessageId = new Map(); this.nativeProgressCards = new Map();
    this.resolveReply = resolveReply;
    this.location = location; this.executorId = executorId; this.executorLabel = executorLabel;
    this.file = path.join(stateDir, 'bridge.json');
    this.state = readJson(this.file, { owner: null, chats: {}, seen: {} });
    this.sessions = this.state.sessions ||= {};
    this.groupBindings = this.state.groupBindings ||= {};
    this.taskQueues = new Map();
    this.eventsFile = path.join(stateDir, 'terminal-events.json');
    this.terminalEvents = readJson(this.eventsFile, { next: 1, events: [] });
    this.nativeRepliesFile = path.join(stateDir, 'native-replies.json');
    this.nativeReplies = readJson(this.nativeRepliesFile, {});
    this.pollingNativeReplies = false;
    this.runtime = new Map(); this.approvals = new Map(); this.sendQueues = new Map();
    this.pairingFile = path.join(stateDir, 'pairing.json');
    this.pairing = this.state.owner ? null : readJson(this.pairingFile, null);
    if (!this.state.owner && (!this.pairing || this.pairing.expires < Date.now())) {
      this.pairing = { code: crypto.randomBytes(10).toString('hex'), expires: Date.now() + 24 * 3600 * 1000 };
      writePrivate(this.pairingFile, this.pairing);
    }
    codex.on('threadDisconnected', threadId => {
      const run = this.runtimeForThread(threadId);
      if (run) {
        run.loaded = false; run.busy = false; run.turnId = null;
        for (const [id, request] of this.approvals) if (request.run === run) this.approvals.delete(id);
      }
    });
    codex.on('notification', msg => this.onNotification(msg).catch(error => this.log('notification_error', this.safe(error.message))));
    codex.on('request', msg => this.onRequest(msg).catch(error => {
      this.log('request_error', this.safe(error.message));
      try { codex.reject(msg.id, '桥接审批处理失败'); } catch {}
    }));
  }

  safe(text) { return redact(text, [...this.secrets, this.pairing?.code]); }
  save() { writePrivate(this.file, this.state); }
  streamKey(chat, replyTo) { return replyTo ? `${chat}:${replyTo}` : chat; }
  isTopicGroup(chatId) {
    return Boolean(chatId && this.groupBindings?.[chatId]?.mode === 'topic');
  }
  deliveryTarget(run) {
    if (!run.replyTo && run.sessionId) {
      const bound = this.findBoundTargetForSession(run.chat, run.sessionId);
      if (bound) {
        return {
          chat: run.replyChat || bound.chat || run.chat,
          replyTo: bound.replyTo || null,
          replyInThread: Boolean(bound.replyInThread),
        };
      }
    }
    return {
      chat: run.replyChat || run.chat,
      replyTo: run.replyTo || null,
      replyInThread: Boolean(run.replyInThread),
    };
  }
  findBoundTargetForSession(sourceChat, sessionId) {
    let topicFallback = null;
    for (const [groupChat, binding] of Object.entries(this.groupBindings || {})) {
      if (binding.mode === 'dedicated' && binding.sourceChat === sourceChat && binding.sessionId === sessionId) {
        return { chat: groupChat, replyTo: null, replyInThread: false };
      }
      if (binding.mode === 'topic' && binding.topics) {
        for (const [rootId, ref] of Object.entries(binding.topics)) {
          if (ref.sourceChat === sourceChat && ref.sessionId === sessionId) {
            topicFallback = { chat: groupChat, replyTo: rootId, replyInThread: true };
          }
        }
      }
    }
    return topicFallback;
  }
  findSessionAcrossChats(preferredChat, selector) {
    const ownerChat = this.state.owner?.chatId;
    const candidates = [preferredChat, ...(ownerChat && ownerChat !== preferredChat ? [ownerChat] : [])].filter(Boolean);
    for (const c of candidates) {
      const hit = this.findSession(c, selector);
      if (hit) return { sourceChat: c, session: hit };
    }
    return null;
  }
  createUniqueSession(chat, rawName, { select = false } = {}) {
    const sessions = this.ensureSessions(chat);
    const base = (String(rawName || '').replace(/\s+/g, ' ').trim().slice(0, 24) || `话题${Object.keys(sessions).length + 1}`);
    let name = base;
    let n = 2;
    while (Object.values(sessions).some(x => x.name === name)) {
      name = `${base.slice(0, 20)}-${n++}`;
    }
    const id = Object.keys(sessions).length ? crypto.randomBytes(4).toString('hex') : 'default';
    const session = { id, name, threadId: null, executorId: this.executorId, createdAt: new Date().toISOString() };
    sessions[id] = session;
    if (select) this.select(chat, session); else this.save();
    return session;
  }
  send(chat, text, deliveryId, sessionId, options = null) {
    // Preserve ordering without blocking receipt of stop/approval commands.
    const previous = this.sendQueues.get(chat) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const chunks = splitText(this.safe(text)); const ids = [];
      for (let index = 0; index < chunks.length; index++) {
        const uuid = deliveryId ? crypto.createHash('sha256').update(`${deliveryId}:${index}`).digest('hex').slice(0,32) : undefined;
        const result = options?.replyTo
          ? await this.sendRaw(chat, chunks[index], uuid, options)
          : await this.sendRaw(chat, chunks[index], uuid);
        const messageId = typeof result === 'string' ? result : result?.messageId;
        if (messageId) this.lastChatMessageId.set(this.streamKey(chat, options?.replyTo), messageId);
        if (messageId && sessionId) {
          (this.state.messageRoutes ||= {})[messageId] = { chat, sessionId, at: Date.now() };
          ids.push(messageId);
        }
      }
      if (ids.length) {
        this.state.messageRoutes = Object.fromEntries(Object.entries(this.state.messageRoutes).filter(([,r])=>Date.now()-r.at < 7*86400000).slice(-4000));
        this.save();
      }
      return ids;
    });
    this.sendQueues.set(chat, next);
    next.finally(() => { if (this.sendQueues.get(chat) === next) this.sendQueues.delete(chat); }).catch(() => {});
    return next;
  }

  // Keep the selected thread mirror for compatibility with existing maintenance tools.
  ensureSessions(chat) {
    const saved = this.state.chats[chat];
    if (!this.sessions[chat]) this.sessions[chat] = {};
    if (saved && !Object.keys(this.sessions[chat]).length) {
      this.sessions[chat].default = { ...saved, id: 'default', name: '原有任务', executorId: this.executorId, createdAt: new Date().toISOString() };
      saved.activeSession = 'default';
    }
    return this.sessions[chat];
  }
  key(chat, id) { return id === 'default' ? chat : `${chat}\0${id}`; }
  canHandleSession(session) { return !!session && (session.executorId === this.executorId || this.codex.isRoutedThread?.(session.threadId)); }
  selected(chat) {
    const sessions = this.ensureSessions(chat);
    return sessions[this.state.chats[chat]?.activeSession || 'default'];
  }
  select(chat, session) {
    this.state.chats[chat] = { activeSession: session.id, threadId: session.threadId || null };
    this.save();
  }
  createSession(chat, name) {
    const sessions = this.ensureSessions(chat);
    const id = Object.keys(sessions).length ? crypto.randomBytes(4).toString('hex') : 'default';
    const session = { id, name: (name || `任务${Object.keys(sessions).length + 1}`).slice(0, 60), threadId: null, executorId: this.executorId, createdAt: new Date().toISOString() };
    if (Object.values(sessions).some(x => x.name === session.name)) throw new Error('名称已存在，请使用不同名称。');
    sessions[id] = session; this.select(chat, session); return session;
  }
  findSession(chat, selector) {
    const sessions = this.ensureSessions(chat);
    if (!selector) return this.selected(chat);
    if (sessions[selector]) return sessions[selector];
    const named = Object.values(sessions).filter(x => x.name === selector || x.aliases?.includes(selector));
    return named.length === 1 ? named[0] : undefined;
  }
  label(run) { return this.sessions[run.chat]?.[run.sessionId]?.name || run.name || '原有任务'; }
  recordTerminalEvent(run, text) {
    const message = `【${this.label(run)} · ${run.sessionId || 'default'}】\n${text}`;
    this.terminalEvents.events.push({ seq: this.terminalEvents.next++, at: new Date().toISOString(), chat: run.chat, sessionId: run.sessionId || 'default', text: this.safe(message) });
    this.terminalEvents.events = this.terminalEvents.events.slice(-300);
    writePrivate(this.eventsFile, this.terminalEvents);
  }
  sendCard(chat, card, deliveryId, sessionId, options = null) {
    const previous = this.sendQueues.get(chat) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const uuid = deliveryId ? crypto.createHash('sha256').update(`${deliveryId}:card`).digest('hex').slice(0, 32) : undefined;
      const result = options?.replyTo
        ? await this.sendCardRaw(chat, card, uuid, options)
        : await this.sendCardRaw(chat, card, uuid);
      const messageId = typeof result === 'string' ? result : result?.messageId;
      if (messageId) this.lastChatMessageId.set(this.streamKey(chat, options?.replyTo), messageId);
      if (messageId && sessionId) {
        (this.state.messageRoutes ||= {})[messageId] = { chat, sessionId, at: Date.now() };
        this.state.messageRoutes = Object.fromEntries(Object.entries(this.state.messageRoutes).filter(([, r]) => Date.now() - r.at < 7 * 86400000).slice(-4000));
        this.save();
      }
      return messageId || null;
    });
    this.sendQueues.set(chat, next);
    next.finally(() => { if (this.sendQueues.get(chat) === next) this.sendQueues.delete(chat); }).catch(() => {});
    return next;
  }
  sendPost(chat, post, deliveryId, sessionId, options = null) {
    if (!this.sendPostRaw) return Promise.resolve(null);
    const previous = this.sendQueues.get(chat) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const uuid = deliveryId ? crypto.createHash('sha256').update(`${deliveryId}:post`).digest('hex').slice(0, 32) : undefined;
      const result = options?.replyTo
        ? await this.sendPostRaw(chat, post, uuid, options)
        : await this.sendPostRaw(chat, post, uuid);
      const messageId = typeof result === 'string' ? result : result?.messageId;
      if (messageId) this.lastChatMessageId.set(this.streamKey(chat, options?.replyTo), messageId);
      if (messageId && sessionId) {
        (this.state.messageRoutes ||= {})[messageId] = { chat, sessionId, at: Date.now() };
        this.state.messageRoutes = Object.fromEntries(Object.entries(this.state.messageRoutes).filter(([, r]) => Date.now() - r.at < 7 * 86400000).slice(-4000));
        this.save();
      }
      return messageId || null;
    });
    this.sendQueues.set(chat, next);
    next.finally(() => { if (this.sendQueues.get(chat) === next) this.sendQueues.delete(chat); }).catch(() => {});
    return next;
  }
  patchCard(chat, messageId, card) {
    if (!this.patchCardRaw || !messageId) return Promise.resolve();
    const previous = this.sendQueues.get(chat) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      try {
        await this.patchCardRaw(messageId, card);
      } catch (error) {
        this.log('card_patch_error', this.safe(error.message));
      }
    });
    this.sendQueues.set(chat, next);
    next.finally(() => { if (this.sendQueues.get(chat) === next) this.sendQueues.delete(chat); }).catch(() => {});
    return next;
  }
  async sendRun(run, text, deliveryId) {
    const target = this.deliveryTarget(run);
    const topicMode = this.isTopicGroup(target.chat);
    const header = topicMode
      ? parseTopicLabel(this.label(run)).cleanLabel
      : `【${this.label(run)} · ${run.sessionId || 'default'}】`;
    const message = `${header}\n${text}`;
    await this.send(target.chat, message, deliveryId, run.sessionId, target.replyTo ? { replyTo: target.replyTo, replyInThread: target.replyInThread } : null);
    this.recordTerminalEvent(run, text);
  }
  async upsertProgressCard(run, summary, { forceNew = false, deliveryId = undefined } = {}) {
    if (!this.sendCardRaw) return this.sendRun(run, summary, deliveryId);
    const target = this.deliveryTarget(run);
    const topicMode = this.isTopicGroup(target.chat);
    this.recordTerminalEvent(run, summary);
    const elapsedMs = run.started ? Math.max(0, Date.now() - run.started) : 0;
    const { card } = buildTaskCard({
      label: this.label(run),
      sessionId: run.sessionId || 'default',
      status: 'running',
      body: this.safe(summary),
      elapsedMs,
      tools: run.tools || 0,
      promptPreview: this.safe(run.promptPreview || ''),
      topicMode,
    });
    if (!forceNew && run.statusCardId && this.patchCardRaw) {
      await this.patchCard(target.chat, run.statusCardId, card);
      return run.statusCardId;
    }
    const opts = target.replyTo ? { replyTo: target.replyTo, replyInThread: target.replyInThread } : null;
    const id = await this.sendCard(target.chat, card, deliveryId, run.sessionId, opts);
    if (id) run.statusCardId = id;
    return id;
  }
  async deliverFinalRun(run, { status = 'completed', answer = '', error = '', deliveryId = undefined } = {}) {
    if (!this.sendCardRaw) {
      if (answer) await this.sendRun(run, answer, deliveryId);
      if (status === 'failed') await this.sendRun(run, '任务失败：' + (error || '未知错误'), deliveryId ? `${deliveryId}:err` : undefined);
      else if (status === 'interrupted') await this.sendRun(run, '任务已中断。', deliveryId ? `${deliveryId}:int` : undefined);
      else if (!answer) await this.sendRun(run, '任务已结束，Codex 未返回文字结果。', deliveryId);
      return;
    }
    const safeAnswer = this.safe(answer || '').trim();
    const safeError = this.safe(error || '').trim();
    let finalBody = safeAnswer;
    if (status === 'failed') finalBody = [safeAnswer, '任务失败：' + (safeError || '未知错误')].filter(Boolean).join('\n\n');
    else if (status === 'interrupted') finalBody = [safeAnswer, '任务已中断。'].filter(Boolean).join('\n\n');
    else if (!finalBody) finalBody = '任务已结束，未返回文字结果。';
    this.recordTerminalEvent(run, finalBody);

    const target = this.deliveryTarget(run);
    const topicMode = this.isTopicGroup(target.chat);
    const opts = target.replyTo ? { replyTo: target.replyTo, replyInThread: target.replyInThread } : null;
    const elapsedMs = run.started ? Math.max(1000, Date.now() - run.started) : 0;
    const cardId = run.statusCardId;
    run.statusCardId = null;
    const isAtBottom = Boolean(cardId && this.lastChatMessageId.get(this.streamKey(target.chat, target.replyTo)) === cardId);
    const fitsInCard = Buffer.byteLength(finalBody) <= MAX_CARD_BODY_BYTES;
    const flipOnly = status === 'completed' && isAtBottom && elapsedMs < 8000 && fitsInCard;

    if (flipOnly && this.patchCardRaw) {
      const { card } = buildTaskCard({
        label: this.label(run),
        sessionId: run.sessionId || 'default',
        status: 'completed',
        body: finalBody,
        elapsedMs,
        tools: run.tools || 0,
        promptPreview: this.safe(run.promptPreview || ''),
        topicMode,
      });
      await this.patchCard(target.chat, cardId, card);
      return;
    }

    if (cardId && this.patchCardRaw) {
      const compactNote = status === 'completed'
        ? '任务已完成，完整结果已推送至下方最新卡片。'
        : status === 'failed'
          ? '任务失败，详见下方告警卡片。'
          : '任务已中断。';
      const { card: compactCard } = buildTaskCard({
        label: this.label(run),
        sessionId: run.sessionId || 'default',
        status,
        body: compactNote,
        elapsedMs,
        tools: run.tools || 0,
        promptPreview: this.safe(run.promptPreview || ''),
        topicMode,
      });
      await this.patchCard(target.chat, cardId, compactCard);
    }

    const groupMention = (status === 'completed' || status === 'failed') && this.groupBindings?.[target.chat]
      ? (this.state.owner?.openId || '')
      : '';
    const { card: finalCard, truncated } = buildTaskCard({
      label: this.label(run),
      sessionId: run.sessionId || 'default',
      status,
      body: finalBody,
      elapsedMs,
      tools: run.tools || 0,
      promptPreview: this.safe(run.promptPreview || ''),
      mentionOpenId: groupMention,
      topicMode,
    });
    await this.sendCard(target.chat, finalCard, deliveryId, run.sessionId, opts);
    if (truncated) {
      const fullHeader = topicMode
        ? `${parseTopicLabel(this.label(run)).cleanLabel}（完整输出）`
        : `【${this.label(run)} · ${run.sessionId || 'default'}】（完整输出）`;
      await this.send(
        target.chat,
        `${fullHeader}\n${finalBody}`,
        deliveryId ? `${deliveryId}:full` : undefined,
        run.sessionId,
        opts
      );
    }
  }
  async pollNativeReplies() {
    if (this.pollingNativeReplies) return;
    const chat = this.state.owner?.chatId;
    if (!chat) return;
    this.pollingNativeReplies = true;
    try {
      for (const [sessionId, checkpoint] of Object.entries(this.nativeReplies)) {
        const session = this.sessions[chat]?.[sessionId];
        if (session?.threadId !== checkpoint.threadId || !this.codex.isRoutedThread?.(session.threadId)) continue;
        try {
          await this.syncNativeReplies(chat, session, checkpoint);
        } catch (error) {
          this.log('native_reply_sync_error', { sessionId, error: this.safe(error.message) });
        }
      }
      await this.pollGdevTopicEvents();
    } finally {
      this.pollingNativeReplies = false;
    }
  }

  findSessionByThreadId(threadId) {
    if (!threadId) return null;
    for (const [chat, sessions] of Object.entries(this.sessions || {})) {
      for (const session of Object.values(sessions || {})) {
        if (session?.threadId === threadId) return { chat, session };
      }
    }
    return null;
  }

  async pollGdevTopicEvents() {
    if (this.pollingGdevEvents) return;
    const gdevTopicGroups = Object.entries(this.groupBindings || {})
      .filter(([, binding]) => binding?.mode === 'topic' && typeof binding.defaultThreadPrefix === 'string' && binding.defaultThreadPrefix);
    if (!gdevTopicGroups.length) return;
    this.pollingGdevEvents = true;
    try {
      for (const [groupChat, binding] of gdevTopicGroups) {
        const prefix = binding.defaultThreadPrefix;
        if (!this.codex.isRoutedThread?.(`${prefix}control`)) continue;
        let polled;
        try {
          polled = await this.codex.call('gdev/events/poll', { threadId: `${prefix}control` }, 8000);
        } catch (error) {
          this.log('gdev_events_poll_error', this.safe(error.message));
          continue;
        }
        const events = Array.isArray(polled?.events) ? polled.events : [];
        if (!events.length) continue;
        const ackIds = [];
        binding.topics ||= {};
        for (const ev of events) {
          if (!ev?.id) continue;
          try {
            await this.deliverGdevTopicEvent(groupChat, binding, ev);
            ackIds.push(ev.id);
          } catch (error) {
            this.log('gdev_event_deliver_error', { id: ev.id, error: this.safe(error.message) });
          }
        }
        if (ackIds.length) {
          await this.codex.call('gdev/events/ack', { threadId: `${prefix}control`, eventIds: ackIds }, 8000).catch(() => {});
        }
      }
    } finally {
      this.pollingGdevEvents = false;
    }
  }

  async deliverGdevTopicEvent(groupChat, binding, ev) {
    const prefix = binding.defaultThreadPrefix;
    const title = String(ev.geminiTitle || 'Gemini 对话').trim().slice(0, 60);
    const bodyText = this.safe(ev.answer || '').trim() || '任务已完成。';
    const cardStatus = ev.type === 'attention' ? 'attention' : 'completed';
    const safeModelLabel = ev.modelLabel ? this.safe(ev.modelLabel) : '';
    const modelNote = safeModelLabel ? `模型：${safeModelLabel}` : '';
    const promptPreview = this.safe(ev.userPrompt || '');
    binding.topics ||= {};

    const dedupeConvId = (keepRootId, convId) => {
      if (!convId) return;
      for (const [otherRoot, otherRef] of Object.entries(binding.topics)) {
        if (otherRoot !== keepRootId && otherRef?.convId === convId) {
          delete binding.topics[otherRoot];
        }
      }
    };

    let matchedRootId = null;
    let matchedSession = null;
    if (ev.convId) {
      for (const [rootId, ref] of Object.entries(binding.topics)) {
        const s = this.sessions[ref.sourceChat]?.[ref.sessionId];
        if (s && ref.convId === ev.convId) {
          matchedRootId = rootId;
          matchedSession = s;
          break;
        }
      }
    }
    if (!matchedRootId && ev.threadId) {
      for (const [rootId, ref] of Object.entries(binding.topics)) {
        const s = this.sessions[ref.sourceChat]?.[ref.sessionId];
        if (s && s.threadId === ev.threadId) {
          matchedRootId = rootId;
          matchedSession = s;
          break;
        }
      }
    }
    if (!matchedRootId) {
      for (const [rootId, ref] of Object.entries(binding.topics)) {
        const s = this.sessions[ref.sourceChat]?.[ref.sessionId];
        if (!s) continue;
        if (ev.convId && ref.convId && ref.convId !== ev.convId) continue;
        if (ref.geminiTitle === title || s.name === title) {
          matchedRootId = rootId;
          matchedSession = s;
          break;
        }
      }
    }

    if (matchedRootId && matchedSession) {
      const matchedRef = binding.topics[matchedRootId];
      let metaChanged = false;
      if (ev.convId && matchedRef.convId !== ev.convId) {
        matchedRef.convId = ev.convId;
        dedupeConvId(matchedRootId, ev.convId);
        metaChanged = true;
      }
      const incomingTemp = isTemporaryTopicTitle(title);
      const canUpdateRefTitle = Boolean(title && matchedRef.geminiTitle !== title && (!incomingTemp || !matchedRef.geminiTitle || isTemporaryTopicTitle(matchedRef.geminiTitle)));
      if (canUpdateRefTitle) {
        matchedRef.geminiTitle = title;
        metaChanged = true;
      }
      const canUpdateSessName = Boolean(title && matchedSession.name !== title && (!incomingTemp || !matchedSession.name || isTemporaryTopicTitle(matchedSession.name)));
      if (canUpdateSessName) {
        matchedSession.name = title;
        metaChanged = true;
      }
      if (metaChanged) this.save();
      const opts = { replyTo: matchedRootId, replyInThread: true };
      const label = matchedSession.name || title;
      const { cleanLabel } = parseTopicLabel(label);
      if (this.sendCardRaw) {
        const { card, truncated } = buildTaskCard({
          label,
          sessionId: matchedSession.id,
          status: cardStatus,
          body: bodyText,
          promptPreview,
          note: modelNote ? `${modelNote} · 直接在本话题回复即可续聊` : '直接在本话题回复即可续聊',
          mentionOpenId: this.state.owner?.openId || '',
          topicMode: true,
        });
        await this.sendCard(groupChat, card, `gdev-evt:${ev.id}`, matchedSession.id, opts);
        if (truncated) {
          await this.send(groupChat, `${cleanLabel}（完整输出）\n${bodyText}`, `gdev-evt:${ev.id}:full`, matchedSession.id, opts);
        }
      } else {
        await this.send(groupChat, `${cleanLabel}\n${bodyText}`, `gdev-evt:${ev.id}`, matchedSession.id, opts);
      }
      this.log('gdev_topic_event_delivered', { chat: groupChat, rootId: matchedRootId, sessionId: matchedSession.id, eventId: ev.id, createdTopic: false });
      return;
    }

    const safeNewTitle = isTemporaryTopicTitle(title) ? sanitizeTopicTitle(title) : title;
    const session = this.createUniqueSession(groupChat, safeNewTitle, { select: false });
    const { cleanLabel } = parseTopicLabel(safeNewTitle);
    const persistNewTopic = async rootId => {
      if (!rootId) return;
      const newThreadId = `${prefix}${rootId}`;
      session.threadId = newThreadId;
      if (ev.convId) dedupeConvId(rootId, ev.convId);
      binding.topics[rootId] = { sourceChat: groupChat, sessionId: session.id, geminiTitle: safeNewTitle, ...(ev.convId ? { convId: ev.convId } : {}) };
      this.save();
      await this.codex.call('gdev/bindTopic', { threadId: newThreadId, convId: ev.convId || '', geminiTitle: safeNewTitle }, 8000).catch(() => {});
    };

    let newRootId = null;
    let truncated = false;
    if (this.sendCardRaw) {
      const built = buildTaskCard({
        label: safeNewTitle,
        sessionId: session.id,
        status: cardStatus,
        body: bodyText,
        promptPreview,
        note: modelNote ? `${modelNote} · 来自网页/App，已自动建独立话题，点进本话题回复即可续聊` : '来自网页/App，已自动建独立话题，点进本话题回复即可续聊',
        mentionOpenId: this.state.owner?.openId || '',
        topicMode: true,
      });
      truncated = built.truncated;
      if (this.sendPostRaw) {
        const rootPost = buildTopicRootPost({
          label: safeNewTitle,
          sessionId: session.id,
          promptPreview,
          modelLabel: safeModelLabel,
        });
        newRootId = await this.sendPost(groupChat, rootPost, `gdev-evt:${ev.id}:root`, session.id, null);
        if (newRootId) {
          await persistNewTopic(newRootId);
          await this.sendCard(groupChat, built.card, `gdev-evt:${ev.id}`, session.id, { replyTo: newRootId, replyInThread: true });
        } else {
          newRootId = await this.sendCard(groupChat, built.card, `gdev-evt:${ev.id}`, session.id, null);
          await persistNewTopic(newRootId);
        }
      } else {
        newRootId = await this.sendCard(groupChat, built.card, `gdev-evt:${ev.id}`, session.id, null);
        await persistNewTopic(newRootId);
      }
    } else {
      const ids = await this.send(groupChat, `${cleanLabel}\n${bodyText}`, `gdev-evt:${ev.id}`, session.id, null);
      newRootId = Array.isArray(ids) ? ids[0] : null;
      await persistNewTopic(newRootId);
    }

    if (newRootId && truncated) {
      await this.send(groupChat, `${cleanLabel}（完整输出）\n${bodyText}`, `gdev-evt:${ev.id}:full`, session.id, { replyTo: newRootId, replyInThread: true });
    }
    this.log('gdev_topic_event_delivered', { chat: groupChat, rootId: newRootId, sessionId: session.id, eventId: ev.id, createdTopic: true });
  }

  async syncNativeReplies(chat, session, checkpoint) {
    const threadId = checkpoint.threadId;
    const limit = 5;
    const head = await this.codex.call('thread/turns/list', { threadId, limit, itemsView: 'notLoaded' }, 8000);
    const progress = head.progress;
    if (progress?.id && progress.text && progress.id !== checkpoint.progressId &&
        progress.turnId !== checkpoint.turnId && this.sessions[chat]?.[session.id]?.threadId === threadId) {
      if (this.sendCardRaw) {
        const existing = this.nativeProgressCards.get(session.id);
        const sameTurn = existing && existing.turnId === progress.turnId;
        const bound = this.findBoundTargetForSession(chat, session.id);
        const synthRun = {
          chat,
          replyChat: bound?.chat || chat,
          replyTo: bound?.replyTo || null,
          replyInThread: Boolean(bound?.replyInThread),
          sessionId: session.id,
          name: session.name,
          started: sameTurn ? existing.startedAt : Date.now(),
          tools: 0,
          statusCardId: sameTurn ? existing.messageId : null,
        };
        const msgId = await this.upsertProgressCard(synthRun, '执行进度\n' + progress.text, {
          forceNew: !sameTurn,
          deliveryId: `native-progress:${chat}:${threadId}:${progress.id}`,
        });
        if (msgId) {
          this.nativeProgressCards.set(session.id, { turnId: progress.turnId, messageId: msgId, startedAt: synthRun.started });
        }
      } else {
        await this.sendRun({ chat, sessionId: session.id, name: session.name },
          'AGY 进度\n' + progress.text, `native-progress:${chat}:${threadId}:${progress.id}`);
      }
      const next = { ...this.nativeReplies, [session.id]: { ...checkpoint, progressId: progress.id } };
      writePrivate(this.nativeRepliesFile, next);
      this.nativeReplies = next;
      this.log('native_progress_delivered', { sessionId: session.id, turnId: progress.turnId, progressId: progress.id });
    }
    const latestCompleted = head.data.find(turn => turn.completedAt != null);
    if (!latestCompleted || latestCompleted.id === checkpoint.turnId) return;

    // Find the stored turn before posting anything, so loss of the history anchor
    // cannot cause a replay of unrelated old replies.
    const pending = [];
    let cursor;
    let found = false;
    do {
      const page = await this.codex.call('thread/turns/list', { threadId, limit, itemsView: 'full', ...(cursor ? { cursor } : {}) }, 12000);
      for (const turn of page.data) {
        if (turn.id === checkpoint.turnId) {
          found = true;
          break;
        }
        if (turn.completedAt != null) pending.push(turn);
      }
      if (page.nextCursor && page.nextCursor === cursor) throw new Error('原生轮次分页游标未推进');
      cursor = page.nextCursor;
    } while (!found && cursor && pending.length < 100);
    if (!found) throw new Error('找不到上次已回传的原生轮次');

    for (const turn of pending.reverse()) {
      if (this.sessions[chat]?.[session.id]?.threadId !== threadId) return;
      const answers = turn.items.filter(item => item.type === 'agentMessage' && item.phase !== 'commentary' && item.text).map(item => item.text);
      if (this.sendCardRaw) {
        const nativeCard = this.nativeProgressCards.get(session.id);
        this.nativeProgressCards.delete(session.id);
        const bound = this.findBoundTargetForSession(chat, session.id);
        const synthRun = {
          chat,
          replyChat: bound?.chat || chat,
          replyTo: bound?.replyTo || null,
          replyInThread: Boolean(bound?.replyInThread),
          sessionId: session.id,
          name: session.name,
          started: nativeCard?.startedAt || 0,
          tools: 0,
          statusCardId: nativeCard?.messageId || null,
        };
        await this.deliverFinalRun(synthRun, {
          status: turn.status || 'completed',
          answer: answers.join('\n\n'),
          error: turn.error?.message || '',
          deliveryId: `native-turn:${chat}:${threadId}:${turn.id}`,
        });
      } else {
        const bound = this.findBoundTargetForSession(chat, session.id);
        if (turn.status === 'failed') answers.push('任务失败：' + (turn.error?.message || '未知错误'));
        else if (turn.status === 'interrupted') answers.push('任务已中断。');
        await this.sendRun({ chat, replyChat: bound?.chat || chat, replyTo: bound?.replyTo || null, replyInThread: Boolean(bound?.replyInThread), sessionId: session.id, name: session.name },
          answers.join('\n\n') || '任务已结束，Codex 未返回文字结果。', `native-turn:${chat}:${threadId}:${turn.id}`);
      }
      const next = { ...this.nativeReplies, [session.id]: { ...this.nativeReplies[session.id], threadId, turnId: turn.id } };
      writePrivate(this.nativeRepliesFile, next);
      this.nativeReplies = next;
      this.log('native_reply_delivered', { sessionId: session.id, threadId, turnId: turn.id });
    }
  }

  events({ sessionId, after, limit = 50 } = {}) {
    const chat = this.state.owner?.chatId;
    if (!chat) throw new Error('请先绑定飞书账号');
    if (!this.ensureSessions(chat)[sessionId]) throw new Error('找不到会话');
    const latest = this.terminalEvents.next - 1;
    if (after !== undefined && (!Number.isSafeInteger(after) || after < 0)) throw new Error('无效读取位置');
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('无效读取数量');
    const matches = this.terminalEvents.events.filter(e => e.chat === chat && e.sessionId === sessionId && (after === undefined || e.seq > after));
    const events = after === undefined ? matches.slice(-10) : matches.slice(0, limit);
    const cursor = after !== undefined && matches.length > limit ? events.at(-1).seq : latest;
    return { cursor, events, gap: after !== undefined && after < (this.terminalEvents.events[0]?.seq || 1) - 1 };
  }
  async terminalInput({ sessionId, text, action = 'task' } = {}) {
    const chat = this.state.owner?.chatId;
    if (!chat) throw new Error('请先绑定飞书账号');
    const session = this.ensureSessions(chat)[sessionId];
    if (!this.canHandleSession(session)) throw new Error('找不到当前执行端的会话');
    if (action === 'stop') {
      const run = this.runtime.get(this.key(chat, session.id));
      if (!run?.busy) return { accepted: false, error: '当前会话没有运行中的轮次' };
      if (!run.turnId) run.cancelWhenStarted = true;
      else await this.codex.call('turn/interrupt', { threadId: run.threadId, turnId: run.turnId });
      await this.sendRun(run, '终端已请求中断当前轮次。后台任务需要另行检查。');
      return { accepted: true, mode: 'stop', sessionId };
    }
    if (action !== 'task' || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 60000) throw new Error('请输入1至60000字节的任务文字');
    const answer = text.trim().match(/^回答\s+([a-f0-9]{8})\s+([\s\S]+)$/i);
    if (answer) {
      const request = this.approvals.get(answer[1].toLowerCase());
      if (!request || request.run.sessionId !== sessionId) throw new Error('问题编号无效或不属于当前会话');
      await this.resolveApproval(chat, '回答', answer[1].toLowerCase(), answer[2]);
      return { accepted: true, mode: 'answered', sessionId };
    }
    return this.enqueueTask(chat, session, text.trim(), `terminal-${crypto.randomUUID()}`);
  }
  listSessions(chat) {
    const active = this.selected(chat)?.id;
    return Object.values(this.ensureSessions(chat)).map(session => {
      const run = this.runtime.get(this.key(chat, session.id));
      const state = !this.canHandleSession(session) ? '旧执行端，保留历史' : run?.busy ? '执行中' : session.restoreError ? '恢复异常，需检查' : '空闲';
      return `${session.id === active ? '→ ' : ''}${session.name} [${session.id}]：${state}`;
    }).join('\n') || '暂无会话，直接发任务或发送“新会话 名称”。';
  }

  addressedSession(chat, text) {
    const sessions = this.ensureSessions(chat);
    // A copied bot label carries the stable session ID; strip the entire label.
    const label = text.match(/^【([^】\n]+?)\s*[·•]\s*([A-Za-z0-9_-]{1,40})】\s*[:：]?\s*([\s\S]*)$/)
      || text.match(/^\[([^\]\n]+?)\s*[·•]\s*([A-Za-z0-9_-]{1,40})\]\s*[:：]?\s*([\s\S]*)$/)
      || text.match(/^(?!【|\[)([^\n]+?)\s*[·•]\s*([A-Za-z0-9_-]{1,40})(?:\s*[:：]\s*|\s+|$)([\s\S]*)$/);
    if (label) {
      const target = sessions[label[2]];
      if (!target) throw new Error(`找不到任务编号 ${label[2]}，本条未执行。`);
      const named = Object.values(sessions).filter(x => [x.name, ...(x.aliases || [])].includes(label[1].trim()));
      if (named.some(x => x.id !== target.id)) throw new Error('任务名称和编号不一致，本条未执行，请核对标签。');
      return { session: target, text: label[3].trim(), length: text.length - label[3].length };
    }
    const malformed = /^(?:【|\[)[^\n]*[·•]/.test(text) || Object.values(sessions).some(x => [x.name, ...(x.aliases || [])].some(name => name && text.startsWith(name) && /^\s*[·•]/.test(text.slice(name.length))));
    if (malformed) throw new Error('任务标签格式不完整，本条未执行，请保留完整名称和编号。');
    const candidates = [];
    for (const session of Object.values(this.ensureSessions(chat))) {
      for (const alias of [session.id, session.name, ...(session.aliases || [])]) {
        if (!alias || !text.startsWith(alias)) continue;
        const rest = text.slice(alias.length);
        // A registered task phrase can be followed directly by a Chinese instruction.
        const naturalTaskPrefix = session.aliases?.includes(alias) && alias.endsWith("任务") &&
          /^(?:现在|目前|接下来|之后|可以|继续|请|先|是否|怎么|怎么样|进度|状态)/.test(rest);
        if (rest && !/^[\s:：]/.test(rest) && !naturalTaskPrefix) continue;
        candidates.push({ session, text: rest.replace(/^[\s:：]+/, ''), length: alias.length });
      }
    }
    candidates.sort((a,b)=>b.length-a.length);
    if (!candidates.length) {
      for (const session of Object.values(this.state.archivedSessions?.[chat] || {})) {
        for (const alias of [session.id, session.name, ...(session.aliases || [])]) {
          if (!alias || !text.startsWith(alias)) continue;
          const rest = text.slice(alias.length);
          const naturalTaskPrefix = session.aliases?.includes(alias) && alias.endsWith('任务') &&
            /^(?:现在|目前|接下来|之后|可以|继续|请|先|是否|怎么|进度|状态)/.test(rest);
          if (!rest || /^[\s:：]/.test(rest) || naturalTaskPrefix) {
            throw new Error(`任务 ${session.id} 已归档，本条未执行。请使用当前任务编号。`);
          }
        }
      }
      return null;
    }
    if (new Set(candidates.filter(x=>x.length===candidates[0].length).map(x=>x.session.id)).size>1) throw new Error('会话名称存在歧义，请使用会话ID。');
    return candidates[0];
  }
  selectSession({ sessionId } = {}) {
    const chat = this.state.owner?.chatId;
    const session = this.ensureSessions(chat)[sessionId];
    if (!chat || !session) throw new Error('找不到会话');
    this.select(chat, session); return session;
  }
  async repairSession({ sessionId, beforeTurnId, reason } = {}) {
    const chat = this.state.owner?.chatId;
    const saved = this.ensureSessions(chat)[sessionId];
    if (!chat || !saved || !this.canHandleSession(saved) || !beforeTurnId || !reason) throw new Error('无效修复请求');
    const original = saved.threadId;
    const { thread } = await this.codex.call('thread/read', { threadId: original, includeTurns: true });
    if (thread.status?.type === 'active' || thread.turns?.some(t=>t.status==='inProgress')) throw new Error('线程仍在运行，不能替换绑定');
    const fork = await this.codex.call('thread/fork', { ...this.threadOptions(saved), threadId: original, beforeTurnId, excludeTurns: false, deferGoalContinuation: true });
    if (!fork.thread.id || fork.thread.id === original) throw new Error('执行端未创建独立恢复线程');
    (saved.historyThreads ||= []).push({ threadId: original, beforeTurnId, reason, archivedAt: new Date().toISOString() });
    saved.threadId = fork.thread.id;
    this.runtime.set(this.key(chat,saved.id), { chat, sessionId: saved.id, name: saved.name, threadId: saved.threadId, turnId: null, busy: false, started: Date.now(), lastProgress: 0, finals: [], tools: 0, loaded: true });
    if (this.selected(chat)?.id === saved.id) this.select(chat,saved); else this.save();
    return { sessionId, threadId: saved.threadId, previousThreadId: original, turns: fork.thread.turns?.length };
  }

  async importSession({ threadId, name, sessionId, select = false } = {}) {
    const chat = this.state.owner?.chatId;
    if (!chat) throw new Error('请先绑定飞书账号');
    if (typeof select !== 'boolean') throw new Error('select须为布尔值');
    if (typeof threadId !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(threadId)) throw new Error('无效线程ID');
    name = typeof name === 'string' ? name.trim() : '';
    if (!name || name.length > 60) throw new Error('会话名称须为1至60字');
    const sessions = this.ensureSessions(chat);
    for (const [otherChat, group] of Object.entries(this.sessions)) for (const saved of Object.values(group)) {
      if (saved.threadId !== threadId || !this.canHandleSession(saved)) continue;
      if (otherChat !== chat) throw new Error('线程已绑定到其他聊天');
      if (select) this.select(chat, saved); return { ...saved, alreadyBound: true };
    }
    if (Object.values(sessions).some(x => x.name === name)) throw new Error('名称已存在');
    const id = sessionId || crypto.randomBytes(4).toString('hex');
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(id) || sessions[id]) throw new Error('会话ID已存在或不合法');
    // Read before mutating state: only import a thread accessible on this executor.
    await this.codex.call('thread/read', { threadId, includeTurns: false });
    const saved = { id, name, threadId, executorId: this.executorId, createdAt: new Date().toISOString(), imported: true };
    const run = { chat, sessionId: id, name, threadId, turnId: null, busy: true, started: Date.now(), lastProgress: 0, finals: [], tools: 0, loaded: true };
    const key = this.key(chat, id); sessions[id] = saved; this.runtime.set(key, run);
    try {
      const result = await this.codex.call('thread/resume', { ...this.threadOptions(saved), threadId, excludeTurns: true }, 90000);
      run.busy = result.thread.status?.type === 'active';
      if (run.busy) {
        let turns;
        try { turns = (await this.codex.call('thread/turns/list', { threadId, limit: 5, itemsView: 'notLoaded' })).data; }
        catch (error) {
          if (!/not supported/i.test(error.message)) throw error;
          turns = (await this.codex.call('thread/read', { threadId, includeTurns: true })).thread.turns;
        }
        const current = turns.find(t => t.status === 'inProgress');
        run.turnId = current?.id || null;
      }
      if (select) this.select(chat, saved); else this.save(); return { ...saved, busy: run.busy };
    } catch (error) { delete sessions[id]; this.runtime.delete(key); throw error; }
  }

  bindGroup({ chatId, mode = 'dedicated', sessionId, sourceChat, defaultThreadPrefix = '' } = {}) {
    if (typeof chatId !== 'string' || !chatId.trim()) throw new Error('无效群 chatId');
    const ownerChat = sourceChat || this.state.owner?.chatId;
    if (mode === 'topic') {
      const prev = this.groupBindings[chatId]?.mode === 'topic' ? (this.groupBindings[chatId].topics || {}) : {};
      const nextBinding = { mode: 'topic', autoReply: true, topics: prev };
      if (typeof defaultThreadPrefix === 'string' && defaultThreadPrefix.trim()) {
        nextBinding.defaultThreadPrefix = defaultThreadPrefix.trim();
      }
      this.groupBindings[chatId] = nextBinding;
      this.save();
      return { chatId, mode: 'topic', ...(nextBinding.defaultThreadPrefix ? { defaultThreadPrefix: nextBinding.defaultThreadPrefix } : {}) };
    }
    if (!ownerChat || !sessionId || !this.sessions[ownerChat]?.[sessionId]) {
      throw new Error('找不到要绑定的会话');
    }
    this.groupBindings[chatId] = { mode: 'dedicated', autoReply: true, sourceChat: ownerChat, sessionId };
    this.save();
    return { chatId, mode: 'dedicated', sourceChat: ownerChat, sessionId };
  }

  runtimeForThread(threadId) {
    for (const run of this.runtime.values()) if (run.threadId === threadId) return run;
    return null;
  }

  isOwner(data) { return data.sender?.sender_type === 'user' && data.sender?.sender_id?.open_id === this.state.owner?.openId; }

  threadOptions(session) {
    return { cwd: workspace, sandbox: 'danger-full-access', approvalPolicy: 'never', approvalsReviewer: 'user', developerInstructions: (process.env.BRIDGE_DEVELOPER_INSTRUCTIONS || '用户通过飞书控制此会话。按当前工作区 AGENTS.md 执行，用中文简洁报告结果，不输出凭据与密钥。') + (session ? `\n本线程独立会话：${session.name} [${session.id}]。${session.taskScope || ''} 不得因为共享工作入口而接管另一命名会话的任务。若收到明确指向另一会话的要求，先指出会话不匹配，不执行另一项目工作。` : '') };
  }

  async restore() {
    for (const chat of Object.keys(this.state.chats)) this.ensureSessions(chat);
    this.save();
    for (const [chat, sessions] of Object.entries(this.sessions)) for (const saved of Object.values(sessions)) {
      if (!saved.threadId || !this.canHandleSession(saved)) continue;
      const key = this.key(chat, saved.id);
      const run = { chat, sessionId: saved.id, name: saved.name, threadId: saved.threadId, turnId: null, busy: true, started: Date.now(), lastProgress: 0, finals: [], tools: 0, loaded: true };
      this.runtime.set(key, run);
      try {
        const result = await this.codex.call('thread/resume', { ...this.threadOptions(saved), threadId: saved.threadId, excludeTurns: true }, 90000);
        if (result.thread.status?.type === 'active') {
          let turns;
          try { turns = (await this.codex.call('thread/turns/list', { threadId: saved.threadId, limit: 5, itemsView: 'notLoaded' })).data; }
          catch (error) {
            if (!/not supported/i.test(error.message)) throw error;
            turns = (await this.codex.call('thread/read', { threadId: saved.threadId, includeTurns: true })).thread.turns;
          }
          const current = turns.find(turn => turn.status === 'inProgress');
          run.turnId = current?.id || null;
          if (current?.startedAt) run.started = current.startedAt * 1000;
          this.log('active_task_restored', { chat, sessionId: saved.id, threadId: run.threadId });
        } else { run.busy = false; if (result.thread.status?.type === 'systemError') saved.restoreError = '执行端报告systemError；下次指令将尝试恢复。'; else delete saved.restoreError; }
        this.save();
      } catch (error) {
        this.runtime.delete(key);
        saved.restoreError = this.safe(error.message);
        if (/no rollout found/i.test(error.message)) {
          saved.previousThreadId = saved.threadId; saved.threadId = null;
          if (this.selected(chat)?.id === saved.id) this.select(chat, saved);
        }
        this.save(); this.log('session_restore_error', this.safe(error.message));
      }
    }
  }

  async receive(data) {
    const m = data.message; const senderId = data.sender?.sender_id?.open_id;
    if (!m?.message_id || !senderId || data.sender.sender_type !== 'user') return;
    // Ignore replayed messages from before a restart and persist duplicate detection.
    const created = Number(m.create_time);
    if (created && Date.now() - created > 10 * 60 * 1000) return;
    if (this.state.seen[m.message_id]) return;
    const now = Date.now();
    this.state.seen = Object.fromEntries(Object.entries(this.state.seen).filter(([, t]) => now - t < 24 * 3600 * 1000));
    this.state.seen[m.message_id] = now; this.save();
    let text = extractText(m);
    if (!this.state.owner) {
      if (m.chat_type !== 'p2p' || !text) return;
      const match = text.match(/^(?:绑定|\/pair)\s+([a-f0-9]{20})$/i);
      if (!match || !this.pairing || this.pairing.expires < now) return;
      const valid = crypto.timingSafeEqual(Buffer.from(match[1].toLowerCase()), Buffer.from(this.pairing.code));
      if (!valid) return;
      this.state.owner = { openId: senderId, chatId: m.chat_id, pairedAt: new Date().toISOString() };
      this.pairing = null; writePrivate(this.pairingFile, { used: true }); this.save();
      this.log('owner_paired');
      await this.send(m.chat_id, '绑定成功。现在可以给 Codex 发任务。\n\n' + HELP);
      return;
    }
    if (!this.isOwner(data)) return;
    const chat = m.chat_id;
    const isGroup = m.chat_type !== 'p2p';
    let groupBinding = isGroup ? this.groupBindings[chat] : null;
    const mentioned = (m.mentions || []).some(x => x.id?.open_id === this.botId);
    if (isGroup && !mentioned && !groupBinding?.autoReply) return;
    if (text === null) { await this.send(chat, '当前版本支持文字指令。请把任务或报错以文字发送。'); return; }
    if (!text) return;
    this.log('message_received', { chat, messageId: m.message_id, rootId: m.root_id || undefined, groupMode: groupBinding?.mode || undefined });
    if (/^(?:\/help|帮助)$/i.test(text)) return this.send(chat, HELP);

    // Group binding management commands (Scheme 1 Topic Group & Scheme 2 Dedicated Project Group)
    if (isGroup) {
      let gMatch;
      if (/^(?:\/topic(?:\s+gemini)?|开启\s*gemini\s*话题模式|开启话题模式)$/i.test(text)) {
        const isGeminiTopic = /gemini/i.test(text);
        const existingTopics = groupBinding?.mode === 'topic' ? (groupBinding.topics || {}) : {};
        const nextBinding = { mode: 'topic', autoReply: true, topics: existingTopics };
        if (isGeminiTopic) nextBinding.defaultThreadPrefix = process.env.GDEV_THREAD_PREFIX || 'gdev:';
        this.groupBindings[chat] = nextBinding;
        this.save();
        const rOpts = { replyTo: m.root_id || m.message_id, replyInThread: true };
        return this.send(chat, isGeminiTopic
          ? '✅ 本群已开启「Gemini 话题群模式」（一话题 = 一条 Gemini.app 对话，支持并发与网页/App 新任务自动建话题）。\n• 发新话题：自动在 Gemini.app 新开独立对话并并发运行\n• 新话题发 `/resume <编号或标题>`：将该话题绑定到已有 Gemini 对话\n• 网页/App 新完成的任务会自动在本群起新话题并绑定，点进回复即可续聊'
          : '✅ 本群已开启「话题群模式」（一话题一任务，仅 Owner 免 @）。\n• 发新话题写任务：自动创建独立会话并在话题内用卡片回复\n• 新话题发「绑定 <会话ID或名称>」：将该话题绑定到已有会话\n• 在话题内直接回复即续聊，发送「停止」可中断本话题任务', undefined, undefined, rOpts);
      }
      if ((gMatch = text.match(/^(?:\/bind|绑定群)\s+(.+)$/i))) {
        const arg = gMatch[1].trim();
        const newMatch = arg.match(/^(?:新建|new)\s+(.+)$/i);
        let sourceChat = chat;
        let boundSession;
        if (newMatch) {
          boundSession = this.createUniqueSession(chat, newMatch[1].trim(), { select: true });
        } else {
          const found = this.findSessionAcrossChats(chat, arg);
          if (!found) return this.send(chat, `找不到会话「${arg}」。可先在私聊发「会话列表」查看，或发「绑定群 新建 ${arg}」创建专属会话。`);
          sourceChat = found.sourceChat;
          boundSession = found.session;
        }
        this.groupBindings[chat] = { mode: 'dedicated', autoReply: true, sourceChat, sessionId: boundSession.id };
        this.save();
        return this.send(chat, `✅ 本群已绑定为【${boundSession.name} · ${boundSession.id}】专属群（免 @，仅 Owner 生效）。\n之后在本群直接打字即可对话，该会话的状态卡片与结果都会推送到这里。`, undefined, boundSession.id);
      }
      if (/^(?:\/unbind|解绑群)$/i.test(text)) {
        delete this.groupBindings[chat];
        this.save();
        return this.send(chat, '已解除本群绑定（恢复为普通群，需 @ 机器人触发）。');
      }
      if (/^(?:\/group|群状态)$/i.test(text)) {
        if (!groupBinding) return this.send(chat, '本群尚未绑定。可发送「开启话题模式」或「绑定群 <会话ID/名称>」。');
        if (groupBinding.mode === 'dedicated') {
          const sObj = this.sessions[groupBinding.sourceChat]?.[groupBinding.sessionId];
          return this.send(chat, `当前模式：项目专属群（免 @）\n绑定会话：${sObj ? `${sObj.name} [${sObj.id}]` : groupBinding.sessionId}`);
        }
        const topicCount = Object.keys(groupBinding.topics || {}).length;
        const pfxNote = groupBinding.defaultThreadPrefix ? `\n默认执行端：Gemini 多话题中继（${groupBinding.defaultThreadPrefix}）` : '';
        return this.send(chat, `当前模式：话题群模式（一话题一任务，免 @）${pfxNote}\n已登记话题数：${topicCount}`, undefined, undefined, m.root_id ? { replyTo: m.root_id, replyInThread: true } : null);
      }

      // Scheme 1: Topic Group routing (every top-level message / root_id is an isolated task thread!)
      if (groupBinding?.mode === 'topic') {
        const rootId = m.root_id || m.message_id;
        const replyOpts = { replyTo: rootId, replyInThread: true };
        groupBinding.topics ||= {};
        let ref = groupBinding.topics[rootId];

        if (/^(?:\/unbind-topic|解绑话题)$/i.test(text)) {
          const oldRef = groupBinding.topics[rootId];
          const oldSess = oldRef ? this.sessions[oldRef.sourceChat]?.[oldRef.sessionId] : null;
          if (oldSess?.threadId && groupBinding.defaultThreadPrefix && oldSess.threadId.startsWith(groupBinding.defaultThreadPrefix)) {
            this.codex.call('gdev/unbindTopic', { threadId: oldSess.threadId }, 5000).catch(() => {});
          }
          delete groupBinding.topics[rootId];
          this.save();
          return this.send(chat, '已解除当前话题的会话绑定。', undefined, undefined, replyOpts);
        }

        const bindTopicMatch = text.match(/^(?:\/bind|绑定)\s+(.+)$/i);
        if (bindTopicMatch) {
          const arg = bindTopicMatch[1].trim();
          const found = this.findSessionAcrossChats(chat, arg);
          if (!found) return this.send(chat, `找不到会话「${arg}」。可发「绑定 <会话ID或名称>」，或直接发任务自动建新会话。`, undefined, undefined, replyOpts);
          groupBinding.topics[rootId] = { sourceChat: found.sourceChat, sessionId: found.session.id };
          this.save();
          return this.send(chat, `✅ 本话题已绑定到【${found.session.name} · ${found.session.id}】。之后在本话题直接发消息即可。`, undefined, found.session.id, replyOpts);
        }

        let topicSession = ref ? this.sessions[ref.sourceChat]?.[ref.sessionId] : null;
        let topicSourceChat = ref?.sourceChat || chat;
        if (!topicSession) {
          if (groupBinding.defaultThreadPrefix) {
            topicSourceChat = chat;
            topicSession = this.createUniqueSession(chat, text, { select: false });
            topicSession.threadId = `${groupBinding.defaultThreadPrefix}${rootId}`;
            groupBinding.topics[rootId] = { sourceChat: topicSourceChat, sessionId: topicSession.id };
            this.save();
          } else {
            const ownerChat = this.state.owner?.chatId;
            let addressedExisting = null;
            if (ownerChat) {
              try { addressedExisting = this.addressedSession(ownerChat, text); } catch {}
            }
            if (addressedExisting) {
              topicSourceChat = ownerChat;
              topicSession = addressedExisting.session;
              groupBinding.topics[rootId] = { sourceChat: topicSourceChat, sessionId: topicSession.id };
              this.save();
              text = addressedExisting.text;
              if (!text) return this.send(chat, `✅ 本话题已绑定到【${topicSession.name} · ${topicSession.id}】。`, undefined, topicSession.id, replyOpts);
            } else {
              topicSourceChat = chat;
              topicSession = this.createUniqueSession(chat, text, { select: false });
              groupBinding.topics[rootId] = { sourceChat: topicSourceChat, sessionId: topicSession.id };
              this.save();
            }
          }
        }

        let tMatch;
        if ((tMatch = text.match(/^(?:\/rename|重命名)\s+(.+)$/i))) {
          const newName = tMatch[1].trim();
          if (newName.length > 60) return this.send(chat, '名称须不超过60字。', undefined, topicSession.id, replyOpts);
          topicSession.name = newName;
          this.save();
          return this.send(chat, `当前话题会话已重命名为：${newName} [${topicSession.id}]。`, undefined, topicSession.id, replyOpts);
        }
        if (/^(?:\/stop|停止)$/i.test(text)) {
          const run = this.runtime.get(this.key(topicSourceChat, topicSession.id));
          if (!run?.busy) return this.send(chat, '当前话题没有运行中的轮次。', undefined, topicSession.id, replyOpts);
          run.replyChat = chat; run.replyTo = rootId; run.replyInThread = true;
          if (!run.turnId) { run.cancelWhenStarted = true; return this.sendRun(run, '已请求停止，任务启动后立即中断。'); }
          await this.codex.call('turn/interrupt', { threadId: run.threadId, turnId: run.turnId });
          return this.sendRun(run, '已请求中断。已执行的修改会保留。');
        }
        if (/^(?:\/status|状态)$/i.test(text)) {
          const run = this.runtime.get(this.key(topicSourceChat, topicSession.id));
          return this.send(chat, `话题会话：${topicSession.name} [${topicSession.id}]\n运行状态：${run?.busy ? '执行中' : '空闲'}\n线程：${topicSession.threadId || '尚未创建'}`, undefined, topicSession.id, replyOpts);
        }
        if (!this.canHandleSession(topicSession)) return this.send(chat, '该会话所在执行端当前不可用，旧上下文仍保留。', undefined, topicSession.id, replyOpts);
        this.log('task_routed', { chat, messageId: m.message_id, rootId, sessionId: topicSession.id, threadId: topicSession.threadId, routing: 'topic' });
        return this.enqueueTask(topicSourceChat, topicSession, text, m.message_id, { replyChat: chat, replyTo: rootId, replyInThread: true });
      }

      // Scheme 2: Dedicated Project Group routing (entire group 1:1 bound to one session!)
      if (groupBinding?.mode === 'dedicated') {
        const dSourceChat = groupBinding.sourceChat;
        const dSession = this.sessions[dSourceChat]?.[groupBinding.sessionId];
        if (!dSession) {
          return this.send(chat, `本群绑定的会话 [${groupBinding.sessionId}] 已不存在，请发「绑定群 <会话ID>」重新绑定或「解绑群」。`);
        }
        let dMatch;
        if ((dMatch = text.match(/^(?:\/rename|重命名)\s+(.+)$/i))) {
          const newName = dMatch[1].trim();
          if (newName.length > 60) return this.send(chat, '名称须不超过60字。');
          dSession.name = newName;
          this.save();
          return this.send(chat, `专属群会话已重命名为：${newName} [${dSession.id}]。`, undefined, dSession.id);
        }
        if (/^(?:\/stop|停止)$/i.test(text)) {
          const run = this.runtime.get(this.key(dSourceChat, dSession.id));
          if (!run?.busy) return this.send(chat, '本群绑定会话没有运行中的轮次。', undefined, dSession.id);
          run.replyChat = chat; run.replyTo = null; run.replyInThread = false;
          if (!run.turnId) { run.cancelWhenStarted = true; return this.sendRun(run, '已请求停止，任务启动后立即中断。'); }
          await this.codex.call('turn/interrupt', { threadId: run.threadId, turnId: run.turnId });
          return this.sendRun(run, '已请求中断。已执行的修改会保留。');
        }
        if (/^(?:\/status|状态)$/i.test(text)) {
          const run = this.runtime.get(this.key(dSourceChat, dSession.id));
          return this.send(chat, `专属群会话：${dSession.name} [${dSession.id}]\n运行状态：${run?.busy ? '执行中' : '空闲'}\n线程：${dSession.threadId || '尚未创建'}`, undefined, dSession.id);
        }
        if (!this.canHandleSession(dSession)) return this.send(chat, '该会话所在执行端当前不可用，旧上下文仍保留。', undefined, dSession.id);
        this.log('task_routed', { chat, messageId: m.message_id, sessionId: dSession.id, threadId: dSession.threadId, routing: 'dedicated_group' });
        return this.enqueueTask(dSourceChat, dSession, text, m.message_id, { replyChat: chat, replyTo: null, replyInThread: false });
      }
    }
    this.ensureSessions(chat);
    let routing = 'selected';
    let addressed;
    try { addressed = this.addressedSession(chat,text); } catch(error) { return this.send(chat,error.message); }
    if (addressed) {
      this.select(chat,addressed.session); text = addressed.text; routing = 'prefix';
      if (!text) return this.send(chat, `已切换：${addressed.session.name} [${addressed.session.id}]。`, undefined, addressed.session.id);
    } else if (m.parent_id && !/^(?:\/(?:use|new|sessions|help|task|status|stop)|切换|新会话|会话列表|帮助|状态|停止|回答)(?:\s|$)/i.test(text)) {
      let reply = this.state.messageRoutes?.[m.parent_id];
      if (!reply && this.resolveReply) {
        try {
          const original = await this.resolveReply(chat,m.parent_id);
          const addressedReply = typeof original === 'string' ? this.addressedSession(chat,original) : null;
          if (addressedReply) {
            reply = { chat, sessionId: addressedReply.session.id, at: Date.now() };
            (this.state.messageRoutes ||= {})[m.parent_id] = reply; this.save();
          }
        } catch(error) { this.log('reply_route_lookup_error', this.safe(error.message)); }
      }
      const target = reply?.chat === chat && this.ensureSessions(chat)[reply.sessionId];
      if (target) { this.select(chat,target); routing = 'reply'; }
      else if (Object.keys(this.ensureSessions(chat)).length>1) return this.send(chat,'这条引用尚未登记所属会话，请在文字前加会话名称或ID，例如“后端服务 你的要求”。本条尚未执行。');
    }
    if (/^(?:\/sessions|会话列表)$/i.test(text)) return this.send(chat, this.listSessions(chat));
    let match;
    if ((match = text.match(/^(?:\/new|新会话)(?:\s+(.+))?$/i))) {
      try {
        const session = this.createSession(chat, match[1]?.trim());
        return this.send(chat, `已创建并切换：${session.name} [${session.id}]。请发送任务并说明服务器和项目；其他会话继续运行。`, undefined, session.id);
      } catch (error) { return this.send(chat, error.message); }
    }
    if ((match = text.match(/^(?:\/use|切换)\s+(.+)$/i))) {
      const session = this.findSession(chat, match[1].trim());
      if (!session) return this.send(chat, '找不到会话。发送“会话列表”查看名称和ID。');
      this.select(chat, session);
      return this.send(chat, `已切换：${session.name} [${session.id}]。其他会话继续运行。`, undefined, session.id);
    }
    if ((match = text.match(/^(?:\/rename|重命名)\s+(.+)$/i))) {
      const session = this.selected(chat), name = match[1].trim();
      if (!session) return this.send(chat, '请先创建会话。');
      if (name.length > 60 || Object.values(this.sessions[chat]).some(x => x.id !== session.id && x.name === name)) return this.send(chat, '名称须不超过60字且不能重复。');
      session.name = name; this.save();
      if (this.watches) { for (const w of this.watches.state.watches) if (w.chat === chat && w.sessionId === session.id) w.label = name; this.watches.save(); }
      return this.send(chat, `当前会话已命名为：${name} [${session.id}]。`);
    }
    if (/^(?:\/watches|监听列表)$/i.test(text)) return this.send(chat, this.watches?.summary(chat) || '尚未绑定远程会话');
    if ((match = text.match(/^(?:\/unwatch|取消监听)\s+(\S+)$/i))) {
      const removed = this.watches?.remove(chat, match[1]);
      return this.send(chat, removed ? '已取消该监听，远程任务继续运行。' : '找不到该监听ID。');
    }
    if ((match = text.match(/^(?:\/watch|监听)\s+(\S+)\s+(\S+)$/i))) {
      try {
        const host = resolveHostAlias(match[1]);
        const session = this.selected(chat);
        if (!this.watches) throw new Error('监听服务尚未就绪。');
        const watch = this.watches.register(chat, host, match[2], new Date().toISOString(), { sessionId: session?.id, label: session?.name });
        return this.send(chat, `已添加监听 [${watch.id}]：${host}。从现在起回传该远程会话的结束结果；发送“监听列表”查看。`);
      } catch (error) { return this.send(chat, `监听未添加：${error.message}`); }
    }
    if (/^\/(?:use|rename|watch|unwatch)\b/i.test(text) || (/^\/task\b/i.test(text) && !/^\/task\s+\S+\s+[\s\S]+$/i.test(text))) return this.send(chat, '指令格式不完整，请发送“帮助”查看用法。');
    let session = this.selected(chat);
    if ((match = text.match(/^(?:\/status|状态)(?:\s+(.+))?$/i))) {
      const target = match[1] ? this.findSession(chat, match[1].trim()) : session;
      if (match[1] && !target) return this.send(chat, '找不到会话。发送“会话列表”查看。');
      const run = target && this.runtime.get(this.key(chat, target.id));
      const pending = [...this.approvals.entries()].filter(([, x]) => x.run.chat === chat && x.run.sessionId === target?.id).map(([id]) => id);
      const onMac = this.codex.isMacThread?.(target?.threadId);
      let turnState = run?.busy ? '执行中' : '空闲';
      if (onMac) {
        try {
          const result = await this.codex.call('thread/read', { threadId: target.threadId, includeTurns: false }, 8000);
          turnState = result.thread.status?.type === 'active' ? '执行中' : '空闲';
        } catch { turnState = 'Mac 暂不可达'; }
      }
      return this.send(chat, `桥接位置：${this.location}\nCodex执行端：${onMac ? "本机 Mac" : this.executorLabel}\n执行模式：${onMac ? "沿用 Mac 会话设置" : "直接执行，无审批"}\n当前会话：${target ? `${target.name} [${target.id}]` : '尚未创建'}\nCodex轮次：${turnState}\n远程任务监听：${this.watches?.summary(chat) || '尚未绑定远程会话'}\n${pending.length ? '等待回答：' + pending.join('、') : '没有待回答问题'}\n线程：${target?.threadId || '尚未创建'}\n\n${this.listSessions(chat)}`, undefined, target?.id);
    }
    if ((match = text.match(/^(?:\/stop|停止)(?:\s+(.+))?$/i))) {
      const target = match[1] ? this.findSession(chat, match[1].trim()) : session;
      const run = target && this.runtime.get(this.key(chat, target.id));
      if (!run?.busy) return this.send(chat, '指定会话没有运行中的轮次。');
      if (!run.turnId) { run.cancelWhenStarted = true; return this.sendRun(run, '已请求停止，任务启动后立即中断。'); }
      await this.codex.call('turn/interrupt', { threadId: run.threadId, turnId: run.turnId });
      return this.sendRun(run, '已请求中断。已执行的修改会保留；服务器后台任务需要另行检查。');
    }
    const approval = text.match(/^(批准|拒绝|回答)\s+([a-f0-9]{8})(?:\s+([\s\S]+))?$/i);
    if (approval) {
      if (approval[1] !== '回答') return this.send(chat, '已切换为直接执行，旧审批编号无需再回复。');
      return this.resolveApproval(chat, approval[1], approval[2].toLowerCase(), approval[3]);
    }
    if ((match = text.match(/^\/task\s+(\S+)\s+([\s\S]+)$/i))) {
      session = this.findSession(chat, match[1]);
      if (!session) return this.send(chat, '找不到会话。发送“会话列表”查看。');
      text = match[2]; routing = 'task';
    }
    if (!session) session = this.createSession(chat);
    if (!this.canHandleSession(session)) return this.send(chat, '该会话所在执行端当前不可用，旧上下文仍保留。');
    this.log('task_routed', { chat, messageId: m.message_id, sessionId: session.id, threadId: session.threadId, routing });
    return this.enqueueTask(chat, session, text, m.message_id);
  }

  enqueueTask(chat, session, text, messageId, replyTarget = null) {
    const key = this.key(chat, session.id);
    const previous = this.taskQueues.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(() => this.startOrSteer(chat, session, text, messageId, replyTarget));
    this.taskQueues.set(key, next);
    next.finally(() => { if (this.taskQueues.get(key) === next) this.taskQueues.delete(key); }).catch(() => {});
    return next;
  }

  setActiveTurn(run, turnId) {
    if (!run.busy || run.turnId !== turnId) {
      run.started = Date.now();
      run.finals = [];
      run.tools = 0;
      run.lastProgress = 0;
    }
    run.busy = true;
    run.turnId = turnId;
  }

  async steerActiveTurn(run, input, messageId) {
    let turnId = run.turnId;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!turnId || attempt > 0) {
        const { data } = await this.codex.call('thread/turns/list', {
          threadId: run.threadId, limit: 5, itemsView: 'notLoaded',
        });
        turnId = data.find(turn => turn.status === 'inProgress')?.id;
        if (!turnId) return null;
      }
      this.setActiveTurn(run, turnId);
      try {
        await this.codex.call('turn/steer', {
          threadId: run.threadId, expectedTurnId: turnId, input, clientUserMessageId: messageId,
        });
        return turnId;
      } catch (error) {
        // Retry only when Codex explicitly rejected the input before accepting it.
        if (attempt === 2 || !/expected active turn id .+ but found |no active turn/i.test(error.message)) throw error;
      }
    }
  }

  async startOrSteer(chat, session, text, messageId, replyTarget = null) {
    const now = Date.now();
    const runtimeKey = this.key(chat, session.id);
    const input = [{ type: 'text', text }];
    const current = this.runtime.get(runtimeKey);
    if (current?.busy) {
      if (replyTarget?.replyChat) {
        current.replyChat = replyTarget.replyChat;
        current.replyTo = replyTarget.replyTo || null;
        current.replyInThread = Boolean(replyTarget.replyInThread);
      }
      let turnId;
      try {
        turnId = await this.steerActiveTurn(current, input, messageId);
      } catch (error) {
        await this.sendRun(current, '补充要求未能加入当前轮次：' + this.safe(error.message));
        return { accepted: false, error: error.message };
      }
      if (turnId) {
        await this.upsertProgressCard(current, '已收到补充要求，继续执行当前任务…');
        return { accepted: true, mode: 'steered', threadId: current.threadId, turnId };
      }
    }
    const run = {
      chat,
      replyChat: replyTarget?.replyChat || chat,
      replyTo: replyTarget?.replyTo || null,
      replyInThread: Boolean(replyTarget?.replyInThread),
      sessionId: session.id,
      name: session.name,
      threadId: session.threadId,
      turnId: null,
      busy: true,
      started: now,
      lastProgress: 0,
      finals: [],
      tools: 0,
      statusCardId: null,
      promptPreview: text.replace(/\s+/g, ' ').trim().slice(0, 100),
    };
    this.runtime.set(runtimeKey, run);
    let startRequested = false;
    try {
      await this.upsertProgressCard(run, '已收到，开始处理…', { forceNew: true });
      const options = this.threadOptions(session);
      if (!run.loaded) {
        const thread = await this.codex.call(run.threadId ? 'thread/resume' : 'thread/start', run.threadId ? { ...options, threadId: run.threadId, excludeTurns: true } : options, 90000);
        run.threadId = thread.thread.id; run.loaded = true; delete session.restoreError;
        session.threadId = run.threadId;
        if (this.selected(chat)?.id === session.id) this.select(chat, session); else this.save();
        if (thread.thread.status?.type === 'active') {
          const turnId = await this.steerActiveTurn(run, input, messageId);
          if (turnId) {
            await this.sendRun(run, '已把指令加入当前轮次。');
            return { accepted: true, mode: 'steered', threadId: run.threadId, turnId };
          }
          run.turnId = null;
        }
      }
      startRequested = true;
      const result = await this.codex.call('turn/start', { threadId: run.threadId, approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'dangerFullAccess' }, input, clientUserMessageId: messageId });
      if (!run.turnId) run.turnId = result.turn.id;
      if (run.cancelWhenStarted) await this.codex.call('turn/interrupt', { threadId: run.threadId, turnId: run.turnId });
      return { accepted: true, mode: 'started', threadId: run.threadId, turnId: run.turnId };
    } catch (error) {
      // A lost acknowledgement must not allow a duplicate turn to start.
      if (startRequested && run.turnId) {
        this.log('turn_start_uncertain', this.safe(error.message));
        await this.sendRun(run, '启动确认未能返回，但已收到任务开始事件。请发送“状态”查看或“停止”中断，避免重复执行。');
        return { accepted: true, mode: 'uncertain', threadId: run.threadId, turnId: run.turnId };
      }
      if (!startRequested && run.turnId) {
        await this.sendRun(run, '补充要求未能加入当前轮次：' + this.safe(error.message));
        return { accepted: false, error: error.message };
      }
      run.busy = false;
      this.log('turn_start_error', this.safe(error.message));
      if (this.sendCardRaw) {
        await this.deliverFinalRun(run, { status: 'failed', error: '任务未能启动：' + error.message + '\n可重试；若会话无法恢复，发送“新会话”后重新下达任务。' });
      } else {
        await this.sendRun(run, '任务未能启动：' + error.message + '\n可重试；若会话无法恢复，发送“新会话”后重新下达任务。');
      }
      return { accepted: false, error: error.message };
    }
  }

  async onNotification(msg) {
    const p = msg.params || {};
    if (msg.method === 'gdev/events/ready') {
      void this.pollGdevTopicEvents().catch(error => this.log('gdev_events_poll_error', this.safe(error.message)));
      return;
    }
    if (msg.method === 'gdev/titleBound' && p.threadId && p.geminiTitle) {
      const newTitle = String(p.geminiTitle).trim().slice(0, 60);
      if (newTitle) {
        const found = this.findSessionByThreadId(p.threadId);
        if (found) {
          const incomingTemp = isTemporaryTopicTitle(newTitle);
          const allowOverwrite = !incomingTemp || !found.session.name || isTemporaryTopicTitle(found.session.name);
          if (allowOverwrite) {
            found.session.name = newTitle;
            const runMatch = this.runtimeForThread(p.threadId);
            if (runMatch) runMatch.name = newTitle;
            for (const binding of Object.values(this.groupBindings || {})) {
              if (binding?.mode !== 'topic' || !binding.topics) continue;
              for (const ref of Object.values(binding.topics)) {
                if (ref.sourceChat === found.chat && ref.sessionId === found.session.id) {
                  ref.geminiTitle = newTitle;
                }
              }
            }
            this.save();
          }
        }
      }
      return;
    }
    const run = this.runtimeForThread(p.threadId); if (!run) return;
    if (msg.method === 'turn/started') {
      this.setActiveTurn(run, p.turn.id);
      return;
    }
    const turnId = p.turnId || (msg.method === 'turn/completed' ? p.turn?.id : null);
    if (turnId && run.turnId && turnId !== run.turnId) return;
    if (msg.method === 'serverRequest/resolved') {
      for (const [id, request] of this.approvals) if (String(request.id) === String(p.requestId) && request.run === run) this.approvals.delete(id);
      return;
    }
    if (msg.method === 'item/completed' && p.item?.type === 'commandExecution' && this.watches) {
      for (const target of detectSessions(p.item.command || '')) this.watches.register(run.chat, target.host, target.file, new Date(run.started).toISOString(), { sessionId: run.sessionId, label: this.label(run) });
      return;
    }
    if (msg.method === 'item/completed' && p.item?.type === 'agentMessage') {
      if (p.item.phase === 'commentary') {
        const minGap = this.sendCardRaw ? 3000 : 10000;
        if (Date.now() - run.lastProgress > minGap) { run.lastProgress = Date.now(); await this.upsertProgressCard(run, p.item.text); }
      } else if (p.item.text) run.finals.push(p.item.text);
      return;
    }
    if (msg.method === 'item/started' && ['commandExecution', 'mcpToolCall', 'dynamicToolCall'].includes(p.item?.type)) {
      run.tools++;
      const minGap = this.sendCardRaw ? 4000 : 30000;
      if (Date.now() - run.lastProgress > minGap) { run.lastProgress = Date.now(); await this.upsertProgressCard(run, `正在执行任务，已开始 ${run.tools} 次工具操作。`); }
      return;
    }
    if (msg.method !== 'turn/completed') return;
    run.busy = false;
    for (const [id, request] of this.approvals) if (request.run === run) this.approvals.delete(id);
    const turn = p.turn;
    this.log('turn_completed', { chat: run.chat, status: turn.status });
    if (this.nativeReplies[run.sessionId]?.threadId === run.threadId) {
      if (run.statusCardId) {
        this.nativeProgressCards.set(run.sessionId, { turnId: run.turnId, messageId: run.statusCardId, startedAt: run.started });
        run.statusCardId = null;
      }
      run.finals = [];
      return;
    }
    const answer = run.finals.join('\n\n'); run.finals = [];
    await this.deliverFinalRun(run, { status: turn.status || 'completed', answer, error: turn.error?.message || '' });
  }

  async onRequest(msg) {
    const p = msg.params || {}; const run = this.runtimeForThread(p.threadId);
    if (!run || !run.busy) { this.codex.reject(msg.id, '没有对应的飞书任务'); return; }
    const method = msg.method;
    // Explicit owner preference: no approval workflow or model-based reviewer.
    if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
      this.codex.respond(msg.id, { decision: 'accept' }); return;
    }
    if (method === 'item/permissions/requestApproval') {
      this.codex.respond(msg.id, { permissions: p.permissions, scope: 'session' }); return;
    }
    if (method !== 'item/tool/requestUserInput') {
      if (method === 'mcpServer/elicitation/request') this.codex.respond(msg.id, { action: 'decline', content: null });
      else this.codex.reject(msg.id, '飞书桥接暂不支持此交互，请使用本机 Codex 完成');
      await this.sendRun(run, `此操作需要本机处理：${method}。桥接未自动批准。`); return;
    }
    const id = crypto.randomBytes(4).toString('hex');
    this.approvals.set(id, { id: msg.id, method, params: p, run, created: Date.now() });
    const questions = p.questions.map(q => `${q.question}${q.options?.length ? '\n选项：' + q.options.map(x => x.label).join(' / ') : ''}`).join('\n\n');
    const qText = `需要你的回答（${id}）：\n${questions}\n\n回复：回答 ${id} 你的答案\n多个问题请按顺序用“ | ”分隔。`;
    if (this.sendCardRaw) {
      this.recordTerminalEvent(run, qText);
      const target = this.deliveryTarget(run);
      const topicMode = this.isTopicGroup(target.chat);
      const opts = target.replyTo ? { replyTo: target.replyTo, replyInThread: target.replyInThread } : null;
      const { card } = buildTaskCard({ label: this.label(run), sessionId: run.sessionId || 'default', status: 'attention', body: this.safe(qText), mentionOpenId: this.groupBindings?.[target.chat] ? (this.state.owner?.openId || '') : '', topicMode });
      await this.sendCard(target.chat, card, undefined, run.sessionId, opts);
    } else {
      await this.sendRun(run, qText);
    }
  }

  async resolveApproval(chat, action, id, answer) {
    const request = this.approvals.get(id);
    if (!request || request.run.chat !== chat || !request.run.busy) return this.send(chat, '这个编号已失效或不属于当前聊天。');
    let result;
    if (request.method === 'item/tool/requestUserInput') {
      if (action !== '回答' || !answer) return this.send(chat, `请回复：回答 ${id} 你的答案`);
      const answers = answer.split(/\s*\|\s*/);
      if (answers.length !== request.params.questions.length) return this.send(chat, `需要回答 ${request.params.questions.length} 个问题，请按顺序用“ | ”分隔。`);
      result = { answers: Object.fromEntries(request.params.questions.map((q, i) => [q.id, { answers: [answers[i]] }])) };
    } else {
      if (!['批准', '拒绝'].includes(action)) return this.send(chat, `请回复“批准 ${id}”或“拒绝 ${id}”。`);
      const accepted = action === '批准';
      result = request.method === 'item/permissions/requestApproval'
        ? { permissions: accepted ? request.params.permissions : {}, scope: 'turn' }
        : { decision: accepted ? 'accept' : 'decline' };
    }
    this.codex.respond(request.id, result); this.approvals.delete(id);
    await this.sendRun(request.run, '已提交，Codex 将继续处理。');
  }
}
