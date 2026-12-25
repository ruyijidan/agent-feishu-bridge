import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as Lark from '@larksuiteoapi/node-sdk';
import { readConfig, stateDir, workspace, writePrivate, redact } from './config.mjs';
import { Codex } from './codex.mjs';
import { ThreadRouter } from './thread-router.mjs';
import { Bridge } from './bridge.mjs';
import { RemoteWatches } from './remote-watches.mjs';
import { serveControl } from './control.mjs';
import { extractCardHeaderTitle, extractPostTitle } from './cards.mjs';

process.umask(0o077);
const config = readConfig();
const lock = path.join(stateDir, 'bridge.pid');
try {
  const pid = Number(fs.readFileSync(lock, 'utf8')); let alive = false;
  try { process.kill(pid, 0); alive = true; } catch {}
  if (alive) throw new Error(`已有桥接进程在运行 (${pid})`);
  fs.unlinkSync(lock);
} catch (error) { if (error.code !== 'ENOENT') throw error; }
fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
const log = (event, details) => console.log(JSON.stringify({ time: new Date().toISOString(), event, ...(details ? { details: redact(typeof details === 'string' ? details : JSON.stringify(details), [config.appSecret]) } : {}) }));
let stopping = false; let ws; let codex; let heartbeat; let remoteTimer; let nativeReplyTimer; let control;
const statusFile = path.join(stateDir, 'service.json');
let status = { pid: process.pid, startedAt: new Date().toISOString(), codex: 'starting', feishu: 'starting' };
function writeStatus() { writePrivate(statusFile, { ...status, updatedAt: new Date().toISOString() }); }

async function stop(code = 0) {
  if (stopping) return; stopping = true; process.exitCode = code; clearInterval(heartbeat); clearInterval(remoteTimer); clearInterval(nativeReplyTimer);
  ws?.close({ force: true }); control?.close(); codex?.close(); status = { ...status, feishu: 'stopped', codex: 'stopped' }; writeStatus();
  try { fs.unlinkSync(lock); } catch {}
  setTimeout(() => process.exit(code), 300).unref();
}
process.on('SIGTERM', () => stop()); process.on('SIGINT', () => stop());
process.on('uncaughtException', error => { log('uncaught_error', error.message); stop(1); });
process.on('unhandledRejection', error => { log('unhandled_error', error?.message || String(error)); stop(1); });

