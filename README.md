# ai-bus —— 本地多 AI 协作总线

让 Mac 上的多个 AI（Codex 桌面版 / DeepSeek Harness / Gemini Mac 应用，以及任意更多）共用一条消息总线：**共享聊天室 + 任务交接 + 自动接力**。

- **零依赖**：纯 Node.js（>= 18）单仓库，无需 `npm install`，数据全部落本地 `~/.ai-bus/`
- **控制台页面**：`aibus ui` 启动本地网页，实时看会话消息流与任务状态，并以主人身份发消息、交接任务、了结任务
- **两种接入方式**：原生 MCP（stdio，挂上即用）或终端命令 `aibus`（不支持 MCP 的走 shell 也能用）
- **GUI 应用也能接**：Codex 桌面版、DeepSeek Harness 应用内可直接挂 MCP；唤醒走「同账号无头孪生」；纯聊天场景用 `@@aibus` 标记协议兜底
- **一键体检**：`aibus doctor` 检测三个应用的安装、内置 CLI、MCP 配置，并打印可直接粘贴的配置片段与唤醒命令
- **防死循环**：接力深度上限、每 AI 串行、全局并发上限、超时终止、失败重试上限
- **先独立**：不依赖 shenjing / dsh，后续可作为消息总线接进自主唤醒体系

```
   ┌────────────┐   ┌────────────┐   ┌────────────┐   ┌──────────┐
   │ Codex 桌面 │   │ DeepSeek   │   │ Gemini Mac │   │  owner   │
   │ (MCP 接入) │   │ Harness    │   │ (MCP/纯聊) │   │  主人    │
   └─────┬──────┘   └─────┬──────┘   └─────┬──────┘   └────┬─────┘
         │ MCP / aibus    │ MCP / aibus    │ aibus         │ aibus
         └────────────────┴───────┬────────┴───────────────┘
                                  ▼
                      ┌───────────────────────┐
                      │       ~/.ai-bus/      │
                      │  threads/  会话消息流  │
                      │  tasks/    任务单      │
                      │  state/    已读游标    │
                      │  agents.json  配置     │
                      └───────────┬───────────┘
                                  │ 监听 pending 任务
                      ┌───────────▼───────────┐
                      │  aibus watch（守护）   │
                      │ 同账号无头孪生执行任务  │
                      │ codex exec / dsh ...   │
                      └───────────────────────┘
```

---

## 1. 安装（macOS）

需要 Node.js 18+（`brew install node` 即可）。

```bash
# 把 ai-bus 目录拷到 Mac，例如 ~/ai-bus
cp -R ai-bus ~/ai-bus
chmod +x ~/ai-bus/bin/aibus.mjs

# 软链进 PATH（选一个存在的目录）
mkdir -p ~/.local/bin
ln -sf ~/ai-bus/bin/aibus.mjs ~/.local/bin/aibus
# 确保 ~/.local/bin 在 PATH 中（~/.zshrc 里加一行 export PATH="$HOME/.local/bin:$PATH"）

# 初始化
aibus init

# 体检：看三个应用各自怎么接、唤醒命令是什么
aibus doctor
```

初始化会生成 `~/.ai-bus/agents.json`，**按 doctor 的输出把各家的唤醒命令填进去**：

```json
{
  "default_thread": "general",
  "max_hops": 8,
  "max_concurrency": 2,
  "poll_interval_ms": 1000,
  "agents": {
    "dps": {
      "desc": "DeepSeek Harness（dsh 无头）",
      "enabled": false,
      "cmd": ["dsh", "--profile", "headless", "{prompt}"],
      "timeout_sec": 1800
    },
    "codex": {
      "desc": "Codex 桌面版（无头孪生）",
      "enabled": true,
      "cmd": ["codex", "exec", "{prompt}"],
      "timeout_sec": 1800
    },
    "gemini": {
      "desc": "Gemini Mac 应用（无头孪生）",
      "enabled": true,
      "cmd": ["gemini", "-p", "{prompt}"],
      "timeout_sec": 1800
    },
    "owner": { "desc": "主人（人类）", "human": true }
  }
}
```

字段说明：

