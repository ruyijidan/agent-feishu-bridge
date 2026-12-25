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
export const gdevThreadPrefix = (process.env.GDEV_THREAD_PREFIX || 'gdev:').trim();

const stateDir = process.env.BRIDGE_STATE_DIR || process.env.GDEV_STATE_DIR || '/var/lib/agent-feishu-bridge';
const routeName = (process.env.GDEV_ROUTE_NAME || process.env.GDEV_SOCKET_PREFIX || 'gdev').trim();
const socketPath = path.join(stateDir, `${routeName}-${randomBytes(6).toString('hex')}.sock`);
const endpointFile = path.join(stateDir, process.env.GDEV_ENDPOINT_NAME || `${routeName}.endpoint`);
const tempEndpoint = `${socketPath}.endpoint`;
const prefsFile = path.join(stateDir, process.env.GDEV_PREFS_NAME || `${routeName}-prefs.json`);
const topicsFile = path.join(stateDir, process.env.GDEV_TOPICS_NAME || `${routeName}-topics.json`);
const gdevStateFile = process.env.GDEV_CLI_STATE_FILE || path.join(os.homedir(), '.cache', 'gdev', 'state.json');
const gdevConfigFile = process.env.GDEV_CLI_CONFIG_FILE || path.join(os.homedir(), '.config', 'gdev', 'config.env');
const nodeBin = process.env.GDEV_NODE_BIN || process.execPath;
const gdevScript = process.env.GDEV_SCRIPT || '/opt/gemini-dev-mcp/bin/gdev.mjs';
const gdevAxBin = process.env.GDEV_AX_BIN || '/usr/local/bin/gdev-ax';
const cwd = process.env.GDEV_CWD || path.resolve(path.dirname(gdevScript), '..');
const auditLogFile = process.env.GDEV_AUDIT_LOG || path.join(cwd, 'data', 'audit.log');

const DEFAULT_TIMEOUT_SEC = Math.max(60, Math.min(3600, Number(process.env.GDEV_TIMEOUT_SEC) || 600));
const MAX_TURNS_PER_THREAD = 40;
const MAX_SEEN_WINDOWS = 80;
const MAX_PENDING_EVENTS = 60;
const IDLE_MONITOR_MS = 10_000;
const BUSY_MONITOR_MS = 5_000;
const BACKOFF_MONITOR_MS = 30_000;
const HEARTBEAT_PROGRESS_MS = 25_000;

const allowedMethods = new Set([
  'thread/read',
  'thread/resume',
  'thread/turns/list',
  'turn/start',
  'turn/steer',
  'turn/interrupt',
  'gdev/events/poll',
  'gdev/events/ack',
  'gdev/bindTopic',
  'gdev/unbindTopic',
]);

function ownsThreadId(threadId) {
  if (typeof threadId !== 'string' || !threadId) return false;
  if (threadId === gdevThreadId) return true;
  if (gdevThreadPrefix && threadId.startsWith(gdevThreadPrefix)) return true;
  return false;
}

