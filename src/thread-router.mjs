import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { Codex } from './codex.mjs';

export class ThreadRouter extends EventEmitter {
  constructor(primary, { threadId, threadIds = [threadId], threadPrefix = '', routeFile = null, endpointFile, routeName = 'mac', cwd, createClient = socket => new Codex(null, cwd, null, 'relay', { socket }) }) {
    super();
    this.primary = primary;
    this.threadIds = new Set(threadIds.filter(Boolean));
    this.threadPrefix = typeof threadPrefix === 'string' ? threadPrefix : '';
    this.routeFile = routeFile;
    this.routeMtimeMs = 0;
    this.endpointFile = endpointFile;
    this.routeName = routeName;
    this.createClient = createClient;
    this.macRequests = new Map();
    this.nextRequest = 1;
    this.macSocketPath = null;
    for (const type of ['notification', 'request']) primary.on(type, message => this.emit(type, message));
  }

  reloadRoutes() {
    if (!this.routeFile) return;
    try {
      const mtimeMs = fs.statSync(this.routeFile).mtimeMs;
      if (mtimeMs === this.routeMtimeMs) return;
      const parsed = JSON.parse(fs.readFileSync(this.routeFile, 'utf8'));
      const ids = Array.isArray(parsed.threadIds) ? parsed.threadIds : (parsed.threadId ? [parsed.threadId] : []);
      this.threadIds = new Set(ids.filter(Boolean));
      if (typeof parsed.threadPrefix === 'string') this.threadPrefix = parsed.threadPrefix;
      this.routeMtimeMs = mtimeMs;
    } catch {}
  }
  ownsThread(threadId) {
    if (typeof threadId !== 'string' || !threadId) return false;
    if (this.threadIds.has(threadId)) return true;
    if (this.threadPrefix && threadId.startsWith(this.threadPrefix)) return true;
    this.reloadRoutes();
    return this.threadIds.has(threadId) || Boolean(this.threadPrefix && threadId.startsWith(this.threadPrefix));
  }
  isMacThread(threadId) { return (this.routeName === 'mac' && this.ownsThread(threadId)) || this.primary.isMacThread?.(threadId) || false; }
  isRoutedThread(threadId) { return this.ownsThread(threadId) || this.primary.isRoutedThread?.(threadId) || false; }

  readEndpointSocket() {
    try {
      return fs.readFileSync(this.endpointFile, 'utf8').trim();
    } catch {
      return '';
    }
  }

  dropStaleClient() {
    const stale = this.macClient;
    this.macConnection = null;
    this.macClient = null;
    this.macSocketPath = null;
    this.macRequests.clear();
    if (stale) {
      try { stale.close(); } catch {}
    }
    for (const threadId of this.threadIds) this.emit('threadDisconnected', threadId);
  }

  async connectMac() {
    if (this.macConnection) {
      const latestSocket = this.readEndpointSocket();
      if (latestSocket && this.macSocketPath && latestSocket !== this.macSocketPath) {
        this.dropStaleClient();
      } else {
        return this.macConnection;
      }
    }
    const connect = async () => {
      const socket = fs.readFileSync(this.endpointFile, 'utf8').trim();
      const baseDir = this.endpointFile.replace(/\/[^/]+$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (!new RegExp(`^${baseDir}/${this.routeName}-[a-f0-9]{12}\\.sock$`).test(socket)) throw new Error(`${this.routeName} 中继地址无效`);
      const client = this.createClient(socket);
      client.on('fatal', () => {
        if (this.macClient !== client) return;
        this.macConnection = null;
        this.macClient = null;
        this.macSocketPath = null;
        this.macRequests.clear();
        for (const threadId of this.threadIds) this.emit('threadDisconnected', threadId);
      });
      client.on('request', message => {
        if (this.macClient !== client) return;
        if (!this.ownsThread(message.params?.threadId)) return;
        const id = `${this.routeName}:${this.nextRequest++}`;
        this.macRequests.set(id, { client, id: message.id });
        this.emit('request', { ...message, id });
      });
      client.on('notification', message => {
        if (this.macClient !== client) return;
        if (!this.ownsThread(message.params?.threadId)) return;
        if (message.method === 'serverRequest/resolved') {
          const request = [...this.macRequests].find(([, r]) => r.id === message.params.requestId);
          if (request) {
            this.macRequests.delete(request[0]);
            message = { ...message, params: { ...message.params, requestId: request[0] } };
          }
        }
        this.emit('notification', message);
      });
      this.macClient = client;
      this.macSocketPath = socket;
      try { await client.start(); return client; }
      catch (error) {
        if (this.macClient === client) {
          this.macClient = null;
          this.macSocketPath = null;
        }
        client.close();
        throw error;
      }
    };
    this.macConnection = connect().catch(error => {
      this.macConnection = null;
      throw new Error(`${this.routeName} 会话中继不可用：${error.message}`);
    });
    return this.macConnection;
  }

  async call(method, params = {}, timeout) {
    if (!this.ownsThread(params.threadId)) return this.primary.call(method, params, timeout);
    return (await this.connectMac()).call(method, params, timeout);
  }

  respond(id, result) { this.answer(id, 'respond', result); }
  reject(id, message) { this.answer(id, 'reject', message); }

  answer(id, method, value) {
    if (typeof id !== 'string' || !id.startsWith(`${this.routeName}:`)) {
      this.primary[method](id, value);
      return;
    }
    const request = this.macRequests.get(id);
    if (request) request.client[method](request.id, value);
  }

  close() { this.macClient?.close(); this.primary.close(); }
}
