# agent-feishu-bridge

自托管**飞书（Lark）多 Agent 双向控制桥接服务**：无需公网 IP 或开放入站端口（基于飞书官方长连接 WebSocket），在手机/桌面飞书里统一调度并接管多个 AI 开发执行端——包括 **Codex CLI**、**Antigravity CLI（AGY）**、**Gemini 网页版（[`gemini-dev-mcp`](https://github.com/ruyijidan/gemini-dev-mcp) + `gdev`）** 以及通过反向 SSH 中继接入的远程工作站会话。

## 核心特性

- **零公网端口 + 单一飞书机器人**：通过 `@larksuiteoapi/node-sdk` 主动建立长连接接收消息，首次通过一次性配对码绑定唯一 Owner，群聊要求显式 `@机器人` 且只响应 Owner。
- **命名多会话并发与防串线路由**：
  - 同一飞书聊天内可维护多个独立命名会话（各自绑定不同线程/执行端），并发执行互不干扰；
  - 支持 **前缀路由**（`会话ID/名称 你的指令`）、**标签路由**（`【会话名 · id】`）、**引用回复自动路由**（即使消息缓存丢失也会回查飞书原消息标签），以及别名与已归档会话防穿透拦截。
- **插件化执行端路由（`ThreadRouter`）**：
  - 主执行端支持本机 `stdio`、本机 `unix` socket 或 `ssh` 远程 Codex App Server；
  - 自动发现状态目录下的 `*-thread.route.json` 路由文件，把指定线程无缝转发到独立 Unix Socket 中继服务：
    - [`relays/agy/`](relays/agy/)：Antigravity CLI（AGY）官方 AgentAPI 适配器，支持本机终端与飞书共享同一会话、自动补发原生终端回复及进度；
    - [`relays/gdev/`](relays/gdev/)：Gemini（`gdev` + 远程 MCP）中继，默认优先通过 Mac 原生 `Gemini.app` 辅助功能助手（`gdev-ax` / `GdevAX.app`，零浏览器、零 CDP 风控、零额外 token）驱动，并支持自动回退 `ego-browser`；支持将 Mac 本机 `Gemini.app` / 终端 `gdev` 的新回复通过 `native-replies.json` 自动同步通知到飞书专属群、读取 MCP `audit.log` 原地刷新实时工具进度、默认 `600s` 超时；飞书内支持 `/gsessions`、`/resume`、`/model`、`/timeout`、`/sync`、`/backend`、`/gnew`、`/gstatus`；
    - [`relays/ssh-tunnel/`](relays/ssh-tunnel/)：跨机反向 SSH 中继模板，把另一台 Mac/工作站上的本地会话安全映射至 Linux 主桥接节点。
- **共享终端双向控制 & 远程 JSONL 任务监听**：
  - `src/terminal.mjs` 通过仅限本机访问的 `control.sock` 让终端与飞书共用单一写入端；
  - `src/remote-watches.mjs` 支持自动检测或手动添加跨机 Codex 会话 JSONL 监听，任务结束后主动推送摘要。
- **交互卡片原地刷新与通知分级（降噪防刷屏）**：任务启动后发送 1 张彩色状态卡片（🔵 执行中 / 🟢 已完成 / 🔴 失败 / 🟠 已中断 / 🟡 等待确认），过程中的工具调用、中间说明与 AGY 原生进度全部通过飞书 `PATCH` **原地刷新**不重复弹窗；快任务直接原地翻绿，长任务或并发任务在完成/报错/需人工确认时才推送 1 张新卡片提醒；引用任意卡片回复可自动精准路由回原会话。
- **群聊多任务空间隔离（话题群 + 项目专属群，免 `@`，仅 Owner 生效）**：
  - **话题群模式（`/topic` / `开启话题模式` / `/topic gemini`）**：只建 1 个飞书话题群，每发 1 条新话题自动创建独立会话（开启 Gemini 话题模式后一话题 = 一条原生 `Gemini.app` 对话，支持多任务并发提交，且网页/App 多开任务完成或待授权时自动在群内新起独立话题卡片并绑定）；桥接按 `root_id` 自动路由，回复全部留在原话题内；
  - **项目专属群模式（`/bind <会话ID>` / `绑定群 新建 <名称>`）**：普通群 1:1 绑定到指定任务，原生终端 AGY 进度与完成结果也会自动路由至该专属群，不再刷屏私聊。
- **安全与健壮性**：私钥与状态文件强制 `0600` / `0700` 权限，日志与回传消息自动脱敏（Bearer Token / JWT / `sk-*` / App Secret），内置 45 项 Node 原生单元测试。

## 整体架构

```text
飞书 App（手机 / 桌面）
       │  WebSocket 长连接（无需公网端口）
       ▼
agent-feishu-bridge (src/main.mjs)
       ├── 主执行端: Codex App Server (stdio / unix / ssh)
       ├── ThreadRouter ─▶ relays/agy/         (Antigravity CLI / AGY)
       ├── ThreadRouter ─▶ relays/gdev/        (Gemini Web + gdev CLI + gemini-dev-mcp)
       ├── ThreadRouter ─▶ relays/ssh-tunnel/  (远程 Mac / 工作站反向 SSH 中继)
       ├── control.sock ─▶ src/terminal.mjs    (终端共享输入 / 导入会话 / 运维查询)
       └── RemoteWatches ─▶ SSH 增量监听远程 Codex JSONL 任务结果
```

## 快速开始

### 1. 环境要求与安装

需要 **Node.js >= 22**。

```bash
git clone https://github.com/ruyijidan/agent-feishu-bridge.git
cd agent-feishu-bridge
npm install
npm test
```

### 2. 配置飞书应用与凭据

参考 [docs/FEISHU_SETUP.md](docs/FEISHU_SETUP.md) 创建飞书自建应用、开启机器人能力与长连接事件订阅（`im.message.receive_v1`），然后准备凭据文件：

```bash
mkdir -p /etc/agent-feishu-bridge && chmod 700 /etc/agent-feishu-bridge
cp .env.example /etc/agent-feishu-bridge/credentials.env
chmod 600 /etc/agent-feishu-bridge/credentials.env
# 编辑 credentials.env，填入 FEISHU_APP_ID、FEISHU_APP_SECRET 及执行端路径
```

### 3. 启动并首次配对

```bash
CODEX_FEISHU_CONFIG_DIR=/etc/agent-feishu-bridge \
CODEX_FEISHU_STATE_DIR=/var/lib/agent-feishu-bridge \
npm start
```

首次启动会在状态目录生成一次性配对码（并打印于启动日志），在飞书私聊机器人发送：

```text
绑定 <20位配对码>
```

即可完成唯一 Owner 绑定。常驻部署（Linux `systemd` / macOS `LaunchAgent`）与 AGY / Gemini `gdev` 中继接入详见 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)。

