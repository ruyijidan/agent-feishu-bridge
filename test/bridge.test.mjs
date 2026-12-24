process.env.BRIDGE_SSH_HOSTS = '192.0.2.10,192.0.2.11,192.0.2.12';
process.env.BRIDGE_HOST_ALIASES = 'node1=192.0.2.10,node2=192.0.2.11,node3=192.0.2.12';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Bridge } from '../src/bridge.mjs';
import { writePrivate, splitText, redact, parseEnv } from '../src/config.mjs';

class FakeCodex extends EventEmitter {
  calls = []; responses = [];
  async call(method, params) {
    this.calls.push({ method, params });
    if (method.startsWith('thread/')) return { thread: { id: params.threadId || 'thread1' } };
    if (method === 'turn/start') return { turn: { id: 'turn1' } };
    return {};
  }
  respond(id, result) { this.responses.push({ id, result }); }
  reject(id, message) { this.responses.push({ id, error: message }); }
}

function setup(t, paired = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-feishu-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (paired) writePrivate(path.join(dir, 'bridge.json'), { owner: { openId: 'owner', chatId: 'dm' }, chats: {}, seen: {} });
  const codex = new FakeCodex(); const sent = [];
  const bridge = new Bridge({ codex, send: async (chat, text) => { sent.push({ chat, text }); }, stateDir: dir, botId: 'bot', secrets: ['MY_PRIVATE_SECRET'], log: () => {} });
  let n = 0;
  const message = (text, opts = {}) => ({ sender: { sender_type: 'user', sender_id: { open_id: opts.sender || 'owner' } }, message: {
    message_id: opts.id || `m${++n}`, chat_id: opts.chat || 'dm', chat_type: opts.group ? 'group' : 'p2p', create_time: String(Date.now()),
    message_type: 'text', content: JSON.stringify({ text }), mentions: opts.mention ? [{ key: '@_user_1', id: { open_id: 'bot' } }] : [],
  } });
  return { bridge, codex, sent, message, dir };
}

test('unpaired users cannot execute tasks and only correct private pairing binds owner', async t => {
  const { bridge, codex, sent, message } = setup(t, false);
  await bridge.receive(message('执行任务'));
  await bridge.receive(message('绑定 ' + '0'.repeat(20)));
  await bridge.receive(message('绑定 ' + bridge.pairing.code, { group: true }));
  assert.equal(codex.calls.length, 0); assert.equal(bridge.state.owner, null);
  await bridge.receive(message('绑定 ' + bridge.pairing.code));
  assert.equal(bridge.state.owner.openId, 'owner'); assert.match(sent.at(-1).text, /绑定成功/);
});

test('other people cannot execute, stop, or approve an owner task', async t => {
  const { bridge, codex, message } = setup(t);
  await bridge.receive(message('查看项目'));
  const n = codex.calls.length;
  await bridge.receive(message('停止', { sender: 'outsider' }));
  await bridge.receive(message('查看密钥', { sender: 'outsider' }));
  assert.equal(codex.calls.length, n);
});

test('duplicate delivery and concurrent prompts do not launch duplicate turns', async t => {
  const { bridge, codex, message } = setup(t);
  const data = message('查看项目', { id: 'same' });
  await Promise.all([bridge.receive(data), bridge.receive(data), bridge.receive(message('再跑一次'))]);
  assert.equal(codex.calls.filter(x => x.method === 'turn/start').length, 1);
});

test('group messages require an explicit mention of this bot', async t => {
  const { bridge, codex, message } = setup(t);
  await bridge.receive(message('查看项目', { group: true, chat: 'group1' }));
  assert.equal(codex.calls.length, 0);
  await bridge.receive(message('@_user_1 查看项目', { group: true, chat: 'group1', mention: true }));
  assert.equal(codex.calls.at(-1).params.input[0].text, '查看项目');
});

test('stop interrupts the active turn without launching another turn', async t => {
  const { bridge, codex, message } = setup(t);
  await bridge.receive(message('查看项目'));
  await bridge.receive(message('停止'));
  assert.deepEqual(codex.calls.at(-1), { method: 'turn/interrupt', params: { threadId: 'thread1', turnId: 'turn1' } });
});

