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
  - `GDEV_AUDIT_LOG`：MCP 审计日志路径（默认 `<GDEV_CWD>/data/audit.log`，用于实时刷新工具调用进度）
  - `GDEV_TIMEOUT_SEC`：单轮最大等待秒数（默认 `600`）
  - `AGY_BIN`：`agy` 可执行文件路径（默认 `~/.local/bin/agy`）
  - `AGY_CWD`：工作目录（默认 `$HOME`）
  - `AGY_TMUX_SOCKET` / `AGY_TMUX_SESSION`：后台 tmux 会话名
- 在活跃 AGY 会话内执行 `relays/agy/register-agy-endpoint.mjs` 即可向桥接登记当前语言服务端口与 CSRF 令牌。
- 参考 unit 模板：[`deploy/systemd/agent-feishu-agy-relay.service.example`](../deploy/systemd/agent-feishu-agy-relay.service.example)。

---

## 4. 接入 Gemini（`relays/gdev`：原生 `Gemini.app` 零浏览器模式 / `ego-browser` 回退）

`relays/gdev/relay.mjs` 将 [`gemini-dev-mcp`](https://github.com/ruyijidan/gemini-dev-mcp) 的 `gdev` CLI 封装为飞书会话中继，让你直接在飞书群里使用 Gemini Pro/Ultra 会员额度与远程 `@Server` MCP 工具（零额外大模型 token 消耗）：

- **双后端自动切换（默认 `GDEV_BACKEND=auto`）**：
  1. **原生 macOS `Gemini.app` 模式（推荐，零浏览器）**：在 Mac 上运行 `GdevAX.app` LaunchAgent（监听仅本机用户可读写的 `0600` Unix Socket `~/.cache/gdev/ax.sock`），并在 Linux 服务器安装经受限 SSH 转发的 `/usr/local/bin/gdev-ax`（详细步骤见 [`gemini-dev-mcp/docs/GDEV_NATIVE_APP.md`](https://github.com/ruyijidan/gemini-dev-mcp/blob/main/docs/GDEV_NATIVE_APP.md)）。授权后，飞书内发消息直接静默操作原生 `Gemini.app`，无浏览器弹窗、无 CDP 风控，且 `Auto` / `Neon 高` / `Carbon 高` 全档位可用。
  2. **`ego-browser` 回退模式**：未配置 `GdevAX.app` 或显式发送 `/backend ego` 时自动回退至浏览器模式。
- **默认保留思考模式（`GDEV_MODE=keep`）**：续聊不会覆盖对话当前已选的模型与思考等级；发送 `/model carbon high` / `/model neon high` / `/model auto` 时立即在原生 `Gemini.app` 生效。
- **Gemini 多任务话题群（推荐，一话题 = 一条 `Gemini.app` 对话，支持并发）**：
  - 在 `gdev-thread.route.json` 中配置 `"threadPrefix": "gdev:"`，并在飞书原生话题群发送 `/topic gemini`（或通过 `bridge/group/bind` 传入 `defaultThreadPrefix: "gdev:"`）；
  - 群内每发 1 条新话题会自动分配独立线程 `gdev:<rootId>`，中继持短 UI 锁（~2–4 秒）提交到 `Gemini.app` 后立即释放，可连续开启多个话题让 Gemini 云端并发执行；
  - **永久 `conv_id` 绑定 + 自动 `🔧 ` 前缀 + 仅 MCP 任务同步过滤**：底层绑定每条对话不变的 `conv_id`（不因 Gemini 生成或修改标题而失联）；凡触发过 MCP 工具或从飞书发起的任务，自动通过 `gdev-ax rename` 加上 `🔧 ` 前缀（网页与 App 左侧栏同步区分）；默认开启 `/sync mcp`，日常闲聊不推送到工作话题群（可发 `/sync all` / `/sync off` 或 `/prefix <前缀|off>` / `/gsessions mcp` 调整）。
- **外置 `/goal` 多轮自主推进模式（0 额外 token）**：
  - 在飞书话题内发送 `/goal [--max N] <目标与验收标准>`（默认最多 10 轮，每轮独立 600s 超时），中继会在每轮完成后自动检测 `GOAL_DONE` / `GOAL_BLOCKED` 信号，未完成时原地刷新进度卡片并自动续发下一轮，直到验收通过或收到 `停止` 中断；发 `/goal status` 查看运行中 Goal 列表。
- **单群兼容模式（`native-replies.json`）**：
  - `relays/gdev/relay.mjs` 将已完成轮次与窗口基线持久化到 `${BRIDGE_STATE_DIR}/${GDEV_ROUTE_NAME}-turns.json`（首次启动自动写入锚点 `gdev-anchor-init`），在 `native-replies.json` 中登记对应 `sessionId`、`threadId` 与 `turnId: "gdev-anchor-init"` 后，你在 Mac `Gemini.app` 或终端 `gdev` 里直接发起的新对话与回复都会自动推送通知到绑定的飞书专属群（仅点击侧边栏浏览旧对话时静默学习基线，不重复刷屏）。
  - 飞书内可随时发送 `/sync off` / `/sync on` 暂停或恢复本机自动同步。
- **实时 MCP 工具进度与 600s 默认超时**：
  - 等待深度思考模型（如 `Carbon 高`）多轮调用工具时，中继读取 `GDEV_AUDIT_LOG`（默认 `<GDEV_CWD>/data/audit.log`）将工具调用次数与最新工具名原地刷新到蓝色进度卡片。
  - 单轮超时默认 `600s`（可通过 `GDEV_TIMEOUT_SEC` 或飞书内 `/timeout <秒>` 动态调整）。
- **关键环境变量**：
  - `GDEV_THREAD_ID`：自定义 UUID（必填，与 `gdev-thread.route.json` 一致）
  - `GDEV_ROUTE_NAME`：路由名（默认 `gdev`）
  - `BRIDGE_STATE_DIR`：桥接状态目录（默认 `/var/lib/agent-feishu-bridge`）
  - `GDEV_SCRIPT`：`gdev.mjs` 路径（默认 `/opt/gemini-dev-mcp/bin/gdev.mjs`）
  - `GDEV_AX_BIN`：`gdev-ax`（或 SSH 包装脚本）路径（默认 `/usr/local/bin/gdev-ax`）
  - `GDEV_NODE_BIN`：Node 路径（默认当前 `process.execPath`）
  - `GDEV_BACKEND` / `GDEV_SERVER` / `GDEV_ACCOUNT` / `GDEV_MODE` / `GDEV_YOLO`：默认后端（`auto`）、MCP 名、账号槽位（`0`/`1`）、模型策略（`keep`）与自动审批开关
- **飞书群内快捷指令**：`/gsessions`（实时列侧边栏会话）、`/resume <编号|标题|链接>`（切换会话）、`/gnew`（新开对话）、`/model [模型] [思考等级]`、`/backend <auto|app|ego>`、`/server <名|off>`、`/yolo`、`/url`、`/gstatus`。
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