function isTopicThread(threadId) {
  return Boolean(gdevThreadPrefix && typeof threadId === 'string' && threadId.startsWith(gdevThreadPrefix) && threadId !== `${gdevThreadPrefix}control`);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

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

function stripGeminiWindowTitle(winTitle) {
  const s = String(winTitle || '').trim();
  if (!s || s === 'Gemini') return '';
  return s.replace(/^Gemini\s*[-–—]\s*/, '').trim();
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

function runAxAsync(args, { stdinText = null, timeoutMs = 12000 } = {}) {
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
      child = spawn(gdevAxBin, args, { stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    } catch (err) {
      return finish({ ok: false, error: err.message });
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      finish({ ok: false, error: 'ax_timeout' });
    }, timeoutMs);
    timer.unref();
    if (stdinText !== null && child.stdin) {
      try {
        child.stdin.write(stdinText);
        child.stdin.end();
      } catch {}
    }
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

// Short async UI lock: ONLY held during brief UI operations (submit/select/inspect/approve, ~1-5s),
// NEVER while waiting for Gemini's multi-minute cloud generation!
let uiLockTail = Promise.resolve();
function withUiLock(fn) {
  const prev = uiLockTail;
  let release;
  uiLockTail = new Promise(resolve => { release = resolve; });
  return prev.catch(() => {}).then(async () => {
    try {
      return await fn();
    } finally {
      release();
    }
  });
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
      tools.push({ tsMs, tool: String(ev.tool || 'unknown') });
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

function loadTopicsStore() {
  const empty = {
    version: 2,
    bindings: {}, // threadId -> { geminiTitle, updatedAt }
    seenByTitle: {}, // cleanTitle -> { assistantCount, totalChatRows, lastAssistantHash, lastUserHash, updatedAt }
    knownSidebarTitles: [],
    prevSidebarOrder: [],
    lastActiveTitle: '',
    recentDeliveredHashes: {}, // hash -> timestampMs (for cross-path deduplication)
    turnsByThread: {}, // threadId -> TurnRecord[]
    pendingEvents: [], // undelivered native/web events for bridge topic group
  };
  try {
    if (fs.existsSync(topicsFile)) {
      const parsed = JSON.parse(fs.readFileSync(topicsFile, 'utf8'));
      return {
        ...empty,
        ...parsed,
        bindings: parsed.bindings && typeof parsed.bindings === 'object' ? parsed.bindings : {},
        seenByTitle: parsed.seenByTitle && typeof parsed.seenByTitle === 'object' ? parsed.seenByTitle : {},
        knownSidebarTitles: Array.isArray(parsed.knownSidebarTitles) ? parsed.knownSidebarTitles : [],
        prevSidebarOrder: Array.isArray(parsed.prevSidebarOrder) ? parsed.prevSidebarOrder : [],
        recentDeliveredHashes: parsed.recentDeliveredHashes && typeof parsed.recentDeliveredHashes === 'object' ? parsed.recentDeliveredHashes : {},
        turnsByThread: parsed.turnsByThread && typeof parsed.turnsByThread === 'object' ? parsed.turnsByThread : {},
        pendingEvents: Array.isArray(parsed.pendingEvents) ? parsed.pendingEvents : [],
      };
    }
  } catch {}
  return empty;
}

const store = loadTopicsStore();

function saveStore() {
  // Prune seenByTitle
  const seenEntries = Object.entries(store.seenByTitle);
  if (seenEntries.length > MAX_SEEN_WINDOWS) {
    seenEntries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
    store.seenByTitle = Object.fromEntries(seenEntries.slice(0, MAX_SEEN_WINDOWS));
  }
  // Prune recentDeliveredHashes (> 10 min old)
  const cutoff = Date.now() - 10 * 60_000;
  for (const [h, ts] of Object.entries(store.recentDeliveredHashes)) {
    if (ts < cutoff) delete store.recentDeliveredHashes[h];
  }
  // Prune pendingEvents
  if (store.pendingEvents.length > MAX_PENDING_EVENTS) {
    store.pendingEvents = store.pendingEvents.slice(-MAX_PENDING_EVENTS);
  }
  // Prune turns per thread
  for (const [tid, list] of Object.entries(store.turnsByThread)) {
    if (Array.isArray(list) && list.length > MAX_TURNS_PER_THREAD) {
      store.turnsByThread[tid] = list.slice(-MAX_TURNS_PER_THREAD);
    }
  }
  writeJsonAtomic(topicsFile, store);
}

function recordDeliveredHash(text) {
  const h = sha256Short(text);
  if (!h) return '';
  store.recentDeliveredHashes[h] = Date.now();
  return h;
}

function wasRecentlyDelivered(hash) {
  if (!hash) return false;
  const ts = store.recentDeliveredHashes[hash];
  return Boolean(ts && Date.now() - ts < 10 * 60_000);
}

function findBoundThreadByTitle(cleanTitle) {
  if (!cleanTitle) return null;
  let best = null;
  let bestTs = -1;
  for (const [tid, b] of Object.entries(store.bindings)) {
    if (b?.geminiTitle === cleanTitle && (b.updatedAt || 0) > bestTs) {
      best = tid;
      bestTs = b.updatedAt || 0;
    }
  }
  return best;
}

function bindTopicTitle(threadId, cleanTitle) {
  if (!isTopicThread(threadId) || !cleanTitle) return;
  store.bindings[threadId] = {
    geminiTitle: cleanTitle,
    updatedAt: Date.now(),
  };
  if (!store.knownSidebarTitles.includes(cleanTitle)) {
    store.knownSidebarTitles.push(cleanTitle);
  }
  saveStore();
}

function recordTitleBaseline(cleanTitle, info) {
  if (!cleanTitle || !info) return;
  const prev = store.seenByTitle[cleanTitle] || {};
  const assistHash = sha256Short(info.last_assistant_text || '');
  const userHash = sha256Short(info.last_user_text || '');
  store.seenByTitle[cleanTitle] = {
    assistantCount: Number.isFinite(info.assistant_count) ? info.assistant_count : (prev.assistantCount || 0),
    totalChatRows: Number.isFinite(info.total_chat_rows) ? info.totalChatRows : (prev.totalChatRows || 0),
    lastAssistantHash: assistHash || prev.lastAssistantHash || '',
    lastUserHash: userHash || prev.lastUserHash || '',
    updatedAt: Date.now(),
  };
  if (!store.knownSidebarTitles.includes(cleanTitle)) {
    store.knownSidebarTitles.push(cleanTitle);
  }
  saveStore();
}

function appendTurnRecord(threadId, record) {
  store.turnsByThread[threadId] ||= [];
  store.turnsByThread[threadId].push(record);
  saveStore();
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
    if (typeof item === 'string') parts.push(item);
    else if (typeof item === 'object') {
      if (typeof item.text === 'string') parts.push(item.text);
      else if (item.type === 'localImage' && item.path) parts.push(`[本地图片: ${item.path}]`);
      else if (item.type === 'image' && item.url) parts.push(`[图片: ${item.url}]`);
    }
  }
  return parts.join('\n').trim();
}

function formatSidebarList(sb, currentThreadId = null) {
  if (!sb || !sb.ok) return `无法读取原生 Gemini.app 会话列表：${sb?.error || 'unknown'}`;
  const items = sb.items || [];
  if (!items.length) return `当前 Gemini.app 侧边栏暂无会话（窗口：${sb.active_window_title || '-'}）。`;
  const activeClean = stripGeminiWindowTitle(sb.active_window_title);
  const myBound = currentThreadId ? store.bindings[currentThreadId]?.geminiTitle : null;
  const lines = [`原生 Gemini.app 实时会话列表（桌面当前：${activeClean || sb.active_window_title || '-'}）：`];
  for (const it of items.slice(0, 20)) {
    const tags = [];
    if (myBound && it.title === myBound) tags.push('本话题');
    else if (findBoundThreadByTitle(it.title)) tags.push('已有话题');
    if (activeClean && it.title === activeClean) tags.push('桌面当前');
    if (it.status && it.status !== 'idle') {
      const statusMap = { running: '进行中', needs_attention: '待授权', completed: '已完成' };
      tags.push(statusMap[it.status] || it.status);
    }
    const suffix = tags.length ? ` [${tags.join(' · ')}]` : '';
    lines.push(`${it.index}. ${it.title}${suffix}`);
  }
  lines.push('', '在新话题发 /resume <编号或标题> 可将该对话绑定为独立话题，例如：/resume 1');
  return lines.join('\n');
}

async function resolveLiveBackendAsync(prefs) {
  const wanted = (prefs.backend || 'auto').toLowerCase();
  if (wanted === 'ego') return { backend: 'ego', axStatus: null };
  const st = await runAxAsync(['status'], { timeoutMs: 6000 });
  if (st.ok && st.ax_trusted && st.app_found) return { backend: 'app', axStatus: st };
  if (wanted === 'app') return { backend: 'app', axStatus: st };
  return { backend: 'ego', axStatus: st };
}

async function formatStatus(prefs, threadId) {
  const st = loadGdevState();
  const { backend, axStatus } = await resolveLiveBackendAsync(prefs);
  const accLabel = prefs.account === '1' ? 'Ultra (/u/1)' : prefs.account === '0' ? 'Pro (/u/0)' : `/u/${prefs.account}`;
  const url = st.urls?.[prefs.account] || '（尚未创建）';
  const thinkLabel = prefs.thinking ? ({ low: '低 (low)', medium: '中 (medium)', high: '高 (high)' }[prefs.thinking] || prefs.thinking) : '默认';
  const boundTitle = isTopicThread(threadId) ? (store.bindings[threadId]?.geminiTitle || '（尚未绑定，首条消息将新开对话）') : null;
  const lines = [
    '当前 Gemini 接入配置：',
    `- 驱动后端：${backend}（配置：${prefs.backend || 'auto'}${backend === 'app' ? ' · 原生 macOS Gemini.app，零浏览器/零额外 token' : ' · ego-browser'}）`,
  ];
  if (boundTitle) {
    lines.push(`- 本话题绑定对话：${boundTitle}`);
  }
  if (backend === 'app' && axStatus?.ok) {
    lines.push(`- 桌面当前窗口：${axStatus.window_title || '-'}`);
    lines.push(`- 当前 App 模型：${cleanModelDesc(axStatus.model_desc) || '-'}`);
  } else {
    lines.push(`- 浏览器账号：${accLabel} · 模型：${prefs.mode} / ${thinkLabel}`);
    lines.push(`- 当前对话链接：${url}`);
  }
  lines.push(
    `- 并发运行中任务数：${inFlightRuns.size}（已绑定话题数：${Object.keys(store.bindings).length}）`,
    `- MCP 工具：${prefs.noMention || !prefs.server ? '已关闭' : '@' + prefs.server}`,
    `- 自动确认工具（yolo）：${prefs.yolo ? '开' : '关'}`,
    `- 单轮超时上限：${prefs.timeoutSec || DEFAULT_TIMEOUT_SEC}s`,
    `- 网页/App 新任务自动分话题通知：${prefs.nativeSync === false ? '关' : '开'}`,
    '',
    '可用命令：',
    '- /gsessions：列出原生 Gemini.app 实时会话与话题绑定状态',
    '- /resume <编号|标题>：将本话题绑定到指定的已有对话',
    '- /gnew：在本话题解绑并新开一条 Gemini 对话',
    '- /model <auto|helium|neon|carbon> [low|medium|high]：切换模型与思考等级',
    '- /approve [once|always|deny]（或直接发 允许 / 始终允许 / 拒绝）：处理工具授权弹窗',
    '- /timeout <秒>：调整单轮最大等待时间（默认 600s）',
    '- /sync [on|off]：开关网页/App 任务自动分话题通知',
    '- /backend <auto|app|ego>：切换驱动后端',
    '- /server <名称|off>：修改或关闭 MCP 提示',
    '- /yolo：开关自动确认工具调用',
    '- /gstatus：查看当前配置',
  );
  return lines.join('\n');
}

const subscribers = new Map();
// Concurrent active Feishu runs keyed by threadId!
const inFlightRuns = new Map();
// Track background (web / Gemini.app) running titles -> { addedAt, lastPeekAt }
const bgRunningTitles = new Map();
const attentionAlerted = new Map(); // title -> timestampMs
let monitorRunning = false;
let consecutiveAxErrors = 0;

function emit(threadId, method, params = {}) {
  for (const send of subscribers.values()) {
    send({ method, params: { threadId, ...params } });
  }
}

function enqueueNativeEvent(ev) {
  // Deduplicate identical pending event
  if (ev.replyHash && store.pendingEvents.some(x => x.replyHash === ev.replyHash)) return;
  if (ev.type === 'attention' && store.pendingEvents.some(x => x.type === 'attention' && x.geminiTitle === ev.geminiTitle)) return;
  store.pendingEvents.push(ev);
  saveStore();
  emit(`${gdevThreadPrefix}control`, 'gdev/events/ready', { count: store.pendingEvents.length });
}

function completeFeishuRun(run, status, text, errorMessage = null, opts = {}) {
  if (inFlightRuns.get(run.threadId) !== run) return;
  inFlightRuns.delete(run.threadId);
  if (run.detailTimer) {
    clearTimeout(run.detailTimer);
    run.detailTimer = null;
  }
  const normalized = normalizeText(text);
  if (status === 'completed' && normalized && !opts.isSlashCommand) {
    recordDeliveredHash(normalized);
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const items = [];
  if (text) {
    const item = { type: 'agentMessage', phase: 'final_answer', text };
    items.push(item);
    emit(run.threadId, 'item/completed', { turnId: run.id, item });
  }
  appendTurnRecord(run.threadId, {
    id: run.id,
    status,
    completedAt: nowSec,
    items,
    meta: { source: opts.isSlashCommand ? 'feishu-cmd' : 'feishu', geminiTitle: run.geminiTitle || '' },
    ...(errorMessage ? { error: { message: errorMessage } } : {}),
  });
  emit(run.threadId, 'turn/completed', {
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

function preparePromptForApp(promptText, prefs, isFirstTurn) {
  const trimmed = String(promptText || '').trim();
  if (!isFirstTurn) return trimmed;
  if (prefs.noMention || !prefs.server) return trimmed;
  if (trimmed.includes('@') || trimmed.includes(prefs.server)) return trimmed;
  return `请按需使用 ${prefs.server} 的工具处理以下请求：\n${trimmed}`;
}

async function safePeekTitle(targetTitle, restoreTitle, { approveMode = null } = {}) {
  // Check that user does not have unsent text typed in Gemini.app before switching away
  const curInsp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
  if (!curInsp || !curInsp.ok) return { ok: false, skipped: 'inspect_failed' };
  const curClean = stripGeminiWindowTitle(curInsp.window_title);
  if (curClean !== targetTitle) {
    if ((curInsp.input_box?.current_value_len || 0) > 0) {
      return { ok: false, skipped: 'user_typing' };
    }
    const sel = await runAxAsync(['select', '--match', targetTitle], { timeoutMs: 8000 });
    if (!sel.ok) return { ok: false, skipped: sel.error || 'select_failed' };
    await sleep(450);
  }

  let approved = null;
  if (approveMode) {
    const appRes = await runAxAsync(['approve', approveMode], { timeoutMs: 8000 });
    if (appRes.ok) approved = appRes;
    await sleep(300);
  }

  const targetInsp = await runAxAsync(['inspect'], { timeoutMs: 10000 });

  if (restoreTitle && restoreTitle !== targetTitle) {
    await runAxAsync(['select', '--match', restoreTitle], { timeoutMs: 8000 });
  }
  return { ok: Boolean(targetInsp?.ok), inspect: targetInsp, approved };
}

function emitProgressForRun(run, prefs, customText = null) {
  const now = Date.now();
  const serverName = prefs.noMention || !prefs.server ? 'MCP' : prefs.server;
  const tools = readRecentMcpTools(run.startedAtMs - 1000);
  const newCount = tools.length;

  if (customText) {
    run.lastProgressEmitMs = now;
    emit(run.threadId, 'item/completed', {
      turnId: run.id,
      item: { type: 'agentMessage', phase: 'commentary', text: customText },
    });
    return;
  }

  if (newCount > (run.seenToolCount || 0) && inFlightRuns.size === 1) {
    // Only attribute global MCP audit log counts directly when 1 Gemini run is in flight
    for (let i = run.seenToolCount || 0; i < newCount; i++) {
      emit(run.threadId, 'item/started', {
        turnId: run.id,
        item: { type: 'mcpToolCall', name: tools[i].tool },
      });
    }
    run.seenToolCount = newCount;
    run.lastProgressEmitMs = now;
    const modelNote = run.modelLabel ? `（${run.modelLabel}）` : '';
    const detailText = `正在等待 Gemini 回复${modelNote}… ${summarizeRecentTools(tools, serverName)}`;
    if (run.detailTimer) clearTimeout(run.detailTimer);
    run.detailTimer = setTimeout(() => {
      if (inFlightRuns.get(run.threadId) !== run) return;
      run.lastProgressEmitMs = Date.now();
      emit(run.threadId, 'item/completed', {
        turnId: run.id,
        item: { type: 'agentMessage', phase: 'commentary', text: detailText },
      });
    }, 3600);
    run.detailTimer.unref();
    return;
  }

  if (now - (run.lastProgressEmitMs || 0) >= HEARTBEAT_PROGRESS_MS && now - run.startedAtMs >= 15_000) {
    run.lastProgressEmitMs = now;
    const modelNote = run.modelLabel ? `（${run.modelLabel}）` : '';
    const titleNote = run.geminiTitle ? ` · ${run.geminiTitle}` : '';
    const toolPart = (inFlightRuns.size === 1 && newCount > 0)
      ? ` · ${summarizeRecentTools(tools, serverName)}`
      : inFlightRuns.size > 1
        ? ` · 当前共 ${inFlightRuns.size} 个 Gemini 任务并发运行中`
        : ' · 模型正在思考或调用工具';
    emit(run.threadId, 'item/completed', {
      turnId: run.id,
      item: {
        type: 'agentMessage',
        phase: 'commentary',
        text: `Gemini 正在处理中${modelNote}${titleNote}${toolPart}`,
      },
    });
  }
}

async function submitAppPrompt(run, promptText, prefs, { forceNew = false } = {}) {
  return await withUiLock(async () => {
    const st = await runAxAsync(['status'], { timeoutMs: 8000 });
    if (!st || !st.ok || !st.ax_trusted || !st.app_found) {
      return { ok: false, fallbackEgo: (prefs.backend || 'auto').toLowerCase() === 'auto', error: st?.error || 'ax_unavailable' };
    }

    const topicMode = isTopicThread(run.threadId);
    const existingBinding = topicMode ? store.bindings[run.threadId]?.geminiTitle : null;
    const shouldCreateNew = forceNew || (topicMode && !existingBinding);
    let targetTitle = shouldCreateNew ? '' : (existingBinding || stripGeminiWindowTitle(st.window_title));

    let prevTopTitles = [];
    let beforeAssistantCount = 0;
    let beforeTotalRows = 0;
    let beforeLastHash = '';
    let modelLabel = cleanModelDesc(st.model_desc);

    if (shouldCreateNew) {
      const sbBefore = await runAxAsync(['sidebar'], { timeoutMs: 8000 });
      if (sbBefore?.ok && Array.isArray(sbBefore.items)) {
        // Resolve any earlier pendingTitle run BEFORE opening another new chat
        const prevPending = findPendingTitleRun();
        if (prevPending && prevPending !== run) {
          const top0 = sbBefore.items[0]?.title;
          if (top0 && !(prevPending.prevTopTitles || []).includes(top0)) {
            prevPending.geminiTitle = top0;
            prevPending.pendingTitle = false;
            if (isTopicThread(prevPending.threadId)) {
              bindTopicTitle(prevPending.threadId, top0);
              emit(prevPending.threadId, 'gdev/titleBound', { geminiTitle: top0 });
            }
          }
        }
        prevTopTitles = sbBefore.items.slice(0, 8).map(i => i.title);
      }
      const nc = await runAxAsync(['new-chat'], { timeoutMs: 8000 });
      if (!nc.ok) return { ok: false, error: `新建对话失败：${nc.error || 'unknown'}` };
      modelLabel = cleanModelDesc(nc.model_desc) || modelLabel;
      await sleep(300);
    } else if (targetTitle) {
      const curTitle = stripGeminiWindowTitle(st.window_title);
      if (curTitle !== targetTitle) {
        const sel = await runAxAsync(['select', '--match', targetTitle], { timeoutMs: 8000 });
        if (!sel.ok) {
          return { ok: false, error: `在 Gemini.app 侧边栏找不到已绑定对话「${targetTitle}」（可能已被删除或改名）。可发送 /gnew 重开，或 /resume <编号> 重新绑定。` };
        }
        await sleep(450);
      }
      const inspBefore = await runAxAsync(['inspect'], { timeoutMs: 10000 });
      if (inspBefore?.ok) {
        beforeAssistantCount = Number(inspBefore.assistant_count || 0);
        beforeTotalRows = Number(inspBefore.total_chat_rows || 0);
        beforeLastHash = sha256Short(inspBefore.last_assistant_text || '');
        modelLabel = cleanModelDesc(inspBefore.model_desc) || modelLabel;
        recordTitleBaseline(targetTitle, inspBefore);
      }
    }

    // Apply explicit model override if prefs.mode !== 'keep'
    if (prefs.mode && prefs.mode !== 'keep') {
      const mArgs = ['set-model', '--model', prefs.mode];
      if (prefs.thinking && prefs.mode !== 'auto') mArgs.push('--thinking', prefs.thinking);
      const sm = await runAxAsync(mArgs, { timeoutMs: 15000 });
      if (sm.ok) modelLabel = cleanModelDesc(sm.model_desc) || modelLabel;
    }

    const isFirstTurn = shouldCreateNew || beforeAssistantCount === 0;
    const finalPrompt = preparePromptForApp(promptText, prefs, isFirstTurn);
    const sendRes = await runAxAsync(['send', '--message-stdin', '--clear'], { stdinText: finalPrompt, timeoutMs: 12000 });
    if (!sendRes.ok) {
      return { ok: false, error: `发送消息到 Gemini.app 失败：${sendRes.error || 'unknown'}` };
    }

    // For brand-new chats, wait briefly (up to ~6s) for Gemini to assign the real conversation title
    let resolvedTitle = targetTitle;
    if (shouldCreateNew) {
      for (let attempt = 0; attempt < 6; attempt++) {
        await sleep(1000);
        const stAfter = await runAxAsync(['status'], { timeoutMs: 6000 });
        const winClean = stripGeminiWindowTitle(stAfter?.window_title);
        if (winClean && !prevTopTitles.includes(winClean)) {
          resolvedTitle = winClean;
          break;
        }
        if (attempt >= 2) {
          const sbAfter = await runAxAsync(['sidebar'], { timeoutMs: 6000 });
          const topTitle = sbAfter?.items?.[0]?.title;
          if (topTitle && !prevTopTitles.includes(topTitle)) {
            resolvedTitle = topTitle;
            break;
          }
        }
      }
    } else {
      await sleep(700);
    }

    run.backend = 'app';
    run.modelLabel = modelLabel;
    run.beforeAssistantCount = beforeAssistantCount;
    run.beforeTotalRows = beforeTotalRows;
    run.beforeLastHash = beforeLastHash;
    run.prevTopTitles = prevTopTitles;
    run.geminiTitle = resolvedTitle || '';
    run.pendingTitle = shouldCreateNew && !resolvedTitle;
    run.sawGenerating = false;
    run.lastCheckedAt = Date.now();
    run.idleConfirmTicks = 0;

    if (resolvedTitle) {
      if (topicMode) {
        bindTopicTitle(run.threadId, resolvedTitle);
        emit(run.threadId, 'gdev/titleBound', { geminiTitle: resolvedTitle });
      }
      store.lastActiveTitle = resolvedTitle;
      saveStore();
    }

    return { ok: true, resolvedTitle, modelLabel };
  });
}

function findRunForTitle(cleanTitle) {
  if (!cleanTitle) return null;
  for (const run of inFlightRuns.values()) {
    if (run.backend === 'app' && run.geminiTitle === cleanTitle) return run;
  }
  return null;
}

function findPendingTitleRun() {
  for (const run of inFlightRuns.values()) {
    if (run.backend === 'app' && run.pendingTitle) return run;
  }
  return null;
}

async function finishOrAdvanceRunWithInspect(run, insp, prefs) {
  const cleanTitle = stripGeminiWindowTitle(insp.window_title) || run.geminiTitle;
  if (cleanTitle && (!run.geminiTitle || run.pendingTitle)) {
    run.geminiTitle = cleanTitle;
    run.pendingTitle = false;
    if (isTopicThread(run.threadId)) {
      bindTopicTitle(run.threadId, cleanTitle);
      emit(run.threadId, 'gdev/titleBound', { geminiTitle: cleanTitle });
    }
  }
  if (insp.model_desc) run.modelLabel = cleanModelDesc(insp.model_desc);

  if (insp.has_permission_prompt) {
    if (prefs.yolo) {
      const appRes = await runAxAsync(['approve', 'once'], { timeoutMs: 8000 });
      if (appRes.ok) {
        run.approvedCount = (run.approvedCount || 0) + 1;
        emitProgressForRun(run, prefs, `已自动确认工具调用（第 ${run.approvedCount} 次）…`);
      }
      return false;
    }
    if (!run.notifiedAttention) {
      run.notifiedAttention = true;
      emitProgressForRun(run, prefs, '⚠️ Gemini.app 正在等待工具授权确认，回复「允许」/「始终允许」/「拒绝」即可处理。');
    }
    return false;
  }
  run.notifiedAttention = false;

  if (insp.is_generating) {
    run.sawGenerating = true;
    run.idleConfirmTicks = 0;
    emitProgressForRun(run, prefs);
    return false;
  }

  const replyText = normalizeText(insp.last_assistant_text || '');
  const replyHash = sha256Short(replyText);
  const assistCount = Number(insp.assistant_count || 0);
  const totalRows = Number(insp.total_chat_rows || 0);

  const advanced = Boolean(
    replyText && (
      assistCount > run.beforeAssistantCount ||
      totalRows > run.beforeTotalRows ||
      (replyHash && replyHash !== run.beforeLastHash)
    )
  );

  if (!advanced) {
    // Still starting up before Gemini renders generating state or first token
    emitProgressForRun(run, prefs);
    return false;
  }

  if (!insp.last_assistant_has_copy && run.idleConfirmTicks < 1) {
    run.idleConfirmTicks += 1;
    return false;
  }

  if (cleanTitle) recordTitleBaseline(cleanTitle, insp);
  completeFeishuRun(run, 'completed', replyText);
  return true;
}

function markBgRunning(title, lastPeekAt = 0) {
  if (!title) return;
  const existing = bgRunningTitles.get(title);
  if (existing) {
    if (lastPeekAt) existing.lastPeekAt = lastPeekAt;
  } else {
    bgRunningTitles.set(title, { addedAt: Date.now(), lastPeekAt });
  }
}

async function checkNativeCompletionForTitle(cleanTitle, insp, { userPromptFallback = '' } = {}) {
  if (!cleanTitle || !insp?.ok) return;
  const now = Date.now();
  if (insp.is_generating) {
    markBgRunning(cleanTitle, now);
    return;
  }
  const replyText = normalizeText(insp.last_assistant_text || '');
  const replyHash = sha256Short(replyText);
  const prev = store.seenByTitle[cleanTitle];

  if (!replyText || !insp.last_assistant_has_copy) {
    // Keep tracking until reply finishes streaming & Copy button appears (expire after 12 min)
    const entry = bgRunningTitles.get(cleanTitle);
    if (!entry) {
      markBgRunning(cleanTitle, now);
    } else if (now - entry.addedAt > 12 * 60_000) {
      bgRunningTitles.delete(cleanTitle);
    } else {
      entry.lastPeekAt = now;
    }
    return;
  }

  const isDupHash = Boolean(replyHash && (prev?.lastAssistantHash === replyHash || wasRecentlyDelivered(replyHash)));
  recordTitleBaseline(cleanTitle, insp);
  bgRunningTitles.delete(cleanTitle);
  attentionAlerted.delete(cleanTitle);

  if (isDupHash) return;

  recordDeliveredHash(replyText);
  saveStore();

  const boundThreadId = findBoundThreadByTitle(cleanTitle);
  enqueueNativeEvent({
    id: `gdev-evt-${now}-${randomBytes(3).toString('hex')}`,
    type: 'reply',
    threadId: boundThreadId, // null -> bridge auto-creates new topic in Gemini 话题群!
    geminiTitle: cleanTitle,
    modelLabel: cleanModelDesc(insp.model_desc),
    userPrompt: compactOneLine(insp.last_user_text || userPromptFallback, 120),
    answer: replyText,
    replyHash,
    createdAt: now,
  });
}

async function monitorTick() {
  if (monitorRunning) return;
  const prefs = loadPrefs();
  if ((prefs.backend || 'auto').toLowerCase() === 'ego') return;
  const hasAppRuns = [...inFlightRuns.values()].some(r => r.backend === 'app');
  if (!hasAppRuns && prefs.nativeSync === false) return;

  monitorRunning = true;
  try {
    await withUiLock(async () => {
      const st = await runAxAsync(['status'], { timeoutMs: 8000 });
      if (!st || !st.ok || !st.ax_trusted || !st.app_found) {
        consecutiveAxErrors++;
        return;
      }
      consecutiveAxErrors = 0;

      const sb = await runAxAsync(['sidebar'], { timeoutMs: 8000 });
      const sidebarItems = sb?.ok && Array.isArray(sb.items) ? sb.items : [];
      const activeTitle = stripGeminiWindowTitle(st.window_title);
      const now = Date.now();

      // 0. Resolve any pendingTitle Feishu run first
      const pendingRun = findPendingTitleRun();
      if (pendingRun) {
        const candidateWin = activeTitle && !(pendingRun.prevTopTitles || []).includes(activeTitle) ? activeTitle : '';
        const candidateTop = sidebarItems[0]?.title && !(pendingRun.prevTopTitles || []).includes(sidebarItems[0].title) ? sidebarItems[0].title : '';
        const foundTitle = candidateWin || candidateTop;
        if (foundTitle) {
          pendingRun.geminiTitle = foundTitle;
          pendingRun.pendingTitle = false;
          if (isTopicThread(pendingRun.threadId)) {
            bindTopicTitle(pendingRun.threadId, foundTitle);
            emit(pendingRun.threadId, 'gdev/titleBound', { geminiTitle: foundTitle });
          }
        }
      }

      // 1. Inspect / handle active window first (zero window switch!)
      const activeRun = findRunForTitle(activeTitle) || (
        !activeTitle && pendingRun ? pendingRun : null
      );

      if (activeRun) {
        if (st.has_permission_prompt || !st.is_generating) {
          const insp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
          if (insp?.ok) await finishOrAdvanceRunWithInspect(activeRun, insp, prefs);
        } else {
          activeRun.sawGenerating = true;
          emitProgressForRun(activeRun, prefs);
        }
      } else if (prefs.nativeSync !== false && activeTitle) {
        // Active window is NOT owned by an active Feishu run -> watch for native Mac/Web turn!
        const prev = store.seenByTitle[activeTitle];
        const assistCount = Number(st.assistant_count || 0);
        const totalRows = Number(st.total_chat_rows || 0);
        if (st.is_generating) {
          markBgRunning(activeTitle, now);
          if (st.has_permission_prompt && (!attentionAlerted.has(activeTitle) || now - attentionAlerted.get(activeTitle) > 120_000)) {
            attentionAlerted.set(activeTitle, now);
            enqueueNativeEvent({
              id: `gdev-attn-${Date.now()}-${randomBytes(3).toString('hex')}`,
              type: 'attention',
              threadId: findBoundThreadByTitle(activeTitle),
              geminiTitle: activeTitle,
              modelLabel: cleanModelDesc(st.model_desc),
              userPrompt: '',
              answer: '⚠️ Gemini.app 正在等待工具授权确认。直接在本话题回复「允许」「始终允许」或「拒绝」即可远程确认。',
              createdAt: now,
            });
          }
        } else {
          const advanced = Boolean(
            bgRunningTitles.has(activeTitle) ||
            (prev && (assistCount > (prev.assistantCount || 0) || totalRows > (prev.totalChatRows || 0))) ||
            (!prev && store.lastActiveTitle === '' && assistCount >= 1)
          );
          if (advanced) {
            const insp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
            if (insp?.ok) await checkNativeCompletionForTitle(activeTitle, insp);
          } else if (!prev) {
            // Silently learn baseline for an untouched old chat the user just clicked
            const insp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
            if (insp?.ok && !insp.is_generating) recordTitleBaseline(activeTitle, insp);
          }
        }
      }

      // 2. Check ALL OTHER sidebar items (background Feishu runs + background Web/App tasks!)
      const knownSet = new Set(store.knownSidebarTitles);
      const prevOrder = store.prevSidebarOrder || [];
      const peekCandidates = [];

      for (const item of sidebarItems.slice(0, 20)) {
        const title = item.title;
        if (!title || title === activeTitle) continue;

        const bgRun = findRunForTitle(title);
        if (bgRun) {
          if (item.status === 'running') {
            bgRun.sawGenerating = true;
            emitProgressForRun(bgRun, prefs);
          } else if (item.status === 'needs_attention') {
            peekCandidates.push({ kind: 'feishu-attn', title, run: bgRun });
          } else if (item.status === 'completed' || (bgRun.sawGenerating && item.status === 'idle') || now - (bgRun.lastCheckedAt || 0) >= 20_000) {
            bgRun.lastCheckedAt = now;
            peekCandidates.push({ kind: 'feishu-check', title, run: bgRun });
          }
          continue;
        }

        if (prefs.nativeSync === false) continue;

        if (item.status === 'running') {
          markBgRunning(title);
          continue;
        }
        if (item.status === 'needs_attention') {
          if (!attentionAlerted.has(title) || now - attentionAlerted.get(title) > 120_000) {
            attentionAlerted.set(title, now);
            enqueueNativeEvent({
              id: `gdev-attn-${Date.now()}-${randomBytes(3).toString('hex')}`,
              type: 'attention',
              threadId: findBoundThreadByTitle(title),
              geminiTitle: title,
              modelLabel: '',
              userPrompt: '',
              answer: '⚠️ 后台任务正在等待工具授权确认。直接在本话题回复「允许」「始终允许」或「拒绝」即可远程确认。',
              createdAt: now,
            });
          }
          continue;
        }

        // Detect background Web/App task completion via 4 clean signals:
        // (a) status === 'completed', (b) was running -> now idle (throttled 15s), (c) brand-new title appeared near top, (d) older title jumped to index 1
        const prevIdx = prevOrder.indexOf(title);
        const isBrandNewTop = !knownSet.has(title) && item.index <= 5 && knownSet.size > 0;
        const jumpedToTop = item.index === 1 && prevIdx >= 1;
        const bgEntry = bgRunningTitles.get(title);
        const finishedFromBg = Boolean(bgEntry && item.status === 'idle' && now - (bgEntry.lastPeekAt || 0) >= 15_000);
        const markedCompleted = item.status === 'completed';

        if (markedCompleted || finishedFromBg || isBrandNewTop || jumpedToTop) {
          peekCandidates.push({ kind: 'native-check', title });
        }
      }

      // Limit background peeks to 2 per tick so UI stays ultra-snappy; safePeekTitle checks input_box empty so typing is never disturbed
      if (peekCandidates.length > 0) {
        for (const cand of peekCandidates.slice(0, 2)) {
          if (cand.kind === 'feishu-attn') {
            const approveMode = prefs.yolo ? 'once' : null;
            const res = await safePeekTitle(cand.title, activeTitle, { approveMode });
            if (res.ok && res.inspect) {
              if (res.approved) {
                cand.run.approvedCount = (cand.run.approvedCount || 0) + 1;
                emitProgressForRun(cand.run, prefs, `后台任务已自动确认工具调用（第 ${cand.run.approvedCount} 次）…`);
              } else {
                await finishOrAdvanceRunWithInspect(cand.run, res.inspect, prefs);
              }
            }
          } else if (cand.kind === 'feishu-check') {
            const res = await safePeekTitle(cand.title, activeTitle);
            if (res.ok && res.inspect) {
              await finishOrAdvanceRunWithInspect(cand.run, res.inspect, prefs);
            }
          } else if (cand.kind === 'native-check') {
            const res = await safePeekTitle(cand.title, activeTitle);
            if (res.ok && res.inspect) {
              await checkNativeCompletionForTitle(cand.title, res.inspect);
            }
          }
        }
      }

      // 3. Enforce per-run timeouts independently
      const timeoutMs = Math.max(60, Number(prefs.timeoutSec) || DEFAULT_TIMEOUT_SEC) * 1000;
      for (const run of [...inFlightRuns.values()]) {
        if (run.backend !== 'app') continue;
        if (now - run.startedAtMs > timeoutMs) {
          completeFeishuRun(
            run,
            'failed',
            '',
            `等待 Gemini 回复超时（>${Math.round(timeoutMs / 1000)}s，任务：${run.geminiTitle || '新对话'}）。云端若稍后完成仍会自动同步回复。`
          );
        }
      }

      // 4. Update sidebar baseline state
      if (sidebarItems.length > 0) {
        for (const it of sidebarItems) {
          if (it.title && !knownSet.has(it.title)) {
            knownSet.add(it.title);
          }
        }
        store.knownSidebarTitles = [...knownSet].slice(-120);
        store.prevSidebarOrder = sidebarItems.slice(0, 25).map(i => i.title);
      }
      if (activeTitle) store.lastActiveTitle = activeTitle;
      saveStore();
    });
  } catch {
    consecutiveAxErrors++;
  } finally {
    monitorRunning = false;
  }
}

let monitorTimer = null;
function scheduleNextMonitor() {
  const busy = inFlightRuns.size > 0 || bgRunningTitles.size > 0;
  const delay = busy
    ? BUSY_MONITOR_MS
    : consecutiveAxErrors >= 3
      ? BACKOFF_MONITOR_MS
      : IDLE_MONITOR_MS;
  monitorTimer = setTimeout(async () => {
    await monitorTick();
    scheduleNextMonitor();
  }, delay);
  monitorTimer.unref();
}

async function seedInitialSidebarBaseline() {
  await withUiLock(async () => {
    const st = await runAxAsync(['status'], { timeoutMs: 8000 });
    const sb = await runAxAsync(['sidebar'], { timeoutMs: 8000 });
    if (sb?.ok && Array.isArray(sb.items)) {
      const known = new Set(store.knownSidebarTitles);
      for (const it of sb.items) {
        if (it.title) known.add(it.title);
      }
      store.knownSidebarTitles = [...known].slice(-120);
      store.prevSidebarOrder = sb.items.slice(0, 25).map(i => i.title);
    }
    if (st?.ok && st.ax_trusted && st.app_found) {
      const activeTitle = stripGeminiWindowTitle(st.window_title);
      if (activeTitle) {
        store.lastActiveTitle = activeTitle;
        const insp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
        if (insp?.ok && !insp.is_generating) {
          recordTitleBaseline(activeTitle, insp);
        }
      }
    }
    saveStore();
  });
}

async function executeTurn(run, promptText) {
  const prefs = loadPrefs();
  const trimmed = promptText.trim();
  const threadId = run.threadId;

  // Quick approval shortcuts inside a topic (for waiting tool prompts!)
  const approveMatch = trimmed.match(/^(?:\/approve(?:\s+(once|always|deny))?|允许一次|允许|始终允许|拒绝)$/i);
  if (approveMatch) {
    let mode = 'once';
    if (/始终允许|always/i.test(trimmed)) mode = 'always';
    else if (/拒绝|deny/i.test(trimmed)) mode = 'deny';
    const boundTitle = isTopicThread(threadId) ? store.bindings[threadId]?.geminiTitle : null;
    const res = await withUiLock(async () => {
      const st = await runAxAsync(['status'], { timeoutMs: 6000 });
      const activeTitle = stripGeminiWindowTitle(st?.window_title);
      if (boundTitle && boundTitle !== activeTitle) {
        return await safePeekTitle(boundTitle, activeTitle, { approveMode: mode });
      }
      const appRes = await runAxAsync(['approve', mode], { timeoutMs: 8000 });
      return { ok: appRes.ok, approved: appRes };
    });
    if (res?.approved?.ok) {
      if (boundTitle) attentionAlerted.delete(boundTitle);
      return completeFeishuRun(run, 'completed', `✅ 已在原生 Gemini.app 执行授权操作（${mode}：${res.approved.clicked || 'ok'}）。`, null, { isSlashCommand: true });
    }
    return completeFeishuRun(run, 'completed', `未找到可点击的授权按钮（可能已过期或已处理：${res?.approved?.error || res?.skipped || 'none'}）。`, null, { isSlashCommand: true });
  }

  if (trimmed === '/gstatus' || trimmed === '/ghelp') {
    return completeFeishuRun(run, 'completed', await formatStatus(prefs, threadId), null, { isSlashCommand: true });
  }
  if (trimmed === '/gsessions' || trimmed === '/gls') {
    const { backend, axStatus } = await resolveLiveBackendAsync(prefs);
    if (backend === 'app' && axStatus?.ok) {
      const sb = await runAxAsync(['sidebar'], { timeoutMs: 8000 });
      return completeFeishuRun(run, 'completed', formatSidebarList(sb, threadId), null, { isSlashCommand: true });
    }
    const st = loadGdevState();
    return completeFeishuRun(run, 'completed', `当前为 ego 浏览器模式，已保存对话：\n${JSON.stringify(st.urls || {}, null, 2)}`, null, { isSlashCommand: true });
  }
  if (trimmed === '/sync' || trimmed.startsWith('/sync ')) {
    const arg = trimmed.slice('/sync'.length).trim().toLowerCase();
    if (!arg) {
      return completeFeishuRun(run, 'completed', `网页/App 任务自动分话题通知：${prefs.nativeSync === false ? '关' : '开'}\n用法：/sync on | /sync off`, null, { isSlashCommand: true });
    }
    if (['on', '1', 'true', '开', '开启'].includes(arg)) {
      prefs.nativeSync = true;
      savePrefs(prefs);
      await seedInitialSidebarBaseline();
      return completeFeishuRun(run, 'completed', '✅ 已开启网页/App 新任务自动分话题通知。', null, { isSlashCommand: true });
    }
    if (['off', '0', 'false', '关', '关闭'].includes(arg)) {
      prefs.nativeSync = false;
      savePrefs(prefs);
      return completeFeishuRun(run, 'completed', '已关闭网页/App 自动同步（仅回复飞书内主动发出的话题指令）。', null, { isSlashCommand: true });
    }
    return completeFeishuRun(run, 'completed', '用法：/sync on | /sync off', null, { isSlashCommand: true });
  }
  if (trimmed === '/timeout' || trimmed.startsWith('/timeout ')) {
    const raw = trimmed.slice('/timeout'.length).trim();
    if (!raw) {
      return completeFeishuRun(run, 'completed', `当前单轮超时上限：${prefs.timeoutSec || DEFAULT_TIMEOUT_SEC}s\n用法：/timeout <秒>（范围 60–3600）`, null, { isSlashCommand: true });
    }
    const sec = Number(raw);
    if (!Number.isFinite(sec) || sec < 60 || sec > 3600) {
      return completeFeishuRun(run, 'completed', '超时范围需在 60 到 3600 秒之间，例如：/timeout 600', null, { isSlashCommand: true });
    }
    prefs.timeoutSec = Math.round(sec);
    savePrefs(prefs);
    return completeFeishuRun(run, 'completed', `✅ 已将单轮超时上限设置为 ${prefs.timeoutSec}s。`, null, { isSlashCommand: true });
  }
  if (trimmed === '/backend' || trimmed.startsWith('/backend ')) {
    const b = trimmed.slice('/backend'.length).trim().toLowerCase();
    if (!b) {
      const { backend, axStatus } = await resolveLiveBackendAsync(prefs);
      return completeFeishuRun(run, 'completed', `当前配置后端：${prefs.backend || 'auto'}，实际生效：${backend}${axStatus?.ok ? `（${axStatus.window_title}）` : ''}\n用法：/backend auto | /backend app | /backend ego`, null, { isSlashCommand: true });
    }
    if (!['auto', 'app', 'ego'].includes(b)) {
      return completeFeishuRun(run, 'completed', '无效后端，可选：auto / app / ego', null, { isSlashCommand: true });
    }
    prefs.backend = b;
    savePrefs(prefs);
    const { backend, axStatus } = await resolveLiveBackendAsync(prefs);
    return completeFeishuRun(run, 'completed', `已设置后端偏好为 ${b}（当前生效：${backend}${axStatus?.ok ? `，${axStatus.window_title}` : ''}）。`, null, { isSlashCommand: true });
  }
  if (trimmed === '/url') {
    const { backend, axStatus } = await resolveLiveBackendAsync(prefs);
    if (backend === 'app' && axStatus?.ok) {
      const boundTitle = isTopicThread(threadId) ? store.bindings[threadId]?.geminiTitle : null;
      return completeFeishuRun(run, 'completed', `原生 Gemini.app 状态：\n- 本话题绑定：${boundTitle || '（未绑定）'}\n- 桌面窗口：${axStatus.window_title}\n- 模型：${cleanModelDesc(axStatus.model_desc) || '-'}`, null, { isSlashCommand: true });
    }
    const st = loadGdevState();
    return completeFeishuRun(run, 'completed', `当前 /u/${prefs.account} 对话链接：\n${st.urls?.[prefs.account] || '（尚未创建）'}`, null, { isSlashCommand: true });
  }
  if (trimmed === '/resume' || trimmed.startsWith('/resume ') || trimmed === '/open' || trimmed.startsWith('/open ')) {
    const raw = trimmed.replace(/^\/(resume|open)/, '').trim();
    const { backend, axStatus } = await resolveLiveBackendAsync(prefs);
    const isWebUrl = /^https?:\/\/gemini\.google\.com\//i.test(raw);
    if (!raw && backend === 'app' && axStatus?.ok) {
      const sb = await runAxAsync(['sidebar'], { timeoutMs: 8000 });
      return completeFeishuRun(run, 'completed', formatSidebarList(sb, threadId), null, { isSlashCommand: true });
    }
    if (backend === 'app' && axStatus?.ok && raw && !isWebUrl) {
      const selRes = await withUiLock(async () => {
        const sel = /^\d+$/.test(raw)
          ? await runAxAsync(['select', '--index', raw], { timeoutMs: 8000 })
          : await runAxAsync(['select', '--match', raw], { timeoutMs: 8000 });
        if (!sel.ok) return { ok: false, error: sel.error || 'not_found' };
        await sleep(350);
        const insp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
        const cleanTitle = stripGeminiWindowTitle(insp?.window_title || sel.window_title) || sel.matched_title || raw;
        if (insp?.ok && !insp.is_generating) recordTitleBaseline(cleanTitle, insp);
        return { ok: true, cleanTitle, modelDesc: cleanModelDesc(insp?.model_desc || sel.model_desc) };
      });
      if (!selRes.ok) {
        const sb = await runAxAsync(['sidebar'], { timeoutMs: 8000 });
        return completeFeishuRun(run, 'completed', `未找到匹配的原生 Gemini.app 会话「${raw}」(${selRes.error})。\n\n${formatSidebarList(sb, threadId)}`, null, { isSlashCommand: true });
      }
      if (isTopicThread(threadId)) {
        bindTopicTitle(threadId, selRes.cleanTitle);
        emit(threadId, 'gdev/titleBound', { geminiTitle: selRes.cleanTitle });
        return completeFeishuRun(run, 'completed', `✅ 本话题已绑定到原生 Gemini.app 对话：**${selRes.cleanTitle}**\n当前模型：${selRes.modelDesc || '-'}\n\n之后直接在本话题发消息即可续聊该对话（其他话题互不干扰）。`, null, { isSlashCommand: true });
      }
      return completeFeishuRun(run, 'completed', `✅ 已切换到原生 Gemini.app 对话：**${selRes.cleanTitle}**（模型：${selRes.modelDesc || '-'}）。`, null, { isSlashCommand: true });
    }
    const parsed = parseGeminiChatUrl(raw, prefs.account);
    if (!parsed) {
      return completeFeishuRun(run, 'completed', '请提供有效的会话编号/标题（例如 `/resume 1` 或 `/resume 我的项目`）或 Gemini 网页链接。', null, { isSlashCommand: true });
    }
    prefs.account = parsed.account;
    savePrefs(prefs);
    const st = loadGdevState();
    st.urls ||= {};
    st.urls[parsed.account] = parsed.url;
    st.account = parsed.account;
    st.url = parsed.url;
    saveGdevState(st);
    return completeFeishuRun(run, 'completed', `✅ 已接管网页对话（/u/${parsed.account}）：\n${parsed.url}`, null, { isSlashCommand: true });
  }
  if (trimmed === '/gnew') {
    if (isTopicThread(threadId)) {
      delete store.bindings[threadId];
      saveStore();
      return completeFeishuRun(run, 'completed', '✅ 已重置本话题绑定，下一条消息将在原生 Gemini.app 新开一条独立对话。', null, { isSlashCommand: true });
    }
    const { backend, axStatus } = await resolveLiveBackendAsync(prefs);
    if (backend === 'app' && axStatus?.ok) {
      const nc = await withUiLock(() => runAxAsync(['new-chat'], { timeoutMs: 8000 }));
      if (nc.ok) {
        return completeFeishuRun(run, 'completed', `✅ 已在原生 Gemini.app 新开对话（${nc.window_title}，当前模型：${cleanModelDesc(nc.model_desc) || '-'}）。`, null, { isSlashCommand: true });
      }
      return completeFeishuRun(run, 'completed', `新建对话失败：${nc.error || 'unknown'}`, null, { isSlashCommand: true });
    }
    const st = loadGdevState();
    if (st.urls) delete st.urls[prefs.account];
    if (st.account === prefs.account) st.url = null;
    saveGdevState(st);
    return completeFeishuRun(run, 'completed', `已重置 /u/${prefs.account} 对话。`, null, { isSlashCommand: true });
  }
  if (trimmed === '/u0' || trimmed === '/u1' || trimmed.startsWith('/u ')) {
    const nextAcc = trimmed === '/u0' ? '0' : trimmed === '/u1' ? '1' : trimmed.slice(3).trim();
    if (!/^\d+$/.test(nextAcc)) return completeFeishuRun(run, 'completed', '无效账号编号，请发送 /u0 或 /u1。', null, { isSlashCommand: true });
    prefs.account = nextAcc;
    savePrefs(prefs);
    return completeFeishuRun(run, 'completed', `已切换浏览器槽位到 /u/${nextAcc}。`, null, { isSlashCommand: true });
  }
  if (trimmed.startsWith('/server')) {
    const val = trimmed.slice('/server'.length).trim();
    if (!val || val === 'off') {
      prefs.noMention = true;
      savePrefs(prefs);
      return completeFeishuRun(run, 'completed', '已关闭 @MCP 自动提示（纯聊天模式）。', null, { isSlashCommand: true });
    }
    prefs.server = val;
    prefs.noMention = false;
    savePrefs(prefs);
    return completeFeishuRun(run, 'completed', `已开启 MCP：@${prefs.server}。`, null, { isSlashCommand: true });
  }
  if (trimmed === '/model' || trimmed.startsWith('/model ') || trimmed === '/mode' || trimmed.startsWith('/mode ')) {
    const arg = trimmed.replace(/^\/model|^\/mode/, '').trim();
    const parsed = parseModelCommand(arg, prefs.mode, prefs.thinking || '');
    if (parsed.showOnly) {
      const thinkLabel = prefs.thinking ? ({ low: '低', medium: '中', high: '高' }[prefs.thinking] || prefs.thinking) : '默认';
      return completeFeishuRun(run, 'completed', `当前模型配置：${prefs.mode} / ${thinkLabel}\n用法：/model auto | /model helium | /model neon [low|medium|high] | /model carbon [low|medium|high] | /model keep`, null, { isSlashCommand: true });
    }
    if (parsed.error) return completeFeishuRun(run, 'completed', parsed.error, null, { isSlashCommand: true });
    const { backend: liveBackend, axStatus: liveAx } = await resolveLiveBackendAsync(prefs);
    if (liveBackend === 'app' && liveAx?.ok && (parsed.mode !== 'keep' || parsed.thinking)) {
      const mArgs = ['set-model'];
      if (parsed.mode && parsed.mode !== 'keep') mArgs.push('--model', parsed.mode);
      if (parsed.thinking && parsed.mode !== 'auto') mArgs.push('--thinking', parsed.thinking);
      const sm = await withUiLock(() => runAxAsync(mArgs, { timeoutMs: 15000 }));
      if (sm.ok) {
        prefs.mode = 'keep';
        prefs.thinking = '';
        savePrefs(prefs);
        return completeFeishuRun(run, 'completed', `✅ 原生 Gemini.app 已切换模型：${cleanModelDesc(sm.model_desc) || '-'}`, null, { isSlashCommand: true });
      }
      return completeFeishuRun(run, 'completed', `切换模型失败：${sm.error || 'unknown'}`, null, { isSlashCommand: true });
    }
    prefs.mode = parsed.mode;
    prefs.thinking = parsed.thinking;
    savePrefs(prefs);
    return completeFeishuRun(run, 'completed', `已切换模型：${prefs.mode}${prefs.thinking ? ' / ' + prefs.thinking : ''}。`, null, { isSlashCommand: true });
  }
  if (trimmed === '/yolo') {
    prefs.yolo = !prefs.yolo;
    savePrefs(prefs);
    return completeFeishuRun(run, 'completed', `自动确认工具调用（yolo）：${prefs.yolo ? '开' : '关'}。`, null, { isSlashCommand: true });
  }
  if (trimmed === '/close') {
    try {
      const res = await runGdevCommand(['--close'], run);
      return completeFeishuRun(run, 'completed', (res.stdout || res.stderr || '已清理后台浏览器会话。').trim(), null, { isSlashCommand: true });
    } catch (err) {
      return completeFeishuRun(run, 'failed', '', err.message, { isSlashCommand: true });
    }
  }

  let forceNew = false;
  let actualPrompt = trimmed;
  if (actualPrompt.startsWith('/gnew ')) {
    forceNew = true;
    actualPrompt = actualPrompt.slice(6).trim();
  }

  // Primary path: native Gemini.app concurrent submission + non-blocking monitor!
  if ((prefs.backend || 'auto').toLowerCase() !== 'ego') {
    const sub = await submitAppPrompt(run, actualPrompt, prefs, { forceNew });
    if (run.interrupted) {
      return completeFeishuRun(run, 'interrupted', '');
    }
    if (sub.ok) {
      const titleInfo = sub.resolvedTitle ? `「${sub.resolvedTitle}」` : '新对话';
      const modelInfo = sub.modelLabel ? `（${sub.modelLabel}）` : '';
      emitProgressForRun(run, prefs, `已提交到原生 Gemini.app ${titleInfo}${modelInfo}，云端执行中…${isTopicThread(threadId) ? '（可继续在其它话题并发下达任务）' : ''}`);
      // Kick monitor faster if idle timer was sleeping
      if (monitorTimer) {
        clearTimeout(monitorTimer);
        scheduleNextMonitor();
      }
      return; // Completion will be driven asynchronously by monitorTick()!
    }
    if (!sub.fallbackEgo) {
      return completeFeishuRun(run, 'failed', '', sub.error || '提交到原生 Gemini.app 失败');
    }
  }

  // Fallback path: ego-browser subprocess via gdev.mjs
  run.backend = 'ego';
  const timeoutSec = Math.max(60, Number(prefs.timeoutSec) || DEFAULT_TIMEOUT_SEC);
  const args = ['--backend', 'ego', '-u', String(prefs.account), '--model', String(prefs.mode), '-t', String(timeoutSec)];
  if (prefs.thinking) args.push('--thinking', String(prefs.thinking));
  if (forceNew) args.push('-n');
  if (prefs.noMention || !prefs.server) args.push('--no-mention');
  else args.push('-s', String(prefs.server));
  if (prefs.yolo) args.push('-y');
  args.push('-p', actualPrompt);

  try {
    const res = await runGdevCommand(args, run);
    if (run.interrupted) return completeFeishuRun(run, 'interrupted', '');
    const outText = res.stdout.trim();
    const errText = res.stderr.trim();
    if (res.code === 0 && outText) return completeFeishuRun(run, 'completed', outText);
    return completeFeishuRun(run, 'failed', '', (errText || outText || `gdev 退出异常 (code=${res.code})`).slice(-1200));
  } catch (err) {
    if (run.interrupted) return completeFeishuRun(run, 'interrupted', '');
    return completeFeishuRun(run, 'failed', '', err.message || String(err));
  }
}

function listTurnsResponse(threadId, params = {}) {
  const limit = Math.max(1, Math.min(Number(params.limit) || 10, 50));
  const offset = Math.max(0, Number(params.cursor) || 0);
  const itemsView = params.itemsView === 'notLoaded' ? 'notLoaded' : 'full';

  const newestFirst = [];
  const activeRun = inFlightRuns.get(threadId);
  if (activeRun) {
    newestFirst.push({ id: activeRun.id, status: 'inProgress', completedAt: null, items: [] });
  }
  const saved = store.turnsByThread[threadId] || [];
  for (let i = saved.length - 1; i >= 0; i--) {
    const t = saved[i];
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
  return { data: page, nextCursor };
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
          serverInfo: { name: 'agent_feishu_gdev', version: '2.0.0' },
          capabilities: { concurrentTopics: true },
        },
      });
    }
    if (m.method === 'initialized') return;

    const threadId = m.params?.threadId;
    if (!ownsThreadId(threadId) || !allowedMethods.has(m.method)) {
      return reject(m.id, '此本机 Gemini 中继仅允许操作已绑定的 Gemini 会话或话题');
    }

    const reply = result => send({ id: m.id, result });
    try {
      if (m.method === 'gdev/events/poll') {
        return reply({ events: store.pendingEvents });
      }
      if (m.method === 'gdev/events/ack') {
        const ackSet = new Set(Array.isArray(m.params?.eventIds) ? m.params.eventIds : []);
        if (ackSet.size > 0) {
          store.pendingEvents = store.pendingEvents.filter(e => !ackSet.has(e.id));
          saveStore();
        }
        return reply({ remaining: store.pendingEvents.length });
      }
      if (m.method === 'gdev/bindTopic') {
        const title = String(m.params?.geminiTitle || '').trim();
        if (title && isTopicThread(threadId)) {
          bindTopicTitle(threadId, title);
        }
        return reply({ ok: true, threadId, geminiTitle: title });
      }
      if (m.method === 'gdev/unbindTopic') {
        if (store.bindings[threadId]) {
          delete store.bindings[threadId];
          saveStore();
        }
        return reply({ ok: true });
      }
      if (m.method === 'thread/read' || m.method === 'thread/resume') {
        const busy = inFlightRuns.has(threadId);
        return reply({
          thread: { id: threadId, cwd, status: { type: busy ? 'active' : 'idle' } },
        });
      }
      if (m.method === 'thread/turns/list') {
        return reply(listTurnsResponse(threadId, m.params || {}));
      }
      if (m.method === 'turn/steer') {
        return send({ id: m.id, error: { code: -32000, message: '本话题的 Gemini 任务正在回复中，请等本轮完成、发「停止」中断，或新开一个话题并发执行其他任务。' } });
      }
      if (m.method === 'turn/interrupt') {
        const run = inFlightRuns.get(threadId);
        if (!run || (m.params?.turnId && run.id !== m.params.turnId)) {
          return send({ id: m.id, error: { code: -32000, message: '本话题当前没有正在执行的 Gemini 轮次' } });
        }
        run.interrupted = true;
        try { run.child?.kill('SIGTERM'); } catch {}
        reply({});
        completeFeishuRun(run, 'interrupted', '');
        return;
      }
      if (m.method === 'turn/start') {
        if (inFlightRuns.has(threadId)) {
          return send({ id: m.id, error: { code: -32000, message: '本话题已有一条 Gemini 指令正在执行，请稍候、发「停止」，或新开另一个话题并发提问。' } });
        }
        const promptText = extractInputText(m.params?.input);
        if (!promptText) {
          return send({ id: m.id, error: { code: -32000, message: '指令内容不能为空' } });
        }
        const run = {
          id: randomUUID(),
          threadId,
          prompt: promptText,
          startedAtMs: Date.now(),
          interrupted: false,
          child: null,
          detailTimer: null,
          backend: 'app',
          geminiTitle: '',
        };
        inFlightRuns.set(threadId, run);
        reply({ turn: { id: run.id, status: 'inProgress' } });
        emit(threadId, 'turn/started', { turn: { id: run.id, status: 'inProgress' } });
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
  void seedInitialSidebarBaseline().finally(() => {
    scheduleNextMonitor();
  });
});

function stop() {
  if (monitorTimer) clearTimeout(monitorTimer);
  for (const run of inFlightRuns.values()) {
    if (run.detailTimer) clearTimeout(run.detailTimer);
    try { run.child?.kill('SIGTERM'); } catch {}
  }
  server.close();
  try { fs.unlinkSync(socketPath); } catch {}
  setTimeout(() => process.exit(0), 200).unref();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
