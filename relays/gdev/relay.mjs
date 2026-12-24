import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

process.umask(0o077);

export const gdevThreadId = (process.env.GDEV_THREAD_ID || '').trim();
if (!gdevThreadId) throw new Error('Missing GDEV_THREAD_ID');

const stateDir = process.env.BRIDGE_STATE_DIR || '/var/lib/agent-feishu-bridge';
const routeName = (process.env.GDEV_ROUTE_NAME || 'gdev').trim();
const socketPath = path.join(stateDir, `${routeName}-${randomBytes(6).toString('hex')}.sock`);
const endpointFile = path.join(stateDir, `${routeName}.endpoint`);
const tempEndpoint = `${socketPath}.endpoint`;
const prefsFile = path.join(stateDir, `${routeName}-prefs.json`);
const gdevStateFile = path.join(os.homedir(), '.cache', 'gdev', 'state.json');
const gdevConfigFile = path.join(os.homedir(), '.config', 'gdev', 'config.env');
const nodeBin = process.env.GDEV_NODE_BIN || process.execPath;
const gdevScript = process.env.GDEV_SCRIPT || '/opt/gemini-dev-mcp/bin/gdev.mjs';
const cwd = process.env.GDEV_CWD || path.resolve(path.dirname(gdevScript), '..');

const allowedMethods = new Set([
  'thread/read',
  'thread/resume',
  'thread/turns/list',
  'turn/start',
  'turn/steer',
  'turn/interrupt',
]);

