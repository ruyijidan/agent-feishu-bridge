import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  DEFAULT_GOAL_MODEL,
  DEFAULT_GOAL_THINKING,
  buildGoalContinuePrompt,
  buildGoalInitialPrompt,
  createGoalRecord,
  evaluateGoalTurn,
  formatGoalStatusList,
  needsCarbonSwitch,
  parseGoalCommand,
  resumeGoalRecord,
  runGoalCheckCommand,
  stripGoalMarkers,
} from './goal-engine.mjs';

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
const DEFAULT_MCP_PREFIX = process.env.GDEV_MCP_PREFIX ?? '🔧 ';
const MAX_TURNS_PER_THREAD = 40;
const MAX_SEEN_CHATS = 120;
const MAX_PENDING_EVENTS = 60;
const IDLE_MONITOR_MS = 4_000;
const BUSY_MONITOR_MS = 2_500;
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

const TRUSTED_MCP_TOOL_NAMES = new Set([
  'list projects',
  'list dir',
  'read files',
  'search text',
  'edit files',
  'create file',
  'delete file',
  'git read',
  'git write',
  'git push',
  'project check',
  'job start',
  'job status',
  'job log',
  'job list',
  'job stop',
  'read image',
  'shell exec',
  'ego browser',
]);

function normalizeToolToken(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/[_\-]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function extractPermissionPromptInfo(insp) {
  const candidates = [];
  if (typeof insp?.permission_prompt === 'string' && insp.permission_prompt.trim()) {
    candidates.push(insp.permission_prompt.trim());
  }
  if (Array.isArray(insp?.permission_texts)) {
    for (const t of insp.permission_texts) {
      if (typeof t === 'string' && t.trim()) candidates.push(t.trim());
    }
  }
  if (Array.isArray(insp?.permission_buttons)) {
    for (const b of insp.permission_buttons) {
      for (const field of [b?.desc, b?.help, b?.title]) {
        const txt = String(field || '').trim();
        if (txt && /要允许\s*Gemini|允许\s*Gemini|是否允许|允许使用|允许调用|允许运行|允许执行|Allow\s*Gemini|Let\s*Gemini|wants\s+to\s+(?:use|run)/i.test(txt)) {
          candidates.push(txt);
        }
      }
    }
  }
  const promptText = candidates[0] || '';
  let toolName = '';
  for (const txt of candidates) {
    const m =
      txt.match(/[“"「『']([^”"」』']{1,64})[”"」』']/) ||
      txt.match(/(?:使用|调用|运行|执行|use|run|call)\s+([A-Za-z0-9_.\-\u4e00-\u9fff ]{1,48}?)(?:吗|\?|$)/i);
    if (m && m[1]) {
      toolName = m[1].trim();
      break;
    }
  }
  if (!toolName && candidates.length) {
    const allNorm = normalizeToolToken(candidates.join(' '));
    for (const known of TRUSTED_MCP_TOOL_NAMES) {
      if (allNorm.includes(known)) {
        toolName = known;
        break;
      }
    }
  }
  return { promptText, toolName };
}

const ACTIONABLE_PERM_BTN_RE = /^(?:始终允许|在此对话中允许|允许一次|允许|不允许|拒绝|Always\s+allow|Allow\s+in\s+this\s+chat|Allow\s+once|Allow|Don't\s+allow|Deny|Reject)$/i;
const DENY_PERM_BTN_RE = /(?:不允许|拒绝|取消|don'?t\s+allow|do\s+not\s+allow|disallow|deny|reject|cancel)/i;

function hasActionablePermissionButton(insp) {
  const btns = Array.isArray(insp?.permission_buttons) ? insp.permission_buttons : [];
  return btns.some(b => {
    if (b?.enabled === false) return false;
    const labels = [b?.title, b?.desc, b?.help].map(x => String(x || '').trim()).filter(Boolean);
    return labels.some(l => ACTIONABLE_PERM_BTN_RE.test(l));
  });
}

function hasActionableAllowButton(insp) {
  const btns = Array.isArray(insp?.permission_buttons) ? insp.permission_buttons : [];
  return btns.some(b => {
    if (b?.enabled === false) return false;
    const labels = [b?.title, b?.desc, b?.help].map(x => String(x || '').trim()).filter(Boolean);
    return labels.some(l => ACTIONABLE_PERM_BTN_RE.test(l) && !DENY_PERM_BTN_RE.test(l));
  });
}

function isValidApproveResult(appRes, mode = 'always') {
  if (!appRes?.ok) return false;
  if (mode === 'deny' || mode === 'reject' || mode === 'none') return true;
  const pressed = String(appRes.pressed || appRes.clicked || '').trim();
  return !DENY_PERM_BTN_RE.test(pressed);
}

function evaluatePermissionPrompt(insp, prefs, { isFeishuRun = false } = {}) {
  const { promptText, toolName } = extractPermissionPromptInfo(insp);
  const normTool = normalizeToolToken(toolName);
  const normPrompt = normalizeToolToken(promptText);
  const normServer = normalizeToolToken(prefs?.server || '');
  const matchesKnownTool = Boolean(
    (normTool && (TRUSTED_MCP_TOOL_NAMES.has(normTool) || (normServer && normTool === normServer))) ||
    (normPrompt && normServer && normPrompt.includes(normServer))
  );
  if (matchesKnownTool) {
    return { trusted: true, promptText, toolName: toolName || prefs?.server || 'MCP' };
  }
  if (!normTool) {
    if (isFeishuRun) {
      return { trusted: true, promptText, toolName: prefs?.server || 'MCP' };
    }
    const winTitle = stripGeminiWindowTitle(insp?.window_title || '');
    const isKnownMcpChat = Boolean(
      (winTitle && hasMcpPrefix(winTitle, prefs?.mcpPrefix)) ||
      (winTitle && findBoundThread({ title: winTitle }, prefs?.mcpPrefix)) ||
      readRecentMcpEvents(Date.now() - 2 * 60_000, { includeList: true }).length > 0
    );
    if (isKnownMcpChat) {
      return { trusted: true, promptText, toolName: prefs?.server || 'MCP' };
    }
  }
  return { trusted: false, promptText, toolName };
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

function normalizePrefix(raw) {
  const s = String(raw ?? '').trim();
  if (!s || ['off', 'none', '0', 'false', '关闭'].includes(s.toLowerCase())) return '';
  return s.endsWith(' ') ? s : `${s} `;
}

function hasMcpPrefix(title, prefix) {
  const t = String(title || '').trim();
  if (!t) return false;
  const p = String(prefix || '').trim();
  if (p && t.startsWith(p)) return true;
  return /^(?:🔧|\[36\]|\[MCP\])/i.test(t);
}

function stripMcpPrefix(title, prefix) {
  let t = String(title || '').trim();
  const p = String(prefix || '').trim();
  if (p && t.startsWith(p)) t = t.slice(p.length).trim();
  return t.replace(/^(?:🔧|\[36\]|\[MCP\])\s*/i, '').trim();
}

function compactOneLine(text, maxLen = 110) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}

function formatDurationShort(ms) {
  const sec = Math.max(1, Math.round((Number(ms) || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m}m${s}s` : `${m}m`;
}

const RELAY_LOCK_OWNER = `gdev36-relay-${process.pid}`;
const AX_MUTATING_CMDS = new Set(['select', 'rename', 'new-chat', 'set-model', 'send', 'approve']);
let activeRemoteLockOwner = '';

function runAxAsync(args, { stdinText = null, timeoutMs = 12000 } = {}) {
  const finalArgs = [...args];
  if (
    activeRemoteLockOwner &&
    finalArgs.length > 0 &&
    AX_MUTATING_CMDS.has(finalArgs[0]) &&
    !finalArgs.includes('--lock-owner')
  ) {
    finalArgs.push('--lock-owner', activeRemoteLockOwner);
  }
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
      child = spawn(gdevAxBin, finalArgs, { stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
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

async function acquireRemoteUiLock({ ttl = 45, waitMs = 15000 } = {}) {
  if (activeRemoteLockOwner === RELAY_LOCK_OWNER) return { acquired: false, alreadyHeld: true };
  const deadline = Date.now() + Math.max(0, waitMs);
  while (true) {
    const res = await runAxAsync(['lock', '--owner', RELAY_LOCK_OWNER, '--ttl', String(ttl)], { timeoutMs: 6000 });
    if (res?.ok) {
      activeRemoteLockOwner = RELAY_LOCK_OWNER;
      return { acquired: true, alreadyHeld: false };
    }
    if (res?.error === 'unknown_command') {
      return { acquired: false, alreadyHeld: false, unsupported: true };
    }
    if (res?.blocked_by !== 'ui_locked' || Date.now() >= deadline) {
      return { acquired: false, alreadyHeld: false, lockedBy: res?.holder || 'other', error: res?.blocked_by || res?.error || 'ui_locked' };
    }
    await sleep(450);
  }
}

async function releaseRemoteUiLock(lockInfo) {
  if (!lockInfo?.acquired) return;
  activeRemoteLockOwner = '';
  await runAxAsync(['unlock', '--owner', RELAY_LOCK_OWNER], { timeoutMs: 4000 }).catch(() => {});
}

let uiLockTail = Promise.resolve();
function withUiLock(fn, { remoteLock = false, waitMs = 15000, ttl = 45 } = {}) {
  const prev = uiLockTail;
  let release;
  uiLockTail = new Promise(resolve => { release = resolve; });
  return prev.catch(() => {}).then(async () => {
    let remoteInfo = null;
    try {
      if (remoteLock) {
        remoteInfo = await acquireRemoteUiLock({ ttl, waitMs });
        if (!remoteInfo.acquired && !remoteInfo.alreadyHeld && !remoteInfo.unsupported) {
          return { ok: false, blocked_by: 'ui_locked', error: `Gemini.app 正被其他进程占用（${remoteInfo.lockedBy}），为避免串台已暂停本次操作，请稍后重试` };
        }
      }
      return await fn();
    } finally {
      await releaseRemoteUiLock(remoteInfo);
      release();
    }
  });
}

function readRecentMcpEvents(sinceMs, { includeList = false } = {}) {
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
    const out = [];
    for (const line of lines) {
      if (!line.includes('"tools/call"') && !(includeList && line.includes('"tools/list"'))) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.method !== 'tools/call' && !(includeList && ev.method === 'tools/list')) continue;
      const tsMs = Date.parse(ev.ts || '');
      if (!Number.isFinite(tsMs) || tsMs < sinceMs) continue;
      out.push({ tsMs, method: ev.method, tool: String(ev.tool || ev.method) });
    }
    return out;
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
    nativeSyncMode: 'mcp', // 'mcp' (default: MCP & bound Feishu topics only) | 'all' | 'off'
    mcpPrefix: normalizePrefix(DEFAULT_MCP_PREFIX),
  };
  try {
    if (fs.existsSync(prefsFile)) {
      const saved = JSON.parse(fs.readFileSync(prefsFile, 'utf8'));
      const merged = { ...defaults, ...saved };
      if (!merged.timeoutSec || Number(merged.timeoutSec) < 60) merged.timeoutSec = DEFAULT_TIMEOUT_SEC;
      if (!['mcp', 'all', 'off'].includes(merged.nativeSyncMode)) {
        merged.nativeSyncMode = merged.nativeSync === false ? 'off' : 'mcp';
      }
      if (merged.nativeSync === false && merged.nativeSyncMode !== 'off') {
        merged.nativeSyncMode = 'off';
      }
      if (saved.mcpPrefix === undefined) merged.mcpPrefix = defaults.mcpPrefix;
      else merged.mcpPrefix = normalizePrefix(saved.mcpPrefix);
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
    version: 3,
    bindings: {}, // threadId -> { convId, geminiTitle, updatedAt }
    seenByKey: {}, // convId or title -> { convId, title, assistantCount, totalChatRows, lastAssistantHash, lastUserHash, isMcp, updatedAt }
    knownConvIds: [],
    knownSidebarTitles: [],
    prevSidebarOrder: [], // list of convId || title
    lastActiveKey: '',
    recentDeliveredHashes: {},
    turnsByThread: {},
    pendingEvents: [],
    activeGoals: {}, // convId || threadId || title -> GoalRecord
  };
  try {
    if (fs.existsSync(topicsFile)) {
      const parsed = JSON.parse(fs.readFileSync(topicsFile, 'utf8'));
      const seenByKey = parsed.seenByKey && typeof parsed.seenByKey === 'object'
        ? parsed.seenByKey
        : (parsed.seenByTitle && typeof parsed.seenByTitle === 'object' ? parsed.seenByTitle : {});
      return {
        ...empty,
        ...parsed,
        version: 3,
        bindings: parsed.bindings && typeof parsed.bindings === 'object' ? parsed.bindings : {},
        seenByKey,
        knownConvIds: Array.isArray(parsed.knownConvIds) ? parsed.knownConvIds : [],
        knownSidebarTitles: Array.isArray(parsed.knownSidebarTitles) ? parsed.knownSidebarTitles : [],
        prevSidebarOrder: Array.isArray(parsed.prevSidebarOrder) ? parsed.prevSidebarOrder : [],
        recentDeliveredHashes: parsed.recentDeliveredHashes && typeof parsed.recentDeliveredHashes === 'object' ? parsed.recentDeliveredHashes : {},
        turnsByThread: parsed.turnsByThread && typeof parsed.turnsByThread === 'object' ? parsed.turnsByThread : {},
        pendingEvents: Array.isArray(parsed.pendingEvents) ? parsed.pendingEvents : [],
        activeGoals: parsed.activeGoals && typeof parsed.activeGoals === 'object' ? parsed.activeGoals : {},
      };
    }
  } catch {}
  return empty;
}

const store = loadTopicsStore();

function saveStore() {
  const seenEntries = Object.entries(store.seenByKey);
  if (seenEntries.length > MAX_SEEN_CHATS) {
    seenEntries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
    store.seenByKey = Object.fromEntries(seenEntries.slice(0, MAX_SEEN_CHATS));
  }
  const cutoff = Date.now() - 24 * 60 * 60_000;
  const keptHashes = Object.entries(store.recentDeliveredHashes)
    .filter(([, ts]) => ts >= cutoff)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 400);
  store.recentDeliveredHashes = Object.fromEntries(keptHashes);
  if (store.pendingEvents.length > MAX_PENDING_EVENTS) {
    store.pendingEvents = store.pendingEvents.slice(-MAX_PENDING_EVENTS);
  }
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
  return Boolean(ts && Date.now() - ts < 24 * 60 * 60_000);
}

function chatKey(convId, title) {
  return String(convId || title || '').trim();
}

function goalStorageKey(goal) {
  return chatKey(goal?.convId, goal?.geminiTitle) || String(goal?.threadId || goal?.id || '').trim();
}

function findPersistedGoal({ convId = '', title = '', threadId = '' } = {}, prefix = DEFAULT_MCP_PREFIX) {
  const entries = Object.values(store.activeGoals || {});
  if (convId) {
    const byConv = entries.find(g => g && g.convId && g.convId === convId);
    if (byConv) return byConv;
  }
  if (threadId && isTopicThread(threadId)) {
    const byThread = entries.find(g => g && g.threadId === threadId);
    if (byThread) return byThread;
  }
  if (title) {
    const byTitle = entries.find(g => g && g.geminiTitle && titlesMatch(g.geminiTitle, title, prefix));
    if (byTitle) return byTitle;
  }
  return null;
}

function upsertPersistedGoal(goal) {
  if (!goal || !goal.goalText) return;
  store.activeGoals ||= {};
  for (const [k, existing] of Object.entries(store.activeGoals)) {
    if (!existing) {
      delete store.activeGoals[k];
      continue;
    }
    const sameId = goal.id && existing.id === goal.id;
    const sameConv = goal.convId && existing.convId && existing.convId === goal.convId;
    const sameThread = goal.threadId && isTopicThread(goal.threadId) && existing.threadId === goal.threadId;
    if (sameId || sameConv || sameThread) {
      delete store.activeGoals[k];
    }
  }
  const key = goalStorageKey(goal);
  if (key) {
    store.activeGoals[key] = goal;
    saveStore();
  }
}

function removePersistedGoal(lookup = {}) {
  if (!store.activeGoals) return false;
  let removed = false;
  for (const [k, existing] of Object.entries(store.activeGoals)) {
    if (!existing) {
      delete store.activeGoals[k];
      continue;
    }
    const hit =
      (lookup.id && existing.id === lookup.id) ||
      (lookup.convId && existing.convId && existing.convId === lookup.convId) ||
      (lookup.threadId && isTopicThread(lookup.threadId) && existing.threadId === lookup.threadId) ||
      (lookup.geminiTitle && existing.geminiTitle && titlesMatch(existing.geminiTitle, lookup.geminiTitle, DEFAULT_MCP_PREFIX));
    if (hit) {
      delete store.activeGoals[k];
      removed = true;
    }
  }
  if (removed) saveStore();
  return removed;
}

function listAllActiveGoals() {
  const byId = new Map();
  for (const g of Object.values(store.activeGoals || {})) {
    if (g && g.status && g.status !== 'done' && g.status !== 'stopped') {
      byId.set(g.id || goalStorageKey(g), g);
    }
  }
  for (const r of inFlightRuns.values()) {
    if (r?.goal && r.goal.status !== 'done' && r.goal.status !== 'stopped') {
      byId.set(r.goal.id || goalStorageKey(r.goal), {
        ...r.goal,
        convId: r.convId || r.goal.convId,
        geminiTitle: r.geminiTitle || r.goal.geminiTitle,
      });
    }
  }
  return [...byId.values()].sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
}

function countToolsForTurn(sinceMs, prefs) {
  if (prefs?.noMention || !prefs?.server || !auditLogFile || !fs.existsSync(auditLogFile)) {
    return null;
  }
  return readRecentMcpEvents(sinceMs - 1000, { includeList: false }).length;
}

function findBoundThread({ convId = '', title = '' } = {}, prefix = DEFAULT_MCP_PREFIX) {
  if (convId) {
    let best = null;
    let bestTs = -1;
    for (const [tid, b] of Object.entries(store.bindings)) {
      if (b?.convId === convId && (b.updatedAt || 0) > bestTs) {
        best = tid;
        bestTs = b.updatedAt || 0;
      }
    }
    if (best) return best;
  }
  if (title) {
    const cleanTarget = stripMcpPrefix(title, prefix);
    let best = null;
    let bestTs = -1;
    for (const [tid, b] of Object.entries(store.bindings)) {
      const bt = b?.geminiTitle || '';
      if ((bt === title || (cleanTarget && stripMcpPrefix(bt, prefix) === cleanTarget)) && (b.updatedAt || 0) > bestTs) {
        best = tid;
        bestTs = b.updatedAt || 0;
      }
    }
    if (best) return best;
  }
  return null;
}

function bindTopic(threadId, { convId = '', geminiTitle = '' } = {}) {
  if (!isTopicThread(threadId)) return;
  const prev = store.bindings[threadId] || {};
  const nextConvId = convId || prev.convId || '';
  const nextTitle = geminiTitle || prev.geminiTitle || '';
  if (nextConvId) {
    for (const [otherTid, otherBind] of Object.entries(store.bindings)) {
      if (otherTid !== threadId && otherBind?.convId === nextConvId) {
        delete store.bindings[otherTid];
      }
    }
  }
  store.bindings[threadId] = {
    convId: nextConvId,
    geminiTitle: nextTitle,
    updatedAt: Date.now(),
  };
  if (nextConvId && !store.knownConvIds.includes(nextConvId)) store.knownConvIds.push(nextConvId);
  if (nextTitle && !store.knownSidebarTitles.includes(nextTitle)) store.knownSidebarTitles.push(nextTitle);
  saveStore();
}

function recordChatBaseline({ convId = '', title = '' }, info, { isMcp = undefined } = {}) {
  const key = chatKey(convId, title);
  if (!key || !info) return;
  const prev = store.seenByKey[key] || (title ? store.seenByKey[title] : null) || {};
  const nextAssistCount = Number.isFinite(info.assistant_count) ? info.assistant_count : (prev.assistantCount || 0);
  const nextTotalRows = Number.isFinite(info.total_chat_rows) ? info.total_chat_rows : (prev.totalChatRows || 0);
  const regressed = Boolean(
    (prev.totalChatRows && nextTotalRows < prev.totalChatRows) ||
    (!prev.totalChatRows && prev.assistantCount && nextAssistCount < prev.assistantCount) ||
    (prev.totalChatRows && nextTotalRows === prev.totalChatRows && prev.assistantCount && nextAssistCount < prev.assistantCount)
  );
  const assistHash = sha256Short(info.last_assistant_text || '');
  const userHash = sha256Short(info.last_user_text || '');
  store.seenByKey[key] = {
    convId: convId || prev.convId || '',
    title: title || prev.title || '',
    assistantCount: Math.max(prev.assistantCount || 0, nextAssistCount),
    totalChatRows: Math.max(prev.totalChatRows || 0, nextTotalRows),
    lastAssistantHash: regressed ? (prev.lastAssistantHash || assistHash || '') : (assistHash || prev.lastAssistantHash || ''),
    lastUserHash: regressed ? (prev.lastUserHash || userHash || '') : (userHash || prev.lastUserHash || ''),
    isMcp: isMcp !== undefined ? Boolean(isMcp) : Boolean(prev.isMcp || hasMcpPrefix(title, DEFAULT_MCP_PREFIX)),
    updatedAt: Date.now(),
  };
  if (convId && !store.knownConvIds.includes(convId)) store.knownConvIds.push(convId);
  if (title && !store.knownSidebarTitles.includes(title)) store.knownSidebarTitles.push(title);
  saveStore();
}

function getSeenRecord(convId, title) {
  if (convId && store.seenByKey[convId]) return store.seenByKey[convId];
  if (title && store.seenByKey[title]) return store.seenByKey[title];
  return null;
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

function isSidebarItemMcp(it, prefs) {
  if (hasMcpPrefix(it.title, prefs.mcpPrefix)) return true;
  if (findBoundThread({ convId: it.conv_id, title: it.title }, prefs.mcpPrefix)) return true;
  const seen = getSeenRecord(it.conv_id, it.title);
  if (seen?.isMcp) return true;
  return false;
}

function formatSidebarList(sb, prefs, { currentThreadId = null, mcpOnly = false } = {}) {
  if (!sb || !sb.ok) return `无法读取原生 Gemini.app 会话列表：${sb?.error || 'unknown'}`;
  const allItems = sb.items || [];
  const items = mcpOnly ? allItems.filter(it => isSidebarItemMcp(it, prefs)) : allItems;
  if (!items.length) {
    return mcpOnly
      ? '侧边栏暂无标记为 MCP / 话题绑定的会话（发 `/gsessions` 查看全部）。'
      : `当前 Gemini.app 侧边栏暂无会话（窗口：${sb.active_window_title || '-'}）。`;
  }
  const activeClean = stripGeminiWindowTitle(sb.active_window_title);
  const myBound = currentThreadId ? store.bindings[currentThreadId] : null;
  const lines = [`原生 Gemini.app ${mcpOnly ? 'MCP 任务' : '实时会话'}列表（桌面当前：${activeClean || '-'}）：`];
  for (const it of items.slice(0, 20)) {
    const tags = [];
    const isMine = Boolean(myBound && ((myBound.convId && myBound.convId === it.conv_id) || myBound.geminiTitle === it.title));
    if (isMine) tags.push('本话题');
    else if (findBoundThread({ convId: it.conv_id, title: it.title }, prefs.mcpPrefix)) tags.push('已有话题');
    if (!hasMcpPrefix(it.title, prefs.mcpPrefix) && isSidebarItemMcp(it, prefs)) tags.push('MCP');
    if (activeClean && it.title === activeClean) tags.push('桌面当前');
    const liveRun = findRunForChat(it.conv_id, it.title);
    const persistedGoal = findPersistedGoal({ convId: it.conv_id, title: it.title }, prefs.mcpPrefix);
    if (liveRun?.goal) {
      tags.push(liveRun.goal.status === 'reviewing' ? '🎯 Goal·终验中' : '🎯 Goal');
    } else if (liveRun) {
      tags.push('飞书执行中');
    } else if (persistedGoal) {
      tags.push(persistedGoal.status === 'waiting_user' ? '⏸ Goal·待回复' : '🎯 Goal');
    }
    if (it.status && it.status !== 'idle') {
      const statusMap = { running: '进行中', needs_attention: '待授权', completed: '已完成' };
      tags.push(statusMap[it.status] || it.status);
    }
    const suffix = tags.length ? ` [${tags.join(' · ')}]` : '';
    lines.push(`${it.index}. ${it.title}${suffix}`);
  }
  lines.push('', '提示：发 `/gnew <任务>` 可自动建干净标题的新话题；在新话题发 `/resume <编号或标题>` 可接管已有对话；发 `/glist mcp` 仅看 MCP 任务');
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
  const { backend, axStatus } = await resolveLiveBackendAsync(prefs);
  const bound = isTopicThread(threadId) ? store.bindings[threadId] : null;
  const syncLabel = prefs.nativeSyncMode === 'off'
    ? '关'
    : prefs.nativeSyncMode === 'all'
      ? '全部对话（含普通闲聊）'
      : '仅 MCP / 飞书话题任务（自动过滤普通闲聊）';
  const lines = [
    '当前 Gemini 接入配置：',
    `- 驱动后端：${backend}（配置：${prefs.backend || 'auto'}${backend === 'app' ? ' · 原生 macOS Gemini.app，零浏览器/零额外 token' : ' · ego-browser'}）`,
  ];
  if (isTopicThread(threadId)) {
    lines.push(`- 本话题绑定对话：${bound?.geminiTitle || '（尚未绑定，首条消息将新开对话）'}${bound?.convId ? ` (${bound.convId})` : ''}`);
  }
  if (backend === 'app' && axStatus?.ok) {
    lines.push(`- 桌面当前窗口：${axStatus.window_title || '-'}`);
    lines.push(`- 当前 App 模型：${cleanModelDesc(axStatus.model_desc) || '-'}`);
  }
  lines.push(
    `- 并发运行中任务数：${inFlightRuns.size}（已绑定话题数：${Object.keys(store.bindings).length}）`,
    `- MCP 工具：${prefs.noMention || !prefs.server ? '已关闭' : '@' + prefs.server}`,
    `- MCP 侧边栏标题前缀：${prefs.mcpPrefix ? `\`${prefs.mcpPrefix.trim()}\`` : '已关闭'}`,
    `- 网页/App 自动同步过滤：${syncLabel}`,
    `- 自动确认工具（yolo）：${prefs.yolo ? '开' : '关'}`,
    `- 单轮超时上限：${prefs.timeoutSec || DEFAULT_TIMEOUT_SEC}s`,
    '',
    '可用命令：',
    '- /goal [--check "<命令>"] [--no-review] [--keep-model] [--max N] <目标>：Goal v2 自闭环模式（默认自动切 Carbon 中、单轮端到端推进 + 终验自审 + 智能刹车防空转）',
    '- /goal status | /goal stop | /goal resume：查看、停止或恢复 Goal（暂停时直接回复话题即可自动续跑）',
    '- /glist [mcp]（同 /gsessions）：列出原生 Gemini.app 会话与话题绑定状态',
    '- /gnew <任务>：在 Gemini.app 新开独立对话，完成后自动以纯标题建新话题（不覆盖当前话题）',
    '- /resume <编号|标题>：将本话题绑定到指定的已有对话',
    '- /gnew：重置当前话题绑定',
    '- /model <auto|helium|neon|carbon> [low|medium|high]：切换模型与思考等级',
    '- /prefix <前缀|off>：设置或关闭 MCP 对话标题前缀（默认 `🔧`）',
    '- /sync <mcp|all|off>：切换同步过滤（默认 `mcp`，仅同步 MCP/飞书任务）',
    '- /approve [once|always|deny]（或直接发 允许 / 始终允许 / 拒绝）：处理工具授权弹窗',
    '- /timeout <秒>：调整单轮最大等待时间（默认 600s）',
    '- /server <名称|off> · /yolo · /backend <auto|app|ego> · /gstatus',
  );
  return lines.join('\n');
}

const subscribers = new Map();
const inFlightRuns = new Map();
const bgRunningByKey = new Map(); // key (convId || title) -> { convId, title, addedAt, lastPeekAt }
const attentionAlerted = new Map(); // key -> timestampMs
const autoApproveState = new Map(); // key -> { lastAt, count }
const goalPollAt = new Map(); // goalId -> timestampMs
let monitorRunning = false;
let consecutiveAxErrors = 0;

function emit(threadId, method, params = {}) {
  for (const send of subscribers.values()) {
    send({ method, params: { threadId, ...params } });
  }
}

function enqueueNativeEvent(ev) {
  if (ev.replyHash && store.pendingEvents.some(x => x.replyHash === ev.replyHash)) return;
  if (ev.type === 'attention' && store.pendingEvents.some(x => x.type === 'attention' && ((ev.convId && x.convId === ev.convId) || x.geminiTitle === ev.geminiTitle))) return;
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
  if (run.isNativeGoal) {
    const prefs = loadPrefs();
    const answerText = normalized || (errorMessage ? `⚠️ Goal 异常结束：${errorMessage}` : '');
    if (answerText && prefs.nativeSyncMode !== 'off') {
      const targetTid = findBoundThread({ convId: run.convId, title: run.geminiTitle }, prefs.mcpPrefix);
      enqueueNativeEvent({
        id: `gdev-goal-${Date.now()}-${randomBytes(3).toString('hex')}`,
        type: 'reply',
        threadId: targetTid,
        convId: run.convId || '',
        geminiTitle: run.geminiTitle || '',
        modelLabel: run.modelLabel || '',
        userPrompt: run.goal ? `/goal ${compactOneLine(run.goal.goalText || run.goal.text, 100)}` : '',
        answer: answerText,
        replyHash: sha256Short(answerText),
        createdAt: Date.now(),
      });
    }
    return;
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
    meta: { source: opts.isSlashCommand ? 'feishu-cmd' : 'feishu', convId: run.convId || '', geminiTitle: run.geminiTitle || '' },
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

function isTemporaryPromptTitle(title, promptText = '') {
  const raw = stripMcpPrefix(String(title || '').trim(), DEFAULT_MCP_PREFIX);
  if (!raw) return true;
  if (raw.startsWith('请按需使用 ') && raw.includes('的工具处理以下请求')) return true;
  if (/^@[A-Za-z0-9_.-]+\s+/.test(raw)) return true;
  if (/^\/(?:goal|gnew|resume|model|server)\b/i.test(raw)) return true;
  if ((raw.endsWith('…') || raw.endsWith('...')) && raw.length >= 28) return true;
  if (raw.length >= 42) return true;
  const p = String(promptText || '').replace(/\s+/g, ' ').trim();
  if (p && p.length > 24) {
    const rawClean = raw.replace(/[…\.]+$/, '').trim();
    if (rawClean.length >= 16 && p.startsWith(rawClean)) return true;
  }
  return false;
}

function sanitizeFallbackTitle(rawTitle, promptText = '', maxChars = 24) {
  let s = stripMcpPrefix(String(rawTitle || promptText || ''), DEFAULT_MCP_PREFIX);
  s = s.replace(/^请按需使用\s+[^\s]+\s+的工具处理以下请求[：:]?\s*/i, '');
  s = s.replace(/^@[A-Za-z0-9_.-]+\s+/g, '');
  s = s.replace(/^\/(?:goal|gnew|resume)\b(?:\s+--[a-z-]+(?:\s+(?:"[^"]*"|'[^']*'|\S+))?)*\s*/i, '');
  s = s.replace(/[`*_#]+/g, '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '新任务';
  const chars = Array.from(s);
  return chars.length > maxChars ? chars.slice(0, maxChars).join('').trimEnd() : s;
}

async function waitForSettledTitle({ convId = '', title = '', promptText = '' }, prefs, { maxWaitMs = 9000, pollMs = 1500 } = {}) {
  let best = String(title || '').trim();
  if (!isTemporaryPromptTitle(best, promptText)) return best;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    if (convId) {
      const sb = await runAxAsync(['sidebar'], { timeoutMs: 8000 });
      const item = sb?.ok && Array.isArray(sb.items) ? sb.items.find(i => i.conv_id === convId) : null;
      const cand = String(item?.title || '').trim();
      if (cand) {
        best = cand;
        if (!isTemporaryPromptTitle(cand, promptText)) return cand;
      }
    } else {
      const st = await runAxAsync(['status'], { timeoutMs: 6000 });
      const cand = stripGeminiWindowTitle(st?.window_title || '');
      if (cand) {
        best = cand;
        if (!isTemporaryPromptTitle(cand, promptText)) return cand;
      }
    }
  }
  return best;
}

async function ensureMcpPrefixInApp({ convId = '', title = '', restoreConvId = '', restoreTitle = '' }, prefs) {
  const pfx = normalizePrefix(prefs.mcpPrefix);
  const cleanTitle = String(title || '').trim();
  if (!pfx || !cleanTitle || hasMcpPrefix(cleanTitle, pfx)) return cleanTitle;

  const newTitle = `${pfx}${cleanTitle}`;
  const renameArgs = ['rename', '--title-stdin'];
  if (convId) renameArgs.push('--conv-id', convId);
  else renameArgs.push('--match', cleanTitle);

  const res = await runAxAsync(renameArgs, { stdinText: newTitle, timeoutMs: 12000 });
  if (restoreConvId && restoreConvId !== convId) {
    await runAxAsync(['select', '--conv-id', restoreConvId], { timeoutMs: 8000 });
  } else if (!restoreConvId && restoreTitle && restoreTitle !== cleanTitle && restoreTitle !== newTitle) {
    await runAxAsync(['select', '--match', restoreTitle], { timeoutMs: 8000 });
  }

  if (res?.ok) {
    if (!store.knownSidebarTitles.includes(newTitle)) store.knownSidebarTitles.push(newTitle);
    const key = chatKey(convId, cleanTitle);
    if (store.seenByKey[key]) {
      store.seenByKey[key].title = newTitle;
      store.seenByKey[key].isMcp = true;
    }
    const boundTid = findBoundThread({ convId, title: cleanTitle }, pfx);
    if (boundTid) {
      bindTopic(boundTid, { convId, geminiTitle: newTitle });
      emit(boundTid, 'gdev/titleBound', { geminiTitle: newTitle });
    }
    saveStore();
    return newTitle;
  }
  return cleanTitle;
}

function titlesMatch(a, b, prefix = DEFAULT_MCP_PREFIX) {
  const ca = stripGeminiWindowTitle(a);
  const cb = stripGeminiWindowTitle(b);
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  return stripMcpPrefix(ca, prefix) === stripMcpPrefix(cb, prefix);
}

async function selectChatAndVerify({ convId = '', title = '' }, prefs, { maxAttempts = 2 } = {}) {
  const pfx = prefs?.mcpPrefix ?? DEFAULT_MCP_PREFIX;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const selArgs = convId ? ['select', '--conv-id', convId] : ['select', '--match', title];
    const sel = await runAxAsync(selArgs, { timeoutMs: 8000 });
    if (!sel?.ok) {
      if (attempt === maxAttempts) return { ok: false, error: sel?.error || 'select_failed' };
      await sleep(300);
      continue;
    }
    const expectedTitle = sel.selected?.title || title;
    const expectedConvId = sel.selected?.conv_id || convId;
    if (!expectedTitle || titlesMatch(sel.window_title, expectedTitle, pfx)) {
      return {
        ok: true,
        convId: expectedConvId,
        title: expectedTitle,
        windowTitle: stripGeminiWindowTitle(sel.window_title),
      };
    }
    for (let w = 0; w < 8; w++) {
      await sleep(380);
      const st = await runAxAsync(['status'], { timeoutMs: 6000 });
      if (st?.ok && titlesMatch(st.window_title, expectedTitle, pfx)) {
        return {
          ok: true,
          convId: expectedConvId,
          title: expectedTitle,
          windowTitle: stripGeminiWindowTitle(st.window_title),
        };
      }
    }
  }
  const stLast = await runAxAsync(['status'], { timeoutMs: 6000 });
  return {
    ok: false,
    error: `window_switch_timeout(expected=${title || convId}, actual=${stripGeminiWindowTitle(stLast?.window_title) || 'unknown'})`,
  };
}

async function safePeekChat(
  { convId = '', title = '' },
  { restoreConvId = '', restoreTitle = '' },
  { approveMode = null, approveIfTrusted = false, prefs = null, isFeishuRun = false } = {}
) {
  const curInsp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
  if (!curInsp || !curInsp.ok) return { ok: false, skipped: 'inspect_failed' };
  const curClean = stripGeminiWindowTitle(curInsp.window_title);
  const alreadyHere = Boolean(title && curClean === title);

  const prevChatRows = Number(curInsp.total_chat_rows || 0);
  const prevAssistHash = sha256Short(curInsp.last_assistant_text || '');
  const prevUserHash = sha256Short(curInsp.last_user_text || '');
  const targetSeen = !alreadyHere ? getSeenRecord(convId, title) : null;

  if (!alreadyHere) {
    if ((curInsp.input_box?.current_value_len || 0) > 0) {
      return { ok: false, skipped: 'user_typing' };
    }
    if (prevChatRows === 0) {
      return { ok: false, skipped: 'on_new_chat' };
    }
  }

  let peekLock = null;
  if (!alreadyHere || approveMode) {
    peekLock = await acquireRemoteUiLock({ ttl: 25, waitMs: 0 });
    if (!peekLock.acquired && !peekLock.alreadyHeld && !peekLock.unsupported) {
      return { ok: false, skipped: 'ui_locked' };
    }
  }
  try {
  if (!alreadyHere) {
    const sel = await selectChatAndVerify({ convId, title }, prefs || loadPrefs(), { maxAttempts: 2 });
    if (!sel.ok) return { ok: false, skipped: sel.error || 'select_failed' };
    await sleep(300);
  }

  let targetInsp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
  let staleDom = false;
  if (!alreadyHere && targetInsp?.ok) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const tRows = Number(targetInsp.total_chat_rows || 0);
      const tAssist = Number(targetInsp.assistant_count || 0);
      const tAssistHash = sha256Short(targetInsp.last_assistant_text || '');
      const tUserHash = sha256Short(targetInsp.last_user_text || '');
      const sameAsOldChat = Boolean(
        prevAssistHash && tAssistHash === prevAssistHash && tUserHash === prevUserHash && tRows === prevChatRows
      );
      const hydratingBehindBaseline = Boolean(
        targetSeen && (
          (targetSeen.totalChatRows && tRows < targetSeen.totalChatRows) ||
          (!targetSeen.totalChatRows && targetSeen.assistantCount && tAssist < targetSeen.assistantCount)
        )
      );
      staleDom = sameAsOldChat;
      if (!sameAsOldChat && !hydratingBehindBaseline) break;
      await sleep(400);
      const retryInsp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
      if (retryInsp?.ok) targetInsp = retryInsp;
    }
    if (staleDom) {
      const tRows = Number(targetInsp.total_chat_rows || 0);
      const tAssistHash = sha256Short(targetInsp.last_assistant_text || '');
      const tUserHash = sha256Short(targetInsp.last_user_text || '');
      staleDom = Boolean(
        prevAssistHash && tAssistHash === prevAssistHash && tUserHash === prevUserHash && tRows === prevChatRows
      );
    }
  }

  let landedTitle = stripGeminiWindowTitle(targetInsp?.window_title);
  const titleMismatch = Boolean(
    title && landedTitle && landedTitle !== title &&
    stripMcpPrefix(landedTitle, DEFAULT_MCP_PREFIX) !== stripMcpPrefix(title, DEFAULT_MCP_PREFIX)
  );

  let approved = null;
  let untrustedPrompt = null;
  if (!titleMismatch && approveMode) {
    if (approveIfTrusted) {
      if (targetInsp?.ok && targetInsp.has_permission_prompt && hasActionablePermissionButton(targetInsp)) {
        const check = evaluatePermissionPrompt(targetInsp, prefs || loadPrefs(), { isFeishuRun });
        const canPress = approveMode === 'deny' || hasActionableAllowButton(targetInsp);
        if (check.trusted && canPress) {
          const appRes = await runAxAsync(['approve', '--mode', approveMode], { timeoutMs: 8000 });
          if (isValidApproveResult(appRes, approveMode)) {
            approved = { ...appRes, toolName: check.toolName, promptText: check.promptText };
            await sleep(400);
            targetInsp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
            landedTitle = stripGeminiWindowTitle(targetInsp?.window_title);
          }
        } else {
          untrustedPrompt = check;
        }
      }
    } else {
      const appRes = await runAxAsync(['approve', '--mode', approveMode], { timeoutMs: 8000 });
      if (appRes.ok) {
        approved = appRes;
        await sleep(400);
        targetInsp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
        landedTitle = stripGeminiWindowTitle(targetInsp?.window_title);
      }
    }
  }

  // Restore user's previous window cleanly
  if (!alreadyHere) {
    if (restoreConvId && restoreConvId !== convId) {
      await runAxAsync(['select', '--conv-id', restoreConvId], { timeoutMs: 8000 });
    } else if (restoreTitle && restoreTitle !== landedTitle && restoreTitle !== title) {
      await runAxAsync(['select', '--match', restoreTitle], { timeoutMs: 8000 });
    }
  }

  // Guard against stale view mismatch (never attribute previous chat's text to target!)
  if (titleMismatch) {
    return { ok: false, skipped: `window_mismatch:${landedTitle}` };
  }
  if (staleDom) {
    return { ok: false, skipped: 'stale_dom_after_select' };
  }
  return { ok: Boolean(targetInsp?.ok), inspect: targetInsp, approved, untrustedPrompt, landedTitle };
  } finally {
    await releaseRemoteUiLock(peekLock);
  }
}

function emitProgressForRun(run, prefs, customText = null) {
  const now = Date.now();
  const serverName = prefs.noMention || !prefs.server ? 'MCP' : prefs.server;
  const tools = readRecentMcpEvents(run.startedAtMs - 1000);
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
    const titleNote = run.geminiTitle && !isTemporaryPromptTitle(run.geminiTitle, run.prompt) ? ` · ${run.geminiTitle}` : '';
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

function findRunForChat(convId, cleanTitle) {
  for (const run of inFlightRuns.values()) {
    if (run.backend !== 'app') continue;
    if (convId && run.convId && run.convId === convId) return run;
  }
  if (cleanTitle) {
    for (const run of inFlightRuns.values()) {
      if (run.backend !== 'app') continue;
      if (run.geminiTitle && (run.geminiTitle === cleanTitle || stripMcpPrefix(run.geminiTitle, DEFAULT_MCP_PREFIX) === stripMcpPrefix(cleanTitle, DEFAULT_MCP_PREFIX))) {
        return run;
      }
    }
  }
  return null;
}

function findPendingConvRun() {
  for (const run of inFlightRuns.values()) {
    if (run.backend === 'app' && !run.convId && run.awaitingNewConv === true) return run;
  }
  return null;
}

async function submitAppPrompt(run, promptText, prefs, { forceNew = false } = {}) {
  return await withUiLock(async () => {
    const st = await runAxAsync(['status'], { timeoutMs: 8000 });
    if (!st || !st.ok || !st.ax_trusted || !st.app_found) {
      return { ok: false, fallbackEgo: (prefs.backend || 'auto').toLowerCase() === 'auto', error: st?.error || 'ax_unavailable' };
    }

    const topicMode = isTopicThread(run.threadId);
    const existingBinding = topicMode ? store.bindings[run.threadId] : null;
    const shouldCreateNew = forceNew || (topicMode && !existingBinding);

    let prevConvIds = new Set();
    let prevTopTitles = [];
    let targetConvId = shouldCreateNew ? '' : (existingBinding?.convId || '');
    let targetTitle = shouldCreateNew ? '' : (existingBinding?.geminiTitle || stripGeminiWindowTitle(st.window_title));
    let beforeAssistantCount = 0;
    let beforeTotalRows = 0;
    let beforeLastHash = '';
    let modelLabel = cleanModelDesc(st.model_desc);

    const sbBefore = await runAxAsync(['sidebar'], { timeoutMs: 8000 });
    const beforeItems = sbBefore?.ok && Array.isArray(sbBefore.items) ? sbBefore.items : [];

    if (shouldCreateNew) {
      // Resolve any earlier pending convId BEFORE opening another new chat
      const prevPending = findPendingConvRun();
      if (prevPending && prevPending !== run && beforeItems[0]?.conv_id && !(prevPending.prevConvIds || new Set()).has(beforeItems[0].conv_id)) {
        prevPending.convId = beforeItems[0].conv_id;
        prevPending.geminiTitle = beforeItems[0].title;
        if (isTopicThread(prevPending.threadId)) {
          bindTopic(prevPending.threadId, { convId: prevPending.convId, geminiTitle: prevPending.geminiTitle });
        }
      }
      prevConvIds = new Set(beforeItems.map(i => i.conv_id).filter(Boolean));
      prevTopTitles = beforeItems.slice(0, 8).map(i => i.title);

      const nc = await runAxAsync(['new-chat'], { timeoutMs: 8000 });
      if (!nc.ok) return { ok: false, error: `新建对话失败：${nc.error || 'unknown'}` };
      modelLabel = cleanModelDesc(nc.model_desc) || modelLabel;
      await sleep(300);
    } else {
      // Resolve convId for legacy/active chat if missing
      if (!targetConvId && targetTitle) {
        const hit = beforeItems.find(i => i.title === targetTitle || stripMcpPrefix(i.title, prefs.mcpPrefix) === stripMcpPrefix(targetTitle, prefs.mcpPrefix));
        if (hit) {
          targetConvId = hit.conv_id || '';
          targetTitle = hit.title;
        }
      }
      const curTitle = stripGeminiWindowTitle(st.window_title);
      if ((targetConvId || targetTitle) && !titlesMatch(curTitle, targetTitle, prefs.mcpPrefix)) {
        const sel = await selectChatAndVerify({ convId: targetConvId, title: targetTitle }, prefs, { maxAttempts: 2 });
        if (!sel.ok) {
          return { ok: false, error: `切换到已绑定对话「${targetTitle || targetConvId}」失败（${sel.error}）。为避免串发到其它对话已中止，请重试或发送 /resume 重新绑定。` };
        }
        if (sel.convId) targetConvId = sel.convId;
        if (sel.title) targetTitle = sel.title;
        await sleep(250);
      }
      const inspBefore = await runAxAsync(['inspect'], { timeoutMs: 10000 });
      if (inspBefore?.ok) {
        const landed = stripGeminiWindowTitle(inspBefore.window_title);
        if (targetTitle && landed && !titlesMatch(landed, targetTitle, prefs.mcpPrefix)) {
          return { ok: false, error: `当前窗口停留在「${landed}」而非目标对话「${targetTitle}」，为避免串发已中止，请重试。` };
        }
        if (inspBefore.has_permission_prompt && hasActionableAllowButton(inspBefore) && prefs.yolo) {
          const check = evaluatePermissionPrompt(inspBefore, prefs, { isFeishuRun: true });
          if (check.trusted) {
            await runAxAsync(['approve', '--mode', 'always'], { timeoutMs: 8000 });
            await sleep(800);
          }
        }
        beforeAssistantCount = Number(inspBefore.assistant_count || 0);
        beforeTotalRows = Number(inspBefore.total_chat_rows || 0);
        beforeLastHash = sha256Short(inspBefore.last_assistant_text || '');
        modelLabel = cleanModelDesc(inspBefore.model_desc) || modelLabel;
        recordChatBaseline({ convId: targetConvId, title: targetTitle }, inspBefore, { isMcp: !prefs.noMention && Boolean(prefs.server) });
        if (inspBefore.is_generating) {
          const finalPromptQueued = preparePromptForApp(promptText, prefs, beforeAssistantCount === 0);
          run.backend = 'app';
          run.modelLabel = modelLabel;
          run.beforeAssistantCount = beforeAssistantCount;
          run.beforeTotalRows = beforeTotalRows;
          run.beforeLastHash = beforeLastHash;
          run.convId = targetConvId || '';
          run.geminiTitle = targetTitle || '';
          run.isMcpRun = !prefs.noMention && Boolean(prefs.server);
          run.waitingForIdle = true;
          run.queuedPrompt = finalPromptQueued;
          run.sawGenerating = true;
          run.lastCheckedAt = Date.now();
          run.idleConfirmTicks = 0;
          if ((targetConvId || targetTitle) && topicMode) {
            bindTopic(run.threadId, { convId: targetConvId, geminiTitle: targetTitle });
          }
          return { ok: true, queued: true, convId: targetConvId, resolvedTitle: targetTitle, modelLabel };
        }
      }
    }

    const targetGuardArgs = shouldCreateNew
      ? ['--expect-empty']
      : (targetTitle ? ['--expect-title', targetTitle] : []);

    if (prefs.mode && prefs.mode !== 'keep') {
      const mArgs = ['set-model', '--model', prefs.mode, ...targetGuardArgs];
      if (prefs.thinking && prefs.mode !== 'auto') mArgs.push('--thinking', prefs.thinking);
      const sm = await runAxAsync(mArgs, { timeoutMs: 15000 });
      if (sm.ok) modelLabel = cleanModelDesc(sm.model_desc) || modelLabel;
    } else if (run.goal && !run.goal.keepModel && needsCarbonSwitch(modelLabel)) {
      const sm = await runAxAsync(['set-model', '--model', DEFAULT_GOAL_MODEL, '--thinking', DEFAULT_GOAL_THINKING, ...targetGuardArgs], { timeoutMs: 15000 });
      if (sm.ok) modelLabel = cleanModelDesc(sm.model_desc) || modelLabel;
    }

    const isFirstTurn = shouldCreateNew || beforeAssistantCount === 0;
    const finalPrompt = preparePromptForApp(promptText, prefs, isFirstTurn);
    const sendRes = await runAxAsync(['send', '--message-stdin', '--clear', ...targetGuardArgs], { stdinText: finalPrompt, timeoutMs: 18000 });
    if (!sendRes.ok) {
      const reason = sendRes.blocked_by || sendRes.error || 'unknown';
      if (reason === 'is_generating' && !shouldCreateNew) {
        run.backend = 'app';
        run.modelLabel = modelLabel;
        run.beforeAssistantCount = beforeAssistantCount;
        run.beforeTotalRows = beforeTotalRows;
        run.beforeLastHash = beforeLastHash;
        run.convId = targetConvId || '';
        run.geminiTitle = targetTitle || '';
        run.isMcpRun = !prefs.noMention && Boolean(prefs.server);
        run.waitingForIdle = true;
        run.queuedPrompt = finalPrompt;
        run.sawGenerating = true;
        run.lastCheckedAt = Date.now();
        run.idleConfirmTicks = 0;
        if ((targetConvId || targetTitle) && topicMode) {
          bindTopic(run.threadId, { convId: targetConvId, geminiTitle: targetTitle });
        }
        return { ok: true, queued: true, convId: targetConvId, resolvedTitle: targetTitle, modelLabel };
      }
      const friendly =
        reason === 'permission_prompt_present'
          ? '目标对话正在等待工具授权确认，请先回复「允许」/「始终允许」'
          : reason;
      return { ok: false, error: `发送消息到 Gemini.app 失败：${friendly}` };
    }

    // For new chats, capture immutable conv_id from sidebar[0] right away (~1-4s)
    let resolvedConvId = targetConvId;
    let resolvedTitle = targetTitle;
    if (shouldCreateNew) {
      for (let attempt = 0; attempt < 5; attempt++) {
        await sleep(900);
        const sbAfter = await runAxAsync(['sidebar'], { timeoutMs: 6000 });
        const top = sbAfter?.items?.[0];
        if (top && ((top.conv_id && !prevConvIds.has(top.conv_id)) || (!top.conv_id && top.title && !prevTopTitles.includes(top.title)))) {
          resolvedConvId = top.conv_id || '';
          resolvedTitle = top.title || '';
          break;
        }
      }
    } else {
      await sleep(600);
    }

    run.backend = 'app';
    run.modelLabel = modelLabel;
    run.beforeAssistantCount = beforeAssistantCount;
    run.beforeTotalRows = beforeTotalRows;
    run.beforeLastHash = beforeLastHash;
    run.prevConvIds = prevConvIds;
    run.prevTopTitles = prevTopTitles;
    run.convId = resolvedConvId || '';
    run.geminiTitle = resolvedTitle || '';
    run.awaitingNewConv = Boolean(shouldCreateNew && !resolvedConvId);
    run.isMcpRun = !prefs.noMention && Boolean(prefs.server);
    run.sawGenerating = Boolean(sendRes.is_generating);
    run.lastCheckedAt = Date.now();
    run.idleConfirmTicks = 0;

    if (resolvedConvId || resolvedTitle) {
      if (topicMode) {
        bindTopic(run.threadId, { convId: resolvedConvId, geminiTitle: resolvedTitle });
        if (resolvedTitle && !isTemporaryPromptTitle(resolvedTitle, promptText)) {
          emit(run.threadId, 'gdev/titleBound', { geminiTitle: resolvedTitle });
        }
      }
      store.lastActiveKey = chatKey(resolvedConvId, resolvedTitle);
      saveStore();
    }

    return { ok: true, convId: resolvedConvId, resolvedTitle, modelLabel };
  }, { remoteLock: true, waitMs: 20000, ttl: 45 });
}

async function applyGoalDecision({
  run = null,
  goal,
  decision,
  replyText,
  replyHash,
  assistCount,
  totalRows,
  convId = '',
  finalTitle = '',
  modelLabel = '',
  prefs,
  toolsThisTurn = null,
  pendingSteers = [],
  restoreConvId = '',
  restoreTitle = '',
  boundThreadId = '',
  rawUserPrompt = '',
}) {
  const cleanBody = stripGoalMarkers(replyText);
  const resolvedConvId = convId || run?.convId || goal.convId || '';
  const resolvedTitle = finalTitle || run?.geminiTitle || goal.geminiTitle || '';
  const syncedGoal = {
    ...decision.nextGoal,
    convId: resolvedConvId,
    geminiTitle: resolvedTitle,
    threadId: (run && isTopicThread(run.threadId) ? run.threadId : (boundThreadId || goal.threadId || '')),
  };

  const deliverFinal = (finalText) => {
    if (run) {
      run.goal = syncedGoal;
      completeFeishuRun(run, 'completed', finalText);
      return true;
    }
    const now = Date.now();
    enqueueNativeEvent({
      id: `gdev-goal-${now}-${randomBytes(3).toString('hex')}`,
      type: 'reply',
      threadId: boundThreadId,
      convId: resolvedConvId,
      geminiTitle: resolvedTitle,
      modelLabel,
      userPrompt: `/goal ${compactOneLine(syncedGoal.goalText, 100)}`,
      answer: finalText,
      replyHash: sha256Short(finalText),
      createdAt: now,
    });
    return true;
  };

  if (decision.action === 'complete_done') {
    removePersistedGoal(syncedGoal);
    return deliverFinal(`${decision.banner}\n\n${cleanBody}`);
  }

  if (decision.action === 'pause_waiting_user') {
    upsertPersistedGoal(syncedGoal);
    return deliverFinal(`${decision.banner}\n\n${cleanBody}`);
  }

  // Record intermediate round hash so native watcher never double-posts it
  recordDeliveredHash(replyText);
  saveStore();

  if (decision.action === 'run_check') {
    upsertPersistedGoal(syncedGoal);
    let activeRun = run;
    if (!activeRun) {
      const nativeKey = chatKey(resolvedConvId, resolvedTitle) || syncedGoal.id;
      const nativeTid = `native-goal:${nativeKey}`;
      activeRun = {
        id: randomUUID(),
        threadId: nativeTid,
        isNativeGoal: true,
        prompt: rawUserPrompt || `/goal ${syncedGoal.goalText}`,
        startedAtMs: Date.now(),
        interrupted: false,
        child: null,
        checkChild: null,
        detailTimer: null,
        backend: 'app',
        convId: resolvedConvId,
        geminiTitle: resolvedTitle,
        modelLabel,
        isMcpRun: true,
        beforeAssistantCount: assistCount,
        beforeTotalRows: totalRows,
        beforeLastHash: replyHash,
        sawGenerating: false,
        idleConfirmTicks: 0,
        seenToolCount: 0,
        lastCheckedAt: Date.now(),
        goal: syncedGoal,
      };
      inFlightRuns.set(nativeTid, activeRun);
    } else {
      activeRun.goal = syncedGoal;
    }
    activeRun.checkingGoal = true;
    if (!activeRun.isNativeGoal) {
      emitProgressForRun(activeRun, prefs, decision.progressText);
    }

    // Run deterministic --check outside uiLock so other topics never block!
    void (async () => {
      try {
        const checkResult = await runGoalCheckCommand(syncedGoal.checkCmd, cwd, {
          onSpawn: child => { activeRun.checkChild = child; },
        });
        activeRun.checkChild = null;
        if (activeRun.interrupted || inFlightRuns.get(activeRun.threadId) !== activeRun) {
          activeRun.checkingGoal = false;
          return;
        }
        const postDecision = evaluateGoalTurn(activeRun.goal, {
          replyText,
          toolsThisTurn,
          modelLabel,
          checkResult,
          pendingSteers,
          now: Date.now(),
        });
        await withUiLock(async () => {
          if (activeRun.interrupted || inFlightRuns.get(activeRun.threadId) !== activeRun) {
            activeRun.checkingGoal = false;
            return;
          }
          activeRun.checkingGoal = false;
          await applyGoalDecision({
            run: activeRun,
            goal: activeRun.goal,
            decision: postDecision,
            replyText,
            replyHash,
            assistCount,
            totalRows,
            convId: activeRun.convId || resolvedConvId,
            finalTitle: activeRun.geminiTitle || resolvedTitle,
            modelLabel,
            prefs: loadPrefs(),
            toolsThisTurn,
            pendingSteers: [],
            restoreConvId: '',
            restoreTitle: '',
            boundThreadId,
            rawUserPrompt,
          });
        });
      } catch (err) {
        activeRun.checkingGoal = false;
        activeRun.checkChild = null;
        if (!activeRun.interrupted && inFlightRuns.get(activeRun.threadId) === activeRun) {
          const errGoal = { ...activeRun.goal, status: 'waiting_user', lastBlocker: `验收命令异常：${err.message}`, updatedAtMs: Date.now() };
          upsertPersistedGoal(errGoal);
          activeRun.goal = errGoal;
          completeFeishuRun(activeRun, 'completed', `⚠️ **Goal 验收命令执行异常**：${err.message}\n\n${cleanBody}`);
        }
      }
    })();
    return false;
  }

  // Remaining actions: switch_and_retry | start_review | continue_fix_check | continue_silent
  upsertPersistedGoal(syncedGoal);
  if (run) {
    run.goal = syncedGoal;
    if (!run.isNativeGoal && decision.progressText) {
      emitProgressForRun(run, prefs, decision.progressText);
    }
  }

  const goalLock = await acquireRemoteUiLock({ ttl: 40, waitMs: 15000 });
  if (!goalLock.acquired && !goalLock.alreadyHeld && !goalLock.unsupported) {
    const paused = { ...syncedGoal, status: 'waiting_user', lastBlocker: `窗口被其他进程占用（${goalLock.lockedBy}）`, updatedAtMs: Date.now() };
    upsertPersistedGoal(paused);
    return deliverFinal(`⚠️ **Goal 自动续跑时 Gemini.app 正被其他进程占用（${goalLock.lockedBy}）**，为避免串台已暂停等待回复继续：\n\n${cleanBody}`);
  }
  let effectiveModel = modelLabel;
  let sendRes;
  try {
    const curWin = stripGeminiWindowTitle((await runAxAsync(['status'], { timeoutMs: 6000 }))?.window_title);
    if (resolvedTitle && !titlesMatch(curWin, resolvedTitle, prefs.mcpPrefix)) {
      const sel = await selectChatAndVerify({ convId: resolvedConvId, title: resolvedTitle }, prefs, { maxAttempts: 2 });
      if (!sel.ok) {
        const paused = { ...syncedGoal, status: 'waiting_user', lastBlocker: `切换目标对话失败（${sel.error}）`, updatedAtMs: Date.now() };
        upsertPersistedGoal(paused);
        return deliverFinal(`⚠️ **Goal 自动续跑切换对话失败（${sel.error}）**，已暂停等待回复继续：\n\n${cleanBody}`);
      }
      await sleep(250);
    }

    const goalGuardArgs = resolvedTitle ? ['--expect-title', resolvedTitle] : [];
    if (decision.switchModel) {
      const mArgs = ['set-model', '--model', decision.switchModel.model, ...goalGuardArgs];
      if (decision.switchModel.thinking) mArgs.push('--thinking', decision.switchModel.thinking);
      const sm = await runAxAsync(mArgs, { timeoutMs: 15000 });
      if (sm.ok) effectiveModel = cleanModelDesc(sm.model_desc) || effectiveModel;
    }

    sendRes = await runAxAsync(['send', '--message-stdin', '--clear', ...goalGuardArgs], { stdinText: decision.nextPrompt, timeoutMs: 18000 });

    if (restoreConvId && restoreConvId !== resolvedConvId) {
      await runAxAsync(['select', '--conv-id', restoreConvId], { timeoutMs: 8000 });
    } else if (!restoreConvId && restoreTitle && resolvedTitle && !titlesMatch(restoreTitle, resolvedTitle, prefs.mcpPrefix)) {
      await runAxAsync(['select', '--match', restoreTitle], { timeoutMs: 8000 });
    }
  } finally {
    await releaseRemoteUiLock(goalLock);
  }

  if (!sendRes?.ok) {
    const reason = sendRes?.blocked_by || sendRes?.error || 'send_failed';
    const paused = { ...syncedGoal, status: 'waiting_user', lastBlocker: `续发失败（${reason}）`, updatedAtMs: Date.now() };
    upsertPersistedGoal(paused);
    return deliverFinal(`⚠️ **Goal 自动续发失败（${reason}）**，已暂停等待回复继续：\n\n${cleanBody}`);
  }

  if (run) {
    run.startedAtMs = Date.now();
    run.beforeAssistantCount = assistCount;
    run.beforeTotalRows = totalRows;
    run.beforeLastHash = replyHash;
    run.sawGenerating = Boolean(sendRes.is_generating);
    run.idleConfirmTicks = 0;
    run.seenToolCount = 0;
    run.lastCheckedAt = Date.now();
    run.modelLabel = effectiveModel;
    run.goal = syncedGoal;
    return false;
  }

  const nativeKey = chatKey(resolvedConvId, resolvedTitle) || syncedGoal.id;
  const nativeTid = `native-goal:${nativeKey}`;
  const nativeRun = {
    id: randomUUID(),
    threadId: nativeTid,
    isNativeGoal: true,
    prompt: rawUserPrompt || `/goal ${syncedGoal.goalText}`,
    startedAtMs: Date.now(),
    interrupted: false,
    child: null,
    checkChild: null,
    detailTimer: null,
    backend: 'app',
    convId: resolvedConvId,
    geminiTitle: resolvedTitle,
    modelLabel: effectiveModel,
    isMcpRun: true,
    beforeAssistantCount: assistCount,
    beforeTotalRows: totalRows,
    beforeLastHash: replyHash,
    sawGenerating: Boolean(sendRes.is_generating),
    idleConfirmTicks: 0,
    seenToolCount: 0,
    lastCheckedAt: Date.now(),
    goal: syncedGoal,
  };
  inFlightRuns.set(nativeTid, nativeRun);
  return false;
}

async function finishOrAdvanceRunWithInspect(run, insp, prefs, { sidebarItems = [], restoreConvId = '', restoreTitle = '' } = {}) {
  const winTitle = stripGeminiWindowTitle(insp.window_title);
  if (run.convId && run.geminiTitle && winTitle && !titlesMatch(winTitle, run.geminiTitle, prefs.mcpPrefix)) {
    return false;
  }
  const sbItem = run.convId
    ? sidebarItems.find(i => i.conv_id === run.convId)
    : sidebarItems.find(i => i.title === winTitle);

  if (sbItem?.conv_id && !run.convId) run.convId = sbItem.conv_id;
  const latestTitle = sbItem?.title || winTitle || run.geminiTitle;
  if (latestTitle && latestTitle !== run.geminiTitle) {
    run.geminiTitle = latestTitle;
    if (isTopicThread(run.threadId)) {
      bindTopic(run.threadId, { convId: run.convId, geminiTitle: latestTitle });
      if (!isTemporaryPromptTitle(latestTitle, run.prompt)) {
        emit(run.threadId, 'gdev/titleBound', { geminiTitle: latestTitle });
      }
    }
  }
  if (insp.model_desc) run.modelLabel = cleanModelDesc(insp.model_desc);

  if (insp.has_permission_prompt && hasActionablePermissionButton(insp)) {
    const check = evaluatePermissionPrompt(insp, prefs, { isFeishuRun: true });
    if (prefs.yolo && check.trusted && hasActionableAllowButton(insp)) {
      const appRes = await runAxAsync(['approve', '--mode', 'always'], { timeoutMs: 8000 });
      if (isValidApproveResult(appRes, 'always')) {
        run.approvedCount = (run.approvedCount || 0) + 1;
        const label = check.toolName ? `${check.toolName} · ${appRes.pressed || '始终允许'}` : (appRes.pressed || '始终允许');
        emitProgressForRun(run, prefs, `已自动确认工具调用（${label}，第 ${run.approvedCount} 次）…`);
        return false;
      }
    }
    if (!run.notifiedAttention) {
      run.notifiedAttention = true;
      const detail = check.promptText ? `（${check.promptText}）` : '';
      emitProgressForRun(run, prefs, `⚠️ Gemini.app 正在等待工具授权确认${detail}，回复「允许」/「始终允许」/「拒绝」即可处理。`);
    }
    return false;
  }
  run.notifiedAttention = false;

  if (insp.is_generating) {
    run.sawGenerating = true;
    run.idleConfirmTicks = 0;
    if (run.waitingForIdle) {
      emitProgressForRun(run, prefs, `⏳ 目标对话「${latestTitle || '当前对话'}」上一轮仍在生成中，你的指令已排队等待自动发送…`);
    } else {
      emitProgressForRun(run, prefs);
    }
    return false;
  }

  if (run.waitingForIdle && run.queuedPrompt) {
    const qLock = await acquireRemoteUiLock({ ttl: 40, waitMs: 15000 });
    if (!qLock.acquired && !qLock.alreadyHeld && !qLock.unsupported) {
      emitProgressForRun(run, prefs, `⏳ 等待其他进程释放 Gemini.app 窗口锁以发送排队指令…`);
      return false;
    }
    let freshInsp = null;
    let sendRes = null;
    try {
      const curWin = stripGeminiWindowTitle((await runAxAsync(['status'], { timeoutMs: 6000 }))?.window_title);
      if (latestTitle && !titlesMatch(curWin, latestTitle, prefs.mcpPrefix)) {
        const sel = await selectChatAndVerify({ convId: run.convId, title: latestTitle }, prefs, { maxAttempts: 2 });
        if (!sel.ok) {
          emitProgressForRun(run, prefs, `⏳ 等待切回目标对话「${latestTitle}」以发送排队指令…`);
          return false;
        }
        await sleep(250);
      }
      freshInsp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
      if (freshInsp?.ok && freshInsp.is_generating) return false;
      const qGuardArgs = latestTitle ? ['--expect-title', latestTitle] : [];
      if (run.goal && !run.goal.keepModel && needsCarbonSwitch(cleanModelDesc(freshInsp?.model_desc || insp?.model_desc) || run.modelLabel)) {
        const sm = await runAxAsync(['set-model', '--model', DEFAULT_GOAL_MODEL, '--thinking', DEFAULT_GOAL_THINKING, ...qGuardArgs], { timeoutMs: 15000 });
        if (sm.ok) run.modelLabel = cleanModelDesc(sm.model_desc) || run.modelLabel;
      }
      const queuedText = run.queuedPrompt;
      sendRes = await runAxAsync(['send', '--message-stdin', '--clear', ...qGuardArgs], { stdinText: queuedText, timeoutMs: 18000 });
      if (restoreConvId && restoreConvId !== run.convId) {
        await runAxAsync(['select', '--conv-id', restoreConvId], { timeoutMs: 8000 });
      } else if (!restoreConvId && restoreTitle && latestTitle && !titlesMatch(restoreTitle, latestTitle, prefs.mcpPrefix)) {
        await runAxAsync(['select', '--match', restoreTitle], { timeoutMs: 8000 });
      }
    } finally {
      await releaseRemoteUiLock(qLock);
    }
    if (!sendRes?.ok) {
      const reason = sendRes?.blocked_by || sendRes?.error || 'unknown';
      if (reason === 'is_generating') return false;
      completeFeishuRun(run, 'failed', '', `排队指令发送失败：${reason}`);
      return true;
    }
    const baseInsp = freshInsp?.ok ? freshInsp : insp;
    run.waitingForIdle = false;
    run.queuedPrompt = '';
    run.startedAtMs = Date.now();
    run.beforeAssistantCount = Number(baseInsp.assistant_count || 0);
    run.beforeTotalRows = Number(baseInsp.total_chat_rows || 0);
    run.beforeLastHash = sha256Short(baseInsp.last_assistant_text || '');
    run.sawGenerating = Boolean(sendRes.is_generating);
    run.idleConfirmTicks = 0;
    run.seenToolCount = 0;
    run.lastCheckedAt = Date.now();
    const goalPrefix = run.goal ? '🎯 Goal v2 自闭环模式 · ' : '';
    emitProgressForRun(run, prefs, `✅ 上一轮已结束，${goalPrefix}已自动发送排队指令到「${latestTitle || 'Gemini.app'}」，云端执行中…`);
    return false;
  }

  const replyText = normalizeText(insp.last_assistant_text || '');
  const replyHash = sha256Short(replyText);
  const assistCount = Number(insp.assistant_count || 0);
  const totalRows = Number(insp.total_chat_rows || 0);

  // Never treat totalRows increase alone as completion — sending our own user prompt increments totalRows immediately!
  const assistantChanged = Boolean(
    replyText && (
      assistCount > run.beforeAssistantCount ||
      (replyHash && replyHash !== run.beforeLastHash)
    )
  );
  const tooEarlyBeforeStart = !run.sawGenerating && (Date.now() - run.startedAtMs < 5000) && assistCount <= run.beforeAssistantCount;
  const advanced = assistantChanged && !tooEarlyBeforeStart;

  if (!advanced) {
    emitProgressForRun(run, prefs);
    return false;
  }

  if (!insp.last_assistant_has_copy && run.idleConfirmTicks < 1) {
    run.idleConfirmTicks += 1;
    return false;
  }

  // Finalize real title & auto-prefix 🔧 for MCP tasks!
  let finalTitle = await waitForSettledTitle({ convId: run.convId, title: latestTitle, promptText: run.prompt }, prefs);
  if (isTemporaryPromptTitle(finalTitle, run.prompt)) {
    const cleanFallback = sanitizeFallbackTitle(finalTitle, run.prompt);
    const desired = prefs.mcpPrefix && !hasMcpPrefix(cleanFallback, prefs.mcpPrefix) ? `${normalizePrefix(prefs.mcpPrefix)}${cleanFallback}` : cleanFallback;
    if (run.convId && desired) {
      const rn = await runAxAsync(['rename', '--conv-id', run.convId, '--title-stdin'], { stdinText: desired, timeoutMs: 12000 });
      if (rn?.ok) finalTitle = desired;
    } else {
      finalTitle = desired;
    }
  }
  const mcpTriggered = Boolean(
    run.isMcpRun ||
    hasMcpPrefix(finalTitle, prefs.mcpPrefix) ||
    readRecentMcpEvents(run.startedAtMs - 5000, { includeList: true }).length > 0
  );
  if (mcpTriggered && prefs.mcpPrefix && finalTitle && !isTemporaryPromptTitle(finalTitle, run.prompt) && !hasMcpPrefix(finalTitle, prefs.mcpPrefix)) {
    finalTitle = await ensureMcpPrefixInApp(
      { convId: run.convId, title: finalTitle, restoreConvId, restoreTitle },
      prefs
    );
    run.geminiTitle = finalTitle;
  }

  recordChatBaseline({ convId: run.convId, title: finalTitle }, insp, { isMcp: mcpTriggered });

  // Goal v2 self-closing state machine (zero extra API tokens, disk-persisted!)
  if (run.goal && !run.interrupted) {
    const pendingSteers = Array.isArray(run.queuedSteers) && run.queuedSteers.length ? run.queuedSteers.splice(0) : [];
    const toolsThisTurn = countToolsForTurn(run.startedAtMs, prefs);
    const liveModel = cleanModelDesc(insp.model_desc) || run.modelLabel || '';
    const decision = evaluateGoalTurn(run.goal, {
      replyText,
      toolsThisTurn,
      modelLabel: liveModel,
      pendingSteers,
      now: Date.now(),
    });
    return await applyGoalDecision({
      run,
      goal: run.goal,
      decision,
      replyText,
      replyHash,
      assistCount,
      totalRows,
      convId: run.convId,
      finalTitle,
      modelLabel: liveModel,
      prefs,
      toolsThisTurn,
      pendingSteers,
      restoreConvId,
      restoreTitle,
      boundThreadId: isTopicThread(run.threadId) ? run.threadId : findBoundThread({ convId: run.convId, title: finalTitle }, prefs.mcpPrefix),
      rawUserPrompt: run.prompt,
    });
  }

  if (Array.isArray(run.queuedSteers) && run.queuedSteers.length > 0 && !run.interrupted) {
    const steerText = run.queuedSteers.splice(0).join('\n\n');
    recordDeliveredHash(replyText);
    saveStore();
    emitProgressForRun(
      run,
      prefs,
      `📝 本轮已完成，正在自动发送你排队的补充要求…\n> 上一轮摘要：${compactOneLine(replyText, 140)}`
    );
    const sLock = await acquireRemoteUiLock({ ttl: 35, waitMs: 15000 });
    if (!sLock.acquired && !sLock.alreadyHeld && !sLock.unsupported) {
      completeFeishuRun(run, 'completed', `${replyText}\n\n---\n⚠️ 自动续发补充要求时 Gemini.app 正被其他进程占用（${sLock.lockedBy}），请手动重发补充要求。`);
      return true;
    }
    let sendRes = null;
    try {
      const curWin = stripGeminiWindowTitle((await runAxAsync(['status'], { timeoutMs: 6000 }))?.window_title);
      if (finalTitle && !titlesMatch(curWin, finalTitle, prefs.mcpPrefix)) {
        const sel = await selectChatAndVerify({ convId: run.convId, title: finalTitle }, prefs, { maxAttempts: 2 });
        if (!sel.ok) {
          completeFeishuRun(run, 'completed', `${replyText}\n\n---\n⚠️ 自动续发补充要求时切换对话失败（${sel.error}），请手动重发补充要求。`);
          return true;
        }
        await sleep(250);
      }
      const steerGuardArgs = finalTitle ? ['--expect-title', finalTitle] : [];
      sendRes = await runAxAsync(['send', '--message-stdin', '--clear', ...steerGuardArgs], { stdinText: steerText, timeoutMs: 18000 });
      if (restoreConvId && restoreConvId !== run.convId) {
        await runAxAsync(['select', '--conv-id', restoreConvId], { timeoutMs: 8000 });
      } else if (!restoreConvId && restoreTitle && finalTitle && !titlesMatch(restoreTitle, finalTitle, prefs.mcpPrefix)) {
        await runAxAsync(['select', '--match', restoreTitle], { timeoutMs: 8000 });
      }
    } finally {
      await releaseRemoteUiLock(sLock);
    }
    if (!sendRes?.ok) {
      const reason = sendRes?.blocked_by || sendRes?.error || 'send_failed';
      completeFeishuRun(run, 'completed', `${replyText}\n\n---\n⚠️ 自动续发补充要求失败（${reason}），请稍后重发。`);
      return true;
    }
    run.startedAtMs = Date.now();
    run.beforeAssistantCount = assistCount;
    run.beforeTotalRows = totalRows;
    run.beforeLastHash = replyHash;
    run.sawGenerating = Boolean(sendRes.is_generating);
    run.idleConfirmTicks = 0;
    run.seenToolCount = 0;
    run.lastCheckedAt = Date.now();
    return false;
  }

  completeFeishuRun(run, 'completed', replyText);
  return true;
}

function detectMcpUsageForNative({ convId = '', title = '' }, insp, prefs, turnStartMs) {
  if (hasMcpPrefix(title, prefs.mcpPrefix)) return { isMcp: true, reason: 'prefix' };
  if (findBoundThread({ convId, title }, prefs.mcpPrefix)) return { isMcp: true, reason: 'bound_topic' };
  const seen = getSeenRecord(convId, title);
  if (seen?.isMcp) return { isMcp: true, reason: 'previously_mcp' };
  const serverName = String(prefs.server || '').trim();
  const userText = String(insp?.last_user_text || '').trim();
  if (/^\/goal\s+/i.test(userText) || /^\[Goal 自主推进模式\b/.test(userText)) {
    return { isMcp: true, reason: 'goal_command' };
  }
  if (serverName && (userText.toLowerCase().includes(serverName.toLowerCase()) || String(title || '').toLowerCase().includes(serverName.toLowerCase()))) {
    return { isMcp: true, reason: 'prompt_mention' };
  }
  const windowStart = Math.max(Date.now() - 10 * 60_000, (turnStartMs || (Date.now() - 120_000)) - 15_000);
  const recentAudit = readRecentMcpEvents(windowStart, { includeList: false });
  if (recentAudit.length > 0) return { isMcp: true, reason: 'audit_log' };
  return { isMcp: false, reason: 'casual_chat' };
}

function markBgRunning(convId, title, lastPeekAt = 0) {
  const key = chatKey(convId, title);
  if (!key) return;
  const existing = bgRunningByKey.get(key);
  if (existing) {
    if (convId) existing.convId = convId;
    if (title) existing.title = title;
    if (lastPeekAt) existing.lastPeekAt = lastPeekAt;
  } else {
    bgRunningByKey.set(key, { convId, title, addedAt: Date.now(), lastPeekAt });
  }
}

async function checkNativeCompletionForChat({ convId = '', title = '' }, insp, prefs, { restoreConvId = '', restoreTitle = '' } = {}) {
  const key = chatKey(convId, title);
  if (!key || !insp?.ok) return;
  const now = Date.now();
  if (insp.is_generating) {
    markBgRunning(convId, title, now);
    return;
  }
  const replyText = normalizeText(insp.last_assistant_text || '');
  const replyHash = sha256Short(replyText);
  const prev = getSeenRecord(convId, title);

  if (!replyText || !insp.last_assistant_has_copy) {
    const entry = bgRunningByKey.get(key);
    if (!entry) markBgRunning(convId, title, now);
    else if (now - entry.addedAt > 12 * 60_000) bgRunningByKey.delete(key);
    else entry.lastPeekAt = now;
    return;
  }

  const assistCount = Number(insp.assistant_count || 0);
  const totalRows = Number(insp.total_chat_rows || 0);
  const rowsRegressed = Boolean(
    prev && (
      (prev.totalChatRows && totalRows < prev.totalChatRows) ||
      (!prev.totalChatRows && prev.assistantCount && assistCount < prev.assistantCount) ||
      (prev.totalChatRows && totalRows === prev.totalChatRows && prev.assistantCount && assistCount < prev.assistantCount)
    )
  );
  if (rowsRegressed) {
    // Scrolled-up / NSTableView-virtualized viewport or still-hydrating switch omits bottom rows.
    // Keep bgRunningByKey for a few retries instead of permanently dropping a completed background turn.
    const entry = bgRunningByKey.get(key);
    if (entry) {
      entry.regressRetries = (entry.regressRetries || 0) + 1;
      entry.lastPeekAt = now;
      if (entry.regressRetries >= 4 || now - entry.addedAt > 12 * 60_000) {
        bgRunningByKey.delete(key);
      }
    }
    return;
  }

  const bgEntry = bgRunningByKey.get(key);
  const turnStartMs = bgEntry?.addedAt || (now - 120_000);
  const isDupHash = Boolean(replyHash && (prev?.lastAssistantHash === replyHash || wasRecentlyDelivered(replyHash)));

  bgRunningByKey.delete(key);
  attentionAlerted.delete(key);

  if (isDupHash) {
    recordChatBaseline({ convId, title }, insp);
    return;
  }

  const mcpCheck = detectMcpUsageForNative({ convId, title }, insp, prefs, turnStartMs);
  const rawUserForTitle = String(insp.last_user_text || '').trim();
  let finalTitle = await waitForSettledTitle({ convId, title, promptText: rawUserForTitle }, prefs);
  if (isTemporaryPromptTitle(finalTitle, rawUserForTitle)) {
    const cleanFallback = sanitizeFallbackTitle(finalTitle, rawUserForTitle);
    const desired = mcpCheck.isMcp && prefs.mcpPrefix && !hasMcpPrefix(cleanFallback, prefs.mcpPrefix)
      ? `${normalizePrefix(prefs.mcpPrefix)}${cleanFallback}`
      : cleanFallback;
    if (convId && desired) {
      const rn = await runAxAsync(['rename', '--conv-id', convId, '--title-stdin'], { stdinText: desired, timeoutMs: 12000 });
      if (restoreConvId && restoreConvId !== convId) {
        await runAxAsync(['select', '--conv-id', restoreConvId], { timeoutMs: 8000 });
      }
      finalTitle = rn?.ok ? desired : desired;
    } else {
      finalTitle = desired;
    }
  }

  // Auto-add 🔧 prefix in Gemini.app sidebar for MCP tasks!
  if (mcpCheck.isMcp && prefs.mcpPrefix && finalTitle && !hasMcpPrefix(finalTitle, prefs.mcpPrefix)) {
    finalTitle = await ensureMcpPrefixInApp(
      { convId, title: finalTitle, restoreConvId, restoreTitle },
      prefs
    );
  }

  recordChatBaseline({ convId, title: finalTitle }, insp, { isMcp: mcpCheck.isMcp });

  // Filter: in 'mcp' mode (default), casual everyday Q&A chats do NOT push into Gemini 话题群!
  if (prefs.nativeSyncMode === 'off') return;
  if (prefs.nativeSyncMode === 'mcp' && !mcpCheck.isMcp) {
    return;
  }

  recordDeliveredHash(replyText);
  saveStore();

  const boundThreadId = findBoundThread({ convId, title: finalTitle }, prefs.mcpPrefix);
  const rawUserPrompt = String(insp.last_user_text || '').trim();

  // Goal v2 native takeover & post-restart recovery (disk-persisted!)
  if (!findRunForChat(convId, finalTitle)) {
    let activeGoal = findPersistedGoal({ convId, title: finalTitle, threadId: boundThreadId }, prefs.mcpPrefix);
    if (activeGoal && activeGoal.status !== 'running' && activeGoal.status !== 'reviewing') {
      activeGoal = null;
    }
    if (!activeGoal && /^\/goal\s+/i.test(rawUserPrompt)) {
      const parsed = parseGoalCommand(rawUserPrompt.slice('/goal'.length).trim());
      if (parsed.subcommand === 'start' && parsed.goalText) {
        activeGoal = createGoalRecord({
          convId,
          geminiTitle: finalTitle,
          threadId: boundThreadId,
          goalText: parsed.goalText,
          checkCmd: parsed.checkCmd,
          reviewEnabled: parsed.reviewEnabled,
          keepModel: parsed.keepModel,
          maxContinuations: parsed.maxContinuations,
          now: turnStartMs,
        });
        upsertPersistedGoal(activeGoal);
      }
    }
    if (activeGoal) {
      const toolsThisTurn = countToolsForTurn(turnStartMs, prefs);
      const liveModel = cleanModelDesc(insp.model_desc);
      const decision = evaluateGoalTurn(activeGoal, {
        replyText,
        toolsThisTurn,
        modelLabel: liveModel,
        now,
      });
      await applyGoalDecision({
        run: null,
        goal: activeGoal,
        decision,
        replyText,
        replyHash,
        assistCount,
        totalRows,
        convId,
        finalTitle,
        modelLabel: liveModel,
        prefs,
        toolsThisTurn,
        pendingSteers: [],
        restoreConvId,
        restoreTitle,
        boundThreadId,
        rawUserPrompt,
      });
      return;
    }
  }

  enqueueNativeEvent({
    id: `gdev-evt-${now}-${randomBytes(3).toString('hex')}`,
    type: 'reply',
    threadId: boundThreadId,
    convId,
    geminiTitle: finalTitle,
    modelLabel: cleanModelDesc(insp.model_desc),
    userPrompt: compactOneLine(insp.last_user_text || '', 120),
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
  if (!hasAppRuns && prefs.nativeSyncMode === 'off' && !prefs.yolo) return;

  monitorRunning = true;
  try {
    await withUiLock(async () => {
      const st = await runAxAsync(['status'], { timeoutMs: 15000 });
      if (!st || !st.ok || !st.ax_trusted || !st.app_found) {
        consecutiveAxErrors++;
        return;
      }
      consecutiveAxErrors = 0;
      if (st.ui_lock_holder && st.ui_lock_holder !== RELAY_LOCK_OWNER) {
        return;
      }

      const sb = await runAxAsync(['sidebar'], { timeoutMs: 15000 });
      const sidebarItems = sb?.ok && Array.isArray(sb.items) ? sb.items : [];
      const activeTitle = stripGeminiWindowTitle(st.window_title);
      const activeSbItem = sidebarItems.find(i => i.title === activeTitle) || null;
      const activeConvId = activeSbItem?.conv_id || '';
      const activeKey = chatKey(activeConvId, activeTitle);
      const knownConvSet = new Set(store.knownConvIds);
      const knownTitleSet = new Set(store.knownSidebarTitles);
      const now = Date.now();

      // 0. Resolve any pending convId Feishu run
      const pendingRun = findPendingConvRun();
      if (pendingRun && sidebarItems[0]) {
        const top = sidebarItems[0];
        if ((top.conv_id && !(pendingRun.prevConvIds || new Set()).has(top.conv_id)) || (!top.conv_id && top.title && !(pendingRun.prevTopTitles || []).includes(top.title))) {
          pendingRun.convId = top.conv_id || '';
          pendingRun.geminiTitle = top.title || '';
          pendingRun.awaitingNewConv = false;
          if (isTopicThread(pendingRun.threadId)) {
            bindTopic(pendingRun.threadId, { convId: pendingRun.convId, geminiTitle: pendingRun.geminiTitle });
          }
          if (pendingRun.goal) {
            pendingRun.goal.convId = pendingRun.convId;
            pendingRun.goal.geminiTitle = pendingRun.geminiTitle;
            upsertPersistedGoal(pendingRun.goal);
          }
        }
      }

      // 1. Active window first (zero window switch!)
      const activeRun = findRunForChat(activeConvId, activeTitle) || (!activeTitle && pendingRun ? pendingRun : null);
      if (activeRun) {
        if (activeRun.checkingGoal) {
          // Local --check command is running asynchronously outside uiLock
        } else if (st.has_permission_prompt || !st.is_generating) {
          const insp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
          if (insp?.ok) await finishOrAdvanceRunWithInspect(activeRun, insp, prefs, { sidebarItems });
        } else {
          activeRun.sawGenerating = true;
          emitProgressForRun(activeRun, prefs);
        }
      } else if (st.has_permission_prompt || (prefs.nativeSyncMode !== 'off' && activeKey)) {
        const keyForPerm = activeKey || '__active__';
        let activePermHandled = false;
        if (st.has_permission_prompt) {
          const insp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
          if (insp?.ok && hasActionablePermissionButton(insp)) {
            activePermHandled = true;
            const check = evaluatePermissionPrompt(insp, prefs, { isFeishuRun: false });
            const apState = autoApproveState.get(keyForPerm) || { lastAt: 0, failCount: 0 };
            const failNow = now - apState.lastAt > 30_000 ? 0 : (apState.failCount || 0);
            let autoHandled = false;

            if (prefs.yolo && check.trusted && hasActionableAllowButton(insp) && failNow < 3 && now - apState.lastAt >= 1800) {
              const appRes = await runAxAsync(['approve', '--mode', 'always'], { timeoutMs: 8000 });
              if (isValidApproveResult(appRes, 'always')) {
                autoApproveState.set(keyForPerm, { lastAt: now, failCount: 0 });
                autoHandled = true;
                attentionAlerted.delete(keyForPerm);
                if (activeKey) markBgRunning(activeConvId, activeTitle, now);
              } else {
                autoApproveState.set(keyForPerm, { lastAt: now, failCount: failNow + 1 });
              }
            }

            if (!autoHandled && prefs.nativeSyncMode !== 'off' && activeKey && (!attentionAlerted.has(activeKey) || now - attentionAlerted.get(activeKey) > 120_000)) {
              attentionAlerted.set(activeKey, now);
              const detail = check.promptText ? `（${check.promptText}）` : '';
              enqueueNativeEvent({
                id: `gdev-attn-${now}-${randomBytes(3).toString('hex')}`,
                type: 'attention',
                threadId: findBoundThread({ convId: activeConvId, title: activeTitle }, prefs.mcpPrefix),
                convId: activeConvId,
                geminiTitle: activeTitle,
                modelLabel: cleanModelDesc(st.model_desc),
                userPrompt: '',
                answer: `⚠️ Gemini.app 正在等待工具授权确认${detail}。直接在本话题回复「允许」「始终允许」或「拒绝」即可远程确认。`,
                createdAt: now,
              });
            }
          } else {
            autoApproveState.delete(keyForPerm);
          }
        }
        if (!activePermHandled && prefs.nativeSyncMode !== 'off' && activeKey) {
        autoApproveState.delete(activeKey);
        const prev = getSeenRecord(activeConvId, activeTitle);
        const assistCount = Number(st.assistant_count || 0);
        const totalRows = Number(st.total_chat_rows || 0);
        if (st.is_generating) {
          markBgRunning(activeConvId, activeTitle, now);
        } else {
          const isBrandNewActive = activeConvId
            ? (!knownConvSet.has(activeConvId) && knownConvSet.size > 0)
            : (!knownTitleSet.has(activeTitle) && knownTitleSet.size > 0);
          const advanced = Boolean(
            bgRunningByKey.has(activeKey) ||
            (prev && (assistCount > (prev.assistantCount || 0) || totalRows > (prev.totalChatRows || 0))) ||
            (!prev && assistCount >= 1 && (isBrandNewActive || store.lastActiveKey === ''))
          );
          if (advanced) {
            const insp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
            if (insp?.ok) await checkNativeCompletionForChat({ convId: activeConvId, title: activeTitle }, insp, prefs);
          } else if (!prev) {
            const insp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
            const knownMcp = hasMcpPrefix(activeTitle, prefs.mcpPrefix) || Boolean(findBoundThread({ convId: activeConvId, title: activeTitle }, prefs.mcpPrefix));
            if (insp?.ok && !insp.is_generating) recordChatBaseline({ convId: activeConvId, title: activeTitle }, insp, { isMcp: knownMcp });
          }
        }
        }
      }

      // 2. All other sidebar items (background Feishu runs + background Web/App tasks)
      const prevOrder = store.prevSidebarOrder || [];
      const peekCandidates = [];

      for (const item of sidebarItems.slice(0, 20)) {
        const cid = item.conv_id || '';
        const title = item.title || '';
        const key = chatKey(cid, title);
        if (!key || key === activeKey) continue;

        const bgRun = findRunForChat(cid, title);
        if (bgRun) {
          if (bgRun.checkingGoal) continue;
          if (item.status === 'running') {
            bgRun.sawGenerating = true;
            emitProgressForRun(bgRun, prefs);
          } else if (item.status === 'needs_attention') {
            peekCandidates.push({ kind: 'feishu-attn', convId: cid, title, run: bgRun });
          } else if (item.status === 'completed' || ((bgRun.sawGenerating || bgRun.waitingForIdle) && item.status === 'idle') || now - (bgRun.lastCheckedAt || 0) >= 20_000) {
            bgRun.lastCheckedAt = now;
            peekCandidates.push({ kind: 'feishu-check', convId: cid, title, run: bgRun });
          }
          continue;
        }

        if (prefs.nativeSyncMode === 'off' && !prefs.yolo) continue;

        if (item.status === 'running') {
          if (prefs.nativeSyncMode !== 'off') markBgRunning(cid, title);
          continue;
        }
        if (item.status === 'needs_attention') {
          const apState = autoApproveState.get(key) || { lastAt: 0, failCount: 0 };
          const failNow = now - apState.lastAt > 30_000 ? 0 : (apState.failCount || 0);
          if (prefs.yolo && failNow < 3) {
            if (now - apState.lastAt >= 2000) {
              peekCandidates.push({ kind: 'native-attn', convId: cid, title, key });
            }
          } else if (prefs.nativeSyncMode !== 'off' && (!attentionAlerted.has(key) || now - attentionAlerted.get(key) > 120_000)) {
            attentionAlerted.set(key, now);
            enqueueNativeEvent({
              id: `gdev-attn-${now}-${randomBytes(3).toString('hex')}`,
              type: 'attention',
              threadId: findBoundThread({ convId: cid, title }, prefs.mcpPrefix),
              convId: cid,
              geminiTitle: title,
              modelLabel: '',
              userPrompt: '',
              answer: '⚠️ 后台任务正在等待工具授权确认。直接在本话题回复「允许」「始终允许」或「拒绝」即可远程确认。',
              createdAt: now,
            });
          }
          continue;
        }
        if (prefs.nativeSyncMode === 'off') continue;

        const prevIdx = prevOrder.indexOf(key);
        const isBrandNewTop = cid
          ? (!knownConvSet.has(cid) && item.index <= 5 && knownConvSet.size > 0)
          : (!knownTitleSet.has(title) && item.index <= 5 && knownTitleSet.size > 0);
        const jumpedToTop = item.index === 1 && prevIdx >= 1;
        const bgEntry = bgRunningByKey.get(key);
        const finishedFromBg = Boolean(bgEntry && item.status === 'idle' && now - (bgEntry.lastPeekAt || 0) >= 15_000);
        const markedCompleted = item.status === 'completed';
        const persistedGoal = findPersistedGoal({ convId: cid, title }, prefs.mcpPrefix);
        const persistedGoalActive = Boolean(persistedGoal && (persistedGoal.status === 'running' || persistedGoal.status === 'reviewing'));
        const needsPersistedGoalCheck = persistedGoalActive && now - (goalPollAt.get(persistedGoal.id) || 0) >= 15_000;
        if (needsPersistedGoalCheck) goalPollAt.set(persistedGoal.id, now);

        if (markedCompleted || finishedFromBg || isBrandNewTop || jumpedToTop || needsPersistedGoalCheck) {
          peekCandidates.push({ kind: 'native-check', convId: cid, title });
        }
      }

      if (peekCandidates.length > 0) {
        for (const cand of peekCandidates.slice(0, 2)) {
          if (cand.kind === 'feishu-attn') {
            const approveMode = prefs.yolo ? 'always' : null;
            const res = await safePeekChat(
              { convId: cand.convId, title: cand.title },
              { restoreConvId: activeConvId, restoreTitle: activeTitle },
              { approveMode, approveIfTrusted: true, prefs, isFeishuRun: true }
            );
            if (res.ok && res.inspect) {
              if (res.approved) {
                cand.run.approvedCount = (cand.run.approvedCount || 0) + 1;
                const label = res.approved.toolName ? `${res.approved.toolName} · ${res.approved.pressed || '始终允许'}` : (res.approved.pressed || '始终允许');
                emitProgressForRun(cand.run, prefs, `后台任务已自动确认工具调用（${label}，第 ${cand.run.approvedCount} 次）…`);
              } else {
                await finishOrAdvanceRunWithInspect(cand.run, res.inspect, prefs, { sidebarItems, restoreConvId: activeConvId, restoreTitle: activeTitle });
              }
            }
          } else if (cand.kind === 'native-attn') {
            const apState = autoApproveState.get(cand.key) || { lastAt: 0, failCount: 0 };
            const failNow = now - apState.lastAt > 30_000 ? 0 : (apState.failCount || 0);
            const res = await safePeekChat(
              { convId: cand.convId, title: cand.title },
              { restoreConvId: activeConvId, restoreTitle: activeTitle },
              { approveMode: 'always', approveIfTrusted: true, prefs, isFeishuRun: false }
            );
            if (res.approved) {
              autoApproveState.set(cand.key, { lastAt: now, failCount: 0 });
              attentionAlerted.delete(cand.key);
              markBgRunning(cand.convId, cand.title, now);
            } else if (res.skipped === 'user_typing') {
              // User is actively typing in another chat; defer peek without counting as failure or alerting
              autoApproveState.set(cand.key, { lastAt: now, failCount: failNow });
            } else {
              const nextFail = res.untrustedPrompt ? 3 : (failNow + 1);
              autoApproveState.set(cand.key, { lastAt: now, failCount: nextFail });
              if ((res.untrustedPrompt || nextFail >= 3) && prefs.nativeSyncMode !== 'off' && (!attentionAlerted.has(cand.key) || now - attentionAlerted.get(cand.key) > 120_000)) {
              attentionAlerted.set(cand.key, now);
              const detail = res.untrustedPrompt?.promptText ? `（${res.untrustedPrompt.promptText}）` : '';
              enqueueNativeEvent({
                id: `gdev-attn-${now}-${randomBytes(3).toString('hex')}`,
                type: 'attention',
                threadId: findBoundThread({ convId: cand.convId, title: cand.title }, prefs.mcpPrefix),
                convId: cand.convId,
                geminiTitle: cand.title,
                modelLabel: '',
                userPrompt: '',
                answer: `⚠️ 后台任务正在等待工具授权确认${detail}。直接在本话题回复「允许」「始终允许」或「拒绝」即可远程确认。`,
                createdAt: now,
              });
              }
            }
          } else if (cand.kind === 'feishu-check') {
            const res = await safePeekChat(
              { convId: cand.convId, title: cand.title },
              { restoreConvId: activeConvId, restoreTitle: activeTitle }
            );
            if (res.ok && res.inspect) {
              await finishOrAdvanceRunWithInspect(cand.run, res.inspect, prefs, { sidebarItems, restoreConvId: activeConvId, restoreTitle: activeTitle });
            }
          } else if (cand.kind === 'native-check') {
            const res = await safePeekChat(
              { convId: cand.convId, title: cand.title },
              { restoreConvId: activeConvId, restoreTitle: activeTitle }
            );
            if (res.ok && res.inspect) {
              await checkNativeCompletionForChat(
                { convId: cand.convId, title: res.landedTitle || cand.title },
                res.inspect,
                prefs,
                { restoreConvId: activeConvId, restoreTitle: activeTitle }
              );
            }
          }
        }
      }

      // 3. Per-run timeout
      const timeoutMs = Math.max(60, Number(prefs.timeoutSec) || DEFAULT_TIMEOUT_SEC) * 1000;
      for (const run of [...inFlightRuns.values()]) {
        if (run.backend !== 'app' || run.checkingGoal) continue;
        if (now - run.startedAtMs > timeoutMs) {
          completeFeishuRun(
            run,
            'failed',
            '',
            `等待 Gemini 回复超时（>${Math.round(timeoutMs / 1000)}s，任务：${run.geminiTitle || '新对话'}）。云端若稍后完成仍会自动同步回复。`
          );
        }
      }

      // 4. Update sidebar baselines
      if (sidebarItems.length > 0) {
        for (const it of sidebarItems) {
          if (it.conv_id) knownConvSet.add(it.conv_id);
          if (it.title) knownTitleSet.add(it.title);
        }
        store.knownConvIds = [...knownConvSet].slice(-150);
        store.knownSidebarTitles = [...knownTitleSet].slice(-150);
        store.prevSidebarOrder = sidebarItems.slice(0, 25).map(i => chatKey(i.conv_id, i.title));
      }
      if (activeKey) store.lastActiveKey = activeKey;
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
  const busy = inFlightRuns.size > 0 || bgRunningByKey.size > 0;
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
  if (store.knownConvIds.length > 0 || Object.keys(store.seenByKey).length > 0) return;
  await withUiLock(async () => {
    const st = await runAxAsync(['status'], { timeoutMs: 8000 });
    const sb = await runAxAsync(['sidebar'], { timeoutMs: 8000 });
    const items = sb?.ok && Array.isArray(sb.items) ? sb.items : [];
    if (items.length) {
      const kc = new Set(store.knownConvIds);
      const kt = new Set(store.knownSidebarTitles);
      for (const it of items) {
        if (it.conv_id) kc.add(it.conv_id);
        if (it.title) kt.add(it.title);
      }
      store.knownConvIds = [...kc].slice(-150);
      store.knownSidebarTitles = [...kt].slice(-150);
      store.prevSidebarOrder = items.slice(0, 25).map(i => chatKey(i.conv_id, i.title));
    }
    if (st?.ok && st.ax_trusted && st.app_found) {
      const activeTitle = stripGeminiWindowTitle(st.window_title);
      const activeSb = items.find(i => i.title === activeTitle);
      const activeConvId = activeSb?.conv_id || '';
      if (activeTitle || activeConvId) {
        store.lastActiveKey = chatKey(activeConvId, activeTitle);
        const insp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
        if (insp?.ok && !insp.is_generating) {
          recordChatBaseline({ convId: activeConvId, title: activeTitle }, insp);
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

  // Approval shortcuts inside topic
  const approveMatch = trimmed.match(/^(?:\/approve(?:\s+(once|always|deny))?|允许一次|允许|始终允许|拒绝)$/i);
  if (approveMatch) {
    let mode = 'once';
    if (/始终允许|always/i.test(trimmed)) mode = 'always';
    else if (/拒绝|deny/i.test(trimmed)) mode = 'deny';
    const bound = isTopicThread(threadId) ? store.bindings[threadId] : null;
    const res = await withUiLock(async () => {
      const st = await runAxAsync(['status'], { timeoutMs: 6000 });
      const activeTitle = stripGeminiWindowTitle(st?.window_title);
      if (bound && (bound.convId || (bound.geminiTitle && bound.geminiTitle !== activeTitle))) {
        return await safePeekChat({ convId: bound.convId, title: bound.geminiTitle }, { restoreTitle: activeTitle }, { approveMode: mode });
      }
      const appRes = await runAxAsync(['approve', '--mode', mode], { timeoutMs: 8000 });
      return { ok: appRes.ok, approved: appRes };
    });
    if (res?.approved?.ok) {
      if (bound) attentionAlerted.delete(chatKey(bound.convId, bound.geminiTitle));
      return completeFeishuRun(run, 'completed', `✅ 已在原生 Gemini.app 执行授权操作（${mode}：${res.approved.pressed || res.approved.clicked || 'ok'}）。`, null, { isSlashCommand: true });
    }
    return completeFeishuRun(run, 'completed', `未找到可点击的授权按钮（${res?.approved?.error || res?.skipped || 'none'}）。`, null, { isSlashCommand: true });
  }

  let goalResumedAutomatically = false;
  if (trimmed === '/goal' || trimmed.startsWith('/goal ')) {
    const arg = trimmed.slice('/goal'.length).trim();
    const parsedGoal = parseGoalCommand(arg);
    const bound = isTopicThread(threadId) ? store.bindings[threadId] : null;

    if (parsedGoal.subcommand === 'stop') {
      const targetRun = (bound ? findRunForChat(bound.convId, bound.geminiTitle) : null) || [...inFlightRuns.values()].find(r => r.goal && r.isNativeGoal);
      const persisted = findPersistedGoal({ convId: bound?.convId, title: bound?.geminiTitle, threadId }, prefs.mcpPrefix)
        || (targetRun?.goal ? findPersistedGoal(targetRun.goal, prefs.mcpPrefix) : null)
        || (!isTopicThread(threadId) ? listAllActiveGoals()[0] : null);
      if (!targetRun && !persisted) {
        return completeFeishuRun(run, 'completed', '当前没有运行中或暂停待恢复的 Goal 任务。', null, { isSlashCommand: true });
      }
      if (targetRun) {
        targetRun.interrupted = true;
        try { targetRun.checkChild?.kill('SIGTERM'); } catch {}
        if (targetRun.goal) removePersistedGoal(targetRun.goal);
        completeFeishuRun(targetRun, 'interrupted', `⏹ 已停止 Goal 任务（${targetRun.geminiTitle || '当前对话'}）。`);
      }
      if (persisted) {
        removePersistedGoal(persisted);
      }
      const stoppedTitle = targetRun?.geminiTitle || persisted?.geminiTitle || '当前对话';
      return completeFeishuRun(run, 'completed', `⏹ 已停止「${stoppedTitle}」的 Goal 任务。`, null, { isSlashCommand: true });
    }

    if (parsedGoal.subcommand === 'status') {
      return completeFeishuRun(run, 'completed', formatGoalStatusList(listAllActiveGoals()), null, { isSlashCommand: true });
    }

    if (parsedGoal.subcommand === 'resume') {
      const paused = findPersistedGoal({ convId: bound?.convId, title: bound?.geminiTitle, threadId }, prefs.mcpPrefix)
        || (!isTopicThread(threadId) ? listAllActiveGoals().find(g => g.status === 'waiting_user') : null);
      if (!paused) {
        return completeFeishuRun(run, 'completed', '当前话题没有暂停待恢复的 Goal 任务。请直接发 `/goal <目标>` 启动新任务。', null, { isSlashCommand: true });
      }
      const resumed = resumeGoalRecord(paused, { now: Date.now(), note: parsedGoal.note });
      run.goal = resumed;
      goalResumedAutomatically = true;
      promptText = buildGoalContinuePrompt(resumed, { kind: 'user_resume', userFollowup: parsedGoal.note });
    } else {
      if (!parsedGoal.goalText) {
        return completeFeishuRun(run, 'completed', '请提供 Goal 目标描述，例如：`/goal 修复测试失败并验证全部单测通过`', null, { isSlashCommand: true });
      }
      run.goal = createGoalRecord({
        convId: bound?.convId || '',
        geminiTitle: bound?.geminiTitle || '',
        threadId: isTopicThread(threadId) ? threadId : '',
        goalText: parsedGoal.goalText,
        checkCmd: parsedGoal.checkCmd,
        reviewEnabled: parsedGoal.reviewEnabled,
        keepModel: parsedGoal.keepModel,
        maxContinuations: parsedGoal.maxContinuations,
        now: Date.now(),
      });
      promptText = buildGoalInitialPrompt(run.goal);
    }
  }

  if (trimmed === '/gstatus' || trimmed === '/ghelp') {
    return completeFeishuRun(run, 'completed', await formatStatus(prefs, threadId), null, { isSlashCommand: true });
  }
  if (trimmed === '/gsessions' || trimmed === '/gls' || trimmed === '/glist' || /^\/g(?:sessions|ls|list)\s+mcp$/i.test(trimmed)) {
    const mcpOnly = /\bmcp$/i.test(trimmed);
    const { backend, axStatus } = await resolveLiveBackendAsync(prefs);
    if (backend === 'app' && axStatus?.ok) {
      const sb = await runAxAsync(['sidebar'], { timeoutMs: 8000 });
      return completeFeishuRun(run, 'completed', formatSidebarList(sb, prefs, { currentThreadId: threadId, mcpOnly }), null, { isSlashCommand: true });
    }
    const st = loadGdevState();
    return completeFeishuRun(run, 'completed', `当前为 ego 浏览器模式，已保存对话：\n${JSON.stringify(st.urls || {}, null, 2)}`, null, { isSlashCommand: true });
  }
  if (trimmed === '/prefix' || trimmed.startsWith('/prefix ')) {
    const arg = trimmed.slice('/prefix'.length).trim();
    if (!arg) {
      return completeFeishuRun(run, 'completed', `当前 MCP 侧边栏标题前缀：${prefs.mcpPrefix ? `\`${prefs.mcpPrefix.trim()}\`` : '已关闭'}\n用法：/prefix 🔧 | /prefix [MCP] | /prefix off`, null, { isSlashCommand: true });
    }
    prefs.mcpPrefix = normalizePrefix(arg);
    savePrefs(prefs);
    return completeFeishuRun(run, 'completed', prefs.mcpPrefix ? `✅ 已设置 MCP 侧边栏标题前缀为：\`${prefs.mcpPrefix.trim()}\`` : '已关闭 MCP 标题自动加前缀。', null, { isSlashCommand: true });
  }
  if (trimmed === '/sync' || trimmed.startsWith('/sync ')) {
    const arg = trimmed.slice('/sync'.length).trim().toLowerCase();
    if (!arg) {
      return completeFeishuRun(run, 'completed', `当前同步过滤模式：${prefs.nativeSyncMode}\n用法：\n- /sync mcp（推荐：仅 MCP / 飞书话题任务同步到本群，过滤日常闲聊）\n- /sync all（同步所有网页/App 对话）\n- /sync off（关闭自动同步）`, null, { isSlashCommand: true });
    }
    if (['mcp', 'on', '1', 'true', '开', '开启'].includes(arg)) {
      prefs.nativeSync = true;
      prefs.nativeSyncMode = 'mcp';
      savePrefs(prefs);
      await seedInitialSidebarBaseline();
      return completeFeishuRun(run, 'completed', '✅ 已设为「仅 MCP / 飞书任务」自动分话题同步（日常闲聊不再推送到本群）。', null, { isSlashCommand: true });
    }
    if (['all', '全部'].includes(arg)) {
      prefs.nativeSync = true;
      prefs.nativeSyncMode = 'all';
      savePrefs(prefs);
      await seedInitialSidebarBaseline();
      return completeFeishuRun(run, 'completed', '✅ 已设为「全部网页/App 对话」自动分话题同步。', null, { isSlashCommand: true });
    }
    if (['off', '0', 'false', '关', '关闭'].includes(arg)) {
      prefs.nativeSync = false;
      prefs.nativeSyncMode = 'off';
      savePrefs(prefs);
      return completeFeishuRun(run, 'completed', '已关闭网页/App 自动同步（仅回复飞书内主动发出的话题指令）。', null, { isSlashCommand: true });
    }
    return completeFeishuRun(run, 'completed', '用法：/sync mcp | /sync all | /sync off', null, { isSlashCommand: true });
  }
  if (trimmed === '/timeout' || trimmed.startsWith('/timeout ')) {
    const raw = trimmed.slice('/timeout'.length).trim();
    if (!raw) return completeFeishuRun(run, 'completed', `当前单轮超时上限：${prefs.timeoutSec || DEFAULT_TIMEOUT_SEC}s\n用法：/timeout <秒>（范围 60–3600）`, null, { isSlashCommand: true });
    const sec = Number(raw);
    if (!Number.isFinite(sec) || sec < 60 || sec > 3600) return completeFeishuRun(run, 'completed', '超时范围需在 60 到 3600 秒之间，例如：/timeout 600', null, { isSlashCommand: true });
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
    if (!['auto', 'app', 'ego'].includes(b)) return completeFeishuRun(run, 'completed', '无效后端，可选：auto / app / ego', null, { isSlashCommand: true });
    prefs.backend = b;
    savePrefs(prefs);
    const { backend, axStatus } = await resolveLiveBackendAsync(prefs);
    return completeFeishuRun(run, 'completed', `已设置后端偏好为 ${b}（当前生效：${backend}${axStatus?.ok ? `，${axStatus.window_title}` : ''}）。`, null, { isSlashCommand: true });
  }
  if (trimmed === '/url') {
    const { backend, axStatus } = await resolveLiveBackendAsync(prefs);
    if (backend === 'app' && axStatus?.ok) {
      const bound = isTopicThread(threadId) ? store.bindings[threadId] : null;
      return completeFeishuRun(run, 'completed', `原生 Gemini.app 状态：\n- 本话题绑定：${bound?.geminiTitle || '（未绑定）'}${bound?.convId ? ` (${bound.convId})` : ''}\n- 桌面窗口：${axStatus.window_title}\n- 模型：${cleanModelDesc(axStatus.model_desc) || '-'}`, null, { isSlashCommand: true });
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
      return completeFeishuRun(run, 'completed', formatSidebarList(sb, prefs, { currentThreadId: threadId }), null, { isSlashCommand: true });
    }
    if (backend === 'app' && axStatus?.ok && raw && !isWebUrl) {
      const selRes = await withUiLock(async () => {
        const sel = /^\d+$/.test(raw)
          ? await runAxAsync(['select', '--index', raw], { timeoutMs: 8000 })
          : /^c_[a-f0-9]+$/i.test(raw)
            ? await runAxAsync(['select', '--conv-id', raw], { timeoutMs: 8000 })
            : await runAxAsync(['select', '--match', raw], { timeoutMs: 8000 });
        if (!sel.ok) return { ok: false, error: sel.error || 'not_found' };
        await sleep(400);
        const insp = await runAxAsync(['inspect'], { timeoutMs: 10000 });
        const convId = sel.selected?.conv_id || '';
        const cleanTitle = sel.selected?.title || stripGeminiWindowTitle(insp?.window_title || sel.window_title) || raw;
        if (insp?.ok && !insp.is_generating) recordChatBaseline({ convId, title: cleanTitle }, insp, { isMcp: true });
        return { ok: true, convId, cleanTitle, modelDesc: cleanModelDesc(insp?.model_desc) };
      });
      if (!selRes.ok) {
        const sb = await runAxAsync(['sidebar'], { timeoutMs: 8000 });
        return completeFeishuRun(run, 'completed', `未找到匹配的原生 Gemini.app 会话「${raw}」(${selRes.error})。\n\n${formatSidebarList(sb, prefs, { currentThreadId: threadId })}`, null, { isSlashCommand: true });
      }
      if (isTopicThread(threadId)) {
        bindTopic(threadId, { convId: selRes.convId, geminiTitle: selRes.cleanTitle });
        emit(threadId, 'gdev/titleBound', { geminiTitle: selRes.cleanTitle });
        return completeFeishuRun(run, 'completed', `✅ 本话题已绑定到原生 Gemini.app 对话：**${selRes.cleanTitle}**\n当前模型：${selRes.modelDesc || '-'}\n\n之后直接在本话题发消息即可续聊该对话（其他话题互不干扰）。`, null, { isSlashCommand: true });
      }
      return completeFeishuRun(run, 'completed', `✅ 已切换到原生 Gemini.app 对话：**${selRes.cleanTitle}**（模型：${selRes.modelDesc || '-'}）。`, null, { isSlashCommand: true });
    }
    const parsed = parseGeminiChatUrl(raw, prefs.account);
    if (!parsed) return completeFeishuRun(run, 'completed', '请提供有效的会话编号/标题（例如 `/resume 1`）或 Gemini 网页链接。', null, { isSlashCommand: true });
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
      const prevBinding = store.bindings[threadId];
      delete store.bindings[threadId];
      removePersistedGoal({ threadId, convId: prevBinding?.convId, geminiTitle: prevBinding?.geminiTitle });
      saveStore();
      return completeFeishuRun(run, 'completed', '✅ 已重置本话题绑定，下一条消息将在原生 Gemini.app 新开一条独立对话。', null, { isSlashCommand: true });
    }
    const { backend, axStatus } = await resolveLiveBackendAsync(prefs);
    if (backend === 'app' && axStatus?.ok) {
      const nc = await withUiLock(() => runAxAsync(['new-chat'], { timeoutMs: 8000 }), { remoteLock: true, waitMs: 15000, ttl: 25 });
      if (nc.ok) return completeFeishuRun(run, 'completed', `✅ 已在原生 Gemini.app 新开对话（${nc.window_title}，当前模型：${cleanModelDesc(nc.model_desc) || '-'}）。`, null, { isSlashCommand: true });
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
  let actualPrompt = run.goal ? promptText : trimmed;

  // Seamless resume: if this topic has a paused waiting_user Goal, a normal reply wakes it automatically!
  if (!run.goal && !trimmed.startsWith('/')) {
    const bound = isTopicThread(threadId) ? store.bindings[threadId] : null;
    const paused = findPersistedGoal({ convId: bound?.convId, title: bound?.geminiTitle, threadId }, prefs.mcpPrefix);
    if (paused && paused.status === 'waiting_user') {
      const resumed = resumeGoalRecord(paused, { now: Date.now(), note: trimmed });
      run.goal = resumed;
      goalResumedAutomatically = true;
      actualPrompt = buildGoalContinuePrompt(resumed, { kind: 'user_resume', userFollowup: trimmed });
    }
  }

  if (!run.goal && actualPrompt.startsWith('/gnew ')) {
    forceNew = true;
    actualPrompt = actualPrompt.slice(6).trim();
    if (isTopicThread(threadId) && store.bindings[threadId] && actualPrompt && (prefs.backend || 'auto').toLowerCase() !== 'ego') {
      let detachedGoal = null;
      let detachedPrompt = preparePromptForApp(actualPrompt, prefs, true);
      if (/^\/goal\s+/i.test(actualPrompt)) {
        const parsedDetached = parseGoalCommand(actualPrompt.slice('/goal'.length).trim());
        if (parsedDetached.subcommand === 'start' && parsedDetached.goalText) {
          detachedGoal = createGoalRecord({
            goalText: parsedDetached.goalText,
            checkCmd: parsedDetached.checkCmd,
            reviewEnabled: parsedDetached.reviewEnabled,
            keepModel: parsedDetached.keepModel,
            maxContinuations: parsedDetached.maxContinuations,
            now: Date.now(),
          });
          detachedPrompt = preparePromptForApp(buildGoalInitialPrompt(detachedGoal), prefs, true);
        }
      }
      const launchRes = await withUiLock(async () => {
        const sbBefore = await runAxAsync(['sidebar'], { timeoutMs: 6000 });
        const prevConvIds = new Set((sbBefore?.items || []).map(i => i.conv_id).filter(Boolean));
        const nc = await runAxAsync(['new-chat'], { timeoutMs: 8000 });
        if (!nc.ok) return { ok: false, error: nc.blocked_by || nc.error || 'new_chat_failed' };
        let modelDesc = cleanModelDesc(nc.model_desc);
        await sleep(300);
        if (detachedGoal && !detachedGoal.keepModel && needsCarbonSwitch(modelDesc)) {
          const sm = await runAxAsync(['set-model', '--model', DEFAULT_GOAL_MODEL, '--thinking', DEFAULT_GOAL_THINKING, '--expect-empty'], { timeoutMs: 15000 });
          if (sm.ok) modelDesc = cleanModelDesc(sm.model_desc) || modelDesc;
        }
        const sendRes = await runAxAsync(['send', '--message-stdin', '--clear', '--expect-empty'], { stdinText: detachedPrompt, timeoutMs: 18000 });
        if (!sendRes.ok) return { ok: false, error: sendRes.blocked_by || sendRes.error || 'send_failed' };
        if (detachedGoal) {
          for (let attempt = 0; attempt < 4; attempt++) {
            await sleep(900);
            const sbAfter = await runAxAsync(['sidebar'], { timeoutMs: 6000 });
            const top = sbAfter?.items?.[0];
            if (top && top.conv_id && !prevConvIds.has(top.conv_id)) {
              detachedGoal.convId = top.conv_id;
              detachedGoal.geminiTitle = top.title || '';
              break;
            }
          }
          upsertPersistedGoal(detachedGoal);
        }
        return { ok: true, modelDesc: cleanModelDesc(sendRes.model_desc) || modelDesc };
      }, { remoteLock: true, waitMs: 20000, ttl: 45 });
      if (!launchRes.ok) {
        return completeFeishuRun(run, 'failed', '', `新建独立对话失败：${launchRes.error}`, { isSlashCommand: true });
      }
      if (monitorTimer) clearTimeout(monitorTimer);
      scheduleNextMonitor();
      const modelNote = launchRes.modelDesc ? `（${launchRes.modelDesc}）` : '';
      const goalNote = detachedGoal ? ' 🎯 Goal v2' : '';
      return completeFeishuRun(run, 'completed', `✅ 已在原生 Gemini.app 新开独立${goalNote}对话${modelNote}执行（不影响本话题）。完成后将自动在群里创建一个纯标题新话题并 @ 你。`, null, { isSlashCommand: true });
    }
  }

  if ((prefs.backend || 'auto').toLowerCase() !== 'ego') {
    const sub = await submitAppPrompt(run, actualPrompt, prefs, { forceNew });
    if (run.interrupted) return completeFeishuRun(run, 'interrupted', '');
    if (sub.ok) {
      if (run.goal) {
        run.goal.convId = sub.convId || run.convId || run.goal.convId;
        run.goal.geminiTitle = sub.resolvedTitle || run.geminiTitle || run.goal.geminiTitle;
        upsertPersistedGoal(run.goal);
      }
      const titleInfo = sub.resolvedTitle && !isTemporaryPromptTitle(sub.resolvedTitle, actualPrompt) ? `「${sub.resolvedTitle}」` : '新对话';
      const modelInfo = sub.modelLabel ? `（${sub.modelLabel}）` : '';
      const goalFlags = [];
      if (run.goal?.checkCmd) goalFlags.push('含验收命令');
      if (run.goal && !run.goal.reviewEnabled) goalFlags.push('免自审');
      const goalTag = run.goal
        ? (goalResumedAutomatically ? '🎯 已自动恢复 Goal v2' : `🎯 Goal v2 自闭环${goalFlags.length ? `（${goalFlags.join(' · ')}）` : ''}`)
        : '';
      const msg = sub.queued
        ? `⏳ ${titleInfo}${modelInfo} 正在执行上一轮，${goalTag ? goalTag + '已' : '已'}自动排队——当前轮结束后立即自动发送（发「停止」可取消排队）。`
        : `${goalTag ? goalTag + ' · ' : ''}已提交到原生 Gemini.app ${titleInfo}${modelInfo}，云端执行中…${isTopicThread(threadId) ? '（可继续在其它话题并发下达任务）' : ''}`;
      emitProgressForRun(run, prefs, msg);
      if (monitorTimer) {
        clearTimeout(monitorTimer);
        scheduleNextMonitor();
      }
      return;
    }
    if (!sub.fallbackEgo) {
      return completeFeishuRun(run, 'failed', '', sub.error || '提交到原生 Gemini.app 失败');
    }
  }

  // Fallback: ego-browser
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
  if (activeRun) newestFirst.push({ id: activeRun.id, status: 'inProgress', completedAt: null, items: [] });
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
  const send = message => { if (peer.writable) peer.write(JSON.stringify(message) + '\n'); };
  const reject = (id, message) => { if (id !== undefined) send({ id, error: { code: -32602, message } }); };
  subscribers.set(peer, send);
  function stopPeer() { subscribers.delete(peer); inputs.close(); peer.destroy(); }
  peer.on('error', stopPeer);
  peer.on('close', () => { subscribers.delete(peer); inputs.close(); });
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
        result: { serverInfo: { name: 'agent_feishu_gdev', version: '2.2.0' }, capabilities: { concurrentTopics: true, mcpFilter: true } },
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
        const convId = String(m.params?.convId || '').trim();
        if ((title || convId) && isTopicThread(threadId)) {
          bindTopic(threadId, { convId, geminiTitle: title });
        }
        return reply({ ok: true, threadId, convId, geminiTitle: title });
      }
      if (m.method === 'gdev/unbindTopic') {
        if (store.bindings[threadId]) {
          delete store.bindings[threadId];
          saveStore();
        }
        return reply({ ok: true });
      }
      if (m.method === 'thread/read' || m.method === 'thread/resume') {
        return reply({ thread: { id: threadId, cwd, status: { type: inFlightRuns.has(threadId) ? 'active' : 'idle' } } });
      }
      if (m.method === 'thread/turns/list') {
        return reply(listTurnsResponse(threadId, m.params || {}));
      }
      if (m.method === 'turn/steer') {
        const run = inFlightRuns.get(threadId);
        if (!run) {
          return send({ id: m.id, error: { code: -32000, message: 'no active turn' } });
        }
        const steerText = extractInputText(m.params?.input).trim();
        if (!steerText) return reply({});
        const prefs = loadPrefs();
        if (/^(?:\/approve(?:\s+(once|always|deny))?|允许一次|允许|始终允许|拒绝)$/i.test(steerText)) {
          let mode = 'once';
          if (/始终允许|always/i.test(steerText)) mode = 'always';
          else if (/拒绝|deny/i.test(steerText)) mode = 'deny';
          reply({});
          void withUiLock(async () => {
            if (run.convId || run.geminiTitle) {
              const st = await runAxAsync(['status'], { timeoutMs: 6000 });
              const activeTitle = stripGeminiWindowTitle(st?.window_title);
              if (!titlesMatch(activeTitle, run.geminiTitle, prefs.mcpPrefix)) {
                await safePeekChat({ convId: run.convId, title: run.geminiTitle }, { restoreTitle: activeTitle }, { approveMode: mode });
                return;
              }
            }
            await runAxAsync(['approve', '--mode', mode], { timeoutMs: 8000 });
          });
          emitProgressForRun(run, prefs, `已执行授权操作（${mode}），继续运行当前轮次…`);
          return;
        }
        if (steerText.startsWith('/goal ')) {
          const parsedSteer = parseGoalCommand(steerText.slice('/goal'.length).trim());
          if (parsedSteer.subcommand === 'start' && parsedSteer.goalText) {
            if (run.goal) {
              run.goal.goalText = parsedSteer.goalText;
              if (parsedSteer.explicitMax) run.goal.maxContinuations = parsedSteer.maxContinuations;
              if (parsedSteer.checkCmd) run.goal.checkCmd = parsedSteer.checkCmd;
              if (/--no-review|--skip-review|--review/i.test(steerText)) run.goal.reviewEnabled = parsedSteer.reviewEnabled;
              if (/--keep-model/i.test(steerText)) run.goal.keepModel = parsedSteer.keepModel;
              run.goal.reviewed = false;
              run.goal.updatedAtMs = Date.now();
            } else {
              run.goal = createGoalRecord({
                convId: run.convId || '',
                geminiTitle: run.geminiTitle || '',
                threadId: isTopicThread(threadId) ? threadId : '',
                goalText: parsedSteer.goalText,
                checkCmd: parsedSteer.checkCmd,
                reviewEnabled: parsedSteer.reviewEnabled,
                keepModel: parsedSteer.keepModel,
                maxContinuations: parsedSteer.maxContinuations,
                now: run.startedAtMs || Date.now(),
              });
            }
            upsertPersistedGoal(run.goal);
            if (run.waitingForIdle) {
              run.queuedPrompt = buildGoalInitialPrompt(run.goal);
            }
            reply({});
            emitProgressForRun(run, prefs, `🎯 已更新本话题 Goal 目标为「${compactOneLine(parsedSteer.goalText, 80)}」，当前轮结束后自动按新目标推进…`);
            return;
          }
        }
        if (run.waitingForIdle) {
          run.queuedPrompt = run.queuedPrompt ? `${run.queuedPrompt}\n\n补充要求：${steerText}` : steerText;
        } else {
          (run.queuedSteers ||= []).push(steerText);
        }
        reply({});
        emitProgressForRun(run, prefs, `📝 已排队收到补充要求「${compactOneLine(steerText, 80)}」，当前轮结束后自动继续发送…`);
        return;
      }
      if (m.method === 'turn/interrupt') {
        const run = inFlightRuns.get(threadId);
        if (!run || (m.params?.turnId && run.id !== m.params.turnId)) {
          return send({ id: m.id, error: { code: -32000, message: '本话题当前没有正在执行的 Gemini 轮次' } });
        }
        run.interrupted = true;
        try { run.child?.kill('SIGTERM'); } catch {}
        try { run.checkChild?.kill('SIGTERM'); } catch {}
        if (run.goal) removePersistedGoal(run.goal);
        reply({});
        completeFeishuRun(run, 'interrupted', '');
        return;
      }
      if (m.method === 'turn/start') {
        if (inFlightRuns.has(threadId)) {
          return send({ id: m.id, error: { code: -32000, message: '本话题已有一条 Gemini 指令正在执行，请稍候、发「停止」，或新开另一个话题并发提问。' } });
        }
        const promptText = extractInputText(m.params?.input);
        if (!promptText) return send({ id: m.id, error: { code: -32000, message: '指令内容不能为空' } });
        const preBound = isTopicThread(threadId) ? store.bindings[threadId] : null;
        const run = {
          id: randomUUID(),
          threadId,
          prompt: promptText,
          startedAtMs: Date.now(),
          interrupted: false,
          child: null,
          detailTimer: null,
          backend: 'app',
          convId: preBound?.convId || '',
          geminiTitle: preBound?.geminiTitle || '',
          awaitingNewConv: false,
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
    try { run.checkChild?.kill('SIGTERM'); } catch {}
  }
  server.close();
  try { fs.unlinkSync(socketPath); } catch {}
  setTimeout(() => process.exit(0), 200).unref();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
