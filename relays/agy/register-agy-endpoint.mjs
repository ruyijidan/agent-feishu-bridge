#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LS_ADDR_RE = /^(localhost|127\.0\.0\.1):([1-9]\d{1,4})$/;
const TOKEN_RE = /^[A-Za-z0-9._-]{16,256}$/;

const baseDir = path.resolve(process.env.AGY_ENDPOINTS_DIR || path.join(process.env.BRIDGE_STATE_DIR || '/var/lib/agent-feishu-bridge', 'agy-endpoints'));

function fail(message) {
  process.stderr.write(message + '\n');
  process.exit(1);
}

const conversationId = (process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim().toLowerCase();
const lsAddress = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
const csrfToken = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();

if (!UUID_RE.test(conversationId)) {
  fail('缺少或无效的 ANTIGRAVITY_CONVERSATION_ID，请在 AGY 会话的工具命令中运行本脚本。');
}
const addrMatch = LS_ADDR_RE.exec(lsAddress);
if (!addrMatch || Number(addrMatch[2]) > 65535) {
  fail('缺少或非本机回环的 ANTIGRAVITY_LS_ADDRESS。');
}
if (!TOKEN_RE.test(csrfToken)) {
  fail('缺少或无效的 ANTIGRAVITY_CSRF_TOKEN。');
}

const host = addrMatch[1];
const port = Number(addrMatch[2]);

function verifyLiveEndpoint() {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ conversationId });
    const req = http.request({
      hostname: host,
      port,
      path: '/product.v1.ConversationService/GetConversation',
      method: 'POST',
      timeout: 4000,
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
        'Content-Length': Buffer.byteLength(body),
      },
    }, res => {
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > 262144) {
          req.destroy(new Error('响应体积超出限制'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`ConversationService 返回状态码 ${res.statusCode}`));
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (String(parsed?.id || '').toLowerCase() !== conversationId) {
            reject(new Error('ConversationService 返回的会话 ID 不匹配'));
            return;
          }
          resolve(parsed);
        } catch {
          reject(new Error('ConversationService 返回了无效 JSON'));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('连接本机 AGY 语言服务超时')));
    req.on('error', reject);
    req.end(body);
  });
}

await verifyLiveEndpoint();

fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
fs.chmodSync(baseDir, 0o700);

const targetFile = path.resolve(baseDir, `${conversationId}.json`);
if (!targetFile.startsWith(baseDir + path.sep)) {
  fail('目标路径越界');
}
const tempFile = path.resolve(baseDir, `.${conversationId}.${randomBytes(6).toString('hex')}.tmp`);
if (!tempFile.startsWith(baseDir + path.sep)) {
  fail('临时路径越界');
}

const record = {
  conversationId,
  lsAddress: `${host}:${port}`,
  csrfToken,
  registeredAt: new Date().toISOString(),
};

fs.writeFileSync(tempFile, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
fs.chmodSync(tempFile, 0o600);
fs.renameSync(tempFile, targetFile);

process.stdout.write(JSON.stringify({
  ok: true,
  conversationId,
  lsAddress: record.lsAddress,
  registeredAt: record.registeredAt,
}) + '\n');