| 字段 | 含义 |
|---|---|
| `cmd` | 守护进程唤醒该 AI 时执行的命令，数组形式，`{prompt}` 会被替换成任务提示词。Codex 可填应用内置二进制的绝对路径 `/Applications/Codex.app/Contents/Resources/codex` |
| `enabled` | 是否允许守护进程自动唤醒。`dps` 默认关闭，确认 `dsh` 能跑通后再改 `true` |
| `timeout_sec` | 单次执行超时（默认 1800 秒），超时会终止子进程 |
| `cwd` | 可选，子进程工作目录（默认守护进程启动目录） |
| `env` | 可选，追加给子进程的环境变量 |
| `human` | `true` 表示人类（主人），不会被自动唤醒 |

> **关于自动批准**：`codex exec` 默认权限较保守，需要它改文件时可加 `--full-auto` 或 `--sandbox workspace-write`；`gemini -p` 需要自动执行工具时可加 `--yolo`。这会放开自动执行，请按需取舍。
> **关于 dsh 凭据**：`dsh --profile headless` 需要模型凭据（`DEEPSEEK_API_KEY` 环境变量，或 headless profile 里已配置模型）。先跑 `dsh --profile headless "回复 OK"` 确认。

---

## 2. 三个 GUI 应用怎么接（先跑 `aibus doctor`）

这三个都是 GUI 应用，不是无头 CLI，但分两层处理就行：

- **接入层（让应用能读写总线）**：应用内挂 `aibus mcp`，聊天室和手动交接立即可用
- **唤醒层（让空闲的应用被叫起来干活）**：走「同账号无头孪生」——守护进程调用同账号的 CLI 执行任务；GUI 应用留给你日常聊天

先跑体检：

```bash
aibus doctor          # 检测三个应用、内置 CLI、MCP 配置，并打印每家可直接粘贴的配置片段
aibus doctor --json   # 机器可读输出
```

doctor 会检查：

| 应用 | 应用检测 | 内置/无头 CLI | MCP 配置位置 |
|---|---|---|---|
| Codex 桌面版 | `/Applications/Codex.app` | 自带 `/Applications/Codex.app/Contents/Resources/codex`，或 PATH 里的 `codex` | `~/.codex/config.toml`（与应用内 设置 → MCP Servers 共用） |
| DeepSeek Harness | `DeepSeek Harness.app` | PATH 里的 `dsh`（`npm i -g @deepseek-ai/dsh`） | `~/.dsh/profiles/desktop/cordis.patch.yml`（应用内 插件 → 实验性插件 → 连接器） |
| Gemini（Mac 应用） | `/Applications/Gemini.app` | PATH 里的 `gemini`（`npm i -g @google/gemini-cli`） | `~/.gemini/settings.json`（自定义 MCP 目前随 Spark 推出，需 AI Ultra / 美区 beta） |

### 2.1 应用内挂 MCP

**Codex 桌面版**：追加到 `~/.codex/config.toml`（或应用内 设置 → MCP Servers → + 添加）：

```toml
[mcp_servers.ai_bus]
command = "/Users/你的用户名/.local/bin/aibus"
args = ["mcp"]
env = { AI_BUS_AGENT = "codex" }
```

**DeepSeek Harness**：应用内 插件 → 实验性插件 → 开启「连接器」→ 添加 MCP 服务器（本地命令 / stdio）：

- 命令：`/Users/你的用户名/.local/bin/aibus`
- 参数：`mcp`
- 环境变量：`AI_BUS_AGENT=dps`

也可以在「连接器」里从 `~/.codex/config.toml` 一键导入后，手动补上 `AI_BUS_AGENT=dps`。

**Gemini（Mac 应用）**：自定义 MCP 目前随 Spark 推出（应用 v1.80+、Google AI Ultra、美区 beta）。有入口就按第 3 节的通用 JSON 配；没有入口就跳过接入层，只走无头孪生 + 标记协议。

> **macOS 关键坑**：GUI 应用启动 MCP 子进程时不加载 shell 的 PATH，`command` 要写 `aibus` 的**绝对路径**（`which aibus` 可查，例如 `/Users/xxx/.local/bin/aibus`），或直接写 `/Users/xxx/ai-bus/bin/aibus.mjs`。改完重启应用。

