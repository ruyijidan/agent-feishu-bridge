import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';

const execFileAsync = promisify(execFile);

export const agyThreadId = (process.env.AGY_THREAD_ID || '').trim();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LS_ADDR_RE = /^(localhost|127\.0\.0\.1):([1-9]\d{1,4})$/;
const TOKEN_RE = /^[A-Za-z0-9._-]{16,256}$/;
const FEISHU_TURN_RE = /content=\[飞书指令 turn=([0-9a-f-]+)\]\r?\n/i;

export function createAgentApiHandler({
  threadId = agyThreadId,
  cwd = process.env.AGY_CWD || os.homedir(),
  endpointsDir = path.join(process.env.BRIDGE_STATE_DIR || '/var/lib/agent-feishu-bridge', 'agy-endpoints'),
  agyBin = process.env.AGY_BIN || path.join(os.homedir(), '.local/bin/agy'),
  startScript = process.env.AGY_START_SCRIPT || path.resolve(import.meta.dirname, 'start-agy-tmux.sh'),
  autoStart = true,
  pollMs = 1000,
} = {}) {
  const normalizedId = String(threadId).trim().toLowerCase();
  if (!UUID_RE.test(normalizedId)) {
    throw new Error('无效的 AGY 会话 ID 配置');
  }
  const resolvedEndpointsDir = path.resolve(endpointsDir);
  const endpointFile = path.resolve(resolvedEndpointsDir, `${normalizedId}.json`);
  if (!endpointFile.startsWith(resolvedEndpointsDir + path.sep)) {
    throw new Error('端点文件路径越界');
  }
  const brainBase = path.resolve(os.homedir(), '.gemini/antigravity-cli/brain');
  const transcript = path.resolve(brainBase, normalizedId, '.system_generated/logs/transcript.jsonl');
  if (!transcript.startsWith(brainBase + path.sep)) {
    throw new Error('日志文件路径越界');
  }

  const subscribers = new Map();
  let active;
  let timer;
  let ticking = false;
  let bootingPromise;
  let savedStatusCache = { at: 0, value: 'idle' };

  function cleanEnv(extra = {}) {
    return {
      HOME: os.homedir(),
      PATH: `${path.dirname(agyBin)}:${path.dirname(process.execPath)}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
      USER: os.userInfo().username,
      LANG: process.env.LANG || 'C.UTF-8',
      NO_PROXY: process.env.NO_PROXY || 'localhost,127.0.0.1',
      no_proxy: process.env.no_proxy || process.env.NO_PROXY || 'localhost,127.0.0.1',
      ...extra,
    };
  }

  function readEndpointRecord() {
    let raw;
    try {
      raw = fs.readFileSync(endpointFile, 'utf8');
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(raw);
      const addrMatch = LS_ADDR_RE.exec(String(parsed?.lsAddress || '').trim());
      const csrfToken = String(parsed?.csrfToken || '').trim();
      if (!addrMatch || Number(addrMatch[2]) > 65535 || !TOKEN_RE.test(csrfToken)) return null;
      if (String(parsed?.conversationId || '').trim().toLowerCase() !== normalizedId) return null;
      return {
        host: addrMatch[1],
        port: Number(addrMatch[2]),
        lsAddress: `${addrMatch[1]}:${Number(addrMatch[2])}`,
        csrfToken,
        registeredAt: parsed.registeredAt || '',
      };
    } catch {
      return null;
    }
  }

  function getConversation(endpoint) {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ conversationId: normalizedId });
      const req = http.request({
        hostname: endpoint.host,
        port: endpoint.port,
        path: '/product.v1.ConversationService/GetConversation',
        method: 'POST',
        timeout: 3500,
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': endpoint.csrfToken,
          'Content-Length': Buffer.byteLength(body),
        },
      }, res => {
        const chunks = [];
        let total = 0;
        res.on('data', chunk => {
          total += chunk.length;
          if (total > 262144) {
            req.destroy(new Error('AGY 状态响应过大'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            reject(new Error(`AGY 语言服务返回状态 ${res.statusCode}`));
            return;
          }
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (String(data?.id || '').toLowerCase() !== normalizedId) {
              reject(new Error('AGY 语言服务返回的会话 ID 不一致'));
              return;
            }
            resolve(data);
          } catch {
            reject(new Error('AGY 语言服务返回格式无效'));
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error('连接 AGY 语言服务超时')));
      req.on('error', reject);
      req.end(body);
    });
  }

  async function probeLive() {
    const endpoint = readEndpointRecord();
    if (!endpoint) return null;
    try {
      const conversation = await getConversation(endpoint);
      return { endpoint, conversation };
    } catch {
      return null;
    }
  }

  async function checkSavedStatus({ cached = false } = {}) {
    if (cached && Date.now() - savedStatusCache.at < 5000) {
      return savedStatusCache.value;
    }
    const { stdout } = await execFileAsync(agyBin, ['conversations', 'list', '--limit', '0'], {
      cwd,
      env: cleanEnv(),
      timeout: 10000,
    });
    const row = stdout.split('\n').find(line => line.toLowerCase().startsWith(normalizedId + ' '));
    const value = !row ? 'missing' : /\sactive(?:\s|$)/.test(row) ? 'active' : 'idle';
    savedStatusCache = { at: Date.now(), value };
    return value;
  }

  async function bootBackgroundSession() {
    if (!bootingPromise) {
      bootingPromise = (async () => {
        const status = await checkSavedStatus();
        if (status === 'missing') throw new Error('找不到绑定的 AGY 会话记录');
        if (status === 'active') {
          throw new Error('本机原生 AGY 会话已打开但尚未登记桥接端点，请在该终端执行一次 /feishu-bind');
        }
        if (!autoStart || !startScript || !fs.existsSync(startScript)) {
          throw new Error('本机原生 AGY 会话当前未启动，请先运行 agy-36 启动');
        }
        const beforeStat = fs.existsSync(endpointFile) ? fs.statSync(endpointFile).mtimeMs : 0;
        await new Promise((resolve, reject) => {
          const child = spawn('/bin/bash', [startScript, '--background'], {
            cwd,
            env: cleanEnv({ TERM: 'xterm-256color', AGY_THREAD_ID: normalizedId }),
            stdio: ['ignore', 'ignore', 'pipe'],
          });
          let stderr = '';
          child.stderr.on('data', chunk => {
            if (stderr.length < 4096) stderr += chunk.toString('utf8');
          });
          child.on('error', reject);
          child.on('close', code => {
            if (code === 0) resolve();
            else reject(new Error(stderr.trim() || '后台拉起 本机原生 AGY 会话失败'));
          });
        });
        const deadline = Date.now() + 90000;
        while (Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 1200));
          const mtime = fs.existsSync(endpointFile) ? fs.statSync(endpointFile).mtimeMs : 0;
          if (mtime > beforeStat) {
            const live = await probeLive();
            if (live && live.conversation.state?.runState === 'RUN_STATE_IDLE') return live;
          }
        }
        throw new Error('本机原生 AGY 会话后台启动超时，请检查 36 tmux 会话状态');
      })().finally(() => {
        bootingPromise = undefined;
      });
    }
    return bootingPromise;
  }

  async function ensureEndpoint({ allowAutoStart = false } = {}) {
    const live = await probeLive();
    if (live) return live;
    if (!allowAutoStart) {
      const status = await checkSavedStatus();
      if (status === 'active') {
        throw new Error('本机原生 AGY 会话已打开但尚未登记桥接端点，请在该终端执行一次 /feishu-bind');
      }
      if (status === 'missing') throw new Error('找不到绑定的 AGY 会话记录');
      return null;
    }
    return bootBackgroundSession();
  }

  async function sendAgentApiMessage(endpoint, content) {
    await execFileAsync(agyBin, ['agentapi', 'send-message', normalizedId, content], {
      cwd,
      env: cleanEnv({
        ANTIGRAVITY_LS_ADDRESS: endpoint.lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: endpoint.csrfToken,
      }),
      timeout: 15000,
    });
  }

  function emit(method, params) {
    for (const send of subscribers.values()) {
      send({ method, params: { threadId: normalizedId, ...params } });
    }
  }

  function stopLoop() {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  function completed(run, status, message) {
    if (active !== run) return;
    stopLoop();
    active = undefined;
    if (status === 'failed' && run.error) {
      emit('item/completed', {
        turnId: run.id,
        item: { type: 'agentMessage', phase: 'commentary', text: 'AGY 执行失败：' + run.error },
      });
    } else if (message) {
      emit('item/completed', {
        turnId: run.id,
        item: { type: 'agentMessage', phase: 'final_answer', text: message },
      });
    }
    emit('turn/completed', {
      turn: {
        id: run.id,
        status,
        ...(run.error ? { error: { message: run.error } } : {}),
      },
    });
  }

  function tail() {
    if (!fs.existsSync(transcript)) return [];
    const fd = fs.openSync(transcript, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      if (size === 0) return [];
      const length = Math.min(size, 1024 * 1024);
      const buffer = Buffer.alloc(length);
      const bytes = fs.readSync(fd, buffer, 0, length, size - length);
      const lines = buffer.toString('utf8', 0, bytes).split('\n');
      if (size > length) lines.shift();
      return lines.flatMap(line => {
        if (!line.trim()) return [];
        try { return [JSON.parse(line)]; } catch { return []; }
      });
    } finally {
      fs.closeSync(fd);
    }
  }

  function isTurnStart(row) {
    if (!Number.isSafeInteger(row?.step_index)) return false;
    if (row.type === 'USER_INPUT') return true;
    return row.type === 'SYSTEM_MESSAGE' && typeof row.content === 'string' && FEISHU_TURN_RE.test(row.content);
  }

  function isRegistrationOnlyTurn(entry) {
    return typeof entry?.rawPrompt === 'string' &&
      /<USER_REQUEST>\s*(?:\/model\s+\S+\s+)?\/feishu-bind\s*<\/USER_REQUEST>/.test(entry.rawPrompt);
  }

  function transcriptTurns(idle, params = {}) {
    const turns = [];
    const seenTurnIds = new Set();
    let entry;
    const rows = tail();
    for (let seq = 0; seq < rows.length; seq++) {
      const row = rows[seq];
      const isReactiveWakeupTurn = Boolean(
        entry?.answer &&
        entry.answerSeq > entry.lastWorkSeq &&
        row?.type === 'SYSTEM_MESSAGE' &&
        Number.isSafeInteger(row?.step_index)
      );
      if (isTurnStart(row) || isReactiveWakeupTurn) {
        if (entry) turns.push(entry);
        const baseId = 'agy-step-' + row.step_index;
        const turnId = seenTurnIds.has(baseId)
          ? `${baseId}-${Date.parse(row.created_at) || seq}`
          : baseId;
        seenTurnIds.add(turnId);
        entry = {
          id: turnId,
          rawPrompt: row.content || '',
          answer: null,
          answerSeq: -1,
          progressRow: null,
          lastWorkSeq: seq,
        };
      } else if (!entry) {
        continue;
      } else if (row.type === 'PLANNER_RESPONSE' && row.status === 'DONE' &&
          typeof row.content === 'string' && row.content.trim()) {
        entry.progressRow = row;
        if (!row.tool_calls?.length) {
          entry.answer = row;
          entry.answerSeq = seq;
        } else {
          entry.lastWorkSeq = seq;
        }
      } else if (row.type === 'PLANNER_RESPONSE' || row.type === 'SYSTEM_MESSAGE' || row.type === 'GENERIC') {
        entry.lastWorkSeq = seq;
      }
    }
    const finalVisible = idle && entry?.answer && entry.answerSeq > entry.lastWorkSeq;
    if (finalVisible) turns.push(entry);
    const progressSource = !finalVisible && !isRegistrationOnlyTurn(entry) ? entry?.progressRow : null;
    const progress = progressSource ? {
      id: 'agy-progress-' + progressSource.step_index,
      turnId: entry.id,
      text: progressSource.content.trim(),
    } : undefined;

    const completedTurns = turns
      .reverse()
      .filter(turn => turn.answer && !isRegistrationOnlyTurn(turn))
      .map(turn => ({
        id: turn.id,
        status: 'completed',
        completedAt: Math.floor(Date.parse(turn.answer.created_at) / 1000) || 1,
        items: params.itemsView === 'notLoaded' ? [] : [{
          type: 'agentMessage',
          phase: 'final_answer',
          text: turn.answer.content.trim(),
        }],
      }));

    if (active) completedTurns.unshift({ id: active.id, status: 'inProgress', items: [] });
    const limit = Number.isSafeInteger(params.limit) ? Math.max(1, Math.min(params.limit, 100)) : 20;
    const index = params.cursor ? completedTurns.findIndex(turn => turn.id === params.cursor) : -1;
    if (params.cursor && index < 0) throw new Error('AGY 历史分页游标已失效');
    const data = completedTurns.slice(index + 1, index + 1 + limit);
    return {
      data,
      nextCursor: index + 1 + limit < completedTurns.length ? data.at(-1).id : null,
      progress,
    };
  }

  function validateInput(input) {
    if (!Array.isArray(input) || !input.length ||
        input.some(item => item?.type !== 'text' || typeof item.text !== 'string')) {
      throw new Error('AGY 桥接仅接收文字指令');
    }
    const prompt = input.map(item => item.text.replaceAll('\r\n', '\n')).join('\n').trim();
    if (!prompt || prompt.includes('\x00') || Buffer.byteLength(prompt, 'utf8') > 60000) {
      throw new Error('请输入 1 至 60000 字节的有效文字指令');
    }
    if (/^\/(?:config|settings|resume|switch|conversation|rewind|undo|exit|quit|logout|keybindings|permissions|statusline|mcp|agents)\b/i.test(prompt)) {
      throw new Error('该斜杠命令属于终端交互面板操作，请在 本机原生 AGY 终端内执行');
    }
    return prompt;
  }

  async function tick() {
    if (ticking || !active) return;
    ticking = true;
    const run = active;
    try {
      if (Date.now() > run.deadline) {
        throw new Error(run.sentAt ? 'AGY 等待回复超时，指令可能仍在执行' : 'AGY 等待当前轮次空闲超时，飞书指令未发送');
      }
      const live = await ensureEndpoint({ allowAutoStart: !run.sentAt });
      if (!live) {
        throw new Error('本机原生 AGY 语言服务连接已断开，请检查会话状态');
      }
      const runState = live.conversation.state?.runState || '';
      const idle = runState === 'RUN_STATE_IDLE';

      if (!run.sentAt) {
        if (!idle) {
          if (!run.queuedNotified) {
            run.queuedNotified = true;
            emit('item/completed', {
              turnId: run.id,
              item: {
                type: 'agentMessage',
                phase: 'commentary',
                text: '本机原生 AGY 当前正在执行其他轮次，飞书指令已进入队列，当前轮次完成后自动提交（终端无需退出或分离）。',
              },
            });
          }
          return;
        }
        const payload = `[飞书指令 turn=${run.id}]\n${run.prompt}`;
        await sendAgentApiMessage(live.endpoint, payload);
        run.sentAt = Date.now();
        run.deadline = run.sentAt + 60 * 60 * 1000;
        return;
      }

      const allRows = tail();
      const startMarker = `[飞书指令 turn=${run.id}]`;
      const startIdx = allRows.findLastIndex(row => row.type === 'SYSTEM_MESSAGE' && row.content?.includes(startMarker));
      if (startIdx < 0) {
        if (Date.now() - run.sentAt > 90000) {
          throw new Error('未能确认 AGY 写入飞书指令，请先检查终端输出，避免重复提交');
        }
        return;
      }

      const following = allRows.slice(startIdx + 1);
      const nextTurnIdx = following.findIndex(isTurnStart);
      const nextTurn = nextTurnIdx >= 0 ? following[nextTurnIdx] : null;
      const turnRows = nextTurnIdx >= 0 ? following.slice(0, nextTurnIdx) : following;

      for (const steer of run.steerMarkers) {
        const landed = turnRows.some(row => row.type === 'SYSTEM_MESSAGE' && row.content?.includes(steer.marker));
        if (!landed && !nextTurn) {
          if (Date.now() - steer.sentAt > 90000) {
            throw new Error('未能确认补充指令写入当前轮次，请检查会话状态');
          }
          return;
        }
      }

      let lastWorkSeq = -1;
      let replyRow = null;
      let replySeq = -1;
      let anyFinalPlannerStep = false;
      let errorRow = null;

      for (let i = 0; i < turnRows.length; i++) {
        const row = turnRows[i];
        if (row.type === 'ERROR_MESSAGE' || row.status === 'ERROR') {
          errorRow = row;
        }
        if (row.type === 'PLANNER_RESPONSE' && row.status === 'DONE' && !row.tool_calls?.length) {
          anyFinalPlannerStep = true;
          if (typeof row.content === 'string' && row.content.trim()) {
            replyRow = row;
            replySeq = i;
          }
        } else if (row.type === 'PLANNER_RESPONSE' || row.type === 'SYSTEM_MESSAGE' || row.type === 'GENERIC') {
          lastWorkSeq = i;
        }
      }

      if (run.interrupted && (nextTurn || idle)) {
        const partial = replyRow && replySeq > lastWorkSeq ? replyRow.content.trim() : '';
        completed(run, 'interrupted', partial);
        return;
      }

      if (replyRow && replySeq > lastWorkSeq && (nextTurn || idle)) {
        completed(run, 'completed', replyRow.content.trim());
        return;
      }

      if (nextTurn || idle) {
        run.idleTicks = (run.idleTicks || 0) + 1;
        if (run.idleTicks >= 2 && errorRow) {
          throw new Error(String(errorRow.error || errorRow.content || 'AGY 轮次执行出错').slice(0, 300));
        }
        if (run.idleTicks >= 2 && anyFinalPlannerStep) {
          completed(run, 'completed', '任务已执行完成。');
        }
      } else {
        run.idleTicks = 0;
      }
    } catch (error) {
      run.error = error.message;
      completed(run, 'failed');
    } finally {
      ticking = false;
    }
  }

  return async function handleAgy(peer, msg, send) {
    const reply = result => send({ id: msg.id, result });
    if (peer && !subscribers.has(peer)) {
      subscribers.set(peer, send);
      peer.once?.('close', () => subscribers.delete(peer));
    }
    try {
      if (msg.method === 'thread/read') {
        const live = await ensureEndpoint({ allowAutoStart: false });
        const busy = Boolean(active) || live?.conversation?.state?.runState === 'RUN_STATE_RUNNING';
        return reply({ thread: { id: normalizedId, cwd, status: { type: busy ? 'active' : 'idle' } } });
      }
      if (msg.method === 'thread/resume') {
        await ensureEndpoint({ allowAutoStart: true });
        return reply({ thread: { id: normalizedId, cwd, status: { type: active ? 'active' : 'idle' } } });
      }
      if (msg.method === 'thread/turns/list') {
        const live = await probeLive();
        let idle;
        if (live) {
          idle = live.conversation?.state?.runState === 'RUN_STATE_IDLE';
        } else {
          const status = await checkSavedStatus({ cached: true });
          idle = status === 'idle';
        }
        return reply(transcriptTurns(idle, msg.params));
      }
      if (msg.method === 'turn/steer') {
        if (!active) throw new Error('no active turn');
        if (msg.params?.expectedTurnId !== active.id) {
          throw new Error(`expected active turn id ${msg.params?.expectedTurnId} but found ${active.id}`);
        }
        const steerText = validateInput(msg.params.input);
        if (!active.sentAt) {
          active.prompt += `\n\n[补充要求]\n${steerText}`;
          return reply({ turnId: active.id });
        }
        const live = await ensureEndpoint({ allowAutoStart: false });
        if (!live) throw new Error('本机原生 AGY 语言服务当前不可达，无法追加指令');
        const steerId = randomUUID();
        const marker = `[飞书补充指令 steer=${steerId}]`;
        await sendAgentApiMessage(live.endpoint, `${marker}\n${steerText}`);
        active.steerMarkers.push({ id: steerId, marker, sentAt: Date.now() });
        active.idleTicks = 0;
        return reply({ turnId: active.id });
      }
      if (msg.method === 'turn/interrupt') {
        if (!active || active.id !== msg.params?.turnId) throw new Error('没有对应的 AGY 轮次');
        if (!active.sentAt) {
          const cancelled = active;
          reply({});
          completed(cancelled, 'interrupted');
          return;
        }
        active.interrupted = true;
        const live = await probeLive();
        if (live) {
          await sendAgentApiMessage(
            live.endpoint,
            `[飞书停止请求 interrupt=${active.id}]\n用户已在飞书发送“停止”，请立即终止当前轮次的后续步骤并简短说明停止位置。`
          ).catch(() => {});
        }
        return reply({});
      }
      if (msg.method !== 'turn/start') {
        throw new Error('此操作不适用于 AGY 官方桥接适配器');
      }
      if (active) throw new Error('已有一条飞书指令在排队或执行');
      const prompt = validateInput(msg.params?.input);
      await ensureEndpoint({ allowAutoStart: true });
      active = {
        id: randomUUID(),
        prompt,
        steerMarkers: [],
        queuedNotified: false,
        idleTicks: 0,
        deadline: Date.now() + 30 * 60 * 1000,
      };
      const turnId = active.id;
      reply({ turn: { id: turnId, status: 'inProgress' } });
      emit('turn/started', { turn: { id: turnId, status: 'inProgress' } });
      stopLoop();
      timer = setInterval(tick, pollMs);
      void tick();
    } catch (error) {
      send({ id: msg.id, error: { code: -32000, message: error.message } });
    }
  };
}

export const handleAgy = createAgentApiHandler();
