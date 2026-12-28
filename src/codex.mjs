import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import net from 'node:net';
import WebSocket from 'ws';
import { sshArgs, shellQuote } from './ssh.mjs';

export class Codex extends EventEmitter {
  constructor(binary, cwd, codexHome, transport = 'stdio', remote = {}) {
    super(); this.binary = binary; this.cwd = cwd; this.codexHome = codexHome; this.transport = transport; this.remote = remote; this.nextId = 1; this.pending = new Map();
  }

  async start() {
    if (this.transport === 'relay') {
      const relay = this.relay = net.createConnection(this.remote.socket);
      await new Promise((resolve, reject) => {
        const onConnect = () => { relay.off('error', onError); resolve(); };
        const onError = error => { relay.off('connect', onConnect); reject(error); };
        relay.once('connect', onConnect);
        relay.once('error', onError);
      });
      this.lines = readline.createInterface({ input: relay });
      this.lines.on('error', () => {});
      this.lines.on('line', line => this.onMessage(line));
      relay.on('close', () => this.fail(new Error('远程原生 Codex 中继已断开')));
      relay.on('error', error => this.fail(error));
    } else if (this.transport === 'unix') {
      const socket = path.join(this.codexHome, 'app-server-control/app-server-control.sock');
      this.socket = new WebSocket(`ws+unix://${socket}:/`, { handshakeTimeout: 10000 });
      this.socket.on('message', data => this.onMessage(String(data)));
      this.socket.on('error', error => this.fail(error));
      this.socket.on('close', () => this.fail(new Error('本机 Codex 服务连接已关闭')));
      await new Promise((resolve, reject) => { this.socket.once('open', resolve); this.socket.once('error', reject); });
    } else {
    let binary = this.binary;
    let args = this.transport === 'proxy' ? ['app-server', 'proxy'] : ['app-server', '--listen', 'stdio://'];
    if (this.transport === 'ssh') {
      const command = this.remote.launcher ? shellQuote(this.remote.launcher) : `env CODEX_HOME=${shellQuote(this.codexHome)} ${shellQuote(this.binary)} app-server --listen stdio://`;
      binary = '/usr/bin/ssh'; args = sshArgs(this.remote.host, command);
    }
    this.proc = spawn(binary, args, {
      cwd: this.cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...(this.codexHome ? { CODEX_HOME: this.codexHome } : {}) },
    });
    this.proc.stdin.on('error', error => this.emit('diagnostic', error.message));
    this.proc.on('error', error => this.fail(error));
    this.proc.on('exit', (code, signal) => this.fail(new Error(`Codex 进程退出 (${code ?? signal})`)));
    this.lines = readline.createInterface({ input: this.proc.stdout });
    this.lines.on('error', () => {});
    this.lines.on('line', line => this.onMessage(line));
    // Never log raw stdout or stderr: configuration and tool output may contain secrets.
    this.proc.stderr.on('data', () => {});
    }
    const result = await this.call('initialize', { clientInfo: { name: 'codex_feishu_bridge', title: 'Codex Feishu Bridge', version: '1.0.0' }, capabilities: { experimentalApi: true } }, 90000);
    this.send({ method: 'initialized', params: {} });
    return result;
  }

  onMessage(line) {
      let msg; try { msg = JSON.parse(line); } catch { return; }
      if (msg.method && msg.id !== undefined) this.emit('request', msg);
      else if (msg.method) this.emit('notification', msg);
      else if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id); if (!entry) return;
        this.pending.delete(msg.id); clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message)); else entry.resolve(msg.result);
      }
  }

  fail(error) {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); }
    this.pending.clear();
    if (!this.closing) this.emit('fatal', error);
  }

  send(message) {
    if (this.relay) {
      if (this.relay.destroyed || !this.relay.writable) throw new Error('远程原生 Codex 中继不可用');
      this.relay.write(JSON.stringify(message) + '\n');
      return;
    }
    if (this.socket) {
      if (this.socket.readyState !== WebSocket.OPEN) throw new Error('本机 Codex 服务尚未连接');
      this.socket.send(JSON.stringify(message)); return;
    }
    if (!this.proc?.stdin.writable) throw new Error('Codex 连接不可用');
    this.proc.stdin.write(JSON.stringify(message) + '\n');
  }

  call(method, params = {}, timeout = 60000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Codex 请求超时：${method}`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  respond(id, result) { this.send({ id, result }); }
  reject(id, message) { this.send({ id, error: { code: -32601, message } }); }
  close() { this.closing = true; this.proc?.stdin.end(); this.proc?.kill('SIGTERM'); this.socket?.close(); this.relay?.destroy(); }
}