## 飞书常用指令

| 场景 | 指令示例 | 说明 |
| :--- | :--- | :--- |
| 会话管理 | `会话列表` / `新会话 <名称>` / `切换 <名称或ID>` / `重命名 <新名>` | 创建、切换或重命名独立会话 |
| 定向发送（防串线） | `<会话名或ID> 你的要求` 或直接引用回复某会话消息 | 不污染其他正在运行的会话 |
| 仅派发不切默认 | `/task <会话ID> 你的要求` | 向指定会话投递任务但保持当前选中项不变 |
| 状态与中断 | `状态` / `停止` / `/stop <会话ID>` | 查看桥接状态或中断当前轮次 |
| 远程任务监听 | `/watch <主机或别名> <jsonl路径>` / `监听列表` / `取消监听 <ID>` | 增量监听远程 Codex 任务完成通知 |
| 群聊空间隔离（话题群 / 专属群） | `开启话题模式`（`/topic`）、`绑定群 <会话ID/名称>`（`/bind`）、`绑定群 新建 <名>`、`解绑群`（`/unbind`）、`群状态`（`/group`） | 话题群按 `root_id` 一话题一任务，专属群 1:1 绑定项目 |
| Gemini 会话快捷控制（`relays/gdev`） | `/gsessions`、`/resume 1`、`/model carbon high`、`/timeout 600`、`/sync on\|off`、`/backend app`、`/gnew`、`/server off`、`/yolo`、`/url`、`/gstatus` | 飞书内驱动原生 `Gemini.app`（或回退 `ego`），支持本机对话自动同步与实时 MCP 工具进度 |

## 文档索引

- **[飞书应用创建与权限配置指南](docs/FEISHU_SETUP.md)**
- **[生产部署、systemd 托管与多中继（AGY / Gemini `gdev` / 反向 SSH）接入指南](docs/DEPLOYMENT.md)**
- **配套远程 MCP 项目**：[`ruyijidan/gemini-dev-mcp`](https://github.com/ruyijidan/gemini-dev-mcp)（为 `relays/gdev` 提供 `@Server` 远程代码/终端/看图工具能力）