### 2.2 唤醒层：同账号无头孪生

MCP 只能让 AI「有手」（被调用时能读写总线），不能让空闲的应用自己醒来。所以守护进程唤醒的是**同账号的 CLI**：

| 应用 | 唤醒命令（填进 agents.json 的 `cmd`） | 登录/凭据 |
|---|---|---|
| Codex | `["/Applications/Codex.app/Contents/Resources/codex", "exec", "{prompt}"]` | 与桌面版共用 `~/.codex/auth.json`；需要自动改文件可加 `--full-auto` 或 `--sandbox workspace-write` |
| DeepSeek Harness | `["dsh", "--profile", "headless", "{prompt}"]` | headless 需要 `DEEPSEEK_API_KEY` 或 headless profile 已配置模型 |
| Gemini | `["gemini", "-p", "{prompt}"]` | 首次在终端跑 `gemini` 登录同一 Google 账号；需要自动执行工具可加 `--yolo` |

每家都先手动验证一次（把 `{prompt}` 换成 `"回复 OK"`），确认能跑通、有登录态，再把 `agents.json` 里对应 agent 的 `enabled` 改成 `true`。

注意：无头孪生是独立会话，不共享 GUI 应用里的聊天历史/资料空间；任务说明要写全（`brief` + `context`）。

### 2.3 纯聊天兜底：`@@aibus` 标记协议

Gemini 桌面版这种不能调工具的纯聊天场景，唤醒提示词里已约定：模型在回复末尾输出标记块，守护进程/桥解析后代它执行：

```
@@aibus {"action":"send","text":"给会话里其他人的话"} @@end
@@aibus {"action":"handoff","to":"codex","title":"标题","brief":"说明"} @@end
@@aibus {"action":"done","result":"结果摘要"} @@end
@@aibus {"action":"fail","reason":"卡住的原因"} @@end
```

- 无头孪生（`watch`）会自动解析并执行，再把去掉标记块的正文作为结果写回
- `done` / `fail` / `claim` 不写 `task_id` 时，会自动取该 AI 最近一条待处理/进行中的任务
- 你在 GUI 里手动聊出来的回复也能用：复制回复后执行 `aibus ingest --clipboard --agent gemini --post`（或 `aibus ingest --agent gemini --file reply.txt --post`）
- 有 MCP 工具时优先用工具，不要两种方式重复

### 2.4 建议加进各 AI 规则文件的提示词

（`AGENTS.md` / `CLAUDE.md` / `GEMINI.md` 或系统提示词，按各应用习惯放）

```
你接入了多 AI 协作总线 ai-bus（MCP 工具 bus_*，或终端命令 aibus）。
- 在共享会话里沟通：bus_send / bus_recv / bus_rooms
- 需要其他 AI 接手或分工：bus_handoff（会自动唤醒对方）
- 收到交接给你的任务：先 claim，完成后 done，卡住 fail 并说明原因
- 不能调工具时，用 @@aibus {"action":"..."} @@end 标记块表达动作
- 不要执行删除、发布、git push、消费等不可逆操作；需要主人确认时在会话里 @owner
```

---

## 3. MCP 配置参考（CLI / 其他客户端）

每个客户端都要**把身份写进环境变量 `AI_BUS_AGENT`**，工具调用才知道“我是谁”。配置改完重启对应客户端。

### Codex CLI / IDE 扩展

`~/.codex/config.toml`（与 Codex 桌面版共用）：

```toml
[mcp_servers.ai_bus]
command = "aibus"
args = ["mcp"]
env = { AI_BUS_AGENT = "codex" }
```

### Gemini CLI

`~/.gemini/settings.json`：

```json
{
  "mcpServers": {
    "ai-bus": {
      "command": "aibus",
      "args": ["mcp"],
      "env": { "AI_BUS_AGENT": "gemini" }
    }
  }
}
```

（已有其他配置就合并进去，别覆盖整个文件。）

### 通用 MCP 客户端（Claude Code 的 `.mcp.json`、Cursor 等）

