process.env.BRIDGE_SSH_HOSTS = '192.0.2.10,192.0.2.11,192.0.2.12';
process.env.BRIDGE_HOST_ALIASES = 'node1=192.0.2.10,node2=192.0.2.11,node3=192.0.2.12';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { RemoteWatches, remoteScript, detectSessions, validateWatch } from '../src/remote-watches.mjs';

const FILE = '/home/dev/.codex/sessions/2026/11/10/rollout-test.jsonl';
const completed = { kind: 'task_complete', turnId: 'remote-turn', time: '2026-11-10T08:22:51.000Z', text: '最终结果：测试通过，报告位于 /data/project/report.html' };
function setup(t, fetch, send) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'remote-watches-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const sent = []; let clock = Date.now();
  const options = { stateDir:dir, fetch, now:()=>clock, send:send || (async (...args)=>sent.push(args)), log:()=>{} };
  const watches = new RemoteWatches(options);
  const watch = watches.register('chat1','192.0.2.10',FILE,'2026-11-10T08:20:00.000Z');
  return {watches,watch,sent,dir,options,advance:(ms=300000)=>{clock+=ms;}};
}

test('remote completion is sent without another user message and stays deduplicated after restart',async t=>{
  const data={cursor:100,size:100,events:[completed]};
  const {watches,watch,sent,options}=setup(t,async()=>data);
  await watches.tick(); await watches.tick();
  assert.equal(sent.length,1);assert.match(sent[0][1],/远程任务已完成/);assert.match(sent[0][1],/report.html/);
  assert.equal(watch.cursor,100);
  const restored=new RemoteWatches(options);await restored.tick();
  assert.equal(sent.length,1);
});

test('delivery failure retains cursor and reuses stable delivery id on retry',async t=>{
  const ids=[];let attempt=0;
  const {watches,watch,advance}=setup(t,async()=>({cursor:100,size:100,events:[{kind:'task_started',time:'2026-11-10T08:20:01.000Z'},completed]}),async(c,text,id)=>{ids.push(id);if(attempt++===0)throw new Error('network unavailable')});
  await watches.tick();assert.equal(watch.cursor,null);assert.equal(watch.errors,1);
  await watches.tick();assert.equal(watch.cursor,null); // retry is deferred
  advance();await watches.tick();assert.equal(watch.cursor,100);assert.equal(watch.errors,0);
  assert.equal(ids[0],ids[1]);assert.equal(watch.status,'completed');
});

test('SSH loss alerts after repeated failures then recovers and forwards result',async t=>{
  let fail=true;
  const {watches,watch,sent,advance}=setup(t,async()=>{if(fail)throw new Error('SSH timeout');return {cursor:10,size:10,events:[completed]}});
  await watches.tick();advance();await watches.tick();advance();await watches.tick();advance();await watches.tick();
  assert.equal(sent.length,1);assert.match(sent[0][1],/自动重试/);
  fail=false;advance();await watches.tick();assert.equal(sent.length,2);assert.equal(watch.errors,0);
});

test('incomplete output and commentary never count as completion; abort has distinct status',async t=>{
  const {watches,watch,sent}=setup(t,async()=>({cursor:10,size:10,events:[{kind:'task_started',time:'2026-11-10T08:20:01.000Z'}]}));
  await watches.tick();assert.equal(sent.length,0);assert.equal(watch.status,'running');
  watches.fetch=async()=>({cursor:20,size:20,events:[{kind:'turn_aborted',time:'2026-11-10T08:21:00.000Z',text:'用户中断'}]});
  await watches.tick();assert.match(sent[0][1],/中止或失败/);assert.equal(watch.status,'failed');
});

test('target discovery requires one explicit SSH session target and rejects unrelated listings and injection',()=>{
  assert.deepEqual(detectSessions(`ssh root@192.0.2.10 'python3 -'\np='${FILE}'`),[{host:'192.0.2.10',file:FILE}]);
  assert.equal(detectSessions('ssh root@192.0.2.10 ls',FILE).length,0);
  assert.equal(detectSessions(`cat '${FILE}'`).length,0);
  assert.throws(()=>validateWatch('evil.example',FILE));
  assert.throws(()=>validateWatch('192.0.2.10','/root/.ssh/id_rsa'));
  assert.throws(()=>validateWatch('192.0.2.10','/root/.codex/sessions/../../auth.jsonl'));
});

test('incremental JSONL reader ignores private tool output, preserves partial lines and honors cutoff',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'remote-reader-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'session.jsonl');
  const row=(type,payload,time='2026-11-10T08:22:51.000Z')=>JSON.stringify({type,payload,timestamp:time})+'\n';
  fs.writeFileSync(file,row('event_msg',{type:'task_complete',last_agent_message:'OLD'},'2026-11-09T00:00:00Z')+row('response_item',{type:'message',role:'assistant',phase:'commentary',content:[{text:'PROGRESS'}]})+row('response_item',{type:'function_call_output',output:'PRIVATE_TOOL_OUTPUT'})+row('event_msg',{type:'task_complete',turn_id:'done',last_agent_message:'FINAL'})+'{"partial":');
  const watch={file,cursor:null,since:'2026-11-10T00:00:00.000Z'};
  const result=spawnSync('python3',['-'],{input:remoteScript(watch),encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  const data=JSON.parse(result.stdout);assert.equal(data.events.length,1);assert.equal(data.events[0].text,'FINAL');
  assert.ok(!result.stdout.includes('PRIVATE_TOOL_OUTPUT'));assert.ok(data.cursor<data.size);
  fs.appendFileSync(file,'1}\n'+row('event_msg',{type:'task_complete',turn_id:'next',last_agent_message:'NEXT'}));
  const next=spawnSync('python3',['-'],{input:remoteScript({...watch,cursor:data.cursor}),encoding:'utf8'});
  const parsed=JSON.parse(next.stdout);assert.equal(parsed.events.length,1);assert.equal(parsed.events[0].text,'NEXT');
});

test('a stalled watch does not block another session and cancellation suppresses pending delivery', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-parallel-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let release; const gate = new Promise(resolve=>release=resolve); const sent=[];
  const watches = new RemoteWatches({ stateDir:dir,send:async(chat,text)=>sent.push(text),log:()=>{},fetch:async(w)=>{
    if(w.host.endsWith('.10')) await gate;
    return {cursor:100,events:[{kind:'task_complete',time:'2026-11-16T10:00:00Z',text:w.host}]};
  }});
  const a=watches.register('dm','192.0.2.10','/root/.codex/sessions/a.jsonl');
  watches.register('dm','192.0.2.11','/root/.codex/sessions/b.jsonl');
  const tick=watches.tick();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sent.length,1); assert.match(sent[0],/192.0.2.11/);
  watches.remove('dm',a.id); release(); await tick;
  assert.equal(sent.length,1);
});
