import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

process.umask(0o077);

export const gdevThreadId = (process.env.GDEV_THREAD_ID || '').trim();
if (!gdevThreadId) throw new Error('Missing GDEV_THREAD_ID');

const stateDir = process.env.BRIDGE_STATE_DIR || '/var/lib/agent-feishu-bridge';
const routeName = (process.env.GDEV_ROUTE_NAME || 'gdev').trim();
const socketPath = path.join(stateDir, `${routeName}-${randomBytes(6).toString('hex')}.sock`);
const endpointFile = path.join(stateDir, `${routeName}.endpoint`);
const tempEndpoint = `${socketPath}.endpoint`;
const prefsFile = path.join(stateDir, `${routeName}-prefs.json`);
const turnsFile = path.join(stateDir, `${routeName}-turns.json`);
const gdevStateFile = process.env.GDEV_CLI_STATE_FILE || path.join(os.homedir(), '.cache', 'gdev', 'state.json');
const gdevConfigFile = process.env.GDEV_CLI_CONFIG_FILE || path.join(os.homedir(), '.config', 'gdev', 'config.env');
const nodeBin = process.env.GDEV_NODE_BIN || process.execPath;
const gdevScript = process.env.GDEV_SCRIPT || '/opt/gemini-dev-mcp/bin/gdev.mjs';
const gdevAxBin = process.env.GDEV_AX_BIN || '/usr/local/bin/gdev-ax';
const cwd = process.env.GDEV_CWD || path.resolve(path.dirname(gdevScript), '..');
const auditLogFile = process.env.GDEV_AUDIT_LOG || path.join(cwd, 'data', 'audit.log');

const DEFAULT_TIMEOUT_SEC = Math.max(60, Math.min(3600, Number(process.env.GDEV_TIMEOUT_SEC) || 600));
const MAX_STORED_TURNS = 100;
const MAX_SEEN_WINDOWS = 50;
const IDLE_POLL_MS = 12_000;
const ACTIVE_NATIVE_POLL_MS = 5_000;
const BACKOFF_POLL_MS = 30_000;
const FEISHU_PROGRESS_POLL_MS = 5_000;
const FEISHU_HEARTBEAT_MS = 25_000;

const allowedMethods = new Set([
  'thread/read',
  'thread/resume',
  'thread/turns/list',
  'turn/start',
  'turn/steer',
  'turn/interrupt',
]);

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function normalizeText(text) {
  return String(text || '').replace(/\r\n/g, '\n').trim();
}

function sha256Short(text) {
  const norm = normalizeText(text);
  if (!norm) return '';
  return createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 32);
}

function cleanModelDesc(desc) {
  return String(desc || '').replace(/[，,]?\s*(选择模型|Choose model|Select model)$/i, '').trim();
}

function compactOneLine(text, maxLen = 110) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}

function runAxSync(args, timeoutMs = 10000) {
  const res = spawnSync(gdevAxBin, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
  if (res.error) return { ok: false, error: res.error.message };
  const raw = (res.stdout || '').trim();
  if (!raw) return { ok: false, error: (res.stderr || 'empty_output').trim() };
  try {
    return JSON.parse(raw.split('\n').pop().trim());
  } catch {
    return { ok: false, error: raw.slice(0, 200) };
  }
}

function runAxAsync(args, timeoutMs = 10000) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = obj => {
      if (settled) return;
      settled = true;
      resolve(obj);
    };
    let child;
    try {
      child = spawn(gdevAxBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return finish({ ok: false, error: err.message });
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      finish({ ok: false, error: 'ax_timeout' });
    }, timeoutMs);
    timer.unref();
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', err => {
      clearTimeout(timer);
      finish({ ok: false, error: err.message });
    });
    child.on('close', () => {
      clearTimeout(timer);
      const raw = stdout.trim();
      if (!raw) return finish({ ok: false, error: (stderr || 'empty_output').trim() });
      try {
        finish(JSON.parse(raw.split('\n').pop().trim()));
      } catch {
        finish({ ok: false, error: raw.slice(0, 200) });
      }
    });
  });
}

function resolveLiveBackend(prefs) {
  const wanted = (prefs.backend || 'auto').toLowerCase();
  if (wanted === 'ego') return { backend: 'ego', axStatus: null };
  const st = runAxSync(['status'], 6000);
  if (st.ok && st.ax_trusted && st.app_found) return { backend: 'app', axStatus: st };
  if (wanted === 'app') return { backend: 'app', axStatus: st };
  return { backend: 'ego', axStatus: st };
}

function formatSidebarList(sb) {
  if (!sb || !sb.ok) return `无法读取原生 Gemini.app 会话列表：${sb?.error || 'unknown'}`;
  const items = sb.items || [];
  if (!items.length) return `当前 Gemini.app 侧边栏暂无会话（窗口：${sb.active_window_title || '-'}）。`;
  const lines = [`原生 Gemini.app 实时会话列表（当前：${sb.active_window_title || '-'}）：`];
  for (const it of items.slice(0, 20)) {
    const cur = sb.active_window_title && sb.active_window_title.includes(it.title) ? ' [当前]' : '';
    const st = it.status && it.status !== 'idle' ? ` (${it.status})` : '';
    lines.push(`${it.index}. ${it.title}${cur}${st}`);
  }
  lines.push('', '发送 /resume <编号或标题> 可直接切换对话，例如：/resume 1');
  return lines.join('\n');
}