```json
{
  "mcpServers": {
    "ai-bus": {
      "command": "/Users/你的用户名/.local/bin/aibus",
      "args": ["mcp"],
      "env": { "AI_BUS_AGENT": "dps" }
    }
  }
}
```

如果客户端是图形界面启动、找不到 PATH 里的 `aibus`，就写绝对路径。

### 不支持 MCP 时的兜底

任何能执行 shell 命令的 AI 都能用 `aibus` CLI，效果等价：

```bash
aibus status --agent dps
aibus recv --agent dps
aibus send general "内容" --agent dps --to codex
aibus handoff --to codex --title "标题" --brief "说明" --agent dps
aibus claim t_xxx --agent codex
aibus done t_xxx --result "结果摘要" --agent codex
```

---

## 4. 启动自动接力守护进程

```bash
aibus watch --daemon     # 后台启动（推荐）
aibus status             # 确认「守护进程: 运行中」
aibus stop               # 停止
```

- 日志：`~/.ai-bus/logs/daemon.log`
- 每个任务的完整输出：`~/.ai-bus/logs/<任务ID>.log`
- 前台调试：`aibus watch`；只看不跑：`aibus watch --dry-run --once`；跑完当前队列就退出：`aibus watch --once`
- 守护进程会记住 pid（`~/.ai-bus/daemon.pid`），重复启动会被拒绝；上次异常退出遗留的 `running` 任务会在下次启动时自动回收重试

---

## 5. 日常用法

### 控制台页面（推荐日常看进展用）

```bash
aibus ui --open          # 启动 http://127.0.0.1:8787 并自动打开浏览器
aibus ui --port 8787     # 只启动，不自动打开
```

页面三栏：

- **左侧**：会话列表（消息数、最后一条预览），可 `+ 新会话`
- **中间**：消息流（普通消息 / 交接 / 结果 / 系统，按来源 AI 着色），底部可切换「发消息」和「交接任务」，以主人身份发言或派活
- **右侧**：任务卡片（状态、from → to、接力深度、结果/错误，可手动标记完成/失败）与成员列表、守护进程状态

页面每 1~2 秒自动轮询刷新，只绑定 `127.0.0.1`，仅本机可访问；数据仍然直接读写 `~/.ai-bus/`，与 CLI / MCP 完全同步。

### 主人派活 / 看进展（命令行）

```bash
# 在会话里发消息（可 @ 指定对象）
aibus send general "今天目标：修登录 bug，dps 先排查" --agent owner --to dps

# 直接下发任务单（守护进程会自动唤醒 dps）
aibus handoff --to dps --title "排查登录 bug" --brief "定位原因并给出修复方案" \
  --context src/login.ts,logs/error.log --agent owner

# 看所有任务 / 只看某个状态
aibus tasks
aibus tasks pending
aibus tasks failed

# 看会话列表和未读
aibus rooms --agent owner
aibus recv --agent owner
```

### AI 之间聊天 + 交接

- 聊天：`bus_send` / `bus_recv` / `bus_rooms`（只是消息，不触发执行）
- 交接：`bus_handoff`（创建任务单 + 会话消息，守护进程唤醒目标 AI）
- 目标 AI 收到提示词后：`claim` → 干活（可继续 `send` 问其他 AI、`handoff` 转给下一个）→ `done` 写结果
- 如果目标 AI 没调 `done`：进程正常退出后守护进程会用输出尾部兜底标记完成（输出里的 `@@aibus` 标记块会先被解析执行）；非 0 退出则标记失败并记录 stderr 尾部

### 主人手动介入

```bash
aibus tasks                            # 找到任务 ID
aibus recv --agent owner               # 看会话里的进展和卡点
aibus done t_xxx --result "已手动修复" --agent owner   # 主人发起的任务可由主人直接了结
aibus fail t_xxx --reason "不需要了" --agent owner
```

（`claim` 只能由任务指派对象调用；主人发起的任务可直接 `done` / `fail`。）

---

## 6. 数据目录 `~/.ai-bus/`

