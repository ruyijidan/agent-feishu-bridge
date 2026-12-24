import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { readJson, writePrivate } from './config.mjs';
import { getServerHosts, sshArgs } from './ssh.mjs';

export function validateWatch(host, file) {
  if (!getServerHosts().has(host)) throw new Error('远程监听仅支持已配置的开发服务器（BRIDGE_SSH_HOSTS）');
  if (!/^\/(?:home\/[^/]+|root)\/\.codex\/sessions\/[A-Za-z0-9_./-]+\.jsonl$/.test(file) || file.split('/').includes('..')) throw new Error('监听目标必须是 Codex 会话 JSONL 文件');
}

export function detectSessions(command, output = '') {
  const configured = [...getServerHosts()];
  if (!configured.length || !/\bssh\b/.test(command)) return [];
  const escaped = configured.map(h => h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const hostRe = new RegExp(`(?:[A-Za-z0-9_.-]+@)?(${escaped})\\b`, "g");
  const hosts = [...new Set([...command.matchAll(hostRe)].map(m => m[1]))];
  if (hosts.length !== 1 || !/\bssh\b/.test(command)) return [];
  // Only explicit targets in the command; directory listing output may contain unrelated sessions.
  const files = [...new Set([...command.matchAll(/\/(?:home\/[^/\s'"\\]+|root)\/\.codex\/sessions\/[A-Za-z0-9_./-]+\.jsonl/g)].map(m => m[0]))];
  if (files.length !== 1) return [];
  return files.filter(file => { try { validateWatch(hosts[0], file); return true; } catch { return false; } }).map(file => ({ host: hosts[0], file }));
}

export function remoteScript(watch) {
  const request = Buffer.from(JSON.stringify({ file: watch.file, cursor: watch.cursor ?? null, since: watch.since })).toString('base64');
  return `import pathlib,json,base64,datetime
r=json.loads(base64.b64decode('${request}'))
p=pathlib.Path(r['file']); size=p.stat().st_size
cursor=r['cursor']; initial=cursor is None or cursor>size
start=max(0,size-1048576) if initial else cursor
events=[]; last=None
with p.open('rb') as f:
 f.seek(start)
 if initial and start: f.readline()
 end=f.tell()+1048576
 while f.tell()<end:
  pos=f.tell(); line=f.readline()
  if not line: break
  if not line.endswith(b'\\n'): f.seek(pos); break
  try: row=json.loads(line)
  except (ValueError,UnicodeDecodeError): continue
  payload=row.get('payload',{}); kind=payload.get('type')
  if row.get('type')!='event_msg': continue
  if kind not in ['task_started','task_complete','turn_aborted','task_failed']: continue
  time=row.get('timestamp','')
  if r.get('since') and time and time<r['since']: continue
  text=payload.get('last_agent_message') or payload.get('message') or payload.get('reason') or ''
  events.append({'kind':kind,'time':time,'turnId':payload.get('turn_id') or payload.get('root_turn_id'),'text':str(text)[:60000]})
 cursor=f.tell()
print(json.dumps({'cursor':cursor,'size':size,'events':events},ensure_ascii=False))
`;
}

export async function fetchRemote(watch) {
  validateWatch(watch.host, watch.file);
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/ssh', sshArgs(watch.host, 'python3 -'), { stdio: ['pipe','pipe','pipe'] });
    let stdout = '', stderr = '', settled = false;
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(value); };
    const timer = setTimeout(() => { child.kill('SIGTERM'); finish(new Error('远程会话读取超时')); }, 30000);
    child.on('error', error => finish(error));
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length > 4 * 1024 * 1024) { child.kill('SIGTERM'); finish(new Error('远程会话返回过大')); }
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-1000); });
    child.on('close', code => {
      if (code !== 0) return finish(new Error(`SSH 会话读取失败 (${code})：${stderr.trim()}`));
      try { finish(null, JSON.parse(stdout)); } catch { finish(new Error('远程会话返回格式不正确')); }
    });
    child.stdin.end(remoteScript(watch));
  });
}