function readRecentMcpTools(sinceMs) {
  if (!auditLogFile || !sinceMs) return [];
  try {
    const stat = fs.statSync(auditLogFile);
    const readSize = Math.min(stat.size, 65536);
    const start = Math.max(0, stat.size - readSize);
    const fd = fs.openSync(auditLogFile, 'r');
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, start);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    const tools = [];
    for (const line of lines) {
      if (!line.includes('"tools/call"')) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.method !== 'tools/call') continue;
      const tsMs = Date.parse(ev.ts || '');
      if (!Number.isFinite(tsMs) || tsMs < sinceMs) continue;
      tools.push({
        tsMs,
        tool: String(ev.tool || 'unknown'),
        project: ev.project ? String(ev.project) : '',
      });
    }
    return tools;
  } catch {
    return [];
  }
}

function summarizeRecentTools(tools, serverName = 'MCP') {
  if (!tools.length) return '';
  const recent = tools.slice(-4).map(t => t.tool).join(' → ');
  return `已调用 ${serverName} 工具 ${tools.length} 次（最近：${recent}）`;
}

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
  const tokens = String(argText || '').trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return { showOnly: true };
  if (tokens.length === 1) {
    const tOnly = normalizeThinking(tokens[0]);
    if (tOnly !== null && tokens[0].toLowerCase() !== 'auto') {
      return { mode: currentMode, thinking: tOnly, thinkingOnly: true };
    }
    const mode = normalizeModel(tokens[0]);
    return { mode, thinking: mode === 'auto' ? '' : currentThinking };
  }
  const mode = normalizeModel(tokens[0]);
  const t = normalizeThinking(tokens[1]);
  if (t === null) {
    return { error: `未知思考等级 "${tokens[1]}"，可选：low / medium / high（或 低 / 中 / 高）` };
  }
  return { mode, thinking: mode === 'auto' ? '' : t };
}

function loadPrefs() {
  const envCfg = parseEnvFile(gdevConfigFile);
  const defaults = {
    backend: process.env.GDEV_BACKEND || envCfg.GDEV_BACKEND || 'auto',
    account: process.env.GDEV_ACCOUNT || envCfg.GDEV_ACCOUNT || '1',
    server: process.env.GDEV_SERVER || envCfg.GDEV_SERVER || 'Airlock',
    noMention: false,
    mode: normalizeModel(process.env.GDEV_MODE || envCfg.GDEV_MODE || 'keep') || 'keep',
    thinking: normalizeThinking(process.env.GDEV_THINKING || envCfg.GDEV_THINKING || '') || '',
    yolo: (process.env.GDEV_YOLO || envCfg.GDEV_YOLO || '1') === '1',
    timeoutSec: DEFAULT_TIMEOUT_SEC,
    nativeSync: true,
  };
  try {
    if (fs.existsSync(prefsFile)) {
      const saved = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
      const merged = { ...defaults, ...saved };
      if (!merged.timeoutSec || Number(merged.timeoutSec) < 60) merged.timeoutSec = DEFAULT_TIMEOUT_SEC;
      if (merged.nativeSync === undefined) merged.nativeSync = true;
      return merged;
    }
  } catch {}
  return defaults;
}

function savePrefs(prefs) {
  writeJsonAtomic(prefsFile, prefs);
}

function loadTurnsStore() {
  const empty = {
    version: 1,
    turns: [],
    seenByWindow: {},
    lastWindowTitle: '',
    lastFeishuReplyHash: '',
    lastFeishuCompletedAt: 0,
  };
  try {
    if (fs.existsSync(turnsFile)) {
      const parsed = JSON.parse(fs.readFileSync(turnsFile, 'utf8'));
      return {
        ...empty,
        ...parsed,
        turns: Array.isArray(parsed.turns) ? parsed.turns : [],
        seenByWindow: parsed.seenByWindow && typeof parsed.seenByWindow === 'object' ? parsed.seenByWindow : {},
      };
    }
  } catch {}
  return empty;
}

const turnsStore = loadTurnsStore();

function saveTurnsStore() {
  if (turnsStore.turns.length > MAX_STORED_TURNS) {
    turnsStore.turns = turnsStore.turns.slice(-MAX_STORED_TURNS);
  }
  const winEntries = Object.entries(turnsStore.seenByWindow);
  if (winEntries.length > MAX_SEEN_WINDOWS) {
    winEntries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
    turnsStore.seenByWindow = Object.fromEntries(winEntries.slice(0, MAX_SEEN_WINDOWS));
  }
  writeJsonAtomic(turnsFile, turnsStore);
}

function appendCompletedTurn(turnRecord) {
  turnsStore.turns.push(turnRecord);
  saveTurnsStore();
}

function loadGdevState() {
  try {
    if (fs.existsSync(gdevStateFile)) return JSON.parse(fs.readFileSync(gdevStateFile, 'utf8'));
  } catch {}
  return {};
}

function saveGdevState(st) {
  writeJsonAtomic(gdevStateFile, st);
}

function parseGeminiChatUrl(raw, fallbackAccount = '1') {
  const s = String(raw || '').trim().replace(/^<|>$/g, '');
  const m = /^https?:\/\/gemini\.google\.com\/(?:u\/(\d+)\/)?app\/([a-z0-9]+)/i.exec(s);
  if (m) {
    const account = m[1] ?? '0';
    const chatId = m[2];
    return { account, chatId, url: `https://gemini.google.com/u/${account}/app/${chatId}` };
  }
  if (/^[a-f0-9]{12,32}$/i.test(s)) {
    const account = String(fallbackAccount || '1');
    return { account, chatId: s, url: `https://gemini.google.com/u/${account}/app/${s}` };
  }
  return null;
}