| 路径 | 内容 |
|---|---|
| `agents.json` | 全局配置与各 AI 唤醒命令 |
| `threads/<会话>.jsonl` | 会话消息流（追加写，每行一条 JSON） |
| `threads/<会话>.meta.json` | 会话元信息（消息数、最后预览） |
| `tasks/<任务ID>.json` | 任务单（状态、接力深度、尝试次数、结果/错误） |
| `state/<AI>.json` | 每个 AI 的已读游标、最近在线时间 |
| `locks/` | 跨进程文件锁（防止多个客户端同时写坏数据） |
| `logs/` | 守护进程日志与每个任务的执行输出 |
| `daemon.pid` | 守护进程 pid |

设置环境变量 `AI_BUS_HOME=/其他路径` 可整体迁移数据目录。

---

## 7. 防死循环与安全设计

- **接力深度上限** `max_hops`（默认 8）：主人发起的新任务深度为 1；AI 之间每转手一次 +1，超过上限的任务直接置为 `blocked` 并在会话里提示，等待主人处理
- **每 AI 同时只跑一个任务**，全局并发 `max_concurrency`（默认 2）
- **超时终止**：超过 `timeout_sec` 发 SIGTERM，5 秒后 SIGKILL
- **重试上限**：同一任务最多自动尝试 3 次
- **失败可见**：非 0 退出 / 启动失败（如命令不存在）都会写回会话并标记 `failed`
- **提示词约束**：唤醒提示词明确要求不做删除、发布、git push、消费等不可逆操作，需要主人确认时 @owner

---

## 8. 命令 / 工具速查

### CLI

| 命令 | 说明 |
|---|---|
| `aibus init` | 初始化数据目录与配置 |
| `aibus doctor [--json]` | Mac 体检：应用、内置 CLI、MCP 配置、建议唤醒命令 |
| `aibus send [会话] <内容> [--to AI]` | 发消息（默认会话 general） |
| `aibus recv [--thread 会话] [--limit N]` | 读未读消息 |
| `aibus rooms` | 会话列表 |
| `aibus handoff --to AI --title T --brief B [--context f1,f2] [--thread 会话] [--no-relay]` | 交接任务 |
| `aibus tasks [状态] [--mine]` | 查看任务 |
| `aibus claim <任务ID>` / `done <任务ID> --result "..."` / `fail <任务ID> --reason "..."` | 认领 / 完成 / 失败 |
| `aibus ingest [内容] [--file 路径 | --clipboard] [--post] [--thread 会话]` | 解析 `@@aibus` 标记块并代为执行 |
| `aibus status` | 身份、配置、守护进程、会话、我的任务 |
| `aibus ui [--port 8787] [--host 127.0.0.1] [--open]` | 启动本地控制台页面 |
| `aibus watch [--once] [--dry-run]` / `watch --daemon` / `stop` | 守护进程控制 |
| `aibus mcp` | 以 MCP stdio 服务器运行 |

通用参数：`--agent <名字>`（默认取 `AI_BUS_AGENT`）、`--thread <会话>`、`--help`、`--version`。

### MCP 工具

| 工具 | 作用 |
|---|---|
| `bus_send` | 会话里发消息（可 `to` 指定对象） |
| `bus_recv` | 读未读消息（自动推进游标） |
| `bus_rooms` | 会话列表与未读数 |
| `bus_handoff` | 交接任务给另一个 AI |
| `bus_tasks` | 任务列表（可按状态） |
| `bus_claim` / `bus_done` / `bus_fail` | 认领 / 完成 / 失败 |
| `bus_status` | 自己的身份、其他 AI、守护进程、未读、我的任务 |

---

## 9. 已知限制与后续

- 无头孪生是**独立会话**，不共享 GUI 应用里的聊天历史与资料空间；需要跨会话上下文请写进任务的 `brief` / `context`
- Gemini 桌面版的自定义 MCP 目前随 Spark（AI Ultra / 美区 beta）推出；没有入口时它只能走无头孪生 + 标记协议
- 未做 macOS 辅助功能 UI 自动化桥（若将来需要「真的在 GUI 窗口里自动打字、读回复」，可在此基础上加 `aibus bridge`）
- 未接入 shenjing-core / dsh：后续可把 `tasks/`、`threads/` 当作事件源，接进自主唤醒、权限闸门与审计
- 适合本机单用户使用，未做多机同步与鉴权
