#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as Lark from '@larksuiteoapi/node-sdk';
import { parseEnv, configDir, stateDir } from './config.mjs';
import { buildTaskCard } from './cards.mjs';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const controlSocket = path.join(stateDir, 'control.sock');
const bridgeFile = path.join(stateDir, 'bridge.json');
const credFile = path.join(configDir, 'credentials.env');

function callControl(method, params = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const client = net.connect(controlSocket);
    let buf = '';
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error(`调用控制接口 ${method} 超时`));
    }, timeoutMs);
    client.on('error', err => {
      clearTimeout(timer);
      reject(new Error(`无法连接飞书桥接 (${controlSocket})：${err.message}`));
    });
    client.on('connect', () => {
      client.write(JSON.stringify({ id: 1, method, params }) + '\n');
    });
    client.on('data', chunk => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx === -1) return;
      clearTimeout(timer);
      const line = buf.slice(0, idx).trim();
      client.end();
      try {
        const msg = JSON.parse(line);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } catch (e) {
        reject(e);
      }
    });
  });
}

function readBoundThreadIds() {
  const bound = new Set();
  try {
    const st = JSON.parse(fs.readFileSync(bridgeFile, 'utf8'));
    for (const group of Object.values(st.sessions || {})) {
      for (const s of Object.values(group || {})) {
        if (s?.threadId) bound.add(String(s.threadId).toLowerCase());
      }
    }
  } catch {}
  return bound;
}