function extractInputText(input) {
  if (!Array.isArray(input)) return '';
  const parts = [];
  for (const item of input) {
    if (!item) continue;
    if (typeof item === 'string') {
      parts.push(item);
    } else if (typeof item === 'object') {
      if (typeof item.text === 'string') parts.push(item.text);
      else if (item.type === 'localImage' && item.path) parts.push(`[本地图片: ${item.path}]`);
      else if (item.type === 'image' && item.url) parts.push(`[图片: ${item.url}]`);
    }
  }
  return parts.join('\n').trim();
}

function formatStatus(prefs) {
  const st = loadGdevState();
  const { backend, axStatus } = resolveLiveBackend(prefs);
  const accLabel = prefs.account === '1' ? 'Ultra (/u/1)' : prefs.account === '0' ? 'Pro (/u/0)' : `/u/${prefs.account}`;
  const url = st.urls?.[prefs.account] || '（尚未创建，将在下次发送时新建）';
  const thinkLabel = prefs.thinking ? ({ low: '低 (low)', medium: '中 (medium)', high: '高 (high)' }[prefs.thinking] || prefs.thinking) : '默认';
  const trackedWins = Object.keys(turnsStore.seenByWindow || {}).length;
  const lines = [
    '当前 Gemini 接入配置：',
    `- 驱动后端：${backend}（配置：${prefs.backend || 'auto'}${backend === 'app' ? ' · 原生 macOS Gemini.app，零浏览器/零额外 token' : ' · ego-browser'}）`,
  ];
  if (backend === 'app' && axStatus?.ok) {
    lines.push(`- 当前 App 会话：${axStatus.window_title || '-'}`);
    lines.push(`- 当前 App 模型：${cleanModelDesc(axStatus.model_desc) || '-'}（状态：${axStatus.is_generating ? '生成中' : '空闲'}，行数：${axStatus.total_chat_rows ?? '-'}）`);
  } else {
    lines.push(`- 浏览器账号：${accLabel}`);
    lines.push(`- 模型 / 思考：${prefs.mode} / ${thinkLabel}`);
    lines.push(`- 当前对话链接：${url}`);
  }
  lines.push(
    `- MCP 工具：${prefs.noMention || !prefs.server ? '已关闭' : '@' + prefs.server}`,
    `- 自动确认工具（yolo）：${prefs.yolo ? '开' : '关'}`,
    `- 单轮超时上限：${prefs.timeoutSec || DEFAULT_TIMEOUT_SEC}s`,
    `- 本机对话自动同步：${prefs.nativeSync === false ? '关' : `开（已跟踪 ${trackedWins} 个会话）`}`,
    '',
    '可用命令（直接发送即可）：',
    '- /gsessions：列出原生 Gemini.app 实时会话列表',
    '- /resume <编号|标题|网页链接>：切换到指定会话',
    '- /gnew：在原生 Gemini.app 立即新开对话',
    '- /model <auto|helium|neon|carbon> [low|medium|high]：切换模型与思考等级',
    '- /timeout <秒>：调整单轮最大等待时间（默认 600s）',
    '- /sync [on|off]：开启/关闭本机 Gemini.app 对话自动推送到本群',
    '- /backend <auto|app|ego>：切换驱动后端',
    '- /server <名称|off>：修改或关闭 MCP 工具提示',
    '- /yolo：开关自动确认工具调用',
    '- /url：查看当前对话标题/状态或网页链接',
    '- /gstatus：查看当前配置',
  );
  return lines.join('\n');
}

const subscribers = new Map();
let active = null;
let nativeInFlight = null;
let nativeWatchRunning = false;
let baselineSyncing = false;
let consecutiveAxErrors = 0;

function emit(method, params) {
  for (const send of subscribers.values()) {
    send({ method, params: { threadId: gdevThreadId, ...params } });
  }
}

function recordWindowBaseline(info) {
  const win = String(info?.window_title || '').trim();
  if (!win) return;
  const textHash = sha256Short(info.last_assistant_text || '');
  const userHash = sha256Short(info.last_user_text || '');
  const prev = turnsStore.seenByWindow[win] || {};
  turnsStore.seenByWindow[win] = {
    assistantCount: Number.isFinite(info.assistant_count) ? info.assistant_count : (prev.assistantCount || 0),
    totalChatRows: Number.isFinite(info.total_chat_rows) ? info.total_chat_rows : (prev.totalChatRows || 0),
    lastAssistantHash: textHash || prev.lastAssistantHash || '',
    lastUserHash: userHash || prev.lastUserHash || '',
    updatedAt: Date.now(),
  };
  turnsStore.lastWindowTitle = win;
  saveTurnsStore();
}

async function refreshBaselineQuietly() {
  baselineSyncing = true;
  try {
    const info = await runAxAsync(['inspect'], 10000);
    if (info?.ok && info.ax_trusted && info.window_title) {
      recordWindowBaseline(info);
    }
  } catch {}
  finally {
    baselineSyncing = false;
  }
}

function finishTurn(run, status, text, errorMessage, opts = {}) {
  if (active !== run) return;
  if (run.progressTimer) {
    clearInterval(run.progressTimer);
    run.progressTimer = null;
  }
  if (run.detailTimer) {
    clearTimeout(run.detailTimer);
    run.detailTimer = null;
  }
  const normalizedOut = normalizeText(text);
  if (status === 'completed' && normalizedOut && !opts.isSlashCommand) {
    turnsStore.lastFeishuReplyHash = sha256Short(normalizedOut);
    turnsStore.lastFeishuCompletedAt = Date.now();
    saveTurnsStore();
  }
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
    meta: { source: opts.isSlashCommand ? 'feishu-cmd' : 'feishu' },
    ...(errorMessage ? { error: { message: errorMessage } } : {}),
  };
  appendCompletedTurn(turnRecord);
  emit('turn/completed', {
    turn: {
      id: run.id,
      status,
      ...(errorMessage ? { error: { message: errorMessage } } : {}),
    },
  });
  if (status === 'completed' && !opts.isSlashCommand) {
    void refreshBaselineQuietly();
  }
}

