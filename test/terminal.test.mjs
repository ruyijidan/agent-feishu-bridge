import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {serveControl} from '../src/control.mjs';

test('shared terminal CLI sends input to the selected session and quit leaves worker running',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shared-terminal-'));
 const socket=path.join(dir,'control.sock');const received=[];
 const server=await serveControl(socket,{call:async()=>{throw new Error('must use bridge handlers');}},{
  'bridge/session/list':()=>({sessions:{dm:{demo:{id:'demo',name:'测试任务'}}}}),
  'bridge/session/events':()=>({cursor:1,events:[{seq:1,text:'后台正在运行'}]}),
  'bridge/session/input':p=>{received.push(p);return {accepted:true,mode:'steered'};},
 });
 t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true});});
 const child=spawn(process.execPath,[path.resolve('src/terminal.mjs'),'--socket',socket,'--session','demo'],{stdio:['pipe','pipe','pipe']});
 t.after(()=>child.kill());let output='',error='';
 child.stdout.on('data',c=>output+=c);child.stderr.on('data',c=>error+=c);
 const timer=setTimeout(()=>child.kill('SIGKILL'),8000);
 child.stdin.end('补充终端要求\n/quit\n');
 const code=await new Promise(resolve=>child.on('exit',resolve));clearTimeout(timer);
 assert.equal(code,0,error);assert.deepEqual(received,[{sessionId:'demo',text:'补充终端要求'}]);
 assert.match(output,/steered/);assert.match(output,/服务器任务继续运行/);
});
