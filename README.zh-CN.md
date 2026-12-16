<div align="center">

<img src="./assets/logo.png" alt="Zylos" height="120">

# Zylos

### 给你的 AI 一个生命。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Discord](https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/GS2J39EGff)
[![X](https://img.shields.io/badge/X-follow-000000?logo=x&logoColor=white)](https://x.com/ZylosAI)
[![Website](https://img.shields.io/badge/website-zylos.ai-blue)](https://zylos.ai)
[![Built by OpenMax](https://img.shields.io/badge/Built%20by-OpenMax-orange)](https://openmax.com)

[English](./README.md)

</div>

---

LLM 是天才，但每次醒来都失忆：不记得昨天做了什么，联系不到你，也无法自主行动。

**Zylos**（赛洛丝）给你的 AI 一个生命。它让 Claude Code、Codex 或 Antigravity 在你自己的 Linux 服务器或 Mac 上全天候运行，并补上聊天窗口没有的东西：长期记忆、日程、你常用的聊天软件，以及让它一直在线的守护进程。而且因为它会编程，它会不断成长：按你的需要编写新技能、接入新服务。

<div align="center">
<img src="./assets/posters/overview-zh.png" alt="Zylos：一个智能体，在每个对话里" width="800">
</div>

## 为什么选 Zylos

不止是聊天窗口。这七件事，在 Zylos 里每天发生，在聊天窗口里不会：

- **你说过的，它记得。** 会话结束也不会忘了你：偏好、相关的人和手上的事都存成你服务器上能直接读、能直接改的 Markdown 文件。
- **按计划干活。** 提醒、每日简报、定期检查都准时执行，没人找它也一样。
- **多个对话同时推进。** 在多会话模式下（新装默认），每个私聊、群聊、论坛话题和 Dashboard 对话各自进行、互不等待：同一个智能体，同一份记忆。
- **长任务不断线。** 上下文快满之前，它先保存工作笔记，在新的会话里接着干。
- **换 AI，什么都不丢。** Claude Code、Codex 或 Antigravity，一条命令切换，记忆、技能和通道都保留。
- **出了问题自己恢复。** 出错后自己重启，没做完的事接着做。
- **在哪都能找到它。** 浏览器、手机，以及 Telegram、飞书、微信、Slack 等聊天软件。

不用另外付费：它用你已有的 Claude 或 ChatGPT 订阅，记忆存在你自己的机器上，MIT 开源。我们自己也在用：OpenMax 团队每天都和 Zylos 智能体一起干活。

## 快速开始

你需要一台 Linux 服务器或 Mac，以及 Claude 或 ChatGPT 订阅（或 Anthropic、OpenAI、Gemini 的 API key）。

```bash
curl -fsSL https://raw.githubusercontent.com/zylos-ai/zylos-core/main/scripts/install.sh | bash
```

脚本会安装缺少的依赖（git、tmux、Node.js、zylos CLI），然后运行 `zylos init`：登录 AI 运行时、启动服务，并打印 Dashboard 地址。

**与你的智能体对话：**

```bash
# 打开 init 打印的 Dashboard 地址，在 Origin 对话里聊天。
# 忘了密码？生成一个新的：
zylos dashboard reset-password

# 或在终端里聊
zylos shell

# 或接入聊天软件（zylos search 列出全部）
zylos add telegram
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/screenshots/dashboard-zh-dark.webp">
  <img src="./assets/screenshots/dashboard-zh-light.webp" alt="Zylos Dashboard：左侧是对话列表，右侧打开的是置顶的 Origin 对话。" width="800">
</picture>

从 0.9.x 升级？请先按 [升级步骤](#升级已有安装) 操作。

<details>
<summary>环境要求和 init 做了什么</summary>

**前置条件：** 一台 Linux 服务器或 Mac，以及 [Claude](https://claude.ai) 订阅、[OpenAI Codex](https://github.com/openai/codex)（Codex CLI v0.129.0 以上，推荐 0.146 以上）或使用 Gemini API key 的 Antigravity 三者之一。安装脚本只在缺少时安装 tmux、git、Node.js 20+（Node.js 通过 nvm）。Zylos 需要 tmux 3.2a 及以上，已安装的 tmux 不会被升级；macOS 上 tmux 和 git 用 Homebrew 安装，缺少它们时请先装好 [Homebrew](https://brew.sh)。安装后请固定使用同一个 Node.js 版本：全局 npm 包（包括 Zylos）跟安装它的 Node.js 版本绑定。

Antigravity：设置 `GEMINI_API_KEY`，在交互式 `zylos init` 中输入，或用 `zylos runtime agy --save-apikey <key>` 保存。Google 订阅登录见 [Antigravity 认证说明](docs/runtime/antigravity.md#google-subscription-login)。

`zylos init` 可重复运行，支持交互式和非交互式两种模式。它会：
1. 安装缺失的工具（tmux、git、PM2、Claude Code 或 Codex；选择 `agy` 时安装 Antigravity CLI）
2. 配置认证（Claude：浏览器登录、API key、Bearer token 或 [setup token](https://code.claude.com/docs/en/authentication)；Codex：OpenAI API key，或用 ChatGPT 账号在浏览器或通过设备码登录；Antigravity：Gemini API key）
3. 创建 `~/zylos/` 目录，包含记忆、技能和服务
4. 启动所有后台服务，并在 tmux 会话中启动 AI 智能体

`zylos attach` 连接到智能体的 tmux 会话（Ctrl+B d 退出）。

</details>

<details>
<summary>非交互式安装（Docker、CI/CD、无界面服务器）</summary>

所有 `zylos init` 参数都可以直接传给安装脚本。脚本会先安装依赖，然后带着你的参数运行 `zylos init`。

**完整示例：**

```bash
curl -fsSL https://raw.githubusercontent.com/zylos-ai/zylos-core/main/scripts/install.sh | bash -s -- \
  -y \
  --setup-token sk-ant-oat01-xxx \
  --timezone Asia/Shanghai \
  --domain agent.example.com \
  --https \
  --caddy
```

**何时自动进入非交互模式？**

没有 TTY 时自动启用 — 如 Docker 容器（未加 `-it`）、CI 环境、cron 任务等。设置 `CI=true` 或 `NONINTERACTIVE=1` 也会启用。注意：在终端中执行 `curl | bash` 仍然是交互模式（安装脚本会从 `/dev/tty` 重定向输入）。在终端中用 `-y` 可强制非交互模式。

**参数说明：**

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `-y`, `--yes` | 强制非交互模式（跳过所有提示） | 自动检测 |
| `-q`, `--quiet` | 精简输出 | 关闭 |
| `--runtime <name>` | AI 运行时：`claude`、`codex` 或 `agy`（Antigravity） | `claude` |
| `--setup-token <token>` | Claude [setup token](https://code.claude.com/docs/en/authentication)（以 `sk-ant-oat` 开头） | — |
| `--api-key <key>` | Claude 的 `x-api-key` 凭据；官方 Anthropic key 以 `sk-ant-` 开头 | — |
| `--auth-token <token>` | Claude 的 `Authorization: Bearer` 凭据 | — |
| `--codex-api-key <key>` | Codex API key，也支持兼容自定义地址接受的 key | — |
| `--base-url <url>` | 给 Claude Code 设置自定义 API 地址 | — |
| `--codex-base-url <url>` | 给 Codex 设置自定义 API 地址 | — |
| `--timezone <tz>` | [IANA 时区](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones)，如 `Asia/Shanghai`、`America/New_York`、`Europe/London` | 系统默认 |
| `--domain <domain>` | Caddy 反向代理域名，如 `agent.example.com` | 无 |
| `--https` / `--no-https` | 启用或禁用 HTTPS | 设置域名时默认 `--https` |
| `--caddy` / `--no-caddy` | 安装或跳过 Caddy Web 服务器 | 安装 |
| `--session-mode <mode>` | 新装时选 `single` 或 `multi`；已装好的实例沿用已记录的模式（改模式用 `zylos session-mode switch <mode>`） | `multi` |

**环境变量：**

参数也可在 `zylos init` 时通过环境变量设置。优先级：CLI 参数 > 环境变量 > 已有 `.env` > 交互式提示。Claude 凭据例外：`.env` 已有凭据时，环境变量不覆盖。

| 环境变量 | 对应参数 |
|---------|---------|
| `ZYLOS_RUNTIME` | `--runtime` |
| `CLAUDE_CODE_OAUTH_TOKEN` | `--setup-token` |
| `ANTHROPIC_API_KEY` | `--api-key` |
| `ANTHROPIC_AUTH_TOKEN` | `--auth-token` |
| `ANTHROPIC_BASE_URL` | `--base-url` |
| `OPENAI_API_KEY` | `--codex-api-key` |
| `OPENAI_BASE_URL` | `--codex-base-url` |
| `ZYLOS_DOMAIN` | `--domain` |
| `ZYLOS_PROTOCOL`（`https` 或 `http`） | `--https` / `--no-https` |

**自定义 API 地址：** `--api-key` 把 Claude 凭据作为 `x-api-key` 发送，`--auth-token` 作为 `Authorization: Bearer` 发送；按服务商要求二选一，不要同时用。地址用 `--base-url`（Claude）或 `--codex-base-url`（Codex）设置。

```bash
# 使用 Bearer 的 Anthropic 兼容地址；此处均为占位值。
ANTHROPIC_BASE_URL=https://relay.example.com \
ANTHROPIC_AUTH_TOKEN=... zylos init -y --runtime claude
```

共享机器上宜用环境变量，因为凭据参数会出现在进程列表中。init 如何校验和保存这些凭据，见 [Custom API endpoints](docs/custom-api-endpoints.md)（英文）。

CI、Kubernetes 和共享 E2E 环境还应提供 `GITHUB_TOKEN`，让 `zylos add` 和 `zylos upgrade` 使用 GitHub 已认证的 API 配额，而不是共享的未认证配额。配置示例和回退行为见 [GitHub 认证运维指南](docs/github-authentication.md)。

**退出码：** `0` = 成功，`1` = 致命错误（如无效 token），`2` = 部分成功（如 Caddy 下载失败但其他步骤正常）。

</details>

<details>
<summary>仅安装环境，不运行 init</summary>

```bash
curl -fsSL https://raw.githubusercontent.com/zylos-ai/zylos-core/main/scripts/install.sh | bash -s -- --no-init
```

安装依赖和 zylos CLI，但跳过 `zylos init`。之后手动运行 `zylos init` 即可。

</details>

<details>
<summary>手动安装（如果你已有 Node.js >= 20）</summary>

从 [Releases](https://github.com/zylos-ai/zylos-core/releases) 选择最新的正式版本（不要选标为 **Pre-release** 的版本），把下面的 `vX.Y.Z` 换成该版本的 tag。

```bash
npm install -g --install-links 'https://github.com/zylos-ai/zylos-core#vX.Y.Z'
zylos init
```

</details>

<details>
<summary>Docker 部署</summary>

```bash
docker run -d --name zylos \
  --init --restart unless-stopped \
  -p 3470:3470 \
  -v zylos-home:/home/zylos \
  ghcr.io/zylos-ai/zylos-core:latest

docker logs -f zylos
```

首次启动自动把最新稳定版 Zylos 装进 home 卷，之后会恢复已保存的 PM2 服务。可在镜像名称前加 `-e CLAUDE_CODE_OAUTH_TOKEN` 或 `-e ANTHROPIC_API_KEY`，把当前 shell 的变量传给容器用于首次认证。也可装好后运行 `docker exec -it zylos zylos init` 配置认证。

打开 `http://localhost:3470/` 访问 Dashboard。用 `docker exec -it zylos zylos dashboard reset-password` 设置密码。在运行的容器内用 `docker exec -it zylos zylos upgrade --self` 升级。Compose、认证配置、镜像更新和绑定挂载见 [Docker 部署指南](docs/docker.md)。

</details>

### 升级已有安装

用 `zylos upgrade --self` 升级。从 0.9.x 升级？请先按下面的步骤操作。

<details>
<summary>从 0.9.x 升级到 1.0</summary>

1. 如果装有独立的 Dashboard 组件（见 `zylos list`），先运行
   `zylos uninstall dashboard --yes`。其数据会保留，并由 Core 内置的 Dashboard 接管。
2. 升级 Core：
   - 0.9.4、0.9.5 或 0.9.6：`zylos upgrade --self --version 1.0.0`
     （直接运行 `zylos upgrade --self` 仍停留在 0.x）。
   - 0.9.3：`zylos upgrade --self`。
   - 0.9.2 或更早：先 `zylos upgrade --self --branch release/0.9.3`（需要 CLI 支持
     `--self --branch`，即 0.1.6 及以后），确认 `zylos --version` 显示 0.9.3，再按上面的步骤升级。
3. 不要自己重启旧会话；系统会关闭它并把实例切换为多会话模式。若要保留单会话，
   等 `zylos session-mode status` 显示 `Session mode: multi` 和 `Transition: none`，再运行 `zylos session-mode switch single`。

全部变更见 [1.0.0 更新日志](CHANGELOG.md)。

</details>

<details>
<summary>直接用 npm 装了 1.0？补齐初始化</summary>

升级请用 `zylos upgrade --self`，不要用 `npm install -g`：npm 直装只更新程序包，不会完成服务、依赖和数据初始化。如果已经这样装了，运行 `zylos init` 补齐，再确认 `zylos status` 里 `scheduler`、`c4-dispatcher`、`activity-monitor`、`zylos-dashboard` 都是 online（`caddy` 可选），并且 Dashboard 登录页能打开。npm 没显示提示也要做；完整检查清单见 [1.0.0 更新日志](CHANGELOG.md)。

</details>

支持的升级起点版本、安装保护、保留的资料、恢复命令和限制，见 [受保护的自升级与恢复](docs/self-upgrade-recovery.md)。

---

## 工作原理

<div align="center">
<img src="./assets/architecture-zh.svg" alt="Zylos 工作原理：通道、C4 通信桥、每个对话一个会话，以及围绕会话的服务" width="900">
</div>

每条消息都经 C4 通信桥进入，被送到它所属对话的会话并记录下来。活动监控按需启动这个会话、看护它，并在空闲时回收；调度器把定时工作交给它；所有会话读写同一份记忆。

---

## 参考

完整使用指南见 [zylos.ai/docs](https://zylos.ai/zh/docs/)：运行时、配置、会话、通道和故障排查。

### CLI

常用命令。

<details>
<summary>命令</summary>

```bash
zylos init                    # 初始化 Zylos 环境
zylos attach                  # 连接到智能体 tmux 会话
zylos runtime <name>          # 切换 AI 运行时（claude、codex 或 agy）
zylos doctor                  # 诊断并自动修复安装问题
zylos status                  # 查看运行中的服务
zylos logs [service]          # 查看服务日志
zylos add <component>         # 安装通道或能力组件
zylos upgrade <component>     # 升级组件
zylos upgrade --all --yes     # 升级全部组件（加 --json 输出一份结果）
zylos upgrade --self          # 升级 zylos-core 本体
zylos recovery status         # 查看自升级恢复状态（只读文件）
zylos upgrade --self --beta   # 检查 beta/预发布版本
zylos uninstall --self        # 卸载 zylos 并保留数据
zylos list                    # 列出已安装组件
zylos search [keyword]        # 搜索组件注册表
zylos upstream status --resolved # 查看上游配置（不联网）
zylos upstream refresh       # 立即刷新所选的远程配置
```

</details>

### Codex 审批与沙箱

为支持无人值守，Zylos 默认向 Codex 传入 `--dangerously-bypass-approvals-and-sandbox`。在实例的 `.env` 中设置 `CODEX_BYPASS_PERMISSIONS=false`，新会话启动时就会省略该参数。启动进程的环境变量优先，即使值为空也会覆盖文件设置。只有小写的 `false` 才会关闭绕过行为。

已有安装请从 Core 包目录运行 `node cli/lib/sync-settings-hooks.js` 同步项目配置，然后重新启动相关会话。请核实 Codex 实际采用的权限。手动配置和恢复的会话可能保留原有权限。Zylos 不会代选审批方式，需要人工确认的操作可能让无人值守会话停下来。

### 运维进阶

- 从任意 Git 服务器（GitLab、自建、SSH）安装和升级组件：[Git component sources](docs/git-component-sources.md)（英文）。
- 让 Core 的 GitHub 请求走你自己的镜像：[Upstream routing](docs/upstream-routing.md)（英文）。
- 配置 Codex 会话：[Codex 运行时](docs/runtime/codex.md)（英文）。

### 自定义通道与 OpenClaw

没有官方组件的平台可以通过 C4 协议（一个简单的 HTTP 接口）接入，获得与其他通道相同的会话、审计追踪和记忆。Zylos 也兼容 [OpenClaw](https://github.com/openclaw/openclaw) 生态：跟你的 agent 说一声，它就能安装并使用大多数 OpenClaw 技能和插件。

---

## 卸载

```bash
zylos uninstall --self
```

该命令会停止 Zylos 服务、卸载 `zylos` npm 包、清理 shell PATH 配置，并询问是否同时卸载 PM2 和运行时 CLI。默认保留 `~/zylos/`。加 `--purge` 后，单独确认才会删除该目录。`--force` 跳过提示和可选的工具清理。两个选项一起使用时会直接删除数据目录。

---

## 由 OpenMax 构建

Zylos 由 Howard Zhou（[zz-howard](https://github.com/zz-howard)）创建，并由他带领 [OpenMax](https://openmax.com/zh-Hans) 团队持续迭代。OpenMax 是面向 AI 原生团队的人类 × 智能体协作平台。

一个 Zylos 是助手，一队 Zylos 是团队。Zylos 可以作为成员加入 [OpenMax Workspace](https://openmax.com/zh-Hans/capabilities/workspace) 的团队：给它派活、配知识库和连接器、在团队的聊天工具里协作，交付后由人验收。

## 许可证

[MIT](./LICENSE)