function parseEnvFile(filePath) {
  const out = {};
  try {
    if (!fs.existsSync(filePath)) return out;
    for (const raw of fs.readFileSync(filePath, 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
  } catch {}
  return out;
}

function normalizeThinking(raw) {
  if (!raw) return '';
  const v = String(raw).trim().toLowerCase();
  if (['low', 'l', '低', 'fast'].includes(v)) return 'low';
  if (['medium', 'med', 'm', '中'].includes(v)) return 'medium';
  if (['high', 'h', '高', 'max'].includes(v)) return 'high';
  if (['default', 'auto', 'off', 'none', '默认', '自动'].includes(v)) return '';
  return null;
}

function normalizeModel(raw) {
  if (!raw) return '';
  const v = String(raw).trim().toLowerCase();
  if (['auto', '自动'].includes(v)) return 'auto';
  if (['keep', '保持'].includes(v)) return 'keep';
  if (v === 'helium') return 'Helium';
  if (v === 'neon') return 'Neon';
  if (v === 'carbon') return 'Carbon';
  return String(raw).trim();
}

function parseModelCommand(argText, currentMode, currentThinking) {
  const tokens = argText.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { showOnly: true };
  if (tokens.length === 1) {
    const maybeThink = normalizeThinking(tokens[0]);
    if (maybeThink !== null && !['auto', '自动'].includes(tokens[0].toLowerCase())) {
      return { mode: currentMode, thinking: maybeThink, thinkingOnly: true };
    }
    const nextMode = normalizeModel(tokens[0]);
    const nextThinking = nextMode === 'auto' || nextMode === 'keep' ? '' : currentThinking;
    return { mode: nextMode, thinking: nextThinking };
  }
  const nextMode = normalizeModel(tokens[0]);
  const maybeThink = normalizeThinking(tokens[1]);
  if (maybeThink === null) {
    return { error: `不支持的思考等级「${tokens[1]}」，可选：low(低) / medium(中) / high(高) / default` };
  }
  return { mode: nextMode, thinking: nextMode === 'auto' ? '' : maybeThink };
}

function loadPrefs() {
  const envCfg = parseEnvFile(gdevConfigFile);
  const base = {
    account: envCfg.GDEV_ACCOUNT || '1',
    server: process.env.GDEV_SERVER || envCfg.GDEV_SERVER || 'DevBox',
    noMention: false,
    mode: normalizeModel(envCfg.GDEV_MODE || 'auto'),
    thinking: normalizeThinking(envCfg.GDEV_THINKING) || '',
    yolo: (envCfg.GDEV_YOLO ?? '1') === '1',
    timeoutSec: 240,
  };
  try {
    const saved = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
    return { ...base, ...saved };
  } catch {
    return base;
  }
}

function savePrefs(prefs) {
  fs.writeFileSync(prefsFile, JSON.stringify(prefs, null, 2) + '\n', { mode: 0o600 });
}

function loadGdevState() {
  try {
    const raw = JSON.parse(fs.readFileSync(gdevStateFile, 'utf8'));
    const urls = { ...(raw.urls || {}) };
    if (raw.url && raw.account && !urls[raw.account]) urls[raw.account] = raw.url;
    return { ...raw, urls };
  } catch {
    return { urls: {} };
  }
}

function saveGdevState(st) {
  fs.mkdirSync(path.dirname(gdevStateFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(gdevStateFile, JSON.stringify(st, null, 2) + '\n', { mode: 0o600 });
}

function extractInputText(input) {
  if (typeof input === 'string') return input.trim();
  if (!Array.isArray(input)) return '';
  const parts = [];
  for (const item of input) {
    if (typeof item === 'string') {
      parts.push(item);
    } else if (item && typeof item === 'object') {
      if (typeof item.text === 'string') parts.push(item.text);
      else if (item.type === 'localImage' && item.path) parts.push(`[本地图片: ${item.path}]`);
      else if (item.type === 'image' && item.url) parts.push(`[图片: ${item.url}]`);
    }
  }
  return parts.join('\n').trim();
}

function parseGeminiChatUrl(raw) {
  const s = String(raw || '').trim().replace(/^<|>$/g, '');
  const m = /^https?:\/\/gemini\.google\.com\/(?:u\/(\d+)\/)?app\/([a-z0-9]+)/i.exec(s);
  if (!m) return null;
  const account = m[1] ?? '0';
  const chatId = m[2];
  return { account, chatId, url: `https://gemini.google.com/u/${account}/app/${chatId}` };
}

function formatStatus(prefs) {
  const st = loadGdevState();
  const url = st.urls?.[prefs.account] || '（新对话）';
  const accLabel = prefs.account === '1' ? '/u/1 (Ultra)' : prefs.account === '0' ? '/u/0 (Pro)' : `/u/${prefs.account}`;
  const thinkLabel = prefs.thinking ? ({ low: '低 (low)', medium: '中 (medium)', high: '高 (high)' }[prefs.thinking] || prefs.thinking) : '默认';
  return [
    `当前 Gemini 网页端配置：`,
    `- 账号：${accLabel}`,
    `- MCP：${prefs.noMention || !prefs.server ? '关闭' : '@' + prefs.server}`,
    `- 模型 / 思考等级：${prefs.mode} / ${thinkLabel}`,
    `- 自动确认（yolo）：${prefs.yolo ? '开' : '关'}`,
    `- 当前对话：${url}`,
    ``,
    `可用快捷指令（发给本会话）：`,
    `/model [模型] [思考等级]  切换模型与思考模式（如 /model auto、/model carbon high、/model neon medium、/model high）`,
    `/open <网页链接>  接管浏览器里已有的 Gemini 老对话`,
    `/gnew  新开一条 Gemini 网页对话（避免与飞书 /new 冲突）`,
    `/u0    切到 Pro 账号 (/u/0)`,
    `/u1    切到 Ultra 账号 (/u/1)`,
    `/server off 或 /server <名称>  开关 MCP`,
    `/yolo  开关工具自动确认`,
    `/url   查看当前网页对话链接`,
    `/close 关闭后台浏览器任务空间`,
    `/gstatus 查看当前配置与状态`,
  ].join('\n');
}

const subscribers = new Map();
const completedTurns = [];
let active = null;

function emit(method, params) {
  for (const send of subscribers.values()) {
    send({ method, params: { threadId: gdevThreadId, ...params } });
  }
}

function finishTurn(run, status, text, errorMessage) {
  if (active !== run) return;
  active = null;
  const nowSec = Math.floor(Date.now() / 1000);
  const items = [];
  if (text) {
    const item = { type: 'agentMessage', phase: 'final_answer', text };
    items.push(item);
    emit('item/completed', { turnId: run.id, item });
  }
  const turnRecord = {
    id: run.id,
    status,
    completedAt: nowSec,
    items,
    ...(errorMessage ? { error: { message: errorMessage } } : {}),
  };
  completedTurns.push(turnRecord);
  if (completedTurns.length > 50) completedTurns.shift();
  emit('turn/completed', {
    turn: {
      id: run.id,
      status,
      ...(errorMessage ? { error: { message: errorMessage } } : {}),
    },
  });
}

function runGdevCommand(args, run) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      HOME: os.homedir(),
      PATH: `${path.dirname(nodeBin)}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    };
    const child = spawn(nodeBin, [gdevScript, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    if (run) run.child = child;
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', err => reject(err));
    child.on('close', (code, signal) => {
      if (run && run.child === child) run.child = null;
      resolve({ code, signal, stdout, stderr });
    });
  });
}

async function executeTurn(run, promptText) {
  const prefs = loadPrefs();
  const trimmed = promptText.trim();

  // Instant control slash commands inside Feishu (prefixed to avoid bridge-level /new /status /help)
  if (trimmed === '/gstatus' || trimmed === '/ghelp') {
    return finishTurn(run, 'completed', formatStatus(prefs));
  }
  if (trimmed === '/url') {
    const st = loadGdevState();
    const url = st.urls?.[prefs.account] || `https://gemini.google.com/u/${prefs.account}/app（尚未创建）`;
    return finishTurn(run, 'completed', `当前 /u/${prefs.account} 对话链接：\n${url}`);
  }
  if (trimmed === '/open' || trimmed.startsWith('/open ')) {
    const raw = trimmed.slice('/open'.length).trim();
    const parsed = parseGeminiChatUrl(raw);
    if (!parsed) {
      return finishTurn(
        run,
        'completed',
        '请提供有效的 Gemini 网页对话链接，例如：\n/open https://gemini.google.com/u/1/app/xxxxxxxxxxxx'
      );
    }
    prefs.account = parsed.account;
    savePrefs(prefs);
    const st = loadGdevState();
    st.urls ||= {};
    st.urls[parsed.account] = parsed.url;
    st.account = parsed.account;
    st.url = parsed.url;
    saveGdevState(st);
    const accLabel = parsed.account === '1' ? 'Ultra (/u/1)' : parsed.account === '0' ? 'Pro (/u/0)' : `/u/${parsed.account}`;
    return finishTurn(
      run,
      'completed',
      `✅ 已接管该 Gemini 网页老对话（账号 ${accLabel}）：\n${parsed.url}\n\n之后直接发消息就会在这条老对话里继续聊。`
    );
  }
  if (trimmed === '/gnew') {
    const st = loadGdevState();
    if (st.urls) delete st.urls[prefs.account];
    if (st.account === prefs.account) st.url = null;
    saveGdevState(st);
    return finishTurn(run, 'completed', `已重置 /u/${prefs.account} 对话，下一条消息将新开一条 Gemini 对话。`);
  }
  if (trimmed === '/u0' || trimmed === '/u1' || trimmed.startsWith('/u ')) {
    const nextAcc = trimmed === '/u0' ? '0' : trimmed === '/u1' ? '1' : trimmed.slice(3).trim();
    if (!/^\d+$/.test(nextAcc)) {
      return finishTurn(run, 'completed', '无效的账号编号，请发送 /u0 或 /u1。');
    }
    prefs.account = nextAcc;
    savePrefs(prefs);
    const st = loadGdevState();
    const label = nextAcc === '1' ? 'Ultra (/u/1)' : nextAcc === '0' ? 'Pro (/u/0)' : `/u/${nextAcc}`;
    return finishTurn(
      run,
      'completed',
      `已切换到 ${label}（${st.urls?.[nextAcc] ? '自动复用该账号最近对话' : '将开启新对话'}）。`
    );
  }
  if (trimmed.startsWith('/server')) {
    const val = trimmed.slice('/server'.length).trim();
    if (!val || val === 'off') {
      prefs.noMention = true;
      prefs.autoPausedMention = false;
      savePrefs(prefs);
      return finishTurn(run, 'completed', '已关闭 @MCP 自动附加（纯聊天模式）。');
    }
    prefs.server = val;
    prefs.noMention = false;
    prefs.autoPausedMention = false;
    savePrefs(prefs);
    return finishTurn(run, 'completed', `已开启 MCP：@${prefs.server}。`);
  }
  if (trimmed === '/model' || trimmed.startsWith('/model ') || trimmed === '/mode' || trimmed.startsWith('/mode ')) {
    const arg = trimmed.replace(/^\/model|^\/mode/, '').trim();
    const parsed = parseModelCommand(arg, prefs.mode, prefs.thinking || '');
    if (parsed.showOnly) {
      const thinkLabel = prefs.thinking ? ({ low: '低 (low)', medium: '中 (medium)', high: '高 (high)' }[prefs.thinking] || prefs.thinking) : '默认';
      return finishTurn(
        run,
        'completed',
        [
          `当前模型：${prefs.mode}，思考等级：${thinkLabel}，MCP：${prefs.noMention || !prefs.server ? '暂停/关闭' : '@' + prefs.server}`,
          `用法：`,
          `- /model auto（自动，自动恢复 @MCP 工具调用）`,
          `- /model helium（日常帮助）`,
          `- /model neon [low|medium|high]（或 低/中/高，自动暂停 @MCP 走纯深度推理）`,
          `- /model carbon [low|medium|high]（Ultra 专属代码/复杂工作，自动暂停 @MCP 走纯深度推理）`,
          `- /model low / medium / high（仅改当前手动模型的思考等级）`,
          `- /model keep（保持网页端当前选择不变）`,
        ].join('\n')
      );
    }
    if (parsed.error) {
      return finishTurn(run, 'completed', parsed.error);
    }
    prefs.mode = parsed.mode;
    prefs.thinking = parsed.thinking;
    const thinkLabel = prefs.thinking ? ({ low: '低 (low)', medium: '中 (medium)', high: '高 (high)' }[prefs.thinking] || prefs.thinking) : '默认';
    const notes = [`已切换模型：${prefs.mode}，思考等级：${thinkLabel}。`];
    if (/^(Neon|Carbon)$/i.test(prefs.mode)) {
      if (!prefs.noMention && prefs.server) {
        prefs.noMention = true;
        prefs.autoPausedMention = true;
        notes.push(`已自动暂停 @${prefs.server}（走纯深度推理，避免网页端拒答）；需要调工具时切回 /model auto 会自动恢复。`);
      }
    } else if (prefs.mode === 'auto' && prefs.autoPausedMention) {
      prefs.noMention = false;
      prefs.autoPausedMention = false;
      if (prefs.server) notes.push(`已自动恢复 @${prefs.server} 工具调用。`);
    }
    savePrefs(prefs);
    if (parsed.thinkingOnly && prefs.mode === 'auto') {
      notes.push('提示：当前处于 auto 模式，Gemini 网页端不显示手动思考等级；如需高思考深度请发 /model carbon high 或 /model neon high。');
    }
    return finishTurn(run, 'completed', notes.join('\n'));
  }
  if (trimmed === '/yolo') {
    prefs.yolo = !prefs.yolo;
    savePrefs(prefs);
    return finishTurn(run, 'completed', `自动确认工具调用（yolo）：${prefs.yolo ? '开' : '关'}。`);
  }
  if (trimmed === '/close') {
    try {
      const res = await runGdevCommand(['--close'], run);
      if (run.interrupted) return finishTurn(run, 'interrupted', '');
      return finishTurn(run, 'completed', (res.stdout || res.stderr || '已清理后台浏览器会话。').trim());
    } catch (err) {
      return finishTurn(run, 'failed', '', err.message);
    }
  }

  // Optional inline "/gnew <prompt>" shortcut
  let forceNew = false;
  let actualPrompt = trimmed;
  if (actualPrompt.startsWith('/gnew ')) {
    forceNew = true;
    actualPrompt = actualPrompt.slice(6).trim();
  }

  const args = ['-u', String(prefs.account), '--model', String(prefs.mode), '-t', String(prefs.timeoutSec || 240)];
  if (prefs.thinking) args.push('--thinking', String(prefs.thinking));
  if (forceNew) args.push('-n');
  if (prefs.noMention || !prefs.server) args.push('--no-mention');
  else args.push('-s', String(prefs.server));
  if (prefs.yolo) args.push('-y');
  args.push('-p', actualPrompt);

  try {
    const res = await runGdevCommand(args, run);
    if (run.interrupted) {
      return finishTurn(run, 'interrupted', '');
    }
    const outText = res.stdout.trim();
    const errText = res.stderr.trim();
    if (res.code === 0 && outText) {
      return finishTurn(run, 'completed', outText);
    }
    const errMsg = errText || outText || `gdev 退出异常 (code=${res.code}, signal=${res.signal})`;
    return finishTurn(run, 'failed', '', errMsg.slice(-1200));
  } catch (err) {
    if (run.interrupted) return finishTurn(run, 'interrupted', '');
    return finishTurn(run, 'failed', '', err.message || String(err));
  }
}

function handlePeer(peer) {
  const inputs = readline.createInterface({ input: peer, crlfDelay: Infinity });
  let bytes = 0;
  const send = message => {
    if (peer.writable) peer.write(JSON.stringify(message) + '\n');
  };
  const reject = (id, message) => {
    if (id !== undefined) send({ id, error: { code: -32602, message } });
  };
  subscribers.set(peer, send);
  function stopPeer() {
    subscribers.delete(peer);
    inputs.close();
    peer.destroy();
  }
  peer.on('error', stopPeer);
  peer.on('close', () => {
    subscribers.delete(peer);
    inputs.close();
  });
  peer.on('data', chunk => {
    const lastLine = chunk.lastIndexOf(10);
    bytes = lastLine < 0 ? bytes + chunk.length : chunk.length - lastLine - 1;
    if (bytes > 131072) stopPeer();
  });
  inputs.on('line', line => {
    if (Buffer.byteLength(line) > 131072) return stopPeer();
    let m;
    try { m = JSON.parse(line); } catch { return stopPeer(); }
    if (!m || typeof m !== 'object' || !m.method) return reject(m?.id, '无效的 GDEV 请求');
    if (m.method === 'initialize') {
      return send({
        id: m.id,
        result: {
          serverInfo: { name: 'agent_feishu_gdev', version: '1.0.0' },
          capabilities: {},
        },
      });
    }
    if (m.method === 'initialized') return;

    const threadId = m.params?.threadId;
    if (threadId !== gdevThreadId || !allowedMethods.has(m.method)) {
      return reject(m.id, '此本机 Gemini 网页中继仅允许操作已绑定的 Gemini 会话');
    }

    const reply = result => send({ id: m.id, result });
    try {
      if (m.method === 'thread/read' || m.method === 'thread/resume') {
        return reply({
          thread: { id: gdevThreadId, cwd, status: { type: active ? 'active' : 'idle' } },
        });
      }
      if (m.method === 'thread/turns/list') {
        const limit = Math.max(1, Math.min(Number(m.params?.limit) || 10, 50));
        const list = [];
        if (active) list.push({ id: active.id, status: 'inProgress', completedAt: null, items: [] });
        for (let i = completedTurns.length - 1; i >= 0 && list.length < limit; i--) {
          list.push(completedTurns[i]);
        }
        return reply({ data: list, nextCursor: null });
      }
      if (m.method === 'turn/steer') {
        return send({ id: m.id, error: { code: -32000, message: 'Gemini 网页对话正在回复中，请等本轮完成后再发下一条，或发送“停止”取消当前等待。' } });
      }
      if (m.method === 'turn/interrupt') {
        if (!active || (m.params?.turnId && active.id !== m.params.turnId)) {
          return send({ id: m.id, error: { code: -32000, message: '当前没有正在执行的 Gemini 轮次' } });
        }
        active.interrupted = true;
        try { active.child?.kill('SIGTERM'); } catch {}
        reply({});
        setTimeout(() => {
          if (active && active.interrupted) finishTurn(active, 'interrupted', '');
        }, 1500).unref();
        return;
      }
      if (m.method === 'turn/start') {
        if (active) {
          return send({ id: m.id, error: { code: -32000, message: '已有一条 Gemini 指令正在执行，请稍候或发送“停止”。' } });
        }
        const promptText = extractInputText(m.params?.input);
        if (!promptText) {
          return send({ id: m.id, error: { code: -32000, message: '指令内容不能为空' } });
        }
        const run = { id: randomUUID(), prompt: promptText, interrupted: false, child: null };
        active = run;
        reply({ turn: { id: run.id, status: 'inProgress' } });
        emit('turn/started', { turn: { id: run.id, status: 'inProgress' } });
        void executeTurn(run, promptText);
        return;
      }
    } catch (error) {
      return send({ id: m.id, error: { code: -32000, message: error.message } });
    }
  });
}

const server = net.createServer(handlePeer);
server.listen(socketPath, () => {
  fs.chmodSync(socketPath, 0o600);
  fs.writeFileSync(tempEndpoint, socketPath + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tempEndpoint, endpointFile);
});

function stop() {
  try { active?.child?.kill('SIGTERM'); } catch {}
  server.close();
  try { fs.unlinkSync(socketPath); } catch {}
  setTimeout(() => process.exit(0), 200).unref();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
