import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { randomBytes, randomUUID } from 'node:crypto';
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
const gdevStateFile = path.join(os.homedir(), '.cache', 'gdev', 'state.json');
const gdevConfigFile = path.join(os.homedir(), '.config', 'gdev', 'config.env');
const nodeBin = process.env.GDEV_NODE_BIN || process.execPath;
const gdevScript = process.env.GDEV_SCRIPT || '/opt/gemini-dev-mcp/bin/gdev.mjs';
const gdevAxBin = process.env.GDEV_AX_BIN || '/usr/local/bin/gdev-ax';
const cwd = process.env.GDEV_CWD || path.resolve(path.dirname(gdevScript), '..');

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
    backend: (envCfg.GDEV_BACKEND || 'auto').toLowerCase(),
    account: envCfg.GDEV_ACCOUNT || '1',
    server: process.env.GDEV_SERVER || envCfg.GDEV_SERVER || 'DevBox',
    noMention: false,
    mode: normalizeModel(envCfg.GDEV_MODE || 'keep'),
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

function formatStatus(prefs) {
  const { backend, axStatus } = resolveLiveBackend(prefs);
  const st = loadGdevState();
  const thinkLabel = prefs.thinking ? ({ low: '低 (low)', medium: '中 (medium)', high: '高 (high)' }[prefs.thinking] || prefs.thinking) : '默认';
  let headerLines;
  if (backend === 'app' && axStatus?.ok) {
    headerLines = [
      '当前 Gemini 驱动模式：原生 macOS Gemini.app（零浏览器）',
      `- 当前对话：${axStatus.window_title || '-'}`,
      `- 当前模型：${(axStatus.model_desc || '-').replace(/，选择模型$/, '')}`,
      `- MCP：${prefs.noMention || !prefs.server ? '关闭' : prefs.server}`,
      `- 自动确认（yolo）：${prefs.yolo ? '开' : '关'}`,
    ];
  } else {
    const fallbackNote =
      backend === 'app'
        ? `原生 Gemini.app（未就绪：${axStatus?.error || 'unknown'}）`
        : `ego 浏览器${axStatus?.error === 'ax_not_trusted' ? '（Mac GdevAX 未授辅助功能权限，已自动回退）' : ''}`;
    const accLabel = prefs.account === '1' ? '/u/1 (Ultra)' : prefs.account === '0' ? '/u/0 (Pro)' : `/u/${prefs.account}`;
    headerLines = [
      `当前 Gemini 驱动模式：${fallbackNote}`,
      `- 账号：${accLabel}`,
      `- MCP：${prefs.noMention || !prefs.server ? '关闭' : '@' + prefs.server}`,
      `- 模型 / 思考等级：${prefs.mode} / ${thinkLabel}`,
      `- 自动确认（yolo）：${prefs.yolo ? '开' : '关'}`,
      `- 当前对话：${st.urls?.[prefs.account] || '（新对话）'}`,
    ];
  }
  return [
    ...headerLines,
    '',
    '可用快捷指令：',
    '/gsessions  列出原生 Gemini.app 实时会话列表',
    '/resume <编号|标题|链接>  切换或恢复对话（同 /open）',
    '/gnew  新开一条 Gemini 对话',
    '/model [模型] [思考等级]  切换模型（auto / helium / neon / carbon + low/medium/high / keep）',
    '/backend <auto|app|ego>  切换原生 App 或 ego 浏览器后端',
    '/server off 或 /server DevBox  开关 MCP',
    '/yolo  开关工具自动确认',
    '/url   查看当前对话状态/链接',
    '/gstatus 查看当前配置与状态',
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
      PATH: `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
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
  if (trimmed === '/gsessions' || trimmed === '/gls') {
    const { backend, axStatus } = resolveLiveBackend(prefs);
    if (backend === 'app' && axStatus?.ok) {
      return finishTurn(run, 'completed', formatSidebarList(runAxSync(['sidebar'])));
    }
    const st = loadGdevState();
    return finishTurn(run, 'completed', `当前为 ego 浏览器模式，已保存对话：\n${JSON.stringify(st.urls || {}, null, 2)}`);
  }
  if (trimmed === '/backend' || trimmed.startsWith('/backend ')) {
    const b = trimmed.slice('/backend'.length).trim().toLowerCase();
    if (!b) {
      const { backend, axStatus } = resolveLiveBackend(prefs);
      return finishTurn(run, 'completed', `当前配置后端：${prefs.backend || 'auto'}，实际生效：${backend}${axStatus?.ok ? `（${axStatus.window_title}）` : axStatus?.error ? `（ax: ${axStatus.error}）` : ''}\n用法：/backend auto | /backend app | /backend ego`);
    }
    if (!['auto', 'app', 'ego'].includes(b)) {
      return finishTurn(run, 'completed', '无效后端，可选：auto / app / ego');
    }
    prefs.backend = b;
    savePrefs(prefs);
    const { backend, axStatus } = resolveLiveBackend(prefs);
    return finishTurn(run, 'completed', `已设置后端偏好为 ${b}（当前生效：${backend}${axStatus?.ok ? `，${axStatus.window_title}` : axStatus?.error ? `，提示：${axStatus.error}` : ''}）。`);
  }
  if (trimmed === '/url') {
    const { backend, axStatus } = resolveLiveBackend(prefs);
    if (backend === 'app' && axStatus?.ok) {
      return finishTurn(run, 'completed', `当前原生 Gemini.app 对话：\n- 标题：${axStatus.window_title}\n- 模型：${(axStatus.model_desc || '-').replace(/，选择模型$/, '')}\n- 行数：${axStatus.total_chat_rows}`);
    }
    const st = loadGdevState();
    const url = st.urls?.[prefs.account] || `https://gemini.google.com/u/${prefs.account}/app（尚未创建）`;
    return finishTurn(run, 'completed', `当前 /u/${prefs.account} 对话链接：\n${url}`);
  }
  if (trimmed === '/resume' || trimmed.startsWith('/resume ') || trimmed === '/open' || trimmed.startsWith('/open ')) {
    const raw = trimmed.replace(/^\/(resume|open)/, '').trim();
    const { backend, axStatus } = resolveLiveBackend(prefs);
    const isWebUrl = /^https?:\/\/gemini\.google\.com\//i.test(raw);
    if (!raw && backend === 'app' && axStatus?.ok) {
      return finishTurn(run, 'completed', formatSidebarList(runAxSync(['sidebar'])));
    }
    if (backend === 'app' && axStatus?.ok && raw && !isWebUrl) {
      const sel = /^\d+$/.test(raw) ? runAxSync(['select', '--index', raw]) : runAxSync(['select', '--match', raw]);
      if (!sel.ok) {
        return finishTurn(run, 'completed', `未找到匹配的原生 Gemini.app 会话「${raw}」(${sel.error || 'not_found'})。\n\n${formatSidebarList(runAxSync(['sidebar']))}`);
      }
      const stNow = runAxSync(['status']);
      return finishTurn(run, 'completed', `✅ 已切换到原生 Gemini.app 会话：${stNow.window_title || sel.window_title}\n当前模型：${(stNow.model_desc || '-').replace(/，选择模型$/, '')}\n\n之后直接发消息就会在这条对话里继续聊。`);
    }
    const parsed = parseGeminiChatUrl(raw, prefs.account);
    if (!parsed) {
      return finishTurn(
        run,
        'completed',
        '请提供有效的会话编号/标题（原生 App 模式）或 Gemini 网页链接/ID（浏览器模式），例如：\n/resume 1\n/resume 项目状态检查\n/resume https://gemini.google.com/u/1/app/0123456789abcdef'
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
    const { backend, axStatus } = resolveLiveBackend(prefs);
    if (backend === 'app' && axStatus?.ok) {
      const nc = runAxSync(['new-chat']);
      if (nc.ok) {
        return finishTurn(run, 'completed', `✅ 已在原生 Gemini.app 新开对话（${nc.window_title}，当前模型：${(nc.model_desc || '-').replace(/，选择模型$/, '')}）。`);
      }
      return finishTurn(run, 'completed', `原生 Gemini.app 新建对话失败：${nc.error || 'unknown'}`);
    }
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
      delete prefs.autoPausedMention;
      savePrefs(prefs);
      return finishTurn(run, 'completed', '已关闭 @MCP 自动附加（纯聊天模式）。');
    }
    prefs.server = val;
    prefs.noMention = false;
    delete prefs.autoPausedMention;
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
          `当前模型：${prefs.mode}，思考等级：${thinkLabel}，MCP：${prefs.noMention || !prefs.server ? '关闭' : '@' + prefs.server}`,
          `用法：`,
          `- /model auto（自动模式）`,
          `- /model helium（日常帮助）`,
          `- /model neon [low|medium|high]（更深入的分析，支持思考等级 低/中/高）`,
          `- /model carbon [low|medium|high]（代码与复杂工作，Ultra 可选）`,
          `- /model low / medium / high（仅改当前模型的思考等级）`,
          `- /model keep（保持网页端当前选择不变）`,
        ].join('\n')
      );
    }
    if (parsed.error) {
      return finishTurn(run, 'completed', parsed.error);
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
        return finishTurn(run, 'completed', `✅ 原生 Gemini.app 已切换模型：${(sm.model_desc || '-').replace(/，选择模型$/, '')}`);
      }
      return finishTurn(run, 'completed', `原生 Gemini.app 切换模型失败：${sm.error || 'unknown'}`);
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

  const args = ['--backend', String(prefs.backend || 'auto'), '-u', String(prefs.account), '--model', String(prefs.mode), '-t', String(prefs.timeoutSec || 240)];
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
      return reject(m.id, '此本机 Gemini 网页中继仅允许操作已绑定的 36-Gemini 会话');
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
