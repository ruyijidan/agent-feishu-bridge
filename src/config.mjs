import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const projectRoot = path.resolve(import.meta.dirname, '..');
export const configDir = process.env.CODEX_FEISHU_CONFIG_DIR || path.join(os.homedir(), '.config/codex-feishu');
export const stateDir = process.env.CODEX_FEISHU_STATE_DIR || path.join(configDir, 'state');
export const workspace = process.env.BRIDGE_WORKSPACE || path.join(projectRoot, 'workspace');

export function parseEnv(text) {
  const result = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    result[match[1]] = value;
  }
  return result;
}

export function readConfig() {
  const file = path.join(configDir, 'credentials.env');
  const values = { ...parseEnv(fs.readFileSync(file, 'utf8')), ...process.env };
  if (!values.FEISHU_APP_ID || !values.FEISHU_APP_SECRET) throw new Error('credentials.env 缺少飞书 App ID 或 App Secret');
  for (const key of ['https_proxy', 'http_proxy', 'all_proxy', 'no_proxy', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'CODEX_FEISHU_SSH_KEY', 'CODEX_FEISHU_SSH_KNOWN_HOSTS', 'BRIDGE_SSH_HOSTS', 'BRIDGE_SSH_USER', 'BRIDGE_HOST_ALIASES', 'BRIDGE_DEVELOPER_INSTRUCTIONS', 'BRIDGE_REMOTE_ROUTES']) {
    if (values[key]) process.env[key] = values[key];
  }
  fs.chmodSync(file, 0o600);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspace, { recursive: true });
  return { appId: values.FEISHU_APP_ID, appSecret: values.FEISHU_APP_SECRET, codexBin: values.CODEX_BIN || 'codex', codexHome: values.BRIDGE_CODEX_HOME || path.join(configDir, 'codex-home'), transport: values.BRIDGE_CODEX_TRANSPORT || 'stdio', remote: { host: values.BRIDGE_CODEX_HOST, launcher: values.BRIDGE_CODEX_LAUNCHER }, location: values.BRIDGE_LOCATION || '本机 Mac', executorId: values.BRIDGE_EXECUTOR_ID || JSON.stringify([values.BRIDGE_CODEX_TRANSPORT || 'stdio', values.BRIDGE_CODEX_HOST || 'local', values.BRIDGE_CODEX_HOME || path.join(configDir, 'codex-home')]), executorLabel: values.BRIDGE_EXECUTOR_LABEL || (values.BRIDGE_CODEX_TRANSPORT === 'ssh' ? `SSH ${values.BRIDGE_CODEX_HOST}` : '桥接所在机器') };
}

export function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(temp, 0o600);
  fs.renameSync(temp, file);
}

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

export function redact(text, secrets = []) {
  let result = String(text);
  for (const value of secrets.filter(Boolean)) result = result.split(value).join('[已隐藏密钥]');
  return result.replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer [已隐藏]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, '[已隐藏密钥]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[已隐藏令牌]');
}

export function splitText(text, maxBytes = 12000) {
  const chunks = []; let chunk = ''; let bytes = 0;
  for (const char of String(text)) {
    const size = Buffer.byteLength(char);
    if (bytes + size > maxBytes) { chunks.push(chunk); chunk = ''; bytes = 0; }
    chunk += char; bytes += size;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}
