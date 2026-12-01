<div align="center">

<img src="./assets/logo.png" alt="Zylos" height="120">

# Zylos

### 给你的 AI 一个生命。

*为团队协作*

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Discord](https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white)](https://discord.gg/GS2J39EGff)
[![X](https://img.shields.io/badge/X-follow-000000?logo=x&logoColor=white)](https://x.com/ZylosAI)
[![Website](https://img.shields.io/badge/website-zylos.ai-blue)](https://zylos.ai)
[![Built by OpenMax](https://img.shields.io/badge/Built%20by-OpenMax-orange)](https://openmax.com)

[English](./README.md)

</div>

---

LLMs 是天才 — 但他们每次醒来都失忆。不记得昨天做了什么，联系不到你，也无法自主行动。

Zylos 给它一个生命。跨重启的持久记忆。你睡觉时自动工作的调度器。通过 Telegram、飞书或 Web 控制台与你沟通。自我维护让一切持续运行。而且因为它会编程，它可以进化 — 构建新技能、集成新服务，与你一起成长。

支持 Claude Code（Anthropic）、Codex（OpenAI）和 Antigravity（Google）。

---

## 快速开始

**前置条件：** 一台 Linux 服务器（或 Mac），需要 tmux 3.2a 或更高版本（没有 tmux 时安装脚本会自动安装）；[Claude](https://claude.ai) 订阅（或以 [OpenAI Codex](https://github.com/openai/codex)、使用 Gemini API key 的 Antigravity 作为替代运行时）。

Antigravity：`zylos init` 不会询问 Gemini API key，只使用环境变量或 `~/zylos/.env` 里已有的 `GEMINI_API_KEY`；没有时 init 会提示 key 未确认。用 `zylos runtime agy --save-apikey <key>` 保存，key 会写入 `~/zylos/.env`。

```bash
curl -fsSL https://raw.githubusercontent.com/zylos-ai/zylos-core/main/scripts/install.sh | bash
```

一键安装所有依赖（git、tmux、Node.js、zylos CLI），并自动运行 `zylos init` 完成初始化。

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
| `--session-mode <mode>` | 新装时的会话模式：`single` 或 `multi`。已装好且已记录模式的实例只接受该模式，不一致时以 `INIT_SESSION_MODE_MISMATCH` 报错退出、不做任何改动；改模式请用 `zylos session-mode switch <mode>`。已装好但没有记录模式的实例：`multi` 交给自动迁移（迁到多会话），`single` 会写入配置并保持单会话（模式切换进行中时以 `INIT_SESSION_MODE_SWITCH_IN_PROGRESS` 拒绝） | `multi` |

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

**自定义 API 地址：**

按服务商要求明确选择 Claude 的凭据类型：`--api-key` 写入
`ANTHROPIC_API_KEY`，使用 `x-api-key`；`--auth-token` 写入
`ANTHROPIC_AUTH_TOKEN`，使用 `Authorization: Bearer`。这两个参数与
`--setup-token` 互斥。只有显式 `--api-key` 或 `--auth-token` 会替换 Claude
已有登录。已经登录时（包括 `.env` 里已有 Claude 凭据），`--setup-token` 保留原登录，不重新校验或保存传入的 token。
没有显式 API-key 或 Bearer 参数时，也会忽略凭据环境变量，即使这两个变量同时存在。
未登录时，`--setup-token` 仍按既有流程保存并校验。环境变量保留既有 OAuth token
的优先级；没有 OAuth token 时，同时设置 `ANTHROPIC_API_KEY` 和
`ANTHROPIC_AUTH_TOKEN` 会报错。
交互式 init 会询问自定义 Claude 地址使用哪一种请求头，不会自动试探两种方式。
只有本次确实要校验 API 凭据时，才按 CLI 参数 > 环境变量 > 既有
`~/zylos/.env` > Claude 原生 settings 或 Codex config 的顺序读取地址。
选中的已保存地址无法读取或格式无效时，会在校验前返回通用错误，不回退到
官方地址；复用已有登录、订阅登录或仅使用 setup-token 时，不为重跑 init
而解析已保存地址文件。

```bash
# 使用 Bearer 的 Anthropic 兼容地址；此处均为占位值。
ANTHROPIC_BASE_URL=https://relay.example.com \
ANTHROPIC_AUTH_TOKEN=... zylos init -y --runtime claude

# x-api-key 是另一种方式，不要同时设置两个凭据变量。
ANTHROPIC_BASE_URL=https://relay.example.com \
ANTHROPIC_API_KEY=... zylos init -y --runtime claude
```

`api.anthropic.com` 主机名仍检查 `sk-ant-` 前缀，其他主机不作此前缀限制。
凭据只写入 `~/zylos/.env`；切换类型时，会从该文件及当前进程中移除其他
Claude 凭据变量。Zylos 不改动 `~/.claude/settings.json`，但 Claude Code 会用其中 `env` 的值
覆盖 Zylos 传入的环境变量；其中有键会覆盖 Zylos 的值时，Zylos 会提示键名，请自行删除其中过期的凭据键。
setup-token 与 OAuth 订阅登录仍走既有路径。共享机器上宜用环境变量，
因为凭据参数会出现在进程列表中。
凭据或地址持久化失败时，init 会报错并在启动服务前停止；`~/.claude.json`
（key 预批准）或 Codex 自己的配置可能已经更新。含不可打印字符、非 ASCII 字符或无法在 `.env` 中无损表示的
凭据，会在更改任何凭据存储前返回通用错误。
共享写入函数也使 `zylos runtime claude --save-apikey` 和 `--save-setup-token`
清理竞争的 Claude 凭据变量；`zylos runtime ... --save-base-url` 现在与 init
一样拒绝带 userinfo、query 或 fragment 的地址。

校验只发送一次 GET 请求，使用选定的认证请求头，不跟随重定向。
Claude 在 base URL 后追加 `/v1/models`，并发送 `anthropic-version` 请求头。
请提供根地址或 `https://relay.example.com/anthropic` 这样的路径前缀，
除非服务商明确要求，不要在末尾加 `/v1`。Codex 在 base URL 后追加 `/models`，其默认值是
`https://api.openai.com/v1`，兼容自定义地址通常也以 `/v1` 结尾。
Codex 仍将 API key 存在 `~/.codex/auth.json` 的 `OPENAI_API_KEY` 字段中，
使用 Bearer 认证。
初始化 Claude 时，显式 `--codex-base-url` 仍只更新 Codex 地址；环境里的
`OPENAI_API_KEY` 不会阻止该地址更新，也不会触发 Codex 认证。

2xx 视为校验通过，401/403 视为拒绝。其他 HTTP 状态（包括中转未实现模型列表接口
时返回的 404）、网络错误和超时均无法确定校验结果。init 会提示并保存所选凭据，
让运行时报告实际地址的行为。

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
<summary>从指定分支安装（用于测试）</summary>

```bash
curl -fsSL https://raw.githubusercontent.com/zylos-ai/zylos-core/main/scripts/install.sh | bash -s -- --branch <branch-name>
```

</details>

<details>
<summary>手动安装（如果你已有 Node.js >= 20）</summary>

```bash
npm install -g --install-links https://github.com/zylos-ai/zylos-core
zylos init
```

</details>

### 升级已有安装

**从 0.9.x 升级到 1.0：**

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

正常升级请用 `zylos upgrade --self`，不要在已经初始化的机器上直接用
`npm install -g` 升级。npm 直装只更新程序包，不会完成服务、依赖和数据初始化。
如果已经这样安装，请运行 `zylos init` 补齐，然后检查：

```bash
zylos status
sqlite3 -readonly "${ZYLOS_DIR:-$HOME/zylos}/scheduler/scheduler.db" 'PRAGMA user_version;'
```

1.0 的状态中应有四个核心服务且全部 online：`scheduler`、
`c4-dispatcher`、`activity-monitor`、`zylos-dashboard`（`caddy` 为可选服务）。
SQLite 命令应输出 `4`。打开 init 输出的 Dashboard URL，确认登录页能加载；
默认本地端口可用 `curl --fail --location http://127.0.0.1:3470/` 检查，修改过端口则使用实际端口。
数据库检查需要安装 SQLite CLI。安装提示本身不会完成上述初始化。

stdout 是终端时提示直接输出到 stdout；否则尝试 `/dev/tty`，使交互式 npm 安装
在捕获 hook 输出时仍能显示提示。没有可用终端（包括不支持 `/dev/tty` 的平台）时
保留 stdout 输出，npm 可能隐藏它。即使没有显示提示，也应执行上述恢复检查。

<details>
<summary>Docker 部署</summary>

```bash
docker run -d --name zylos \
  -e CLAUDE_CODE_OAUTH_TOKEN=YOUR_TOKEN_HERE \
  -p 3470:3470 \
  -v zylos-data:/home/zylos/zylos \
  -v claude-config:/home/zylos/.claude \
  ghcr.io/zylos-ai/zylos-core:latest
```

Docker 启动使用 quiet 模式，不会把 Dashboard 密码打印到日志。启动后，在终端运行
`docker exec -it zylos zylos dashboard reset-password`，随机生成并显示一次新的
Dashboard 密码；这也会清除旧的 Dashboard 登录会话。非 quiet 的交互式 init
会显示一次初始密码。

打开 `http://localhost:3470/` 访问 Dashboard 和 Origin 对话。通过 `docker exec -it zylos zylos dashboard reset-password` 设置或重置密码；启动日志不会显示密码。更多配置（Docker Compose、环境变量、群晖 NAS 等）请参阅 [Docker 部署指南](docs/docker.md)。

</details>

<details>
<summary>不支持的平台（Windows、NAS 等）— 通过 SSH 安装</summary>

在没有原生支持的平台上，可以用 Claude Code 的 SSH 功能远程安装 Zylos 到 Linux/macOS 服务器：

```bash
# 在本地机器上（任何能运行 Claude Code 的系统）
claude --ssh user@your-linux-server
```

连接后，Claude 在远程机器上运行。让它安装 Zylos：

```
> 在这台机器上安装 Zylos
```

或者在 SSH 会话中直接运行安装脚本：

```bash
curl -fsSL https://raw.githubusercontent.com/zylos-ai/zylos-core/main/scripts/install.sh | bash
```

这适用于 Windows、ChromeOS 或任何能本地运行 Claude Code 的平台。AI 会在远程服务器上完成安装 — 无需原生平台支持。

</details>

> **Node.js 要求：** Zylos 需要 Node.js 20 或更高版本。推荐通过 [nvm](https://github.com/nvm-sh/nvm) 安装 — 安装脚本会自动完成。如果你自行管理 Node.js，请使用固定版本，避免安装后切换版本，因为全局 npm 包（包括 Zylos）与安装时的 Node.js 版本绑定。
>
> ```bash
> # 推荐：让安装脚本自动处理，或通过 nvm 手动安装
> curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
> nvm install 24
> nvm alias default 24
> ```

`zylos init` 可重复运行，支持交互式和非交互式两种模式。它会：
1. 安装缺失的工具（tmux、git、PM2、Claude Code 或 Codex；选择 `agy` 时安装 Antigravity CLI）
2. 配置认证（Claude：浏览器登录、API key、Bearer token 或 [setup token](https://code.claude.com/docs/en/authentication)；Codex：API key 或 device auth；Antigravity：Gemini API key）
3. 创建 `~/zylos/` 目录，包含记忆、技能和服务
4. 启动所有后台服务，并在 tmux 会话中启动 AI 智能体

**与你的智能体对话：**

```bash
# 交互式命令行 — 最简单的对话方式
zylos shell

# 或连接到智能体 tmux 会话（Ctrl+B d 退出）
zylos attach

# 或添加消息通道
zylos add telegram
zylos add lark
```

---

## 架构

<div align="center">
<img src="./assets/posters/architecture-zh.png" alt="Zylos 架构" width="480">
</div>

```mermaid
graph TB
    subgraph Channels["📡 通信通道"]
        TG["Telegram"]
        LK["飞书"]
        WC["Web 控制台"]
    end

    subgraph Zylos["🧬 Zylos — 生命系统"]
        C4["C4 通信桥<br/>(统一网关 · SQLite 审计)"]
        MEM["记忆<br/>(Inside Out 架构)"]
        SCH["调度器<br/>(自主任务派发)"]
        AM["活动监控<br/>(守护 · 心跳 · 自动恢复)"]
        HTTP["HTTP 层<br/>(Caddy · 文件共享 · HTTPS)"]
    end

    subgraph Brain["🧠 AI 运行时 — 大脑"]
        CC["Claude Code / Codex / Antigravity<br/>(tmux 会话中)"]
    end

    TG & LK & WC --> C4
    C4 <--> CC
    MEM <--> CC
    SCH --> CC
    AM --> CC
    HTTP <--> CC
```

| 组件 | 职责 | 关键技术 |
|------|------|----------|
| C4 通信桥 | 统一消息网关，带审计追踪 | SQLite、优先级队列 |
| 记忆 | 跨重启的持久身份和上下文 | Inside Out 分层架构 |
| 调度器 | 你不在时自主派发任务 | Cron、自然语言输入、空闲门控 |
| 活动监控 | 崩溃恢复、心跳、健康检查 | PM2、多层保护 |
| HTTP 层 | Web 访问、文件共享、组件路由 | Caddy、自动 HTTPS |

---

## 特性

### 一个人格，多个分身

<div align="center">
<img src="./assets/posters/unified-context-zh.png" alt="一个人格，多个分身" width="360">
</div>

大多数智能体框架把每个通道当成一个单独的机器人，各有各的记忆。Zylos 以智能体为中心：你的 AI 是一个人格，在每个对话里都有一个分身。每个私聊、群、话题和 Dashboard 对话各有自己的会话，并行运行，只有参与者看得到；所有分身共用一个身份、一份记忆、一套技能，彼此可以转交工作。C4 通信桥将所有消息路由到统一网关，每条消息都持久化到 SQLite，完全可查询。

### 你的上下文，有保障

<div align="center">
<img src="./assets/posters/memory-zh.png" alt="Inside Out 记忆架构" width="360">
<img src="./assets/posters/infinite-context-zh.png" alt="无限上下文" width="360">
</div>

其他框架在上下文压缩时会丢失 AI 的记忆 — 悄无声息，没有预警。Zylos 用两步保障机制防止这种情况：当上下文达到 75% 时，系统自动保存所有记忆，然后才执行压缩。五层 Inside Out 记忆架构（身份 → 状态 → 参考 → 会话 → 归档）确保 AI 始终知道该保留什么、压缩什么。你的 AI 不会再失忆醒来。

### 默认自愈

<div align="center">
<img src="./assets/posters/lifecycle-zh.png" alt="生命周期管理" width="360">
</div>

不需要第三方监控工具。Zylos 内置了崩溃恢复、心跳探活、健康监控、上下文窗口管理和自动升级。你的 AI 自己发现问题并修复。你睡觉时它依然活着。

### 每月 $20，而不是 $3,600

其他框架按 API token 计费。社区反馈显示常驻智能体的月费在 $500–$3,600。Zylos 运行在你的 Claude 订阅上 — 固定费率，无逐 token 计费。同样的 AI 能力，成本只是零头。

### 基于顶级 AI 运行时

Zylos 支持 Claude Code（Anthropic）、Codex（OpenAI）和 Antigravity（Google）作为可互换的 AI 运行时。从一个开始，随时用 `zylos runtime <name>` 切换 — 记忆、技能和通道完整保留。AI 提供商发布新能力时，你的智能体自动受益。而且每个运行时都会编程，你的 AI 可以编写新技能、集成服务，随需求进化。

---

## 通信通道

### 内置
- **Web 控制台** — 浏览器端聊天界面。无需外部账号。`zylos init` 自带。

### 官方通道
一条命令安装：
```bash
zylos add telegram
zylos add lark
```

### 自定义通道
所有通道通过 C4 通信桥连接。要添加新通道（Slack、Discord、WhatsApp 等），实现 C4 协议 — 一个简单的 HTTP 接口，将消息推入统一网关。你的自定义通道获得与其他通道相同的会话、审计追踪和记忆。

---

## OpenClaw 兼容

Zylos 已全面兼容 [OpenClaw](https://github.com/openclaw/openclaw) 生态。由于 Zylos agent 具备编程能力，它可以直接安装并使用大多数常见 OpenClaw skill/plugin——你只需用自然语言提出需求。大多数 OpenClaw 扩展，都是一段对话即可接入。需要多个智能体和团队一起协作，可以使用 [OpenMax](https://openmax.com/)（Human × Agent 协作平台）。

### 能力映射

| OpenClaw 能力 | Zylos 对应 | 状态 |
|---|---|---|
| Skills / ClawHub | 组件系统 + [注册表](https://github.com/zylos-ai/zylos-registry) | ✅ 已有 |
| 多智能体路由 | [OpenMax](https://openmax.com/) 多智能体协作 | ✅ 已有 |
| Gateway（控制面） | C4 通信桥（统一网关、SQLite 审计） | ✅ 已有 |
| 记忆 / 持久化 | Inside Out 记忆架构（5 层） | ✅ 已有 |
| 上下文压缩 | 自动记忆保存 + 无限上下文 | ✅ 已有 |
| 浏览器自动化 | [zylos-browser](https://github.com/zylos-ai/zylos-browser) | ✅ 已有 |
| 定时任务 / Webhooks | 调度器（Cron、自然语言输入、空闲门控） | ✅ 已有 |

> **架构差异说明：** Zylos 是一个人格、多个分身。和 OpenClaw 一样，每个对话有自己的会话；不同于彼此隔离的工作区，所有会话都是同一个智能体——跨所有通道共用一个身份、一份记忆、一套技能。想让所有对话共用一个会话？安装时使用 `zylos init --session-mode single`。

---

## CLI

```bash
zylos init                    # 初始化 Zylos 环境
zylos attach                  # 连接到智能体 tmux 会话
zylos runtime <name>          # 切换 AI 运行时（claude、codex 或 agy）
zylos doctor                  # 诊断并自动修复安装问题
zylos status                  # 查看运行中的服务
zylos logs [service]          # 查看服务日志
zylos add <component>         # 安装通道或能力组件
zylos upgrade <component>     # 升级组件
zylos upgrade --self          # 升级 zylos-core 本体
zylos upgrade --self --beta   # 检查 beta/预发布版本
zylos uninstall --self        # 完全卸载 zylos
zylos list                    # 列出已安装组件
zylos search [keyword]        # 搜索组件注册表
```

对于从本地目录或压缩包安装的组件，`zylos upgrade <component>` 会检查原路径。
要更换路径，可直接将新目录或压缩包作为升级目标，例如
`zylos upgrade ./build/component.tar.gz --yes`。
安装包的组件名必须与已安装的组件名一致，且版本必须更高。
通过 GitHub 安装的官方组件继续使用其官方来源。

`zylos upgrade --all --yes --json` 会执行批量升级，并输出一份 JSON 结果。
版本无法读取或比较的组件会标为跳过。
检查或升级失败会按组件报告，其余组件仍会继续升级。

---

### Git 组件仓库

可用非 GitHub 的 HTTPS 地址、SSH URL 或 Git 的 `git@host:path` 写法直接从 Git
服务器安装组件。GitHub 的 HTTPS 地址继续走 GitHub 来源。例如：

```sh
zylos add https://gitlab.example/org/zylos-demo.git
zylos add git@github.com:org/zylos-private.git
zylos add ssh://git@git.example/org/zylos-demo.git --branch main
zylos upgrade demo --check
zylos upgrade https://gitlab.example/org/zylos-demo.git --yes
```

Git 来源默认使用最高的正式 `vX.Y.Z` tag。可用 `--branch` 显式选择分支，没有 tag
的仓库也可这样安装。升级时可用 `--beta` 纳入预发布 tag。带构建后缀（如
`v1.2.3+build.1`）的 tag 即使启用 `--beta` 也不会被选中。组件记录保存 Git 地址、
实际获取的 tag 或分支及其 commit。Git 来源直接使用主机的 Git 凭据助手或 SSH
密钥，无需经过 GitHub 上游镜像。

如果无法登录主机，请让主机上的智能体生成 SSH 密钥，并把公钥给你添加为部署密钥。
使用 HTTPS 时，可在主机上配置 Git 凭据助手。首次连接会自动记录主机密钥。
主机密钥变化后连接会被拒绝，请先核验指纹，再更新已知主机记录。

Git 安装的完整性由仓库保证，获取时不另做 SHA-256 压缩包校验。旧版 Core 可以读
取安装记录，但无法使用记录中的 Git 地址升级。若注册表中没有同名组件，旧版
Core 会报告未配置仓库。请用支持 Git 来源的 Core 升级。

### 上游路由

通过现有官方方式安装 Zylos 后，可以为 core 的 GitHub API、raw 文件和下载请求
配置部署方提供的入口；Caddy 复用相同路由。npm 配置由部署环境管理，LLM 端点
和 Claude 官方安装器保持原有行为。

```bash
# 替换为部署管理员提供的实际地址。
export npm_config_registry=https://registry.example.com
export npm_config_better_sqlite3_binary_host_mirror=https://binary.example.com/better-sqlite3
zylos init --upstream-config https://config.example.com/profile.json

# 或选用固定的本地配置快照：
zylos init --upstream-config /absolute/path/profile.json
zylos upstream status --resolved  # 只读查看，不联网
zylos upstream refresh            # 主动刷新远程配置
```

可编辑模板见 [templates/upstreams.example.json](templates/upstreams.example.json)。
模板默认填写官方地址；复制到仓库之外，修改为自己的端点，再通过 `--upstream-config` 指定。

```json
{
  "schemaVersion": 1,
  "revision": "official-1",
  "providers": {
    "github": {
      "apiBase": "https://api.github.com/",
      "rawBase": "https://raw.githubusercontent.com/",
      "downloadBase": "https://github.com/"
    }
  }
}
```

入口允许固定路径前缀，不接受内嵌凭据、query 或 fragment。远程配置只提供端点，
不能下发秘密、npm 配置或信任授权；必须使用 HTTPS。
不提供内置地区预设或公共代理服务。私有代理地址应保存在开源仓库之外的部署配置文件
或配置服务中。本地文件可以叫 `cn.json`，core 不赋予文件名特殊含义。
`--upstream-config` 统一接受本地文件、HTTPS URL 或 `direct`。
`direct` 精确值为保留字，显式使用官方端点；同名本地文件请写 `./direct`。
其他 URL 协议明确报错，普通路径按本地文件处理。

**跳转职责：**profile 只替换首次 GitHub 请求入口。Zylos 对自定义路由继续按
`Location` 跟随跳转并检查 HTTPS/token 授权，不会再把每一跳按 profile 改写。
镜像服务须负责完整的 archive/release 下载链，包括 codeload 和文件存储域名：
可以在服务端跟随跳转并流式返回文件，也可以返回镜像自己的 URL，由明确路由恢复
真实目标。须保留目标路径、完整 query 和签名 URL 语义。承诺全程镜像的服务遇到
不支持的目标应明确失败，不能把客户端重定向回不可达的官方域名。客户端 trust
不约束镜像内部的凭据转发，服务端须另行控制。实际验收应阻断客户端直连官方域名、
清空下载缓存，再完整下载源码包和 release 文件；首跳成功不等于镜像可用。

远程配置抓取要求 **curl 7.54.0 或更高版本**，以支持 `--suppress-connect-headers`；
可用 `curl --version` 检查。旧版 curl 环境可通过 `--upstream-config` 使用本地文件，
或由部署管理员准备支持的 curl 后再选择远程配置。

配置抓取与 GitHub 下载一样使用 curl，继承 curl 的代理环境（`HTTPS_PROXY`、
`https_proxy`、`ALL_PROXY`、`NO_PROXY` 等）。将变量设置在启动 Zylos 的环境中，
无需 `NODE_USE_ENV_PROXY`。JSON 与 schema 校验仍由 Node 完成；配置请求不会携带
GitHub token，每次跳转仍检查 HTTPS 与目标 URL。配置下载禁用 `.curlrc` 自动加载，
避免其中的选项注入鉴权或绕过检查。通过 `--upstream-config` 指定本地文件则不请求配置服务。

来源优先级为 CLI > 进程环境 > 保存的选择 > direct 默认。唯一来源环境变量是
`ZYLOS_UPSTREAM_CONFIG`，与 `--upstream-config` 接受相同的文件、HTTPS URL 或 `direct` 值。
选中的值为空字符串时明确报错；要恢复保存值或默认值，请撤掉变量。
端点仅由官方默认值与所选 profile 合成，本机设置不再提供端点覆盖层；
`direct` 始终使用官方端点，本机 token trust 独立保留。未知或废弃的来源入口、
无效本机设置明确报错；有效 CLI 来源不会跳过对废弃环境变量的检查。
CLI flag 和 env 来源都只覆盖当前进程，成功的 init 也不例外，都不改已保存的默认来源。
长期默认来源需要显式配置：

```bash
zylos upstream set ./cn.json     # 校验本地 profile，保存绝对路径
zylos upstream set https://config.example.com/upstream.json  # 保存 URL，不发网络请求
zylos upstream set direct        # 保存显式官方默认值
zylos upstream clear             # 只撤销保存的来源
zylos upstream                   # 只读状态，含来源及 selectedBy
```

仅 `upstream set/clear` 写入 `$ZYLOS_DIR/.zylos/upstreams.json` 中的默认来源。
set 先校验本地 profile 内容或 HTTPS URL 语法再保存；远程 URL 在下一次需要上游的命令中获取。
这两个配置命令忽略 `ZYLOS_UPSTREAM_CONFIG`，拒绝 `--upstream-config` flag，只按显式参数配置。
clear 保留 trust、缓存和用户的 profile 文件；设置文件不存在时不创建。
`set direct` 和 `clear` 在没有覆盖时都使用官方端点，但前者状态为 `saved`，后者为 `default`；
两者都可被 CLI/env 覆盖。长期用 env 需由部署环境持续提供变量；撤掉后恢复已保存来源或官方默认值。
远程响应缓存不能自行决定来源。全新无配置 init 不创建上游设置文件或缓存。

远程快照独立保存在 `.zylos/upstreams-cache.json`，默认有效 24 小时。需要上游的
操作开始时检查过期并刷新，整个操作及回滚固定使用同一快照；普通 agent 启动
不刷新配置。自动刷新失败时提示并使用同来源有效旧缓存，首次无缓存则失败；
手动刷新失败返回非零。`upstream status --resolved` 只读展示来源、缓存、实际
路由和 token 策略。

自定义 host 默认收不到 GitHub token。显式授权应写入本地设置的 `trust` 对象
（`forwardGitHubToken` 与 `allowedHosts`），不能由远程 profile 提供；每次
重定向都检查授权。从自定义入口开始的请求，整条重定向链都遵循此规则，
即使跳回官方 GitHub host 也一样。私有下载需要将每个须鉴权的 host（含官方跳转目标）
写入 `allowedHosts`，并设置 `forwardGitHubToken: true`；重定向本身不授予 token 权限。
自定义 GitHub 路由同样禁用 `.curlrc` 自动加载，防止其自动跳转或鉴权选项绕过检查；
原有官方直连传输保持既有行为。

部署方也可以用环境变量提供这份授权，而不必编辑设置文件：`ZYLOS_UPSTREAM_TRUST_HOSTS`
接受逗号分隔的精确 host 列表（`host[:port]`，不支持通配符）；列出 host 即视为授权，
等价于 `forwardGitHubToken: true` 加上这些 `allowedHosts`。保留值 `none` 表示本进程
关闭对自定义上游 host 的 token 转发（遮蔽已保存的授权）；官方 GitHub host 的既有鉴权不受影响。trust 的优先级是 环境变量 > 本机保存的 `trust` > 默认（不转发），
与来源选择相互独立。与 `ZYLOS_UPSTREAM_CONFIG` 一样，该变量只影响当前进程，
不会写入 `upstreams.json`；`zylos upstream set/clear` 不改动已保存的 trust。
空值或非法 host 明确报错；撤掉变量即回到已保存的 trust。`zylos upstream status`
会显示 `trustSelectedBy`（`environment` / `saved` / `default`），`--resolved` 显示
由此得到的各端点 token 策略。

```bash
export ZYLOS_UPSTREAM_CONFIG=/etc/zylos/cn.json
export ZYLOS_UPSTREAM_TRUST_HOSTS=ghmirror.example.com
zylos upstream status --resolved   # trustSelectedBy: environment
```

两项 npm 变量，以及使用时的 `ZYLOS_UPSTREAM_CONFIG` 和 `ZYLOS_UPSTREAM_TRUST_HOSTS`，须保存在启动 supervisor 的持久环境中，
确保机器重启后仍存在。新装默认 runtime 清单继承这四个变量名；已有安装保留自定义的
`.zylos/runtime-env.manifest`，缺少时应加入 `inherit ZYLOS_UPSTREAM_CONFIG`、`inherit ZYLOS_UPSTREAM_TRUST_HOSTS`、
`inherit npm_config_registry` 和 `inherit npm_config_better_sqlite3_binary_host_mirror`。如果变量值保存在 `.env`，
则加入对应的 `env NAME` 指令。仅在当前 shell export 不会更新已运行 supervisor
的环境。init 与升级应使用同一普通用户和可写的 npm 全局目录；`sudo npm` 需另验
变量传递和目录权限。

npm registry 不覆盖 git 依赖或任意安装脚本下载；binary-host 变量只覆盖
better-sqlite3 受支持的 prebuild-install 路径，不覆盖回退编译所需 Node headers。
预编译验证须空缓存、无编译器。中国网络与国际回归应在隔离环境验收；官方首装、
OS 准备、Claude 官方安装及 LLM 请求不属于本期零回源保证。

## 卸载

```bash
zylos uninstall --self
```

停止所有服务、卸载 `zylos` npm 包、删除 `~/zylos/`、清理 shell PATH 配置。可选择是否同时卸载 PM2 和 Claude CLI。

使用 `--force` 跳过所有提示（仅执行核心卸载，不进行可选清理）。

不会影响 Node.js 和 nvm。

---

## 由 OpenMax 构建

Zylos 是 [OpenMax](https://openmax.com/)（Human × Agent 协作平台）的开源核心基础设施。

我们构建 Zylos 是因为我们自己需要它：可靠的基础设施，让 AI 智能体 24/7 稳定运行。每个组件都在 OpenMax 生产环境中经过实战检验，服务于每天依赖 AI 员工的团队。

想要开箱即用？[OpenMax](https://openmax.com/) 提供即开即用的 AI 员工——持久记忆、多渠道沟通、技能包——5 分钟完成部署。

## 许可证

[MIT](./LICENSE)
