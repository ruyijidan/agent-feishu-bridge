import { readConfig, redact, workspace } from './config.mjs';
import { Codex } from './codex.mjs';

const config = readConfig();
let codex;
try {
  const response = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: config.appId, app_secret: config.appSecret }), signal: AbortSignal.timeout(20000),
  });
  const auth = await response.json();
  if (auth.code !== 0) throw new Error(`飞书认证失败 ${auth.code}: ${auth.msg}`);
  const bot = await fetch('https://open.feishu.cn/open-apis/bot/v3/info', {
    headers: { Authorization: `Bearer ${auth.tenant_access_token}` }, signal: AbortSignal.timeout(20000),
  }).then(r => r.json());
  console.log(JSON.stringify({ feishu: auth.code === 0, bot: bot.bot?.app_name, appId: config.appId }));
  codex = new Codex(config.codexBin, workspace, config.codexHome, config.transport, config.remote);
  codex.on('fatal', error => console.error(redact(error.message, [config.appSecret])));
  await codex.start();
  const account = await codex.call('account/read', { refreshToken: false });
  console.log(JSON.stringify({ codexConnected: true, accountType: account.account?.type, requiresOpenaiAuth: account.requiresOpenaiAuth }));
  if (process.argv.includes('--smoke')) {
    const thread = await codex.call('thread/start', { cwd: workspace, sandbox: 'read-only', approvalPolicy: 'never', ephemeral: true });
    const threadId = thread.thread.id;
    console.log(JSON.stringify({ model: thread.model, modelProvider: thread.modelProvider }));
    const finished = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Codex 实际响应验证超时')), 120000);
      codex.on('notification', msg => {
        if (msg.params?.threadId !== threadId) return;
        if (msg.method === 'item/completed' && msg.params.item?.type === 'agentMessage') console.log(redact(msg.params.item.text, [config.appSecret]));
        if (msg.method === 'turn/completed') { clearTimeout(timer); resolve(msg.params.turn); }
      });
    });
    await codex.call('turn/start', { threadId, input: [{ type: 'text', text: '这是飞书桥接的连接测试。不要使用任何工具，只回复：CODEX_FEISHU_OK' }] });
    const turn = await finished;
    if (turn.status !== 'completed') throw new Error(`Codex 验证失败：${turn.error?.message || turn.status}`);
    console.log(JSON.stringify({ smoke: 'passed' }));
  }
} catch (error) {
  console.error(redact(error.message, [config.appSecret])); process.exitCode = 1;
} finally { codex?.close(); }
