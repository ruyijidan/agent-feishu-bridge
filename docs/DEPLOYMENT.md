# 部署与多执行端中继接入指南

## 1. Linux 服务器 systemd 常驻部署

1. 准备代码与依赖（要求 Node.js >= 22）：
   ```bash
   git clone https://github.com/ruyijidan/agent-feishu-bridge.git /opt/agent-feishu-bridge
   cd /opt/agent-feishu-bridge
   npm install
   npm test
   ```
2. 准备配置文件 `/etc/agent-feishu-bridge/credentials.env`（参考仓库根目录 [.env.example](../.env.example)，`chmod 600`）以及状态目录 `/var/lib/agent-feishu-bridge`（`chmod 700`）。
3. 复制并按需调整 [`deploy/systemd/agent-feishu-bridge.service.example`](../deploy/systemd/agent-feishu-bridge.service.example) 到 `/etc/systemd/system/agent-feishu-bridge.service`：
   ```bash
   systemctl daemon-reload
   systemctl enable --now agent-feishu-bridge.service
   systemctl status agent-feishu-bridge.service --no-pager
   ```

> macOS 本地常驻可使用 `node src/service.mjs install` 生成 LaunchAgent（默认标签 `local.agent-feishu-bridge`，可通过 `BRIDGE_LAUNCHD_LABEL` 自定义）。

---

## 2. 路由机制（`ThreadRouter`）

`src/main.mjs` 启动时会自动扫描 `CODEX_FEISHU_STATE_DIR` 下全部 `*-thread.route.json` 文件（或读取 `BRIDGE_REMOTE_ROUTES` JSON 环境变量）：

- 文件名 `<routeName>-thread.route.json`，内容示例：
  ```json
  { "threadIds": ["9de73600-0000-4000-8000-000000000001"] }
  ```
- 对应的中继服务把活跃 Unix Socket 路径写入 `<routeName>.endpoint`（位于状态目录内，格式 `<stateDir>/<routeName>-<12位hex>.sock`，权限 `0600`）。
- 路由就绪后，通过本机 `control.sock` 调用 `bridge/session/import` 导入为飞书命名会话（默认 `select: false`，不会打断当前选中会话）：
  ```bash
  node -e '
  const net = require("node:net");
  const s = net.connect("/var/lib/agent-feishu-bridge/control.sock", () => {
    s.write(JSON.stringify({
      id: 1,
      method: "bridge/session/import",
      params: {
        threadId: "<your-thread-uuid>",
        sessionId: "gemini-dev",
        name: "Gemini网页版",
        select: false
      }
    }) + "\n");
  });
  s.on("data", d => { console.log(d.toString()); s.end(); });
  '
  ```

---

## 3. 接入 Antigravity CLI（`relays/agy`）

`relays/agy/` 通过官方 AgentAPI 桥接本机 AGY 会话，支持终端与飞书共用同一会话，并在终端离线时通过 tmux 自动拉起：

- 关键环境变量：
  - `AGY_THREAD_ID`：目标 AGY 对话 UUID（必填）
  - `AGY_ROUTE_NAME`：路由名（默认 `agy`）
  - `BRIDGE_STATE_DIR`：桥接状态目录（默认 `/var/lib/agent-feishu-bridge`）
  - `AGY_BIN`：`agy` 可执行文件路径（默认 `~/.local/bin/agy`）
  - `AGY_CWD`：工作目录（默认 `$HOME`）
  - `AGY_TMUX_SOCKET` / `AGY_TMUX_SESSION`：后台 tmux 会话名
- 在活跃 AGY 会话内执行 `relays/agy/register-agy-endpoint.mjs` 即可向桥接登记当前语言服务端口与 CSRF 令牌。
- 参考 unit 模板：[`deploy/systemd/agent-feishu-agy-relay.service.example`](../deploy/systemd/agent-feishu-agy-relay.service.example)。

---

## 4. 接入 Gemini 网页版（`relays/gdev`）

`relays/gdev/relay.mjs` 将 [`gemini-dev-mcp`](https://github.com/ruyijidan/gemini-dev-mcp) 的 `gdev` CLI 封装为飞书会话中继，让你直接在飞书里使用 `gemini.google.com` 的 Pro/Ultra 网页会员额度与远程 `@Server` MCP 工具，并与服务器终端的 `gdev` 共享同一对话状态（`~/.cache/gdev/state.json`）：

- 关键环境变量：
  - `GDEV_THREAD_ID`：自定义 UUID（必填，与 `gdev-thread.route.json` 一致）
  - `GDEV_ROUTE_NAME`：路由名（默认 `gdev`）
  - `BRIDGE_STATE_DIR`：桥接状态目录（默认 `/var/lib/agent-feishu-bridge`）
  - `GDEV_SCRIPT`：`gdev.mjs` 路径（默认 `/opt/gemini-dev-mcp/bin/gdev.mjs`）
  - `GDEV_NODE_BIN`：Node 路径（默认当前 `process.execPath`）
  - `GDEV_SERVER` / `GDEV_ACCOUNT` / `GDEV_YOLO`：默认 MCP 名、账号槽位（`0`/`1`）与自动审批开关
- 参考 unit 模板：[`deploy/systemd/agent-feishu-gdev-relay.service.example`](../deploy/systemd/agent-feishu-gdev-relay.service.example)。

---

## 5. 跨机反向 SSH 中继（`relays/ssh-tunnel`）

当你想让部署在 Linux 服务器上的飞书桥接去接管**另一台开发机（如 Mac）**上的本地 Codex 会话时，可在开发机运行 `relays/ssh-tunnel/relay.mjs`，通过 `ssh -R` 把本机受控中继 socket 反向映射到服务器状态目录，并仅放行 `RELAY_THREAD_IDS` 白名单内的会话。

---

## 6. 共享终端控制与运维

```bash
# 使用桥接持有的同一执行端在终端交互（不抢占写入锁）
CODEX_FEISHU_STATE_DIR=/var/lib/agent-feishu-bridge node src/terminal.mjs

# 查看健康状态与配置校验
CODEX_FEISHU_CONFIG_DIR=/etc/agent-feishu-bridge \
CODEX_FEISHU_STATE_DIR=/var/lib/agent-feishu-bridge \
npm run check
```
