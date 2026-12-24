export function getServerHosts() {
  const raw = process.env.BRIDGE_SSH_HOSTS || '';
  return new Set(
    raw
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
  );
}

export function resolveHostAlias(value) {
  const key = String(value || '').trim();
  const raw = process.env.BRIDGE_HOST_ALIASES || '';
  for (const pair of raw.split(',')) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const alias = pair.slice(0, idx).trim();
    const target = pair.slice(idx + 1).trim();
    if (alias === key && target) return target;
  }
  return key;
}

export function sshArgs(host, command) {
  const hosts = getServerHosts();
  if (!hosts.has(host)) throw new Error('SSH 目标不是已配置的开发服务器');
  const user = (process.env.BRIDGE_SSH_USER || 'root').trim() || 'root';
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2'];
  if (process.env.CODEX_FEISHU_SSH_KEY) args.push('-i', process.env.CODEX_FEISHU_SSH_KEY, '-o', 'IdentitiesOnly=yes');
  if (process.env.CODEX_FEISHU_SSH_KNOWN_HOSTS) args.push('-o', `UserKnownHostsFile=${process.env.CODEX_FEISHU_SSH_KNOWN_HOSTS}`, '-o', 'StrictHostKeyChecking=yes');
  return [...args, `${user}@${host}`, command];
}

export function shellQuote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}
