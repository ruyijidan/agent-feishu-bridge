import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, spawn } from 'node:child_process';
import { readConfig, projectRoot, stateDir, readJson } from './config.mjs';

const label = process.env.BRIDGE_LAUNCHD_LABEL || 'local.agent-feishu-bridge';
const target = `gui/${process.getuid()}/${label}`;
const plist = path.join(os.homedir(), 'Library/LaunchAgents', label + '.plist');
const command = process.argv[2] || 'status';
const xml = s => String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const run = args => spawnSync('/bin/launchctl', args, { encoding: 'utf8' });

if (command === 'install') {
  readConfig();
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  const launchEnv = { HOME: os.homedir(), PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' };
  // Forward only connection settings, never access tokens or API keys into the plist.
  for (const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy','CODEX_CA_CERTIFICATE','SSL_CERT_FILE']) {
    if (process.env[key]) launchEnv[key] = process.env[key];
  }
  fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(path.join(projectRoot,'src/main.mjs'))}</string></array>
<key>WorkingDirectory</key><string>${xml(projectRoot)}</string>
<key>EnvironmentVariables</key><dict>${Object.entries(launchEnv).map(([k,v])=>`<key>${xml(k)}</key><string>${xml(v)}</string>`).join('')}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>30</integer>
<key>Umask</key><integer>63</integer>
<key>StandardOutPath</key><string>${xml(path.join(stateDir,'bridge.log'))}</string>
<key>StandardErrorPath</key><string>${xml(path.join(stateDir,'bridge-error.log'))}</string>
</dict></plist>\n`, { mode: 0o600 });
  run(['bootout', target]);
  const result = run(['bootstrap', `gui/${process.getuid()}`, plist]);
  if (result.status !== 0) { console.error(result.stderr.trim()); process.exitCode = 1; }
  else console.log('已安装并启动登录项：' + label);
} else if (command === 'stop') {
  const result = run(['bootout', target]);
  if (result.status !== 0) { console.error(result.stderr.trim()); process.exitCode = 1; }
  else console.log('桥接服务已停止。下次登录 Mac 仍会按已安装的登录项启动。');
} else if (command === 'start') {
  const status = run(['print', target]);
  const result = status.status === 0 ? run(['kickstart', target]) : run(['bootstrap', `gui/${process.getuid()}`, plist]);
  if (result.status !== 0) { console.error(result.stderr.trim()); process.exitCode = 1; }
  else console.log('桥接服务已启动。');
} else if (command === 'restart') {
  const result = run(['kickstart', '-k', target]);
  if (result.status !== 0) { console.error(result.stderr.trim()); process.exitCode = 1; }
  else console.log('桥接服务已重启。');
} else if (command === 'login') {
  const config = readConfig();
  const child = spawn(config.codexBin, ['login', '--device-auth'], { stdio: 'inherit', env: { ...process.env, CODEX_HOME: config.codexHome } });
  child.on('error', error => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code || 0; });
} else if (command === 'pairing') {
  const state = readJson(path.join(stateDir,'bridge.json'), {});
  if (state.owner) console.log('已绑定用户，无需再次绑定。');
  else {
    const pairing = readJson(path.join(stateDir,'pairing.json'), null);
    if (!pairing?.code || pairing.expires < Date.now()) console.log('没有有效绑定码，请启动或重启桥接服务。');
    else console.log('请私聊机器人发送：绑定 ' + pairing.code);
  }
} else if (command === 'status') {
  const state = readJson(path.join(stateDir,'service.json'), {});
  const bridge = readJson(path.join(stateDir,'bridge.json'), {});
  const result = run(['print', target]);
  console.log(JSON.stringify({ launchAgentLoaded: result.status === 0, ...state, ownerBound: !!bridge.owner }, null, 2));
} else {
  console.error('用法：node src/service.mjs install|start|stop|restart|status|pairing|login'); process.exitCode = 1;
}