function startFeishuProgressWatcher(run, prefs, initialModelLabel = '') {
  run.startedAtMs = Date.now();
  run.seenToolCount = 0;
  run.lastProgressEmitMs = 0;
  run.detailTimer = null;
  const serverName = prefs.noMention || !prefs.server ? 'MCP' : prefs.server;

  run.progressTimer = setInterval(() => {
    if (active !== run) {
      clearInterval(run.progressTimer);
      run.progressTimer = null;
      return;
    }
    const tools = readRecentMcpTools(run.startedAtMs - 1000);
    const newCount = tools.length;
    const now = Date.now();

    if (newCount > run.seenToolCount) {
      for (let i = run.seenToolCount; i < newCount; i++) {
        emit('item/started', {
          turnId: run.id,
          item: { type: 'mcpToolCall', name: tools[i].tool },
        });
      }
      run.seenToolCount = newCount;
      run.lastProgressEmitMs = now;
      const modelNote = initialModelLabel ? `（${initialModelLabel}）` : '';
      const detailText = `正在等待 Gemini 回复${modelNote}… ${summarizeRecentTools(tools, serverName)}`;
      if (run.detailTimer) clearTimeout(run.detailTimer);
      run.detailTimer = setTimeout(() => {
        if (active !== run) return;
        run.lastProgressEmitMs = Date.now();
        emit('item/completed', {
          turnId: run.id,
          item: { type: 'agentMessage', phase: 'commentary', text: detailText },
        });
      }, 3600);
      run.detailTimer.unref();
      return;
    }

    if (now - run.lastProgressEmitMs >= FEISHU_HEARTBEAT_MS && now - run.startedAtMs >= 15_000) {
      run.lastProgressEmitMs = now;
      const modelNote = initialModelLabel ? `（${initialModelLabel}）` : '';
      const toolPart = newCount > 0
        ? ` · ${summarizeRecentTools(tools, serverName)}`
        : ' · 模型正在思考或汇总结果';
      emit('item/completed', {
        turnId: run.id,
        item: {
          type: 'agentMessage',
          phase: 'commentary',
          text: `Gemini 正在处理中${modelNote}${toolPart}`,
        },
      });
    }
  }, FEISHU_PROGRESS_POLL_MS);
  run.progressTimer.unref();
}

function buildNativeProgressText(inflight, prefs) {
  const serverName = prefs.noMention || !prefs.server ? 'MCP' : prefs.server;
  const tools = readRecentMcpTools(inflight.startedAtMs - 2000);
  const titlePart = inflight.windowTitle ? ` · ${inflight.windowTitle}` : '';
  const modelPart = inflight.modelLabel ? `（${inflight.modelLabel}）` : '';
  const lines = [`本机 Gemini.app 正在生成回复${modelPart}${titlePart}`];
  if (inflight.userPrompt) {
    lines.push(`> ${compactOneLine(inflight.userPrompt, 120)}`);
  }
  if (inflight.hasPermissionPrompt) {
    lines.push('⚠️ Gemini.app 正在等待本机工具授权确认');
  } else if (tools.length > 0) {
    lines.push(summarizeRecentTools(tools, serverName));
  } else {
    lines.push('正在思考或等待工具返回…');
  }
  return { text: lines.join('\n'), toolCount: tools.length };
}

function formatNativeReplyText(info, fallbackPrompt = '') {
  const win = String(info.window_title || 'Gemini').trim();
  const model = cleanModelDesc(info.model_desc);
  const prompt = compactOneLine(info.last_user_text || fallbackPrompt, 120);
  const reply = normalizeText(info.last_assistant_text || '');
  const header = `**本机 Gemini.app 回复** · \`${win}\`${model ? `（${model}）` : ''}`;
  const parts = [header];
  if (prompt) parts.push(`> ${prompt}`);
  parts.push('', reply);
  return parts.join('\n');
}