export class RemoteWatches {
  constructor({ stateDir, send, log = console.log, fetch = fetchRemote, now = () => Date.now() }) {
    this.file = path.join(stateDir, 'remote-watches.json'); this.send = send; this.log = log; this.fetch = fetch; this.now = now;
    this.state = readJson(this.file, { watches: [] }); this.busy = false;
  }
  save() { writePrivate(this.file, this.state); }
  register(chat, host, file, since = new Date(this.now()).toISOString(), metadata = {}) {
    validateWatch(host, file);
    const old = this.state.watches.find(w => w.chat === chat && w.host === host && w.file === file);
    if (old) { if (metadata.label) old.label = metadata.label; if (metadata.sessionId) old.sessionId = metadata.sessionId; this.save(); return old; }
    const watch = { sessionId: metadata.sessionId, label: metadata.label, id: crypto.randomBytes(5).toString('hex'), chat, host, file, since, cursor: null, sent: [], status: 'watching', errors: 0 };
    this.state.watches.push(watch); this.save(); this.log('remote_watch_registered', { id: watch.id, host });
    return watch;
  }
  remove(chat, id) {
    const watch = this.state.watches.find(w => w.chat === chat && w.id === id);
    if (!watch) return false;
    this.state.watches = this.state.watches.filter(w => w !== watch);
    (this.state.archived ||= []).push({ ...watch, removedAt: new Date(this.now()).toISOString() });
    this.save(); return true;
  }
  summary(chat) {
    return this.state.watches.filter(w => w.chat === chat).map(w => `${w.label || '远程会话'} [${w.id}] ${w.host}：${w.errors ? '读取失败，自动重试' : w.status === 'running' ? '远程执行中' : w.status === 'completed' ? '已回传完成结果，继续监听' : '监听中'}\n${w.file}`).join('\n') || '尚未绑定远程会话';
  }
  async tick() {
    if (this.busy) return; this.busy = true;
    const queue = [...this.state.watches];
    // A slow host must not prevent every other session from returning results.
    const worker = async () => { while (queue.length) { const watch = queue.shift(); if (this.state.watches.includes(watch) && (!watch.nextCheckAt || watch.nextCheckAt <= this.now())) await this.poll(watch); } };
    try { await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker)); }
    finally { this.busy = false; }
  }
  async poll(watch) {
    try {
      const result = await this.fetch(watch);
      if (!this.state.watches.includes(watch)) return;
      for (const event of result.events) {
        const key = crypto.createHash('sha256').update(JSON.stringify([event.kind,event.turnId,event.time,event.text])).digest('hex');
        if (watch.sent.includes(key)) continue;
        if (event.kind === 'task_started') {
          watch.status = 'running'; watch.activeSince = event.time;
          watch.sent = [...watch.sent, key].slice(-1000); this.save();
        }
        else {
          const completed = event.kind === 'task_complete';
          const title = completed ? '远程任务已完成' : '远程任务已中止或失败';
          // Commit the cursor only after delivery; stable IDs avoid duplicates on retry.
          const time = new Date(event.time).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
          await this.send(watch.chat, `${title}（${watch.host} · ${watch.label || "远程会话"} · ${watch.id}）\n\n${event.text || '会话已记录结束事件，但没有返回文字结论。'}\n\n完成时间：${time}（北京时间）`, `remote-${watch.id}-${key}`);
          watch.sent = [...watch.sent, key].slice(-1000); watch.status = completed ? 'completed' : 'failed'; watch.lastResultAt = event.time;
          this.save(); this.log('remote_result_delivered', { id: watch.id, host: watch.host, turnId: event.turnId });
        }
      }
      watch.cursor = result.cursor; watch.errors = 0; watch.lastChecked = new Date(this.now()).toISOString();
      watch.lastError = null; watch.nextCheckAt = null;
      this.save();
    } catch (error) {
      if (!this.state.watches.includes(watch)) return;
      watch.errors = (watch.errors || 0) + 1; watch.lastError = error.message;
      watch.nextCheckAt = this.now() + Math.min(300000, 10000 * 2 ** Math.min(watch.errors - 1, 5)); this.save();
      this.log('remote_watch_error', { id: watch.id, host: watch.host, error: error.message });
      if (watch.errors === 3) {
        try { await this.send(watch.chat, `暂时无法读取 ${watch.host} 的远程任务结果 [${watch.id}]（${watch.label || "远程会话"}），正在自动重试；恢复后会补发完成结果。`); } catch {}
      }
    }
  }
}
