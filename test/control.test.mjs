process.env.BRIDGE_SSH_HOSTS = '192.0.2.10,192.0.2.11,192.0.2.12';
process.env.BRIDGE_HOST_ALIASES = 'node1=192.0.2.10,node2=192.0.2.11,node3=192.0.2.12';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serveControl, controlCall } from '../src/control.mjs';
import { sshArgs, shellQuote } from '../src/ssh.mjs';

test('private maintenance socket forwards allowed requests and rejects arbitrary shell commands',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-control-'));const socket=path.join(dir,'c.sock');
  const calls=[];const server=await serveControl(socket,{call:async(method,params)=>{calls.push({method,params});return {ok:true}}});
  t.after(async()=>{await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true});});
  assert.deepEqual(await controlCall(socket,'thread/read',{threadId:'t1'}),{ok:true});
  assert.equal(fs.statSync(socket).mode&0o777,0o600);
  await assert.rejects(controlCall(socket,'command/exec',{command:'touch unexpected'}),/Unsupported/);
  assert.equal(calls.length,1);
});

test('SSH execution is confined to known hosts and quotes remote command values',()=>{
  assert.throws(()=>sshArgs('example.com','hostname'));
  const args=sshArgs('192.0.2.10','hostname');assert.deepEqual(args.slice(-2),['root@192.0.2.10','hostname']);
  assert.equal(shellQuote("a'b"),"'a'\\''b'");
});