async function pollNativeGeminiOnce() {
  if (nativeWatchRunning || baselineSyncing) return;
  const prefs = loadPrefs();
  if (prefs.nativeSync === false) return;
  if ((prefs.backend || 'auto').toLowerCase() === 'ego') return;
  if (active) return;

  nativeWatchRunning = true;
  try {
    const st = await runAxAsync(['status'], 8000);
    if (!st || !st.ok || !st.ax_trusted || !st.app_found) {
      consecutiveAxErrors++;
      return;
    }
    consecutiveAxErrors = 0;

    if (active || baselineSyncing) return;

    const win = String(st.window_title || '').trim();
    const modelLabel = cleanModelDesc(st.model_desc);
    const isGenerating = Boolean(st.is_generating);
    const assistCount = Number(st.assistant_count || 0);
    const totalRows = Number(st.total_chat_rows || 0);
    const prevWin = turnsStore.seenByWindow[win];
    const prevWindowTitle = turnsStore.lastWindowTitle || '';

    if (isGenerating) {
      if (!nativeInFlight) {
        let userPrompt = '';
        try {
          const insp = await runAxAsync(['inspect'], 10000);
          if (insp?.ok) userPrompt = String(insp.last_user_text || '').trim();
        } catch {}
        if (active || baselineSyncing) return;
        const turnId = `gdev-native-${Date.now()}-${randomBytes(3).toString('hex')}`;
        nativeInFlight = {
          turnId,
          startedAtMs: Date.now(),
          windowTitle: win,
          modelLabel,
          userPrompt,
          hasPermissionPrompt: Boolean(st.has_permission_prompt),
          seenGenerating: true,
          progressSeq: 1,
          lastToolCount: 0,
          progressText: '',
        };
        const p = buildNativeProgressText(nativeInFlight, prefs);
        nativeInFlight.progressText = p.text;
        nativeInFlight.lastToolCount = p.toolCount;
        nativeInFlight.progressId = `${turnId}:p1`;
      } else {
        nativeInFlight.windowTitle = win || nativeInFlight.windowTitle;
        nativeInFlight.modelLabel = modelLabel || nativeInFlight.modelLabel;
        const permChanged = Boolean(st.has_permission_prompt) !== Boolean(nativeInFlight.hasPermissionPrompt);
        nativeInFlight.hasPermissionPrompt = Boolean(st.has_permission_prompt);
        const p = buildNativeProgressText(nativeInFlight, prefs);
        if (p.toolCount > nativeInFlight.lastToolCount || permChanged) {
          nativeInFlight.progressSeq += 1;
          nativeInFlight.lastToolCount = p.toolCount;
          nativeInFlight.progressText = p.text;
          nativeInFlight.progressId = `${nativeInFlight.turnId}:p${nativeInFlight.progressSeq}`;
        }
      }
      return;
    }

    const hadInFlight = Boolean(nativeInFlight?.seenGenerating);
    const sameKnownChatAdvanced = Boolean(
      prevWin &&
      (assistCount > (prevWin.assistantCount || 0) || totalRows > (prevWin.totalChatRows || 0))
    );
    const fastNewChatFinished = Boolean(!prevWin && prevWindowTitle === 'Gemini' && win && win !== 'Gemini' && assistCount >= 1);

    if (!hadInFlight && !sameKnownChatAdvanced && !fastNewChatFinished) {
      if (win && !prevWin) {
        const insp = await runAxAsync(['inspect'], 10000);
        if (insp?.ok && !active && !baselineSyncing && !insp.is_generating) {
          recordWindowBaseline(insp);
        }
      } else if (win && prevWindowTitle !== win) {
        turnsStore.lastWindowTitle = win;
        saveTurnsStore();
      }
      return;
    }

    const insp = await runAxAsync(['inspect'], 12000);
    if (!insp || !insp.ok || active || baselineSyncing) return;
    if (insp.is_generating) return;

    const replyText = normalizeText(insp.last_assistant_text || '');
    const replyHash = sha256Short(replyText);
    const currentWin = String(insp.window_title || win || 'Gemini').trim();
    const knownForCurrent = turnsStore.seenByWindow[currentWin];

    if (!replyText) {
      if (hadInFlight && Date.now() - nativeInFlight.startedAtMs > 20_000) {
        nativeInFlight = null;
      }
      return;
    }
    if (!insp.last_assistant_has_copy && hadInFlight && !nativeInFlight.waitedOneIdleTick) {
      nativeInFlight.waitedOneIdleTick = true;
      return;
    }

    const inflightSnapshot = nativeInFlight;
    nativeInFlight = null;

    const isDupOfFeishu = Boolean(
      replyHash &&
      turnsStore.lastFeishuReplyHash &&
      replyHash === turnsStore.lastFeishuReplyHash &&
      Date.now() - (turnsStore.lastFeishuCompletedAt || 0) < 120_000
    );
    const isDupOfWindow = Boolean(replyHash && knownForCurrent?.lastAssistantHash === replyHash);

    recordWindowBaseline(insp);

    if (isDupOfFeishu || isDupOfWindow) {
      return;
    }

    const turnId = inflightSnapshot?.turnId || `gdev-native-${Date.now()}-${randomBytes(3).toString('hex')}`;
    const formatted = formatNativeReplyText(insp, inflightSnapshot?.userPrompt || '');
    appendCompletedTurn({
      id: turnId,
      status: 'completed',
      completedAt: Math.floor(Date.now() / 1000),
      items: [{ type: 'agentMessage', phase: 'final_answer', text: formatted }],
      meta: { source: 'native', windowTitle: currentWin, assistantHash: replyHash },
    });
  } catch {
    consecutiveAxErrors++;
  } finally {
    nativeWatchRunning = false;
  }
}

