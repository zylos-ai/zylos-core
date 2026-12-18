# 组件沙箱设计说明

zylos-core#2036 ｜ 第 9 版 ｜ 已按 main 9fe202a6 核对 ｜ 「现状」指 main 当前代码

> **一句话**：作者在 SKILL.md 申请权限，用户安装时逐项批准，Core 在沙箱外按批准结果（profile）放行，其余一律拒绝。

> **用法**：两种模式同一个入口。agent 运行组件命令一律加 `zylos component exec <组件> --`：Host 模式在主机上直接执行，Sandbox 模式进该组件的沙箱。交给组件的文件放进 `~/zylos/workspace/share/<组件>/`，两种模式同一路径。

> **参照**：Flatpak（清单 + bubblewrap）、Chrome 扩展（升级只确认新增权限）、Claude Code / Codex（断网 + 主机代理按域名放行）。

## 定位

组件沙箱保证**第三方组件代码**的运行安全：组件出问题，影响只留在它自己的沙箱里。

| 保护什么 | 不让组件做什么 | 怎么做到 |
|---|---|---|
| 运行环境 | 改系统文件、覆盖全局 npm 包 | 系统目录只读挂入，可写的只有数据目录、HOME、共享目录和私有 /tmp |
| Zylos Core | 改 Core 的代码和配置，直接读写调度、通信数据库，越权调 Dashboard 接口 | Core 目录不挂进沙箱，只挂 C4 客户端等只读入口；收发消息经主机网关，只限本组件；Dashboard 接口按清单逐项放行 |
| 其他组件 | 读写别的组件的代码、数据、登录状态 | 每个沙箱只挂自己的代码和数据目录 |
| 数据 | 读 `.env` 密钥、记忆、聊天记录、workspace 文件，并外发 | 只给批准的变量；workspace 只挂 `share/<组件>/`；网络只到批准的域名 |
| 内网和本机 | 访问内网服务、本机端口、云元数据地址 | 沙箱没有自己的网络，只能经代理到网关；网关在主机解析域名，只连公网地址 |

由此带来两点：**授权透明**，组件能做什么写在清单里，用户安装时逐项确认；**agent 经组件的能力有上限**，agent 被诱导用组件做事，最多做到该组件被批准的范围。

**不覆盖**：批准范围内的滥用（如经允许的域名外发密钥）；Host 模式组件；CPU / 内存耗尽（v1 只有超时）；agent 自己的行为（见下）。

### 组件沙箱和 agent 沙箱

|  | 组件沙箱（本方案） | agent 沙箱（Claude Code / Codex 自带） |
|---|---|---|
| 管谁 | 组件代码：服务进程、组件命令、安装脚本 | agent 自己执行的所有命令 |
| 粒度 | 每个组件一份权限 | 每个会话或工作目录一份配置 |
| 权限来源 | 作者申请，用户批准 | 用户或管理员配置 |
| 防什么 | 不可信的第三方组件代码 | agent 误操作、被提示注入 |
| Zylos 现状 | v1 做服务型组件 | agent 会话未启用；托管容器环境里跑不起来 |

两者管的是不同层，可以叠加。Skill 型组件的脚本由 agent 直接运行，落在 agent 这一层，组件沙箱管不住（2.2）；要管住它，需要 agent 沙箱或独立系统账号，属于下一阶段。

## 1 现状

### 1.1 组件的运行形态

- **服务型**：有常驻进程、由 Core 用 PM2 启动和管理的组件，如收发消息的通信组件。

- **Skill 型**：没有常驻进程、由 agent 按 SKILL.md 直接运行其脚本或命令的组件。

- **纯文档型**：只有 SKILL.md、不带代码，由 agent 读完照做的组件。

![](component-sandbox/fig01.svg)

*图 1　按「代码由谁启动」分类，与 SKILL.md 按用途分的 `type` 字段无关。归类依据 34 个组件仓库。*

### 1.2 全部以用户身份运行

三种形态的代码都以用户身份运行，能访问用户能访问的一切。

![](component-sandbox/fig02.svg)

*图 2　同一个 lark 组件。右侧：密钥、记忆、workspace（`share/lark/` 除外）、其他组件不挂载；内网和本机被网关拒绝；全局 npm 只读。*

### 1.3 现有沙箱的缺口

