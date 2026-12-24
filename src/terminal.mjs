#!/usr/bin/env node
import readline from 'node:readline';
import path from 'node:path';
import os from 'node:os';
import { controlCall } from './control.mjs';

const args = process.argv.slice(2);
const flag = key => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;
const socket = flag('--socket') || path.join(process.env.CODEX_FEISHU_STATE_DIR || '/var/lib/codex-feishu', 'control.sock');
const call = (method, params) => controlCall(socket, method, params);
let sessionId, cursor, polling = false, closed = false;
let inputQueue = Promise.resolve();
let timer;
function show(text) { process.stdout.write('\n' + text + '\n'); }
async function sessions() {
  const data = await call('bridge/session/list');
  const all = Object.values(data.sessions).flatMap(group => Object.values(group));
  for (const s of all) show(`${s.name} [${s.id}]${s.id === sessionId ? ' ← 当前终端' : ''}`);
  return all;
}
async function select(selector) {
  const all = await sessions();
  const found = all.find(s => s.id === selector || s.name === selector);
  if (!found) throw new Error('找不到会话；使用 /sessions 查看');
  sessionId = found.id; cursor = undefined;
  show(`终端已连接 ${found.name} [${sessionId}]。与飞书共用执行端和上下文；普通文字会提交任务或补充要求。`);
  await poll();
}
async function poll() {
  if (!sessionId || polling || closed) return;
  polling = true; const target = sessionId;
  try {
    const result = await call('bridge/session/events', { sessionId, ...(cursor === undefined ? {} : { after: cursor }) });
    if (sessionId !== target) return;
    if (result.gap) show('较早通知已超出保留范围，可在飞书或任务日志中查看。');
    for (const event of result.events) show(event.text);
    cursor = result.cursor;
  } catch (error) { show('通知读取失败：' + error.message); }
  finally { polling = false; }
}
async function input(line) {
  line = line.trim(); if (!line) return;
  if (line === '/quit') { rl.close(); return; }
  if (line === '/help') { show('/sessions 列表；/use 名称或ID 切换终端目标；/stop 中断当前轮次；/quit 仅关闭终端，服务器任务继续。普通文字发送到当前会话。'); return; }
  if (line === '/sessions') { await sessions(); return; }
  if (line.startsWith('/use ')) { await select(line.slice(5).trim()); return; }
  if (!sessionId) throw new Error('请先用 /use 名称或ID 选择会话');
  const result = await call('bridge/session/input', { sessionId, ...(line === '/stop' ? { action: 'stop' } : { text: line }) });
  show(result.accepted ? `已提交：${result.mode}。结果会同时显示在终端与飞书。` : `未提交：${result.error || '请检查服务状态'}`);
}
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
rl.on('line', line => {
  if (line.trim() === '/stop') { input(line).catch(e => show(e.message)); return; }
  inputQueue = inputQueue.then(() => input(line)).catch(error => show(error.message));
});
rl.on('close', () => { closed = true; clearInterval(timer); inputQueue.finally(() => show('终端已断开，服务器任务继续运行。')).catch(() => {}); });
rl.pause();
try {
  show(`飞书共享终端（${os.hostname()}），/help 查看说明。`);
  if (flag('--session')) await select(flag('--session')); else await sessions();
  timer = setInterval(poll, 1500); timer.unref();
  if (!closed) rl.resume();
} catch (error) { show(error.message); process.exitCode = 1; rl.close(); }
