import net from 'node:net';
import fs from 'node:fs';

// Private Unix socket for root/local maintenance; never listens on a network port.
export async function serveControl(socketPath, codex, handlers = {}) {
  if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
  const allowed = new Set(['thread/start','thread/read','thread/resume','thread/turns/list','thread/goal/get','thread/goal/set','thread/goal/clear','turn/start','turn/interrupt', ...Object.keys(handlers)]);
  const server = net.createServer(socket => {
    let buffer = ''; let handled = false;
    socket.on('data', data => {
      if (handled) return;
      buffer += data;
      if (buffer.length > 512000) { handled = true; socket.destroy(); return; }
      const end = buffer.indexOf('\n'); if (end < 0) return;
      handled = true;
      Promise.resolve().then(async () => {
        const request = JSON.parse(buffer.slice(0,end));
        if (!allowed.has(request.method)) throw new Error('Unsupported maintenance method');
        if (Object.hasOwn(handlers, request.method)) return handlers[request.method](request.params || {});
        return codex.call(request.method, request.params || {}, 120000);
      }).then(result => socket.end(JSON.stringify({result})+'\n'), error => socket.end(JSON.stringify({error:error.message})+'\n'));
    });
    socket.on('error', () => {});
    socket.setTimeout(130000,()=>socket.destroy());
  });
  await new Promise((resolve,reject)=>{ server.once('error',reject); server.listen(socketPath,resolve); });
  fs.chmodSync(socketPath,0o600);
  return server;
}

export function controlCall(socketPath, method, params = {}) {
  return new Promise((resolve,reject)=>{
    const socket = net.createConnection(socketPath); let buffer='';
    const timer=setTimeout(()=>{socket.destroy();reject(new Error('Maintenance request timed out'));},130000);
    socket.on('connect',()=>socket.write(JSON.stringify({method,params})+'\n'));
    socket.on('data',data=>{buffer+=data;});
    socket.on('error',error=>{clearTimeout(timer);reject(error);});
    socket.on('end',()=>{clearTimeout(timer);try{const r=JSON.parse(buffer);r.error?reject(new Error(r.error)):resolve(r.result);}catch(error){reject(error);}});
  });
}
