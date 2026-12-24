import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';

/**
 * Generic reverse-SSH relay for forwarding whitelisted local Codex App Server
 * threads from a workstation (e.g. macOS laptop) to a remote Linux Feishu bridge.
 *
 * Required env:
 *   BRIDGE_SSH_TARGET    e.g. "root@192.0.2.10"
 *   RELAY_THREAD_IDS     comma-separated allowed Codex thread IDs
 *
 * Optional env:
 *   RELAY_ROUTE_NAME     default: "workstation"
 *   RELAY_LOCAL_SOCKET   default: "~/.config/agent-feishu-bridge/relay.sock"
 *   CODEX_APP_SOCKET     default: "~/.codex/app-server-control/app-server-control.sock"
 *   BRIDGE_REMOTE_STATE  default: "/var/lib/agent-feishu-bridge"
 */
const sshTarget = (process.env.BRIDGE_SSH_TARGET || '').trim();
const routeName = (process.env.RELAY_ROUTE_NAME || 'workstation').trim();
const threadIds = new Set(
  (process.env.RELAY_THREAD_IDS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
);
if (!sshTarget) throw new Error('Missing BRIDGE_SSH_TARGET');
if (!/^[a-z0-9_-]{1,24}$/i.test(routeName)) throw new Error('Invalid RELAY_ROUTE_NAME');
if (threadIds.size === 0) throw new Error('Missing RELAY_THREAD_IDS (comma-separated)');

const localSocket = process.env.RELAY_LOCAL_SOCKET || path.join(os.homedir(), '.config/agent-feishu-bridge/relay.sock');
const appSocket = process.env.CODEX_APP_SOCKET || path.join(os.homedir(), '.codex/app-server-control/app-server-control.sock');
const remoteStateDir = process.env.BRIDGE_REMOTE_STATE || '/var/lib/agent-feishu-bridge';
const pointer = path.posix.join(remoteStateDir, `${routeName}.endpoint`);
const methods = new Set([
  'thread/read',
  'thread/resume',
  'thread/turns/list',
  'thread/goal/get',
  'thread/goal/set',
  'turn/start',
  'turn/steer',
  'turn/interrupt',
]);

let stopping = false;
let tunnel;
let retry;

function bridgeConnection(peer) {
  const app = new WebSocket(`ws+unix://${appSocket}:/`, { handshakeTimeout: 5000 });
  const inputs = readline.createInterface({ input: peer, crlfDelay: Infinity });
  const requests = new Set();
  const pending = [];
  let bytes = 0;
  const send = message => peer.writable && peer.write(JSON.stringify(message) + '\n');
  const reject = (id, message) => {
    if (id !== undefined) send({ id, error: { code: -32602, message } });
  };
  function stopPeer() { inputs.close(); peer.destroy(); app.terminate(); }
  peer.on('error', stopPeer);
  peer.on('close', () => { inputs.close(); app.terminate(); });
  app.on('error', () => peer.destroy());
  app.on('close', () => peer.destroy());
  app.on('open', () => { for (const message of pending) app.send(message); pending.length = 0; });
  app.on('message', data => {
    let m;
    try { m = JSON.parse(String(data)); } catch { return stopPeer(); }
    if (m.method) {
      if (!threadIds.has(m.params?.threadId)) return;
      if (m.id !== undefined) requests.add(m.id);
    }
    send(m);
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
    if (!m || typeof m !== 'object') return stopPeer();
    if (!m.method) {
      if (!requests.delete(m.id)) return reject(m.id, '未知的 Codex 请求');
    } else if (!['initialize', 'initialized'].includes(m.method)) {
      const threadId = m.params?.threadId;
      if (!methods.has(m.method) || !threadIds.has(threadId)) {
        return reject(m.id, '此飞书入口只允许操作已绑定白名单内的会话');
      }
      if (m.method === 'thread/read' || m.method === 'thread/resume') {
        m.params = m.method === 'thread/read' ? { threadId, includeTurns: false } : { threadId, excludeTurns: true };
      } else if (m.method === 'turn/start') {
        m.params = { threadId, input: m.params.input, clientUserMessageId: m.params.clientUserMessageId };
      }
    }
    const wire = JSON.stringify(m);
    if (app.readyState === WebSocket.OPEN) app.send(wire);
    else if (app.readyState === WebSocket.CONNECTING && pending.length < 20) pending.push(wire);
    else stopPeer();
  });
}

function connectTunnel() {
  if (stopping) return;
  const remoteSocket = path.posix.join(remoteStateDir, `${routeName}-${randomBytes(6).toString('hex')}.sock`);
  const remoteCommand = `umask 077; trap 'rm -f "${remoteSocket}" "${remoteSocket}.endpoint"' EXIT; test -S "${remoteSocket}" && printf '%s\\n' "${remoteSocket}" > "${remoteSocket}.endpoint" && mv -f "${remoteSocket}.endpoint" "${pointer}" && cat >/dev/null`;
  tunnel = spawn('/usr/bin/ssh', [
    '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ConnectTimeout=6', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    '-R', `${remoteSocket}:${localSocket}`, sshTarget, remoteCommand,
  ], { stdio: ['pipe', 'ignore', 'inherit'] });
  tunnel.stdin.on('error', () => {});
  tunnel.on('error', error => console.error(error.message));
  tunnel.on('close', () => { if (!stopping) retry = setTimeout(connectTunnel, 5000); });
}

process.umask(0o077);
fs.mkdirSync(path.dirname(localSocket), { recursive: true, mode: 0o700 });
try {
  if (fs.lstatSync(localSocket).isSocket()) fs.unlinkSync(localSocket);
  else throw new Error('中继路径已被非 socket 文件占用');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const server = net.createServer(bridgeConnection);
server.listen(localSocket, connectTunnel);

function stop() {
  stopping = true;
  clearTimeout(retry);
  tunnel?.kill('SIGTERM');
  server.close();
  setTimeout(() => process.exit(0), 300).unref();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