test('owner tasks use never/full-access and execute permission requests without approval prompts', async t => {
  const { bridge, codex, sent, message } = setup(t);
  await bridge.receive(message('查看项目'));
  assert.equal(codex.calls[0].params.approvalPolicy, 'never');
  assert.equal(codex.calls[0].params.sandbox, 'danger-full-access');
  assert.equal(codex.calls[0].params.approvalsReviewer, 'user');
  assert.equal(codex.calls[1].params.approvalPolicy, 'never');
  assert.deepEqual(codex.calls[1].params.sandboxPolicy, { type: 'dangerFullAccess' });
  for (const [id, method] of [[100,'item/commandExecution/requestApproval'],[101,'item/fileChange/requestApproval']]) {
    await bridge.onRequest({ id, method, params: { threadId: 'thread1', turnId: 'turn1' } });
  }
  await bridge.onRequest({ id: 102, method: 'item/permissions/requestApproval', params: { threadId: 'thread1', permissions: { network: { enabled: true } } } });
  assert.deepEqual(codex.responses, [
    { id: 100, result: { decision: 'accept' } },
    { id: 101, result: { decision: 'accept' } },
    { id: 102, result: { permissions: { network: { enabled: true } }, scope: 'session' } },
  ]);
  assert.equal(bridge.approvals.size,0);
  assert.ok(!sent.some(x=>x.text.includes('需要审批')));
  await bridge.onRequest({ id: 103, method:'item/commandExecution/requestApproval', params: { threadId: 'unknown' } });
  assert.ok(codex.responses.at(-1).error);
});

test('persistent session resumes after restart and new session does not erase history', async t => {
  const { bridge, codex, message, dir } = setup(t);
  await bridge.receive(message('查看项目'));
  await bridge.onNotification({ method: 'turn/completed', params: { threadId: 'thread1', turn: { id: 'turn1', status: 'completed' } } });
  const next = new Bridge({ codex: new FakeCodex(), send: async () => {}, stateDir: dir, botId: 'bot', log: () => {} });
  await next.receive(message('继续', { id: 'restart-message' }));
  assert.equal(next.codex.calls[0].method, 'thread/resume');
  assert.equal(next.codex.calls[0].params.threadId, 'thread1');
  await bridge.receive(message('新会话'));
  assert.notEqual(bridge.state.chats.dm.activeSession, 'default');
  assert.equal(bridge.sessions.dm.default.threadId, 'thread1');
  assert.ok(codex.calls.every(x => x.method !== 'thread/delete'));
});

test('completion returns final answer and clears stale approvals', async t => {
  const { bridge, sent, message } = setup(t);
  await bridge.receive(message('查看项目'));
  await bridge.onRequest({ id: 100, method: 'item/fileChange/requestApproval', params: { threadId: 'thread1' } });
  await bridge.onNotification({ method: 'item/completed', params: { threadId: 'thread1', item: { type: 'agentMessage', phase: 'final_answer', text: '已完成 MY_PRIVATE_SECRET' } } });
  await bridge.onNotification({ method: 'turn/completed', params: { threadId: 'thread1', turn: { id: 'turn1', status: 'completed' } } });
  assert.equal(bridge.runtime.get('dm').busy, false); assert.equal(bridge.approvals.size, 0);
  assert.match(sent.at(-1).text, /已完成/); assert.ok(!sent.some(x => x.text.includes('MY_PRIVATE_SECRET')));
});

test('multi-question input requires one answer per question', async t => {
  const { bridge, codex, message } = setup(t);
  await bridge.receive(message('查看项目'));
  await bridge.onRequest({ id: 200, method: 'item/tool/requestUserInput', params: { threadId: 'thread1', questions: [{ id: 'a', question: '服务器？' }, { id: 'b', question: '项目？' }] } });
  const id = [...bridge.approvals.keys()][0];
  await bridge.receive(message(`回答 ${id} 36`)); assert.equal(codex.responses.length, 0);
  await bridge.receive(message(`回答 ${id} 36 | digital_server`));
  assert.deepEqual(codex.responses[0].result.answers, { a: { answers: ['36'] }, b: { answers: ['digital_server'] } });
});