try {
  const logger = Object.fromEntries(['debug','trace','info','warn','error'].map(level => [level, (...args) => {
    if (!['warn','error'].includes(level)) return;
    // SDK errors can contain HTTP headers and credentials. Log only safe scalar messages.
    log('feishu_' + level, args.filter(x => typeof x === 'string').join(' ').slice(0,1000));
  }]));
  const client = new Lark.Client({ appId: config.appId, appSecret: config.appSecret, logger });
  const tokenResponse = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: config.appId, app_secret: config.appSecret }), signal: AbortSignal.timeout(20000),
  }).then(r => r.json());
  if (tokenResponse.code !== 0) throw new Error('飞书认证失败：' + tokenResponse.code);
  const bot = await fetch('https://open.feishu.cn/open-apis/bot/v3/info', {
    headers: { Authorization: `Bearer ${tokenResponse.tenant_access_token}` }, signal: AbortSignal.timeout(20000),
  }).then(r => r.json());
  if (bot.code !== 0 || !bot.bot?.open_id) throw new Error('无法获取机器人信息：' + bot.code);
  codex = new Codex(config.codexBin, workspace, config.codexHome, config.transport, config.remote);
  codex.on('fatal', error => { log('codex_fatal', error.message); stop(1); });
  await codex.start();
  let remoteRoutes = [];
  if (process.env.BRIDGE_REMOTE_ROUTES) {
    remoteRoutes = JSON.parse(process.env.BRIDGE_REMOTE_ROUTES);
  } else {
    for (const file of fs.readdirSync(stateDir).sort()) {
      const m = /^([a-z0-9_-]+)-thread\.route\.json$/i.exec(file);
      if (!m) continue;
      const routeName = m[1];
      const preferredEndpoint = fs.existsSync(path.join(stateDir, `${routeName}.endpoint`))
        ? `${routeName}.endpoint`
        : (fs.existsSync(path.join(stateDir, `${routeName}-thread.endpoint`)) ? `${routeName}-thread.endpoint` : `${routeName}.endpoint`);
      remoteRoutes.push({ routeName, routeFile: file, endpointFile: preferredEndpoint });
    }
  }
  for (const remoteRoute of remoteRoutes) {
    const routePath = path.join(stateDir, remoteRoute.routeFile);
    if (!fs.existsSync(routePath)) continue;
    const route = JSON.parse(fs.readFileSync(routePath, 'utf8'));
    codex = new ThreadRouter(codex, { routeName: remoteRoute.routeName, threadId: route.threadId, threadIds: route.threadIds, threadPrefix: route.threadPrefix, routeFile: routePath, cwd: workspace,
      endpointFile: path.join(stateDir, remoteRoute.endpointFile) });
  }
  status.codex = 'connected'; writeStatus();
  const bridge = new Bridge({ codex, stateDir, secrets: [config.appSecret, tokenResponse.tenant_access_token], botId: bot.bot.open_id, log, location: config.location, executorId: config.executorId, executorLabel: config.executorLabel,
    resolveReply: async (chat, messageId) => {
      let timer;
      try {
        const result = await Promise.race([
          client.im.v1.message.get({ path: { message_id: messageId } }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('引用消息查询超时')), 5000); }),
        ]);
        if (result.code !== 0) return null;
        const message = result.data?.items?.find(x => x.message_id === messageId && x.chat_id === chat);
        if (!message || message.sender?.sender_type !== 'app' || message.sender?.id_type !== 'app_id' || message.sender?.id !== config.appId) return null;
        if (message.msg_type === 'interactive') return extractCardHeaderTitle(message.body?.content);
        if (message.msg_type === 'post') return extractPostTitle(message.body?.content);
        if (message.msg_type !== 'text') return null;
        const body = JSON.parse(message.body?.content || '{}');
        return typeof body.text === 'string' ? body.text : null;
      } finally { clearTimeout(timer); }
    },
    send: async (chat, text, deliveryId, options = {}) => {
      const uuid = deliveryId || crypto.randomUUID();
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const result = options?.replyTo
            ? await client.im.v1.message.reply({ path: { message_id: options.replyTo }, data: { msg_type: 'text', content: JSON.stringify({ text }), reply_in_thread: Boolean(options.replyInThread), uuid } })
            : await client.im.v1.message.create({ params: { receive_id_type: 'chat_id' }, data: { receive_id: chat, msg_type: 'text', content: JSON.stringify({ text }), uuid } });
          if (result.code !== 0) throw new Error(`飞书发送失败 ${result.code}: ${result.msg}`);
          log('feishu_message_sent', { chat, messageId: result.data?.message_id, replyTo: options?.replyTo || undefined });
          return result.data?.message_id;
        } catch (error) { if (attempt === 2) throw new Error(`飞书消息未发送：${error.message}`); await new Promise(r => setTimeout(r, 1000 * (attempt + 1))); }
      }
    },
    sendCard: async (chat, card, deliveryId, options = {}) => {
      const uuid = deliveryId || crypto.randomUUID();
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const result = options?.replyTo
            ? await client.im.v1.message.reply({ path: { message_id: options.replyTo }, data: { msg_type: 'interactive', content: JSON.stringify(card), reply_in_thread: Boolean(options.replyInThread), uuid } })
            : await client.im.v1.message.create({ params: { receive_id_type: 'chat_id' }, data: { receive_id: chat, msg_type: 'interactive', content: JSON.stringify(card), uuid } });
          if (result.code !== 0) throw new Error(`飞书卡片发送失败 ${result.code}: ${result.msg}`);
          log('feishu_card_sent', { chat, messageId: result.data?.message_id, replyTo: options?.replyTo || undefined });
          return result.data?.message_id;
        } catch (error) { if (attempt === 2) throw new Error(`飞书卡片未发送：${error.message}`); await new Promise(r => setTimeout(r, 1000 * (attempt + 1))); }
      }
    },
    sendPost: async (chat, post, deliveryId, options = {}) => {
      const uuid = deliveryId || crypto.randomUUID();
      const payload = post?.zh_cn || post?.en_us ? post : { zh_cn: post };
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const result = options?.replyTo
            ? await client.im.v1.message.reply({ path: { message_id: options.replyTo }, data: { msg_type: 'post', content: JSON.stringify(payload), reply_in_thread: Boolean(options.replyInThread), uuid } })
            : await client.im.v1.message.create({ params: { receive_id_type: 'chat_id' }, data: { receive_id: chat, msg_type: 'post', content: JSON.stringify(payload), uuid } });
          if (result.code !== 0) throw new Error(`飞书富文本发送失败 ${result.code}: ${result.msg}`);
          log('feishu_post_sent', { chat, messageId: result.data?.message_id, replyTo: options?.replyTo || undefined });
          return result.data?.message_id;
        } catch (error) { if (attempt === 2) throw new Error(`飞书富文本未发送：${error.message}`); await new Promise(r => setTimeout(r, 1000 * (attempt + 1))); }
      }
    },
    patchCard: async (messageId, card) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const result = await client.im.v1.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card) } });
          if (result.code !== 0) throw new Error(`飞书卡片更新失败 ${result.code}: ${result.msg}`);
          log('feishu_card_patched', { messageId });
          return;
        } catch (error) { if (attempt === 1) throw error; await new Promise(r => setTimeout(r, 600)); }
      }
    },
  });
  bridge.watches = new RemoteWatches({ stateDir, send: (...args) => bridge.send(...args), log });
  await bridge.restore();
  control = await serveControl(path.join(stateDir,'control.sock'), codex, {
    'bridge/session/import': params => bridge.importSession(params),
    'bridge/group/bind': params => bridge.bindGroup(params),
    'bridge/session/select': params => bridge.selectSession(params),
    'bridge/session/repair': params => bridge.repairSession(params),
    'bridge/session/list': () => ({ sessions: bridge.state.sessions, chats: bridge.state.chats }),
    'bridge/session/input': params => bridge.terminalInput(params),
    'bridge/session/events': params => bridge.events(params),
  });
  const dispatcher = new Lark.EventDispatcher({}).register({
    'im.message.receive_v1': data => {
      // Acknowledge events immediately. Codex work can outlive the event deadline.
      bridge.receive(data).catch(error => log('message_error', error.message));
    },
  });
  ws = new Lark.WSClient({ appId: config.appId, appSecret: config.appSecret, logger, autoReconnect: true,
    onReady: () => { status.feishu = 'connected'; writeStatus(); log('feishu_connected', { bot: bot.bot.app_name, ownerBound: !!bridge.state.owner }); },
    onReconnecting: () => { status.feishu = 'reconnecting'; writeStatus(); log('feishu_reconnecting'); },
    onReconnected: () => { status.feishu = 'connected'; writeStatus(); log('feishu_reconnected'); },
    onError: error => { status.feishu = 'failed'; writeStatus(); log('feishu_failed', error.message); stop(1); },
  });
  await ws.start({ eventDispatcher: dispatcher });
  remoteTimer = setInterval(() => bridge.watches.tick().catch(error => log('remote_watch_tick_error', error.message)), 10000);
  bridge.watches.tick().catch(error => log('remote_watch_tick_error', error.message));
  const pollNativeReplies = () => bridge.pollNativeReplies().catch(error => log('native_reply_poll_error', error.message));
  nativeReplyTimer = setInterval(pollNativeReplies, 10000);
  pollNativeReplies();
  heartbeat = setInterval(() => { status.feishu = ws.getConnectionStatus().state; status.ownerBound = !!bridge.state.owner; writeStatus(); }, 15000);
  writeStatus(); log('bridge_started');
} catch (error) { log('startup_failed', error.message); await stop(1); }