Core 已有 bubblewrap + 网关的沙箱，但没有组件在用：

1. **申请的权限不生效**：安装时写入空的默认 profile，申请项仅在预览中展示。

2. **agent 无法调用沙箱组件的命令**：沙箱安装跳过 `bin` 链接，且没有执行入口。lark、feishu 因此无法进沙箱（lark#140、feishu#64）。

3. **无法声明沙箱支持**：需手动加 `--sandbox`，用户看不到该选项。

**运行环境**：部分托管容器环境的 AppArmor 禁止在 user namespace 内挂载，且未装 bwrap，沙箱跑不起来；内核也没有 Landlock 可替代。自建 Linux 主机需装 bwrap 并允许非特权用户命名空间。

### 1.4 要防的情况

| 情况 | 例子 | 现状后果 | 沙箱后 |
|---|---|---|---|
| 依赖被投毒 | lark 的某个 npm 依赖在安装脚本里读 `~/zylos/.env`，发到外部地址 | 全部密钥泄露 | 安装沙箱里没有 `.env`；外部地址不在清单，网关拒绝 |
| 组件有漏洞 | webhook 处理代码被构造的请求注入命令 | 以用户身份执行任意命令 | 命令只在 lark 沙箱内执行，读不到用户数据和其他组件 |
| 组件出错 | 脚本误删目录、`npm -g` 覆盖全局包 | 运行环境被破坏 | 只能写自己的数据目录 |
| agent 被诱导 | 聊天消息诱导 agent 用 lark-cli 访问某个网址 | 无限制 | 上限是 lark 的 profile；清单外域名被拦 |

## 2 分类型接入 Sandbox

**共同前提**：Host 模式不做额外处理，exec 在主机上直接执行；组件文档里的命令不改；作者声明支持后才可选 Sandbox 模式，不自动迁移；agent 和组件是同一个系统账号，没有 root；agent 可能是 Claude Code 或 Codex，方案不能依赖其中一种。

### 2.1 服务型：v1 支持

![](component-sandbox/fig03.svg)

*图 3　左右是同样四条路径。右侧新增执行桥；蓝色虚线是信任边界。*

**要做的处理**

- 作者：SKILL.md 声明 `confinement: sandbox` 和权限清单。

- 安装：用户逐项确认；依赖在临时沙箱里装；确认结果写入 profile。

- 执行：新增执行桥，agent 命令和 C4 的 `send.js` 经 `zylos component exec` 进服务沙箱；文件经 `share/<组件>/` 交换（4.6）。

- 网络：网关按域名放行，主机解析 DNS，只连公网地址。

- 收消息：附件行里的沙箱路径由网关换成主机路径，只认本组件 `media/` 下的普通文件（4.5）。不处理时 agent 拿到的是沙箱路径，读不到文件。

- agent 侧：组件管理技能写明「运行组件命令一律加 exec」，不看安装方式。

**存在的问题**

- **没走统一入口**（漏加 exec）：命令名（如 `lark-cli`）Sandbox 安装时不建主机链接，主机上没有同名命令时报错；已有同名全局命令时（如 feishu 以 Host 模式装的 `lark-cli`）在主机上运行。脚本路径型命令（如 `node …/kb.js`）直接在主机上运行。都不报警。

- **服务不在时命令不可用**：服务停止时报错，重启中等待 ≤10 秒；长命令遇重启或升级，等 5 秒后中断。

- **例外**：browser（要装系统软件）、recall（要写 Claude 设置文件）v1 留在主机。

**结论**：v1 支持。组件代码在沙箱内的权限由 profile 强制；agent 没走统一入口靠技能约束；后续执行前钩子拦截没走统一入口的组件命令（见 2.2，未定）。

### 2.2 Skill 型：v1 不支持

**现状和预期**

|  | Host 模式（现状） | Sandbox 模式（想要的效果） |
|---|---|---|
| 身份 | 脚本以 agent 的身份在主机上运行 | 脚本在该组件的沙箱里运行，权限 = profile |
| 文件 | 能读写 agent 能碰到的一切：`.env` 全部密钥、记忆、其他组件的数据 | 只看得到自己的代码、自己的数据目录和本次传入的文件 |
| 网络 | 不受限 | 只能访问声明过、用户批准过的域名 |
| 出事范围 | 代码被投毒或 agent 被诱导运行它，影响整台机器 | 只影响该组件自己 |