let pollTimer = null;
function scheduleNextNativePoll() {
  const delay = active
    ? IDLE_POLL_MS
    : nativeInFlight
      ? ACTIVE_NATIVE_POLL_MS
      : consecutiveAxErrors >= 3
        ? BACKOFF_POLL_MS
        : IDLE_POLL_MS;
  pollTimer = setTimeout(async () => {
    await pollNativeGeminiOnce();
    scheduleNextNativePoll();
  }, delay);
  pollTimer.unref();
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

  if (trimmed === '/gstatus' || trimmed === '/ghelp') {
    return finishTurn(run, 'completed', formatStatus(prefs), null, { isSlashCommand: true });
  }
  if (trimmed === '/gsessions' || trimmed === '/gls') {
    const { backend, axStatus } = resolveLiveBackend(prefs);
    if (backend === 'app' && axStatus?.ok) {
      return finishTurn(run, 'completed', formatSidebarList(runAxSync(['sidebar'])), null, { isSlashCommand: true });
    }
    const st = loadGdevState();
    return finishTurn(run, 'completed', `当前为 ego 浏览器模式，已保存对话：\n${JSON.stringify(st.urls || {}, null, 2)}`, null, { isSlashCommand: true });
  }
  if (trimmed === '/sync' || trimmed.startsWith('/sync ')) {
    const arg = trimmed.slice('/sync'.length).trim().toLowerCase();
    if (!arg) {
      return finishTurn(run, 'completed', `本机 Gemini.app 对话自动同步：${prefs.nativeSync === false ? '关' : '开'}\n用法：/sync on | /sync off`, null, { isSlashCommand: true });
    }
    if (['on', '1', 'true', '开', '开启'].includes(arg)) {
      prefs.nativeSync = true;
      savePrefs(prefs);
      await refreshBaselineQuietly();
      return finishTurn(run, 'completed', '✅ 已开启本机 Gemini.app 对话自动同步到本群。', null, { isSlashCommand: true });
    }
    if (['off', '0', 'false', '关', '关闭'].includes(arg)) {
      prefs.nativeSync = false;
      nativeInFlight = null;
      savePrefs(prefs);
      return finishTurn(run, 'completed', '已关闭本机 Gemini.app 对话自动同步（仅回复本群内发出的指令）。', null, { isSlashCommand: true });
    }
    return finishTurn(run, 'completed', '用法：/sync on | /sync off', null, { isSlashCommand: true });
  }
  if (trimmed === '/timeout' || trimmed.startsWith('/timeout ')) {
    const raw = trimmed.slice('/timeout'.length).trim();
    if (!raw) {
      return finishTurn(run, 'completed', `当前单轮超时上限：${prefs.timeoutSec || DEFAULT_TIMEOUT_SEC}s\n用法：/timeout <秒>（范围 60–3600，例如 /timeout 600）`, null, { isSlashCommand: true });
    }
    const sec = Number(raw);
    if (!Number.isFinite(sec) || sec < 60 || sec > 3600) {
      return finishTurn(run, 'completed', '超时范围需在 60 到 3600 秒之间，例如：/timeout 600', null, { isSlashCommand: true });
    }
    prefs.timeoutSec = Math.round(sec);
    savePrefs(prefs);
    return finishTurn(run, 'completed', `✅ 已将单轮超时上限设置为 ${prefs.timeoutSec}s。`, null, { isSlashCommand: true });
  }
  if (trimmed === '/backend' || trimmed.startsWith('/backend ')) {
    const b = trimmed.slice('/backend'.length).trim().toLowerCase();
    if (!b) {
      const { backend, axStatus } = resolveLiveBackend(prefs);
      return finishTurn(run, 'completed', `当前配置后端：${prefs.backend || 'auto'}，实际生效：${backend}${axStatus?.ok ? `（${axStatus.window_title}）` : axStatus?.error ? `（ax: ${axStatus.error}）` : ''}\n用法：/backend auto | /backend app | /backend ego`, null, { isSlashCommand: true });
    }
    if (!['auto', 'app', 'ego'].includes(b)) {
      return finishTurn(run, 'completed', '无效后端，可选：auto / app / ego', null, { isSlashCommand: true });
    }
    prefs.backend = b;
    savePrefs(prefs);
    const { backend, axStatus } = resolveLiveBackend(prefs);
    return finishTurn(run, 'completed', `已设置后端偏好为 ${b}（当前生效：${backend}${axStatus?.ok ? `，${axStatus.window_title}` : axStatus?.error ? `，提示：${axStatus.error}` : ''}）。`, null, { isSlashCommand: true });
  }
  if (trimmed === '/url') {
    const { backend, axStatus } = resolveLiveBackend(prefs);
    if (backend === 'app' && axStatus?.ok) {
      return finishTurn(run, 'completed', `当前原生 Gemini.app 对话：\n- 标题：${axStatus.window_title}\n- 模型：${cleanModelDesc(axStatus.model_desc) || '-'}\n- 行数：${axStatus.total_chat_rows}`, null, { isSlashCommand: true });
    }
    const st = loadGdevState();
    const url = st.urls?.[prefs.account] || `https://gemini.google.com/u/${prefs.account}/app（尚未创建）`;
    return finishTurn(run, 'completed', `当前 /u/${prefs.account} 对话链接：\n${url}`, null, { isSlashCommand: true });
  }
  if (trimmed === '/resume' || trimmed.startsWith('/resume ') || trimmed === '/open' || trimmed.startsWith('/open ')) {
    const raw = trimmed.replace(/^\/(resume|open)/, '').trim();
    const { backend, axStatus } = resolveLiveBackend(prefs);
    const isWebUrl = /^https?:\/\/gemini\.google\.com\//i.test(raw);
    if (!raw && backend === 'app' && axStatus?.ok) {
      return finishTurn(run, 'completed', formatSidebarList(runAxSync(['sidebar'])), null, { isSlashCommand: true });
    }
    if (backend === 'app' && axStatus?.ok && raw && !isWebUrl) {
      const sel = /^\d+$/.test(raw) ? runAxSync(['select', '--index', raw]) : runAxSync(['select', '--match', raw]);
      if (!sel.ok) {
        return finishTurn(run, 'completed', `未找到匹配的原生 Gemini.app 会话「${raw}」(${sel.error || 'not_found'})。\n\n${formatSidebarList(runAxSync(['sidebar']))}`, null, { isSlashCommand: true });
      }
      const stNow = runAxSync(['status']);
      await refreshBaselineQuietly();
      return finishTurn(run, 'completed', `✅ 已切换到原生 Gemini.app 会话：${stNow.window_title || sel.window_title}\n当前模型：${cleanModelDesc(stNow.model_desc) || '-'}\n\n之后直接发消息就会在这条对话里继续聊。`, null, { isSlashCommand: true });
    }
    const parsed = parseGeminiChatUrl(raw, prefs.account);
    if (!parsed) {
      return finishTurn(
        run,
        'completed',
        '请提供有效的会话编号/标题（原生 App 模式）或 Gemini 网页链接/ID（浏览器模式），例如：\n/resume 1\n/resume 认识 Gemini\n/resume https://gemini.google.com/u/1/app/<chat-id>',
        null,
        { isSlashCommand: true }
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
      `✅ 已接管该 Gemini 网页老对话（账号 ${accLabel}）：\n${parsed.url}\n\n之后直接发消息就会在这条老对话里继续聊。`,
      null,
      { isSlashCommand: true }
    );
  }
  if (trimmed === '/gnew') {
    const { backend, axStatus } = resolveLiveBackend(prefs);
    if (backend === 'app' && axStatus?.ok) {
      const nc = runAxSync(['new-chat']);
      if (nc.ok) {
        await refreshBaselineQuietly();
        return finishTurn(run, 'completed', `✅ 已在原生 Gemini.app 新开对话（${nc.window_title}，当前模型：${cleanModelDesc(nc.model_desc) || '-'}）。`, null, { isSlashCommand: true });
      }
      return finishTurn(run, 'completed', `原生 Gemini.app 新建对话失败：${nc.error || 'unknown'}`, null, { isSlashCommand: true });
    }
    const st = loadGdevState();
    if (st.urls) delete st.urls[prefs.account];
    if (st.account === prefs.account) st.url = null;
    saveGdevState(st);
    return finishTurn(run, 'completed', `已重置 /u/${prefs.account} 对话，下一条消息将新开一条 Gemini 对话。`, null, { isSlashCommand: true });
  }
  if (trimmed === '/u0' || trimmed === '/u1' || trimmed.startsWith('/u ')) {
    const nextAcc = trimmed === '/u0' ? '0' : trimmed === '/u1' ? '1' : trimmed.slice(3).trim();
    if (!/^\d+$/.test(nextAcc)) {
      return finishTurn(run, 'completed', '无效的账号编号，请发送 /u0 或 /u1。', null, { isSlashCommand: true });
    }
    prefs.account = nextAcc;
    savePrefs(prefs);
    const st = loadGdevState();
    const label = nextAcc === '1' ? 'Ultra (/u/1)' : nextAcc === '0' ? 'Pro (/u/0)' : `/u/${nextAcc}`;
    return finishTurn(
      run,
      'completed',
      `已切换到 ${label}（${st.urls?.[nextAcc] ? '自动复用该账号最近对话' : '将开启新对话'}）。`,
      null,
      { isSlashCommand: true }
    );
  }
  if (trimmed.startsWith('/server')) {
    const val = trimmed.slice('/server'.length).trim();
    if (!val || val === 'off') {
      prefs.noMention = true;
      delete prefs.autoPausedMention;
      savePrefs(prefs);
      return finishTurn(run, 'completed', '已关闭 @MCP 自动附加（纯聊天模式）。', null, { isSlashCommand: true });
    }
    prefs.server = val;
    prefs.noMention = false;
    delete prefs.autoPausedMention;
    savePrefs(prefs);
    return finishTurn(run, 'completed', `已开启 MCP：@${prefs.server}。`, null, { isSlashCommand: true });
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
          `当前模型：${prefs.mode}，思考等级：${thinkLabel}，MCP：${prefs.noMention || !prefs.server ? '关闭' : '@' + prefs.server}`,
          `用法：`,
          `- /model auto（自动模式）`,
          `- /model helium（日常帮助）`,
          `- /model neon [low|medium|high]（更深入的分析，支持思考等级 低/中/高）`,
          `- /model carbon [low|medium|high]（代码与复杂工作，Ultra 可选）`,
          `- /model low / medium / high（仅改当前模型的思考等级）`,
          `- /model keep（保持当前选择不变）`,
        ].join('\n'),
        null,
        { isSlashCommand: true }
      );
    }
    if (parsed.error) {
      return finishTurn(run, 'completed', parsed.error, null, { isSlashCommand: true });
    }
    const { backend: liveBackend, axStatus: liveAx } = resolveLiveBackend(prefs);
    if (liveBackend === 'app' && liveAx?.ok && (parsed.mode !== 'keep' || parsed.thinking)) {
      const mArgs = ['set-model'];
      if (parsed.mode && parsed.mode !== 'keep') mArgs.push('--model', parsed.mode);
      if (parsed.thinking && parsed.mode !== 'auto') mArgs.push('--thinking', parsed.thinking);
      const sm = runAxSync(mArgs, 15000);
      if (sm.ok) {
        prefs.mode = 'keep';
        prefs.thinking = '';
        savePrefs(prefs);
        return finishTurn(run, 'completed', `✅ 原生 Gemini.app 已切换模型：${cleanModelDesc(sm.model_desc) || '-'}`, null, { isSlashCommand: true });
      }
      return finishTurn(run, 'completed', `原生 Gemini.app 切换模型失败：${sm.error || 'unknown'}`, null, { isSlashCommand: true });
    }
    prefs.mode = parsed.mode;
    prefs.thinking = parsed.thinking;
    if (prefs.autoPausedMention) {
      prefs.noMention = false;
      delete prefs.autoPausedMention;
    }
    savePrefs(prefs);
    const thinkLabel = prefs.thinking ? ({ low: '低 (low)', medium: '中 (medium)', high: '高 (high)' }[prefs.thinking] || prefs.thinking) : '默认';
    const notes = [`已切换模型：${prefs.mode}，思考等级：${thinkLabel}。`];
    if (parsed.thinkingOnly && prefs.mode === 'auto') {
      notes.push('提示：当前处于 auto 模式，Gemini 网页端不显示手动思考等级；如需指定请发 /model neon medium 或 /model carbon high。');
    }
    return finishTurn(run, 'completed', notes.join('\n'), null, { isSlashCommand: true });
  }
  if (trimmed === '/yolo') {
    prefs.yolo = !prefs.yolo;
    savePrefs(prefs);
    return finishTurn(run, 'completed', `自动确认工具调用（yolo）：${prefs.yolo ? '开' : '关'}。`, null, { isSlashCommand: true });
  }
  if (trimmed === '/close') {
    try {
      const res = await runGdevCommand(['--close'], run);
      if (run.interrupted) return finishTurn(run, 'interrupted', '', null, { isSlashCommand: true });
      return finishTurn(run, 'completed', (res.stdout || res.stderr || '已清理后台浏览器会话。').trim(), null, { isSlashCommand: true });
    } catch (err) {
      return finishTurn(run, 'failed', '', err.message, { isSlashCommand: true });
    }
  }

  let forceNew = false;
  let actualPrompt = trimmed;
  if (actualPrompt.startsWith('/gnew ')) {
    forceNew = true;
    actualPrompt = actualPrompt.slice(6).trim();
  }

  nativeInFlight = null;

  let initialModelLabel = '';
  if ((prefs.backend || 'auto').toLowerCase() !== 'ego') {
    const stQuick = await runAxAsync(['status'], 4000);
    if (stQuick?.ok && stQuick.model_desc) {
      initialModelLabel = cleanModelDesc(stQuick.model_desc);
    }
  }

  const timeoutSec = Math.max(60, Number(prefs.timeoutSec) || DEFAULT_TIMEOUT_SEC);
  const args = ['--backend', String(prefs.backend || 'auto'), '-u', String(prefs.account), '--model', String(prefs.mode), '-t', String(timeoutSec)];
  if (prefs.thinking) args.push('--thinking', String(prefs.thinking));
  if (forceNew) args.push('-n');
  if (prefs.noMention || !prefs.server) args.push('--no-mention');
  else args.push('-s', String(prefs.server));
  if (prefs.yolo) args.push('-y');
  args.push('-p', actualPrompt);

  startFeishuProgressWatcher(run, prefs, initialModelLabel);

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

