import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { randomBytes } from "node:crypto";
import { agyThreadId, createAgentApiHandler } from "./agy-agentapi-adapter.mjs";

process.umask(0o077);

const stateDir = process.env.BRIDGE_STATE_DIR || "/var/lib/agent-feishu-bridge";
const routeName = (process.env.AGY_ROUTE_NAME || "agy").trim();
const routeFile = path.join(stateDir, `${routeName}-thread.route.json`);
const socketPath = path.join(stateDir, `${routeName}-${randomBytes(6).toString("hex")}.sock`);
const endpointFile = path.join(stateDir, `${routeName}.endpoint`);
const tempEndpoint = `${socketPath}.endpoint`;
const allowedMethods = new Set([
  "thread/read",
  "thread/resume",
  "thread/turns/list",
  "turn/start",
  "turn/steer",
  "turn/interrupt",
]);

const handlers = new Map();
function getAllowedIds() {
  const ids = new Set(agyThreadId ? [agyThreadId] : []);
  try {
    const parsed = JSON.parse(fs.readFileSync(routeFile, "utf8"));
    for (const id of Array.isArray(parsed.threadIds) ? parsed.threadIds : (parsed.threadId ? [parsed.threadId] : [])) {
      if (id) ids.add(String(id).trim().toLowerCase());
    }
  } catch {}
  return ids;
}
function getHandler(threadId) {
  const id = String(threadId || "").trim().toLowerCase();
  if (!getAllowedIds().has(id)) return null;
  if (!handlers.has(id)) handlers.set(id, createAgentApiHandler({ threadId: id }));
  return handlers.get(id);
}

function handlePeer(peer) {
  const inputs = readline.createInterface({ input: peer, crlfDelay: Infinity });
  let bytes = 0;
  const send = message => { if (peer.writable) peer.write(JSON.stringify(message) + "\n"); };
  const reject = (id, message) => { if (id !== undefined) send({ id, error: { code: -32602, message } }); };
  function stopPeer() { inputs.close(); peer.destroy(); }
  peer.on("error", stopPeer);
  peer.on("close", () => inputs.close());
  peer.on("data", chunk => {
    const lastLine = chunk.lastIndexOf(10);
    bytes = lastLine < 0 ? bytes + chunk.length : chunk.length - lastLine - 1;
    if (bytes > 131072) stopPeer();
  });
  inputs.on("line", line => {
    if (Buffer.byteLength(line) > 131072) return stopPeer();
    let m;
    try { m = JSON.parse(line); } catch { return stopPeer(); }
    if (!m || typeof m !== "object" || !m.method) return reject(m?.id, "无效的 AGY 请求");
    if (m.method === "initialize") {
      return send({ id: m.id, result: { serverInfo: { name: "agent_feishu_agy", version: "1.1.0" }, capabilities: {} } });
    }
    if (m.method === "initialized") return;
    const handler = getHandler(m.params?.threadId);
    if (!handler || !allowedMethods.has(m.method)) {
      return reject(m.id, "此本机 AGY 入口仅允许操作已绑定的 AGY 会话");
    }
    void handler(peer, m, send);
  });
}

const server = net.createServer(handlePeer);
server.listen(socketPath, () => {
  fs.chmodSync(socketPath, 0o600);
  fs.writeFileSync(tempEndpoint, socketPath + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tempEndpoint, endpointFile);
});
function stop() {
  server.close();
  try { fs.unlinkSync(socketPath); } catch {}
  setTimeout(() => process.exit(0), 200).unref();
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