test('unknown interactions fail closed instead of auto-approving', async t => {
  const { bridge, codex, message } = setup(t);
  await bridge.receive(message('查看项目'));
  await bridge.onRequest({ id: 300, method: 'mcpServer/elicitation/request', params: { threadId: 'thread1' } });
  assert.equal(codex.responses[0].result.action, 'decline');
});

test('UTF8 splitting preserves content and redaction removes bearer and JWT secrets', () => {
  const text = '文字🙂'.repeat(5000); const chunks = splitText(text);
  assert.equal(chunks.join(''), text); assert.ok(chunks.every(x => Buffer.byteLength(x) <= 12000));
  assert.ok(!redact('Bearer private_token').includes('private_token'));
  assert.equal(parseEnv('A="hello"\n#ignore\nB=world').A, 'hello');
});

test('restart reattaches to an active task and handles replayed approvals without losing stop control', async t => {
  const { bridge, codex, message } = setup(t);
  bridge.state.chats.dm = { threadId: 'thread1' };
  codex.call = async (method, params) => {
    codex.calls.push({ method, params });
    if (method === 'thread/resume') {
      await bridge.onRequest({ id: 500, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread1' } });
      return { thread: { id: 'thread1', status: { type: 'active' } } };
    }
    if (method === 'thread/turns/list') return { data: [{ id: 'existing-turn', status: 'inProgress', startedAt: 100 }] };
    return {};
  };
  await bridge.restore();
  assert.equal(bridge.runtime.get('dm').turnId, 'existing-turn');
  assert.equal(bridge.runtime.get('dm').busy, true);
  assert.deepEqual(codex.responses[0], { id: 500, result: { decision: 'accept' } });
  await bridge.receive(message('停止'));
  assert.equal(codex.calls.at(-1).params.turnId, 'existing-turn');
});

test('a thread lost before its first turn is recreated on the next message', async t => {
  const {bridge,codex,message}=setup(t);bridge.state.chats.dm={threadId:'lost-thread'};
  const original=codex.call.bind(codex);
  codex.call=async(method,params)=>{if(method==='thread/resume')throw new Error('no rollout found for thread id lost-thread');return original(method,params);};
  await bridge.restore();assert.equal(bridge.state.chats.dm.threadId,null);
  await bridge.receive(message('继续任务'));
  assert.equal(codex.calls[0].method,'thread/start');assert.equal(codex.calls.at(-1).method,'turn/start');
});

test('legacy Codex versions restore active turns through thread/read', async t => {
  const {bridge,codex}=setup(t);bridge.state.chats.dm={threadId:'legacy-thread'};
  codex.call=async(method)=>{
    if(method==='thread/resume')return {thread:{status:{type:'active'}}};
    if(method==='thread/turns/list')throw new Error('list_turns is not supported yet');
    if(method==='thread/read')return {thread:{turns:[{id:'legacy-turn',status:'inProgress'}]}};
  };
  await bridge.restore();assert.equal(bridge.runtime.get('dm').turnId,'legacy-turn');assert.equal(bridge.runtime.get('dm').busy,true);
});

test('named sessions execute concurrently, switch without interruption, and route results and stops correctly', async t => {
  const { bridge, codex, sent, message, dir } = setup(t);
  let count = 0;
  codex.call = async (method, params) => {
    codex.calls.push({ method, params });
    if (method === 'thread/start') return { thread: { id: `thread-${++count}` } };
    if (method === 'thread/resume') return { thread: { id: params.threadId, status: { type: 'idle' } } };
    if (method === 'turn/start') return { turn: { id: `turn-${params.threadId}` } };
    return {};
  };
  await bridge.receive(message('新会话 backend'));
  await bridge.receive(message('检查node1上的backend'));
  const a = bridge.selected('dm');
  await bridge.receive(message('新会话 web'));
  const b = bridge.selected('dm');
  await bridge.receive(message('检查node2上的web'));
  assert.notEqual(a.threadId, b.threadId);
  assert.equal(bridge.runtime.get(bridge.key('dm',a.id)).busy, true);
  assert.equal(bridge.runtime.get(bridge.key('dm',b.id)).busy, true);
  await bridge.receive(message(`切换 ${a.id}`));
  await bridge.receive(message('补充检查构建'));
  assert.equal(codex.calls.at(-1).method, 'turn/steer');
  assert.equal(codex.calls.at(-1).params.threadId, a.threadId);
  await bridge.receive(message(`/stop ${b.id}`));
  assert.equal(codex.calls.at(-1).params.threadId, b.threadId);
  await bridge.onNotification({ method: 'item/completed', params: { threadId: b.threadId, item: { type: 'agentMessage', text: 'WEB完成' } } });
  await bridge.onNotification({ method: 'turn/completed', params: { threadId: b.threadId, turn: { status: 'completed' } } });
  assert.match(sent.at(-1).text, /web.*\nWEB完成/);
  await bridge.receive(message(`/task ${b.id} 独立检查`));
  assert.equal(codex.calls.at(-1).params.threadId, b.threadId);
  assert.equal(bridge.selected('dm').id, a.id);
  await bridge.receive(message('会话列表'));
  assert.match(sent.at(-1).text, /backend/); assert.match(sent.at(-1).text, /web/);
  const restarted = new Bridge({ codex, stateDir: dir, send: async()=>{}, log:()=>{} });
  await restarted.restore();
  assert.equal(restarted.runtime.size, 2);
  assert.equal(restarted.selected('dm').id, a.id);
});

test('executor changes preserve old sessions and never resume foreign thread IDs', async t => {
  const { bridge, codex, message, dir } = setup(t);
  await bridge.receive(message('旧任务'));
  const next = new Bridge({ codex: new FakeCodex(), stateDir: dir, send: async()=>{}, log:()=>{}, executorId: 'local-devbox' });
  await next.restore();
  assert.equal(next.codex.calls.length, 0);
  await next.receive(message('继续', {id:'foreign'}));
  assert.equal(next.codex.calls.length, 0);
  assert.equal(next.sessions.dm.default.threadId, 'thread1');
  await next.receive(message('新会话 本地任务', {id:'local-create'}));
  await next.receive(message('新任务', {id:'local-run'}));
  assert.equal(next.codex.calls[0].method, 'thread/start');
  assert.equal(Object.keys(next.sessions.dm).length, 2);
});

test('manual watches and removal stay isolated to their Feishu chat', async t => {
  const { RemoteWatches } = await import('../src/remote-watches.mjs');
  const { bridge, codex, message, dir, sent } = setup(t);
  bridge.watches = new RemoteWatches({stateDir:dir,send:async()=>{},log:()=>{}});
  await bridge.receive(message('新会话 训练'));
  await bridge.receive(message('/watch node1 /home/devuser/.codex/sessions/2026/11/16/a.jsonl'));
  const watch = bridge.watches.state.watches[0];
  assert.equal(watch.label, '训练');
  assert.equal(codex.calls.length, 0);
  await bridge.receive(message(`/unwatch ${watch.id}`, {chat:'other'}));
  assert.equal(bridge.watches.state.watches.length, 1);
  await bridge.receive(message(`/unwatch ${watch.id}`));
  assert.equal(bridge.watches.state.watches.length, 0);
  assert.equal(bridge.watches.state.archived.length, 1);
});

test('import attaches existing terminal thread without starting duplicate work and routes output', async t => {
 const {bridge,codex,message,sent}=setup(t);
 await bridge.receive(message('原任务'));
 const imported=await bridge.importSession({threadId:'terminal-thread-123',name:'图像分割',sessionId:'seg02'});
 assert.equal(imported.threadId,'terminal-thread-123');
 assert.equal(codex.calls.filter(x=>x.method==='turn/start').length,1);
 assert.equal(bridge.selected('dm').id,'default');
 assert.equal(bridge.runtime.get('dm').busy,true);
 await bridge.receive(message('/task seg02 跑视频帧'));
 assert.equal(codex.calls.at(-1).params.threadId,'terminal-thread-123');
 await bridge.onNotification({method:'item/completed',params:{threadId:'terminal-thread-123',item:{type:'agentMessage',text:'分割已启动'}}});
 await bridge.onNotification({method:'turn/completed',params:{threadId:'terminal-thread-123',turn:{status:'completed'}}});
 assert.match(sent.at(-1).text,/图像分割.*\n分割已启动/);
 const n=Object.keys(bridge.sessions.dm).length;
 await bridge.importSession({threadId:'terminal-thread-123',name:'重复导入'});
 assert.equal(Object.keys(bridge.sessions.dm).length,n);
});

test('failed terminal import does not lose selected session or create a phantom binding',async t=>{
 const {bridge,codex,message}=setup(t);
 await bridge.receive(message('新会话 原任务'));
 const selected=bridge.selected('dm').id;
 const original=codex.call.bind(codex);
 codex.call=async(method,params)=>{if(method==='thread/resume')throw new Error('cannot restore');return original(method,params);};
 await assert.rejects(bridge.importSession({threadId:'missing-thread-123',name:'失败任务',sessionId:'bad'}),/cannot restore/);
 assert.equal(bridge.selected('dm').id,selected);
 assert.equal(bridge.sessions.dm.bad,undefined);
 assert.equal(bridge.runtime.size,0);
});

test('terminal and Feishu input is ordered through one writer while startup is pending',async t=>{
 const {bridge,codex,message}=setup(t);let release;
 const gate=new Promise(resolve=>release=resolve);const original=codex.call.bind(codex);
 codex.call=async(method,params)=>{if(method==='thread/start')await gate;return original(method,params);};
 const first=bridge.receive(message('飞书启动任务'));
 await new Promise(resolve=>setImmediate(resolve));
 const second=bridge.terminalInput({sessionId:'default',text:'终端补充1'});
 const third=bridge.receive(message('飞书补充2'));
 release();await Promise.all([first,second,third]);
 assert.equal(codex.calls.filter(x=>x.method==='thread/start').length,1);
 assert.equal(codex.calls.filter(x=>x.method==='turn/start').length,1);
 assert.deepEqual(codex.calls.filter(x=>x.method==='turn/steer').map(x=>x.params.input[0].text),['终端补充1','飞书补充2']);
 assert.equal(bridge.runtime.get('dm').threadId,'thread1');
});

test('terminal events survive restart, redact secrets, and keep cursor across limited pages',async t=>{
 const {bridge,codex,message,dir}=setup(t);
 await bridge.receive(message('新会话 主任务'));
 await bridge.receive(message('启动'));
 const run=bridge.runtime.get('dm');
 await bridge.sendRun(run,'结果 MY_PRIVATE_SECRET');
 await bridge.sendRun(run,'第三条结果');
 const first=bridge.events({sessionId:'default',after:0,limit:1});
 const second=bridge.events({sessionId:'default',after:first.cursor,limit:1});
 assert.ok(second.events[0].seq>first.events[0].seq);
 const restarted=new Bridge({codex,stateDir:dir,send:async()=>{},log:()=>{}});
 const history=restarted.events({sessionId:'default',after:0});
 assert.equal(history.events.length,3);
 assert.ok(history.events.some(e=>e.text.includes('已隐藏')));
 assert.ok(!JSON.stringify(history).includes('MY_PRIVATE_SECRET'));
 await assert.rejects(bridge.terminalInput({sessionId:'missing',text:'任务'}));
 assert.throws(()=>bridge.events({sessionId:'default',after:-1}));
});

test('explicit session name and alias route away from selected session without contaminating its thread',async t=>{
 const {bridge,codex,message}=setup(t);let n=0;
 codex.call=async(method,params)=>{codex.calls.push({method,params});if(method==='thread/start')return {thread:{id:`thread-${++n}`}};if(method==='thread/resume')return {thread:{id:params.threadId}};if(method==='turn/start')return {turn:{id:`turn-${params.threadId}`}};return {};};
 await bridge.receive(message('新会话 Node2-音频渲染修复'));const dh=bridge.selected('dm');dh.aliases=['音频渲染'];
 await bridge.receive(message('音频初始任务'));
 await bridge.receive(message('新会话 Node2-图像分割数据'));const seg=bridge.selected('dm');
 await bridge.receive(message('图像分割初始任务'));
 await bridge.receive(message('Node2-音频渲染修复 把最终离线推理结果发出来看看'));
 assert.equal(codex.calls.at(-1).method,'turn/steer');assert.equal(codex.calls.at(-1).params.threadId,dh.threadId);
 assert.equal(codex.calls.at(-1).params.input[0].text,'把最终离线推理结果发出来看看');
 assert.equal(bridge.selected('dm').id,dh.id);
 await bridge.receive(message('音频渲染：问题没解决，继续'));
 assert.equal(codex.calls.at(-1).params.threadId,dh.threadId);
 const original=codex.calls.length;
 await bridge.receive(message('Node2-图像分割数据'));
 assert.equal(codex.calls.length,original);assert.equal(bridge.selected('dm').id,seg.id);
});

test('reply to a task message routes to that task after selection changes and survives restart',async t=>{
 const {bridge,codex,message,dir}=setup(t);let n=0;
 bridge.sendRaw=async()=>`bot-message-${++n}`;
 await bridge.receive(message('新会话 音频任务'));const dh=bridge.selected('dm');dh.threadId='audio-thread';bridge.save();
 await bridge.sendRun({chat:'dm',sessionId:dh.id},'音频进度');const parent=Object.keys(bridge.state.messageRoutes).at(-1);
 await bridge.receive(message('新会话 分割'));const seg=bridge.selected('dm');seg.threadId='segment-thread';bridge.save();
 const restarted=new Bridge({codex,send:async()=>{},stateDir:dir,log:()=>{}});
 const reply=message('把视频发出来',{id:'reply-1'});reply.message.parent_id=parent;
 await restarted.receive(reply);
 const start=codex.calls.findLast(x=>x.method==='turn/start');
 assert.equal(start.params.threadId,'audio-thread');assert.equal(restarted.selected('dm').id,dh.id);
 const count=codex.calls.length;
 const unknown=message('继续',{id:'unknown-reply'});unknown.message.parent_id='unrecorded-message';
 await restarted.receive(unknown);assert.equal(codex.calls.length,count);
});

test('background import preserves active selection; repair forks only before contaminated turn and retains source history',async t=>{
 const {bridge,codex,message}=setup(t);
 await bridge.receive(message('新会话 音频任务'));const dh=bridge.selected('dm');
 await bridge.importSession({threadId:'segment-old-thread',name:'分割',sessionId:'seg'});
 assert.equal(bridge.selected('dm').id,dh.id);
 codex.call=async(method,params)=>{
  codex.calls.push({method,params});
  if(method==='thread/read')return {thread:{status:{type:'idle'},turns:[{id:'valid',status:'completed'},{id:'mixed',status:'completed'}]}};
  if(method==='thread/fork')return {thread:{id:'segment-clean-thread',turns:[{id:'valid',status:'completed'}]}};
  return {};
 };
 const repaired=await bridge.repairSession({sessionId:'seg',beforeTurnId:'mixed',reason:'routing repair'});
 assert.equal(repaired.threadId,'segment-clean-thread');
 assert.equal(bridge.sessions.dm.seg.historyThreads[0].threadId,'segment-old-thread');
 assert.equal(bridge.selected('dm').id,dh.id);
 assert.equal(codex.calls.findLast(x=>x.method==='thread/fork').params.beforeTurnId,'mixed');
 assert.ok(!codex.calls.some(x=>x.method==='thread/delete'||x.method==='thread/rollback'));
});

test('copied task labels with stable IDs and brackets always target the corresponding task',async t=>{
 const {bridge,codex,message,sent}=setup(t);
 await bridge.receive(message('新会话 Node2-音频渲染修复'));
 const dh=bridge.selected('dm');dh.id='audio01';bridge.sessions.dm.audio01=dh;delete bridge.sessions.dm.default;dh.threadId='audio-thread';bridge.select('dm',dh);
 await bridge.receive(message('新会话 Node2-图像分割数据'));const seg=bridge.selected('dm');seg.id='seg02';bridge.sessions.dm.seg02=seg;for(const k of Object.keys(bridge.sessions.dm))if(bridge.sessions.dm[k]===seg&&k!=='seg02')delete bridge.sessions.dm[k];seg.threadId='segment-thread';bridge.select('dm',seg);
 for(const text of ['Node2-音频渲染修复 · audio01 导出测试样本','【Node2-音频渲染修复 · audio01】 导出测试样本','[Node2-音频渲染修复 · audio01]：导出测试样本']){
  await bridge.receive(message(text));
  assert.equal(codex.calls.at(-1).params.threadId,'audio-thread');
  assert.equal(codex.calls.at(-1).params.input[0].text,'导出测试样本');
 }
 await bridge.receive(message('【Node2-图像分割数据 · seg02】只采样'));
 assert.equal(codex.calls.at(-1).params.threadId,'segment-thread');assert.equal(codex.calls.at(-1).params.input[0].text,'只采样');
 const count=codex.calls.length;
 for(const text of ['【Node2-音频渲染修复 · invalid-id】继续','【Node2-音频渲染修复 · seg02】继续','【Node2-音频渲染修复 · audio01 继续'])await bridge.receive(message(text));
 assert.equal(codex.calls.length,count);assert.match(sent.at(-1).text,/未执行/);
});

test('uncached reply resolves the original bot task label and caches its session ID',async t=>{
 const {bridge,codex,message}=setup(t);
 await bridge.receive(message('新会话 音频任务'));const dh=bridge.selected('dm');dh.threadId='audio-thread';
 await bridge.receive(message('新会话 分割'));const seg=bridge.selected('dm');seg.threadId='segment-thread';bridge.save();
 let lookups=0;bridge.resolveReply=async(chat,id)=>{lookups++;assert.equal(chat,'dm');assert.equal(id,'older-bot-message');return `【音频任务 · ${dh.id}】之前的音频回复`;};
 const input=message('视频还有问题');input.message.parent_id='older-bot-message';await bridge.receive(input);
 assert.equal(codex.calls.at(-1).params.threadId,'audio-thread');assert.equal(bridge.state.messageRoutes['older-bot-message'].sessionId,dh.id);
 const again=message('继续检查');again.message.parent_id='older-bot-message';await bridge.receive(again);assert.equal(lookups,1);
});

test("natural human-tracking task prefix routes to tracking even with SDK selected", async t => {
 const { bridge, codex, sent, message } = setup(t);
 const face = bridge.createSession("dm", "Node1-移动端跟踪性能");
 face.aliases = ["Node1-移动端检测性能", "移动端跟踪的任务", "移动端跟踪任务"];
 face.threadId = "thread-track";
 const sdk = bridge.createSession("dm", "Node1-SDK 架构迁移");
 sdk.threadId = "thread-sdk";

 await bridge.receive(message("移动端跟踪的任务现在可以继续做了"));
 const turn = codex.calls.find(x => x.method === "turn/start");
 assert.equal(turn.params.threadId, "thread-track");
 assert.equal(turn.params.input[0].text, "现在可以继续做了");
 assert.equal(bridge.selected("dm").id, face.id);
 assert.match(sent.at(-1).text, /Node1-移动端跟踪性能/);
 assert.equal(bridge.findSession("dm", "Node1-移动端检测性能").id, face.id);
 assert.equal(bridge.addressedSession("dm", "移动端跟踪的新需求"), null);
});

test('archived task ID and aliases do not fall through to a selected task', async t => {
  const { bridge, codex, sent, message } = setup(t);
  const current = bridge.createSession('dm', '当前任务');
  bridge.state.archivedSessions = { dm: { legacy01: {
    id: 'legacy01', name: '旧版跟踪任务', aliases: ['移动端跟踪任务'],
  } } };
  await bridge.receive(message('legacy01 继续'));
  assert.match(sent.at(-1).text, /已归档/);
  await bridge.receive(message('移动端跟踪任务继续'));
  assert.match(sent.at(-1).text, /已归档/);
  await bridge.receive(message('/task legacy01 继续'));
  assert.match(sent.at(-1).text, /找不到/);
  assert.equal(codex.calls.length, 0);
  assert.equal(bridge.selected('dm').id, current.id);
});