function cleanSnippet(text) {
  return String(text || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

function extractCodexPreview(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(65536);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const lines = buf.toString('utf8', 0, n).split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row.type === 'event_msg' && row.payload?.type === 'user_message' && typeof row.payload.message === 'string') {
          const s = cleanSnippet(row.payload.message);
          if (s) return s;
        }
        if (row.type === 'response_item' && row.payload?.role === 'user') {
          const content = row.payload.content;
          const texts = Array.isArray(content)
            ? content.map(c => (typeof c === 'string' ? c : c?.text || '')).join(' ')
            : (typeof content === 'string' ? content : '');
          const s = cleanSnippet(texts);
          if (s && !s.startsWith('# AGENTS') && !s.startsWith('AGENTS.md') && !s.startsWith('<environment_context')) {
            return s;
          }
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
  return '（无标题预览）';
}

function walkJsonl(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsonl(full, out);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

function scanCodexSessions(codexHome, boundIds, limit = 20) {
  const sessDir = path.join(codexHome, 'sessions');
  const files = walkJsonl(sessDir)
    .map(file => {
      const st = fs.statSync(file);
      const m = UUID_RE.exec(path.basename(file));
      return { file, mtimeMs: st.mtimeMs, id: m ? m[0].toLowerCase() : null };
    })
    .filter(x => x.id && !boundIds.has(x.id))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const seen = new Set();
  const items = [];
  for (const f of files) {
    if (seen.has(f.id)) continue;
    seen.add(f.id);
    const d = new Date(f.mtimeMs);
    const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    items.push({
      kind: 'Codex',
      threadId: f.id,
      modified: dateStr,
      status: 'saved',
      preview: extractCodexPreview(f.file),
      file: f.file,
    });
    if (items.length >= limit) break;
  }
  return items;
}

function extractAgyPreview(threadId) {
  const transcript = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', threadId, '.system_generated', 'logs', 'transcript.jsonl');
  try {
    if (!fs.existsSync(transcript)) return '';
    const fd = fs.openSync(transcript, 'r');
    try {
      const buf = Buffer.alloc(65536);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      let fallback = "";
      for (const line of buf.toString("utf8", 0, n).split("\n")) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row.type === "USER_INPUT" && typeof row.content === "string") {
          const t = cleanSnippet(row.content);
          if (t) return t;
        }
        if (row.type === "PLANNER_RESPONSE" && typeof row.content === "string" && row.content.trim()) {
          fallback = cleanSnippet(row.content);
        }
      }
      if (fallback) return fallback;
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
  return '';
}

function scanAgySessions(agyBin, boundIds, limit = 20) {
  if (!agyBin || !fs.existsSync(agyBin)) return [];
  const res = spawnSync(agyBin, ['conversations', 'list', '--limit', String(limit + 10)], {
    encoding: 'utf8',
    timeout: 15000,
  });
  if (res.status !== 0 || !res.stdout) return [];
  const items = [];
  for (const raw of res.stdout.split('\n')) {
    const line = raw.trim();
    const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+\S+\s+\S+\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s+(.*)$/i.exec(line);
    if (!m) continue;
    const id = m[1].toLowerCase();
    if (boundIds.has(id)) continue;
    const title = m[4].trim();
    const preview = title && title !== '(untitled)' ? title : (extractAgyPreview(id) || '（AGY 对话）');
    items.push({
      kind: 'AGY',
      threadId: id,
      modified: m[2],
      status: m[3],
      preview: cleanSnippet(preview),
    });
    if (items.length >= limit) break;
  }
  return items;
}

function findAgyRouteFile() {
  for (const name of ['agy-thread.route.json']) {
    const p = path.join(stateDir, name);
    if (fs.existsSync(p)) return p;
  }
  return path.join(stateDir, 'agy-thread.route.json');
}

function registerAgyRoute(threadId) {
  const routeFile = findAgyRouteFile();
  let data = { threadIds: [] };
  try {
    data = JSON.parse(fs.readFileSync(routeFile, 'utf8'));
    if (!Array.isArray(data.threadIds)) data.threadIds = data.threadId ? [data.threadId] : [];
  } catch {}
  if (!data.threadIds.some(x => String(x).toLowerCase() === threadId.toLowerCase())) {
    data.threadIds.push(threadId);
    fs.writeFileSync(routeFile + '.tmp', JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(routeFile + '.tmp', 0o600);
    fs.renameSync(routeFile + '.tmp', routeFile);
  }
  return routeFile;
}

function slugSessionId(kind, threadId) {
  const prefix = kind === 'AGY' ? 'agy' : 'codex';
  return `${prefix}-${threadId.slice(0, 8)}`;
}

async function createAndBindFeishuGroup(sessionId, sessionName) {
  const env = parseEnv(fs.readFileSync(credFile, 'utf8'));
  const st = JSON.parse(fs.readFileSync(bridgeFile, 'utf8'));
  const ownerOpenId = st.owner?.openId;
  const dmChat = st.owner?.chatId;
  if (!ownerOpenId || !dmChat) throw new Error('尚未绑定飞书 Owner');

  const client = new Lark.Client({ appId: env.FEISHU_APP_ID, appSecret: env.FEISHU_APP_SECRET });
  const r = await client.im.v1.chat.create({
    params: { user_id_type: 'open_id', set_bot_manager: true },
    data: {
      name: sessionName,
      description: `专属 AI 会话：${sessionName} [${sessionId}]`,
      user_id_list: [ownerOpenId],
      owner_id: ownerOpenId,
      chat_mode: 'group',
      chat_type: 'private',
    },
  });
  if (r.code !== 0 || !r.data?.chat_id) {
    throw new Error(`创建飞书群失败 (code=${r.code}): ${r.msg || '未知错误'}`);
  }
  const chatId = r.data.chat_id;
  await callControl('bridge/group/bind', { chatId, mode: 'dedicated', sessionId, sourceChat: dmChat });

  const { card } = buildTaskCard({
    label: sessionName,
    sessionId,
    status: 'completed',
    body: `已把老对话 **${sessionName} [${sessionId}]** 接入本专属群。\n• 直接在本群发消息即可接着原来的上下文继续聊（未开 \`im:message.group_msg\` 前先 \`@机器人\`）\n• 执行进度会在蓝色卡片内原地刷新，完成或报错时自动提醒`,
    note: '发送「状态」查看运行状态 · 发送「停止」中断当前轮次 · 发送「解绑群」解除绑定',
  });
  await client.im.v1.message.create({
    params: { receive_id_type: 'chat_id' },
    data: { receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card) },
  });
  return chatId;
}

function ask(rl, prompt) {
  return new Promise(resolve => rl.question(prompt, ans => resolve(ans.trim())));
}

async function main() {
  const argv = process.argv.slice(2);
  const listOnly = argv.includes('--list') || argv.includes('-l');
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(`feishu-import - 一键把本机还没进飞书的 Codex / AGY 老对话拉进飞书（并自动建专属群）

用法：
  feishu-import           交互选择要导入的老对话
  feishu-import --list    仅列出还没接入飞书的老对话`);
    return;
  }

  let envCfg = {};
  try { envCfg = parseEnv(fs.readFileSync(credFile, 'utf8')); } catch {}
  const codexHome = process.env.BRIDGE_CODEX_HOME || envCfg.BRIDGE_CODEX_HOME || path.join(os.homedir(), '.codex');
  const agyBin = process.env.AGY_BIN || path.join(os.homedir(), '.local', 'bin', 'agy');

  const boundIds = readBoundThreadIds();
  const agyItems = scanAgySessions(agyBin, boundIds, 15);
  const codexItems = scanCodexSessions(codexHome, boundIds, 20);
  const all = [...agyItems, ...codexItems];

  if (all.length === 0) {
    console.log('本机所有近期 Codex / AGY 对话都已经接入飞书了。');
    return;
  }

  console.log('\n还没接入飞书的老对话：\n');
  all.forEach((item, idx) => {
    const tag = item.kind === 'AGY' ? `[AGY:${item.status}]` : '[Codex]';
    console.log(`  [${idx + 1}] ${tag.padEnd(13)} ${item.modified}  ${item.preview}  (${item.threadId.slice(0, 8)})`);
  });
  console.log('');

  if (listOnly) return;

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const pickRaw = await ask(rl, '输入要拉进飞书的编号（直接回车退出）> ');
    if (!pickRaw) return;
    const idx = Number(pickRaw) - 1;
    if (!Number.isInteger(idx) || idx < 0 || idx >= all.length) {
      console.error('无效编号。');
      process.exit(1);
    }
    const chosen = all[idx];
    const defaultName = `${chosen.kind}-${chosen.preview.slice(0, 16)}`.replace(/\s+/g, ' ').trim();
    const inputName = await ask(rl, `给这个会话 / 飞书群起个名字（直接回车用「${defaultName}」）> `);
    const name = (inputName || defaultName).slice(0, 50);
    const makeGroupAns = await ask(rl, '自动新建飞书专属群并拉你进群？[Y/n] > ');
    const makeGroup = !/^n|no$/i.test(makeGroupAns);

    if (chosen.kind === 'AGY') {
      console.log(`正在把 AGY 会话 ${chosen.threadId} 加入路由白名单...`);
      registerAgyRoute(chosen.threadId);
    }

    const sessionId = slugSessionId(chosen.kind, chosen.threadId);
    console.log(`正在导入会话「${name}」[${sessionId}] 到飞书桥接...`);
    let imported;
    try {
      imported = await callControl('bridge/session/import', {
        threadId: chosen.threadId,
        name,
        sessionId,
        select: false,
      });
    } catch (err) {
      if (/active writer/i.test(err.message)) {
        console.error('\n⚠️ 这条老对话还在另一个终端里开着（存在活跃写入端），请先退出那个终端后再重新运行 feishu-import。');
      } else {
        console.error('\n导入失败：', err.message);
      }
      process.exit(1);
    }

    if (makeGroup) {
      console.log('正在创建飞书专属群并完成绑定...');
      const chatId = await createAndBindFeishuGroup(imported.id, imported.name);
      console.log(`\n✅ 完成！打开飞书就能看到新群「${imported.name}」（${chatId}），直接发消息就能接着聊。`);
    } else {
      console.log(`\n✅ 已导入私聊会话列表：「${imported.name}」[${imported.id}]。`);
    }
  } finally {
    rl.close();
  }
}

main().catch(err => {
  console.error('[feishu-import 错误]', err.message || String(err));
  process.exit(1);
});