function listTurnsResponse(params = {}) {
  const limit = Math.max(1, Math.min(Number(params.limit) || 10, 50));
  const offset = Math.max(0, Number(params.cursor) || 0);
  const itemsView = params.itemsView === 'notLoaded' ? 'notLoaded' : 'full';

  const newestFirst = [];
  if (active) {
    newestFirst.push({ id: active.id, status: 'inProgress', completedAt: null, items: [] });
  }
  for (let i = turnsStore.turns.length - 1; i >= 0; i--) {
    const t = turnsStore.turns[i];
    newestFirst.push({
      id: t.id,
      status: t.status || 'completed',
      completedAt: t.completedAt ?? 1,
      items: itemsView === 'notLoaded' ? [] : (Array.isArray(t.items) ? t.items : []),
      ...(t.error ? { error: t.error } : {}),
    });
  }

  const page = newestFirst.slice(offset, offset + limit);
  const nextCursor = offset + limit < newestFirst.length ? String(offset + limit) : null;

  const progress = (!active && nativeInFlight && nativeInFlight.progressId && nativeInFlight.progressText)
    ? {
        id: nativeInFlight.progressId,
        turnId: nativeInFlight.turnId,
        text: nativeInFlight.progressText,
      }
    : undefined;

  return {
    data: page,
    nextCursor,
    ...(progress ? { progress } : {}),
  };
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
          serverInfo: { name: 'agent_feishu_gdev', version: '1.2.0' },
          capabilities: {},
        },
      });
    }
    if (m.method === 'initialized') return;

    const threadId = m.params?.threadId;
    if (threadId !== gdevThreadId || !allowedMethods.has(m.method)) {
      return reject(m.id, '此本机 Gemini 中继仅允许操作已绑定的 Gemini 会话');
    }

    const reply = result => send({ id: m.id, result });
    try {
      if (m.method === 'thread/read' || m.method === 'thread/resume') {
        const busy = Boolean(active) || Boolean(nativeInFlight);
        return reply({
          thread: { id: gdevThreadId, cwd, status: { type: busy ? 'active' : 'idle' } },
        });
      }
      if (m.method === 'thread/turns/list') {
        return reply(listTurnsResponse(m.params || {}));
      }
      if (m.method === 'turn/steer') {
        return send({ id: m.id, error: { code: -32000, message: 'Gemini 对话正在回复中，请等本轮完成后再发下一条，或发送“停止”取消当前等待。' } });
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
        const run = { id: randomUUID(), prompt: promptText, interrupted: false, child: null, progressTimer: null, detailTimer: null };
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

if (!turnsStore.turns.length) {
  turnsStore.turns.push({
    id: 'gdev-anchor-init',
    status: 'completed',
    completedAt: Math.floor(Date.now() / 1000),
    items: [],
    meta: { source: 'anchor' },
  });
  saveTurnsStore();
}

const server = net.createServer(handlePeer);
server.listen(socketPath, () => {
  fs.chmodSync(socketPath, 0o600);
  fs.writeFileSync(tempEndpoint, socketPath + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tempEndpoint, endpointFile);
  void refreshBaselineQuietly().finally(() => {
    scheduleNextNativePoll();
  });
});

function stop() {
  if (pollTimer) clearTimeout(pollTimer);
  if (active?.progressTimer) clearInterval(active.progressTimer);
  if (active?.detailTimer) clearTimeout(active.detailTimer);
  try { active?.child?.kill('SIGTERM'); } catch {}
  server.close();
  try { fs.unlinkSync(socketPath); } catch {}
  setTimeout(() => process.exit(0), 200).unref();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