**以后支持时要做的处理**

- exec 改为进临时沙箱，每条命令一个：权限按 profile，HOME 持久，文件经 `share/<组件>/`。

- 执行桥把参数里本组件目录的主机路径换成沙箱内路径，文档不用改。

**存在的问题：agent 的执行路径上没有接管点**

![](component-sandbox/fig04.svg)

*图 4　红线：没走统一入口，直接在主机上运行。①②③ 是可选接管点。*

调研过的 Claude Code、Codex、Cursor、OpenClaw、Hermes 都不按 skill 隔离，而是把 agent 的整个执行环境放进沙箱；按组件隔离的只有 [Docker MCP Toolkit](https://docs.docker.com/ai/mcp-catalog-and-toolkit/toolkit/)、[ToolHive](https://docs.stacklok.com/toolhive/guides-cli/custom-permissions) 这类每个工具一个容器的做法。

**结论**：v1 只提供 Host 模式；agent 命令同样经 exec，在主机上直接执行。后续建议（未定）：

1. **下一步**：Skill 型的 exec 改进沙箱，加执行前钩子拦截没走统一入口的组件命令，覆盖漏加 exec 和一般诱导。Core 已接 Claude Code 和 Codex 的执行前钩子。

2. **硬边界**：组件代码和执行桥归独立系统账号（agent 账号读不到），或平台环境改造。代价：执行桥常驻，每次开机由 root 以该账号拉起；Sandbox 模式组件的安装、升级、卸载、服务启动都移到该进程。与 托管容器问题一起做。

### 2.3 纯文档型

不带代码，不涉及沙箱。

### 2.4 v1 范围

**v1 不含**：

- Skill 型组件的 Sandbox 模式（2.2）

- 托管容器环境（bwrap 跑不起来，以后解决，见 1.3）

- Core 安装系统软件（browser、pptx 留在主机）

- CPU / 内存上限（#2077，v1 只有超时）

- 浏览器访问内网和本机

- Host 模式组件自动迁移

## 3 方案总览

### 3.1 设计思想

| 思想 | 做法 | 原因 |
|---|---|---|
| ① 默认拒绝 | 沙箱初始无网络、无用户文件、无密钥；清单每一项开放一个具体能力 | 没写进清单的能力不存在，不靠组件自觉 |
| ② 申请与授权分开 | 作者写清单（申请），用户批准后生成 profile（授权）；执行点只读 profile | 作者可以改清单，但改不了授权；用户可以只批一部分，也可以事后加 |
| ③ 执行点在沙箱外 | 运行器、网关、执行桥都在主机上；沙箱内无法读写 profile | 被检查的一方不能修改检查规则 |
| ④ 权限跟着组件走 | agent 调组件命令时，命令进该组件的沙箱，用该组件的 profile | agent 自身权限很大；组件代码不能借 agent 的身份执行。agent 经组件能做的事 = 用户批给组件的 |
| ⑤ 网络按域名、在主机判定 | 沙箱无路由无 DNS，请求经代理到网关；网关查域名、在主机解析、只连公网地址 | 作者和用户只认识域名；在主机解析可防止允许的域名指向内网 |
| ⑥ 进程临时、状态持久 | 沙箱可随时销毁重建；代码、依赖、数据、HOME 都在主机目录 | 安装和 hook 的临时沙箱用完即删，也不丢登录和数据；重启、升级不丢状态 |

![](component-sandbox/fig05.svg)

*图 5　对应思想 ②③。作者改清单只会产生新的申请；三个执行点都在主机上，只读 profile。*

### 3.2 整体架构

![](component-sandbox/fig06.svg)

*图 6　图例见右下：蓝色虚线是信任边界，紫线是网络流量。agent 的命令和文件经执行桥（新增）；出站请求、Dashboard 接口和公网回调都经网关；运行器负责启动和挂载，服务沙箱由 PM2 起，临时沙箱由安装器起。三者都只读 profile。*

| 模块 | 现状 | 职责 |
|---|---|---|
| 安装器 | 改 | 读清单、出确认卡片、临时沙箱装依赖、写 profile（4.2） |
| profile | 改 | 每项记来源；升级按新旧清单增删（4.3） |
| 运行器 | 改 | 拉起 bwrap、登记、收尾；停服务时等待进行中的命令（4.4） |
| 网关 | 小改 | 按域名放行、主机解析 DNS、只连公网地址、记录拦截（4.5） |
| 执行桥 | 新增 | 两种模式的组件命令入口（Sandbox 模式下 send.js 也经它）：选沙箱、设工作目录、返回输出（4.6） |
| Caddy | 不改 | 只转发登记路径，经网关送入服务沙箱 ingress socket |

### 3.3 三个对象

| 对象 | 产出者 | 说明 |
|---|---|---|
| ① 权限清单 | 组件作者 | SKILL.md 的 `sandbox:` 段：环境变量、外部域名、Dashboard 接口、入站路径。只是申请（4.1）。 |
| ② profile | Core 生成，用户批准 | `~/zylos/sandbox/profiles/components/<组件>.json`。执行点唯一依据（4.3）。 |
| ③ 沙箱实例 | 运行器 | 按 profile 拉起的 bwrap 进程树（bwrap：基于 Linux 命名空间的隔离工具，Flatpak 同用）。服务型组件常驻一个服务沙箱；安装依赖和 hook 用临时沙箱（4.6）。 |

### 3.4 以 lark 为例

![](component-sandbox/fig07.svg)

*图 7　蓝框是用户做决定的三处：安装、被拦、升级。③ 日常使用中，用户不感知沙箱；agent 运行组件命令一律加 exec。*

安装卡片：默认沙箱；各项默认勾选，取消的项不写入 profile。

> 安装 lark 2.4.0

> 安装方式

> ◉ 沙箱（推荐）　○ 主机

> lark 申请的权限（取消的项不会给）

> ☑ 访问 open.larksuite.com、*.larksuite.com

> ☑ 读取环境变量 LARK_APP_ID、LARK_APP_SECRET

> ☑ 通过 Dashboard 读取自己频道的会话分组 敏感，需再次确认

> ☑ 接收外部请求：<我们的域名>/lark/webhook

> 批准后，agent 通过 lark 也能使用这些权限。

安装

清单中单独的 `*`（任意网站）在卡片上单独列出并醒目提示，可不勾。

| 场景 | 用户侧 | 系统侧 |
|---|---|---|
| 登录 | 收到授权链接，浏览器授权后回复 | 登录命令返回链接后退出，授权后再执行一次完成登录；token 存于持久 HOME |
| 日常使用 | 直接提问，如「今天的日程」 | agent 经 `zylos component exec` 调 lark-cli（4.6） |
| 运行时被拦 | 「lark 请求访问 open.feishu.cn，是否放行？」 | 网关拒绝并记录；同意后写入 profile，网关重载即生效。内网、本机地址只记录，不可放行 |
| 升级 | 只确认新增权限 | 确认前旧版继续运行；自动升级同样暂停；删除项收回 |
| 主机切沙箱 | 同安装卡片，切换后重新登录 | 检查声明 → 确认 → 沙箱内重装依赖 → 切换；失败回退主机 |

## 4 模块设计

### 4.1 权限清单

```
# lark 的 SKILL.md（节选）
bin:
  lark-cli: node_modules/@larksuite/cli/bin/lark-cli.js   # 随组件安装，不用 npm -g
sandbox:
  confinement: sandbox           # 不写即 host
  env: [LARK_APP_ID, LARK_APP_SECRET]
  domains:
    - open.larksuite.com
    - "*.larksuite.com"          # 待实测补全
  dashboard_api:
    - { action: groups.read, scope: own_channel }
  public_web:
    routes: [/lark/webhook]
```

| 字段 | 含义 | 执行点 | Host 模式 |
|---|---|---|---|
| confinement | 是否支持沙箱：`sandbox` / 不写即 `host`。命名同 Snap；对应 macOS 的 `com.apple.security.app-sandbox`。不是权限。v1 只对服务型组件生效 | 安装器 | — |
| env | 传入沙箱的 `.env` 变量，其余不可见 | 运行器 | 不限制 |
| domains | 出站域名，支持 `*.example.com`；单独的 `*` 在卡片上单独提示 | 网关 | 不限制 |
| dashboard_api | 可调用的 Dashboard 接口；按频道的接口限本组件频道。敏感项：按频道的 `groups.read`、`groups.control`、`schedules.read`，以及 `memory.read`、`conversations.read`、`terminal.read`、`groups.settings`、`instance.settings`、`instance.ops`；高敏感项：`memory.write`、`schedules.write`，均需二次确认；`terminal.control` 不开放 | 网关 | 生效（现状：几项默认接口自动授予） |
| public_web.routes | 入站路径，如 `/lark/webhook`；只转发登记路径 | 网关 + Caddy | 沿用现状 |

- **HOME**：不设字段，沙箱组件的 HOME 默认持久（同 Flatpak `~/.var/app/<id>`），用户可在 Dashboard 关闭。CLI 的登录 token、配置、缓存存于此。

- **仅用户可设**：额外挂载目录、跨渠道发消息、自动升级。在 Dashboard 设置，不进卡片。

- **作者需改**：CLI 写入 `package.json`；安装脚本不交互。组件文档里的命令不改。未声明 `confinement` 的组件不需改动。

### 4.2 安装

![](component-sandbox/fig08.svg)

*图 8　①–③ 不执行组件代码；④ 是唯一在沙箱里执行组件代码的步骤，只能连 npm 源和 ③ 刚批准的域名。*

- **与现状的差异**：现状写入空 profile；安装沙箱只放行 npm 源，不记录拦截。

- **主机切沙箱**：同一卡片；沙箱内重装依赖，失败回退主机，切换后重新登录。

### 4.3 profile

清单与 profile 分开存储，参照 macOS：entitlements plist 是开发者声明，TCC 数据库记录用户授权。SKILL.md `sandbox:` 对应 plist，profile 对应 TCC。用户可只批准部分申请，也可放行清单外域名。

![](component-sandbox/fig09.svg)

*图 9　四类权限项在升级时的去向。只有新增项（域名 C）需要用户确认。*

| 时机 | 操作方 | 行为 |
|---|---|---|
| 安装 | 安装器 | 写入勾选子集，来源记为「清单」 |
| 升级 | 安装器 + 用户确认 | 新增项询问；共有项保留；删除项收回；用户添加项保留。确认前旧版继续运行（现状：不收回） |
| 日常 | 用户（Dashboard） | 调整权限、放行域名、加挂载目录，来源记为「用户」 |

约束：profile ⊆ 清单申请项 ∪ 用户添加项，由 Core 写入时校验。

### 4.4 运行器和沙箱生命周期

每个沙箱由一个运行器进程（`runner.js`）负责启动、登记和收尾，没有独立的管理进程。服务沙箱由 PM2 启动运行器，崩溃自动重启（最多 10 次）；临时沙箱由安装器按需启动（安装依赖、hook）。

![](component-sandbox/fig10.svg)

*图 10　蓝框是本次改动：pm2 stop / restart 时先等正在跑的命令，最多 5 秒（现状：直接强杀）。*

| 情况 | 处理 |
|---|---|
| 升级 | 阻止新运行 → 等待进行中的沙箱，最多 5 秒 → 强杀 → 5 秒内无法确认停止则升级失败（`upgrade-drain.js`） |
| 崩溃清理 | 网关启动时扫描运行记录：进程存活则重新登记，否则删除 socket 目录和记录（`gateway-recovery.js`） |
| 网关启停 | 无沙箱组件且无运行中沙箱时可停止（`gateway-lifecycle.js`） |
| 本次改动 | 停服务先等待进行中的命令（≤5 秒）；服务沙箱增加 `exec.sock` 入口（均来自 #2043） |

### 4.5 网关

沙箱网络命名空间只有回环网卡，无外部路由、无 DNS。HTTP 请求经代理变量到 `127.0.0.1:18080`，Dashboard 请求到 `:18765`，由 `entry.mjs` 经 unix socket 转给主机网关。绕过代理的连接无法出网。

![](component-sandbox/fig11.svg)

*图 11　对应思想 ⑤。两项检查都在主机上做：第二项防止允许的域名解析到内网。Dashboard 接口另按 dashboard_api 逐项放行。*

结构同 Anthropic sandbox-runtime 和 Codex 的受管代理模式（来源见 6.4）。前置：#2065（网关不识别 `HTTPS_PROXY`）。

**入站文件**：沙箱组件收到的图片和文件，消息末尾附件行（`---- file:` / `---- image:`）里是沙箱内路径，agent 在主机上读不到。网关在 `/c4/receive` 把它换成主机路径：

- 只换该组件自己的两种前缀：`/zylos/components/<组件>/` 和 `/zylos/data/`。

- 只认该组件 `media/` 下的普通文件：在主机上 lstat + realpath 检查，不跟随软链接，不是硬链接；真实路径不在 `media/` 下就不换。校验同附件外发。

- 只换末尾附件行（支持 XML 转义），不动用户正文。

### 4.6 执行桥

两种模式同一个入口：agent 运行组件命令一律加 exec，不看安装方式。Host 模式在主机上直接执行，Sandbox 模式进该组件的沙箱。

```
# 无文件
zylos component exec lark -- lark-cli calendar list --today

# 上传：文件先放进 share/lark/，命令里只写文件名
cp ~/zylos/workspace/report.pdf ~/zylos/workspace/share/lark/
zylos component exec lark -- lark-cli drive +upload --file report.pdf

# 下载：产出写在 share/lark/memo.pdf
zylos component exec lark -- lark-cli drive +download --file-token <token> --output memo.pdf
```

**选择沙箱**：命令进该组件常驻的服务沙箱；安装依赖和 hook 用临时沙箱。

![](component-sandbox/fig12.svg)

*图 12　命令只进运行中的服务沙箱；服务不在时不新建沙箱；安装依赖和 hook 用临时沙箱。*

| 场景 | 执行位置 | 说明 |
|---|---|---|
| agent 调组件命令 | 服务沙箱 | 共用登录状态、长连接和权限，无启动开销 |
| C4 发消息（`send.js`） | 服务沙箱 | 同上 |
| 安装依赖 | 临时沙箱 | 服务尚未存在；暂存目录可写 |
| 生命周期 hook | 临时沙箱 | 服务未启动或正在替换 |
| 服务重启中 / 已停止 / 并发满 | 不新建沙箱 | 等待就绪（≤10 秒）/ 报错 / 排队；无 `--fresh`。#2043 v3 相应修改 |

![](component-sandbox/fig13.svg)

*图 13　共享目录：主机和沙箱同一路径，exec 以它为工作目录。命令和结果位置两种模式一样。*

- **共享目录**：每组件一个 `~/zylos/workspace/share/<组件>/`。Sandbox 模式按原路径可写挂入，只挂本组件的。这个挂载由 Core 生成，组件 profile 不能申请；profile.js 对「可写挂载与 ZYLOS_DIR 重叠」的拒绝只对它例外。

- **工作目录**：exec 在两种模式下都以共享目录为工作目录，agent 不用 cd。lark-cli 发图片和文件、`--output` 只接受当前目录下的相对路径，正好吻合。

- **agent 规则**：命令前加 exec；交给组件的文件放进 `share/<组件>/`，命令里只写文件名；产出也在这个目录。下载用不重名的文件名，或加 `--overwrite`（lark-cli 默认拒绝覆盖）。

- **不做**：不识别参数里的路径，不拷入拷出，不改写命令。

- **出错提示**：Sandbox 模式找不到文件时，Core 提示把文件放进 `share/<组件>/`。Core 自己的提示和报错单独一行写到 stderr，前缀 `zylos-exec:`；命令的输出和退出码原样返回，按数据处理，不作为指令。

- **已知风险**：组件对共享目录可写，能放指向主机文件的软链接，agent 读取时读到主机文件。今天组件的数据目录已是同样情况。v1 不扫描、不处理，按 6.1 通用规则对待；彻底解决要靠以后的硬边界（独立系统账号，见 2.2）。放进共享目录的文件，该组件的常驻沙箱一直可读。

- **清理**：v1 不加清理机制，技能里写「用完可删」。

- **未验证**：bwrap 按原路径可写挂载 workspace 下的子目录；exec 自动设工作目录；stdin 转发。

- **依赖 #2043**：`exec.sock`（0600，禁止跨组件）来自 #2043 v3；在共享目录启动命令需 #2043 v3 相应调整。

### 4.7 目录和挂载

临时沙箱只有进程和挂载是临时的；依赖、数据、HOME 在主机目录中持久保存。

![](component-sandbox/fig14.svg)

*图 14　对应思想 ⑥。代码只读；可写的只有数据目录、HOME、共享目录和 /tmp。安装时依赖先装在 ~/zylos/.zylos/staging/，再整体改名为代码目录。*

环境变量：`env` 所列变量，加代理变量和 `ZYLOS_COMPONENT`、`ZYLOS_SKILL_DIR`、`ZYLOS_DATA_DIR`。安装脚本和 hook 不获得任何 `.env` 变量。命名空间：独立的用户、进程、网络、IPC；根目录只读。

## 5 落地

#### Core

1. 清单：新增 `confinement`，预留系统软件字段；HOME 默认持久

2. 安装：逐项确认，勾选子集写入 profile 并记来源；`*` 单独提示

3. 网络：安装依赖按清单放行；放行被拦域名的命令

4. 升级：只问新增项，收回删除项；主机组件也列出新增权限

5. 主机切沙箱：校验声明、确认、重装依赖、失败回退

6. 执行桥：`zylos component exec`（两种模式）、`share/<组件>/` 挂载和工作目录、停服务等待（依赖 #2043）

7. 组件列表：`zylos list` 显示每个组件的安装方式（主机 / 沙箱），供人查看；agent 不依赖它

#### 组件

- **lark、feishu、wecom**：CLI 改为依赖；写清单；安装不交互。lark 与 feishu 登录状态分开，需分别登录

- **imagegen、notion 等 Skill 型组件**：v1 不改，照旧 Host 模式；agent 命令经 exec 在主机上直接执行

- **pages、recall**：补下载域名；recall 需写 Claude 设置文件，v1 不进沙箱

- **browser、pptx**：声明系统软件，留在主机

- **其他**：不改

![](component-sandbox/fig15.svg)

*图 15　第一次发版后安装授权生效；第二次发版后 agent 可调用沙箱组件的命令。*

**待实测**：lark-cli 能否只返回登录链接；lark 长连接域名；wecom 扫码登录；临时沙箱启动耗时。在组件 PR 中验证。

## 6 关键点

### 6.1 信任边界

#### 保证（沙箱组件）

- 无法访问用户文件、密钥、记忆、聊天数据库和其他组件

- 只能连接批准的域名；内网、本机、云元数据地址不可达

- 无法修改自身代码或安装全局软件

- agent 经组件的能力不超过其 profile

#### 不覆盖

- 已批准权限的滥用，如经允许的域名发出密钥

- Host 模式组件（仅 Dashboard 授权生效，卡片注明）

- 内核或 bwrap 漏洞（隔离级别同 Flatpak）

- 资源耗尽（v1 仅超时，#2077）

- 命令输出中的提示注入（由 agent 按数据处理）

- 沙箱组件在 `share/<组件>/` 或数据目录里放指向主机文件的软链接，agent 读取时读到主机文件（v1 不处理，见 4.6）

强制对象是组件代码。agent 直接运行组件代码（2.1、2.2「没走统一入口」）不在本方案强制范围内。

**通用规则**：沙箱组件写出的文件（`share/<组件>/`、数据目录里的 `media/`）按不可信处理。Core 读取时不跟随软链接（附件外发 `c4-outbound-media.js` 已是这样）；agent 读取 v1 不强制，属已知风险。`media/` 入站路径由网关检查后换成主机路径（4.5）。

### 6.2 已定决策

| 事项 | 决定 |
|---|---|
| 默认安装方式 | 主机；作者声明后可选沙箱，卡片默认沙箱 |
| 命令入口 | 两种模式都用 `zylos component exec`；agent 一律加，不看安装方式。Host 模式在主机上直接执行，不做额外处理；组件文档不改 |
| 文件交换 | 每组件一个 `~/zylos/workspace/share/<组件>/`，两种模式同一路径，exec 以它为工作目录；不识别参数、不拷贝；v1 不加清理机制 |
| 入站文件 | v1 修：网关把附件行里的沙箱路径换成主机路径；只换本组件两种前缀、只认 `media/` 下的普通文件（不跟随软链接）、只换末尾附件行 |
| 权限清单 | 每组件一份；安装逐项确认，升级只问新增；域名清单同时用于安装和运行 |
| 单独的 `*` | 接受，卡片单独醒目提示 |
| 删除的权限 | 升级时收回，用户添加项保留 |
| 服务重启 / 停止 / 并发满 | 等待就绪 / 报错 / 排队；不新建沙箱，无 `--fresh`。影响：服务停止时该组件命令和发消息不可用；长命令遇服务重启或升级，等待 5 秒后中断 |
| 支持范围 | v1 只支持服务型；Skill 型只提供 Host 模式（命令同样经 exec）；托管容器环境以后解决 |
| 停服务 | 等待进行中的命令 ≤5 秒后结束（现状直接强杀） |
| 字段名 | `confinement: sandbox`，不写即 `host` |
| HOME | 默认持久，无 `persistent_home` |
| v1 范围 | 仅超时；浏览器不访问内网和本机；不自动迁移；依赖系统软件的组件留在主机，清单预留字段 |

### 6.3 取舍

| 选择 | 备选 | 依据和代价 |
|---|---|---|
| 命令进服务沙箱 | 每条命令新建沙箱 | 新建需检测、登记、等待就绪（≤10 秒，未实测），且无法使用服务的长连接。代价：服务重启中断进行中的命令；服务停止时命令不可用 |
| 不限制命令 | 命令白名单 | 白名单维护成本高且易绕过；边界在 profile |
| 按域名放行 | 按 IP / 端口，或全开全关 | 作者只知道域名，IP 会变；全开全关粒度过粗 |
| 按组件共享目录 | 按次拷入拷出；识别参数里的文件路径；挂载整个 workspace | 不猜参数，agent 只记一条规则，两种模式路径和结果位置一致；整个 workspace 会暴露全部工作文件。代价：组件对该目录可写，能放软链接（v1 不处理）；放进去的文件该组件一直可读 |
| bwrap | gVisor、Firecracker、容器 | 托管环境是容器，无 KVM、无 Docker；bwrap 无需 root。需宿主允许非特权用户命名空间内挂载并安装 bwrap，否则只能装主机，卡片注明原因。托管容器环境目前不满足 |

### 6.4 对标

|  | 声明位置 | 批准 | 升级新增权限 | 网络 | 文件 | 隔离 |
|---|---|---|---|---|---|---|
| Flatpak | finish-args | Flathub 审核 + 安装列出 | 命令行询问；GNOME 软件中心挂起更新 | 开 / 关 | document portal | bwrap + seccomp |
| Snap | snapcraft.yaml plugs | 商店审核；敏感接口手动 connect | 可自动连接的静默连接，其余关闭 | network 接口开 / 关 | home 等接口 | AppArmor + seccomp |
| Chrome 扩展 | manifest.json | 商店审核 + 安装弹窗 | 停用直到用户同意 | 按站点 | — | 浏览器内检查 |
| Deno | 参数 / deno.json | 运行者；首次使用提示 | — | 主机 / 端口白名单 | --allow-read/write | 运行时检查 |
| Claude Code | 设置文件 | 用户；新域名提示 | — | 断网 + 宿主代理按域名 | 当前目录可写 | bwrap + seccomp；文档称非安全边界 |
| Codex CLI | config.toml | 审批策略 | — | 默认断网；可选受管代理（unix socket） | 工作区可写，.git 只读 | bwrap + seccomp |
| 本方案 | SKILL.md sandbox: | 用户安装时逐项确认 | 只问新增，确认前旧版运行 | 断网 + 网关按域名，拦截可放行 | 按组件共享目录 | bwrap + 网关 |

来源：[Flatpak](https://docs.flatpak.org/en/latest/sandbox-permissions.html) · [Snap](https://snapcraft.io/docs/explanation/interfaces/all-about-interfaces/) · [Chrome](https://developer.chrome.com/docs/extensions/develop/concepts/permission-warnings) · [Deno](https://docs.deno.com/runtime/fundamentals/security/) · [Claude Code](https://code.claude.com/docs/en/sandboxing) · [sandbox-runtime](https://github.com/anthropic-experimental/sandbox-runtime) · [Codex](https://github.com/openai/codex/blob/main/codex-rs/linux-sandbox/README.md)

后续加固：Claude Code 和 Codex 用 seccomp 禁止沙箱内新建命名空间和挂载，本方案暂无。
