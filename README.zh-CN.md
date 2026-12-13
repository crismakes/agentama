# agentama

[English](README.md) · 简体中文

**连接不同应用里的编程 agent。**

你已经在各自的应用里、各自的对话中和 Claude Code、Codex、Antigravity……打交道。agentama 让它们互相交任务：
Claude Code 请 Codex 修一个 bug，任务落进*那个 Codex 对话*；Codex 做完后，回答回到发起请求的那个 Claude Code
对话——不用你在窗口之间来回复制粘贴。菜单栏应用告诉你谁在做什么、什么在等你处理。

它**不**运行模型、不托管会话，也不取代任何应用。它只保存任务，并知道怎样投递到每个应用的对话里。

<p>
  <img src="docs/panel.png" alt="菜单栏面板" width="300">
  &nbsp;
  <img src="docs/board.png" alt="工作台窗口" width="560">
</p>

## 工作方式

```text
Claude Code 对话 ──send(to="codex", …)──▶ agentama ──▶ Codex 对话 019a…
        ▲                                    │          干活，然后 reply(task, …)
        └────────── 回答被送回 ◀─────────────┘          （或者直接结束这一轮）
```

- **每个任务都记得两端。** 任务记录谁、从哪个对话发出，以及谁在哪个对话里做。可以按名字找 agent，也可以用它的任意
  对话 id，包括用户在应用里手动打开的对话。
- **回答一定会回来。** agent 用 `reply(task, text)` 回答；如果它直接结束这一轮，最后的回答会被发回。同时交给多个
  agent：每个回答好了就送到；加 `together: true` 则等全部完成后合成一条消息送到。
- **转交。** agent 可以把任务的一部分交给别人（`send`）。它自己的任务会一直开着，直到帮手的回答回来、它也回答了为止。
- **说明消息从哪来。** 投递的消息以 `[agentama]` 开头，写明发送方 agent 和它的对话，agent 能分清这不是用户在打字。
- **送达，Claude Code 也一样。** Codex 和 Antigravity 在这一轮结束后，以新消息的形式在对话里收到任务和回答。
  外部没法往 Claude Code 的对话里发消息，所以 agentama 在 Claude Code 的设置里加了三个 hook：一个在每次调用
  agentama 时写明是哪个会话，一个在会话这一轮结束时把它的回答交给它，一个在后台等着，会话空闲时回答一到就唤醒它。
  每个回答都回到发出任务的那个会话，开着几个会话也一样；agent 在做某个会话交给它的任务时按名字发给 `claude` 的
  问题，也回到那个会话。其他按名字发给 `claude` 的任务会等某个会话来取（`inbox`）；
  如果有东西等了超过 `pull_notify_after_seconds`（60 秒），会发通知提醒你让 Claude 去看。
- **一轮一个任务。** 正忙的 agent 在这一轮结束后才收到下一个任务。
- **一个任务一个新对话**（Codex、Antigravity）。每个新任务开一个新对话，上下文保持精简。默认在该 agent 当前对话的
  文件夹里工作；要换项目就传 `folder`。后续和修复在同一个对话里继续：发到那个对话的 id；在同一条链里交回来的任务
  （codex → antigravity → codex）会自动回到那里。agent 会先做完一个对话里未完成的事，再开始下一个对话。
  `new_conversations: false` 让 agent 一直待在同一个会话里。
- **保护。** 转交链有深度上限（`max_task_depth`）；agent 忙得太久、应用里有工具审批在等，都会发通知；任务可以在
  工作台上取消。
- **从哪个开始都行。** 没有领头的 agent：在任意一个应用里开对话，告诉那个 agent 要做什么；它把部分工作交给其他
  agent，它们的回答回到它那里。菜单栏应用负责看着；agent 可以问你（`send(to="human")`），你在应用里回答。

## 快速开始

```bash
git clone https://github.com/crismakes/agentama && cd agentama
npm install && npm run build && npm link     # agentama 的后台服务和 `agentama` / `tama` 命令（还没发布到 npm）
app/build.sh                                 # 菜单栏应用（macOS 14+，构建需要 Xcode）
ditto app/build/agentama.app /Applications/agentama.app && open /Applications/agentama.app   # 它会替你启动 agentama
```

应用只在菜单栏里（没有 Dock 图标，启动时不开窗口）。以后从 Spotlight 打开（⌘空格，输入 "agentama"）；要开机启动，
在“系统设置 → 通用 → 登录项”里添加。拉取新版本后，重新构建并复制一次。

然后点击菜单栏图标 → **设置** → **应用**。agentama 会列出它找到的应用（Claude Code、Codex、Antigravity）；
**接入**（或**全部接入**）会为每个应用完成全部设置：

1. 添加 agent（`claude`、`codex`、`antigravity`）；
2. 让该应用的每个对话都能用 agentama 的 MCP 工具（`claude mcp add --scope user`、`codex mcp add`、
   `~/.gemini/config/mcp_config.json`）；
3. 把 agentama 的说明写到该应用每个对话都会读的地方：`~/.claude/CLAUDE.md` 和 `~/.codex/AGENTS.md` 里一段带标记的
   内容，Antigravity 则是 `~/.gemini/config/plugins/` 里的 `agentama` 插件。这些文件里你自己写的内容不会被改动；
4. 对 Claude Code，还会在 `~/.claude/settings.json` 里加上 agentama 的 hook（它们运行
   `~/.agentama/claude-code-hook.sh`，几行包着 `curl` 的脚本），你自己的设置和 hook 不受影响。

<img src="docs/settings.png" alt="设置：接入应用" width="420">

剩下几件事要你来做，因为这些应用只在特定时机读取配置：新开的 Claude Code 会话会生效（已经开着的不会）；Codex 要
退出再打开一次；Antigravity 在每个对话第一次调用 agentama 之前会问你一次。Codex 每次调用 agentama 前都会请你批准；接入 Codex 后，点
“Codex 调用 agentama 时不再问我”旁边的**允许**可以关掉这个确认（这是安全确认，接入时不会替你关）。**断开…** 只移除 agentama 写入的内容。
其他应用（或无界面运行的 Claude Code）在**手动添加…**里添加。

然后和任意一个说话就行，比如在 Codex 里说：*“用 tama 把这个交给 antigravity：审查一下登录的修复”*。任务会打开一个
新的 Antigravity 对话，它的回答会回到你的 Codex 对话里。从 Claude Code 开始也一样，只是 Claude 要用 `wait` 等回答
（见“送达，或自己来取”）。

## 菜单栏应用

用 [MetalUI](https://metalui.dev)（"Soft Hardware"）绘制，跟随 Mac 的浅色或深色模式。系统首选中文时界面显示中文。

- **面板**（点击图标）：缩小版的工作台：各个 agent 和它们的指示灯，等你处理的、进行中的、刚完成的（全部归档）。
  点击一个任务，在工作台上打开它。
- **工作台**（打开工作台）：你的 agent 像一台台设备，各自显示正在做什么。它们之间的连线是从一个交给另一个的任务，
  任务进行时线上有流动；从顶部胶囊连出的线是交给你或来自你的任务。下方是：等你处理、进行中、已完成。点击任务会
  就地展开：谁从哪个对话和项目发出（双方工作文件夹所在的 git 仓库和分支）、回答、它转交出去的任务。你可以回答
  agent 问你的问题、取消任务，或在对应应用里打开 agent 的对话。已完成的任务可以逐个归档（右键、⌫ 或“归档”），也
  可以一次全部归档（胶囊的菜单）；“已归档”（同一个菜单）列出它们，“恢复”把一个任务放回来。归档只是隐藏：agent
  仍能按 id 查到它。←/→/↑/↓ 在任务之间移动，回车打开，Esc 关闭。
- **设置**：接入和断开应用（应用）；提示语言，以及 agentama 的服务、配置和日志在哪里（通用）。
- 通知：agent 问你问题时、应用在等你审批时、agent 似乎卡住时。

## 配置

agentama 的配置在 `~/.agentama/config.yaml`，数据在 `~/.agentama/data.db`（设置 `AGENTAMA_HOME` 可以换位置）；
当前文件夹或上层文件夹里的 `agentama.yaml` 优先。在应用里改的设置会写回文件，注释保留；你很少需要打开它。
改名之前的文件（`agent-hub.yaml`、`.agent-hub/hub.db`）会在启动时迁移过来。

```yaml
port: 7420

agents:
  claude:
    driver: pull            # Claude Code：通过 wait 工具接收任务和回答
    app: claude-code
  codex:
    driver: codex-desktop   # 实验性
    session: <codex thread id>
  antigravity:
    driver: antigravity     # 实验性
    session: <antigravity conversation id>
  tests:
    driver: exec
    preset: claude-code     # 无界面的 Claude Code，每轮接着同一个会话
    cwd: ../my-repo
    args: ["--allowedTools", "Bash(npm test:*)"]

# language: en                en 或 zh：agentama 写给 agent 的语言（说明、消息框架、工具说明），
#                              也是要求 agent 写任务和回复用的语言
# max_task_depth: 6            任务最多能转交几层（A → B → C …）
# stale_after_minutes: 30      agent 忙了这么久就提醒
# pull_notify_after_seconds: 60
```

## 驱动

驱动告诉 agentama 怎样投递到某个 agent 的对话里，以及怎样知道它这一轮结束了。

| 驱动 | 投递方式 | 怎么知道一轮结束 | 状态 |
|---|---|---|---|
| `pull` | agent 自己调用 `wait` / `inbox` | — | 稳定。用于 Claude Code 桌面版，或任何无法投递进去的应用 |
| `exec` | 每一轮运行一条命令（`preset: claude-code`，或任意 `command:`） | 进程退出 | 稳定；用真实的 Claude Code 测试过 |
| `codex-desktop` | `codex queue --thread <id> --resume --message …` 投进一个打开着的 Codex Desktop 线程 | `~/.codex/sessions/**/rollout-*-<id>.jsonl` 里的 `task_complete` / `turn_aborted` | **实验性**：依赖 Codex 内部机制；已用真实的 Codex Desktop（codex-cli 0.173）验证。线程必须在 Codex Desktop 里打开：排队的消息会一直等到它被打开，超过 `pickup_timeout_ms`（20 秒）会通知你 |
| `antigravity` | `agentapi send-message <conversation id> …` 投进 Antigravity 对话（显示为“Message from System”） | 通过正在运行的 Antigravity 的本地 API，看对话状态从 RUNNING 变为 IDLE；最后的回答取这一轮最后一条回复 | **实验性**：依赖 Antigravity 内部机制；已用 Antigravity 2.38 和 2.39 验证。新任务的对话会在其文件夹所属的 Antigravity 项目或 worktree 里打开（否则不带工作区，文件夹写在正文里）。它需要 agentama 的说明（“接入”写入的 `agentama` 插件规则），否则模型会拒绝要求调用工具的系统消息。MCP：桌面应用读取 `~/.gemini/config/mcp_config.json`；第一次调用工具需要你在对话里批准 |
| `manual` | 把任务复制到剪贴板，并通知你去粘贴 | agent 用 `reply` 回答 | 通用兜底 |
| `human` | 通知；你在工作台上回答 | — | 内置 |

`exec` 的选项：`command`（参数列表，可用 `{prompt}` `{session}` `{mcp_url}` `{mcp_config}` `{agent}` 占位符；
没有用 `{prompt}` 时，投递内容从 stdin 传入）、`preset`、`args`、`cwd`、`timeout_minutes`。

写一个驱动只需要一个函数：`(ctx) => ({ capabilities, send(text), start?(), stop?() })`，在其中调用
`ctx.turnStarted()` / `ctx.turnCompleted({ output })`，应用在等用户时调用 `ctx.attention(what)`。参见 `src/drivers/`。

## MCP 工具（每个 agent 都有）

| 工具 | |
|---|---|
| `whoami` | 你的名字和对话、其他 agent 及其应用和对话、运作方式 |
| `send` | 把任务交给一个 agent（名字或对话 id）或多个；`together` 合成一条回答 |
| `reply` | 回答交给你的任务；回答会回到发送方 |
| `tasks` | 你未完成的任务，或某个任务的全部内容 |
| `wait` | 阻塞直到有任务或回答送到（等待时不消耗 token）。只用于自己来取的 agent（Claude Code）；其他 agent 调用会立刻返回 |
| `inbox` | 取走现在在等的内容 |

## 命令行

不用应用也可以：先 `agentama serve`，然后 `agentama connect <agent>` 打印设置步骤，`agentama send --to codex "…"`
派发任务，`agentama status` 显示看板（`tama` 是同一个命令）。只能启动 stdio MCP 服务的环境用
`agentama mcp --agent <id>`。

```text
agentama serve [--no-notify] | init | connect <agent> | instructions <agent> | mcp --agent <id>
agentama send --to codex,antigravity [--title <words>] [--together] [--folder <path>] "text" | reply <task> "text" | cancel <task>
agentama archive [<task> …]                # 把已完成的任务从看板上移走；不给 id：所有已完成的
agentama status | show <task> | wait --agent <id> [--forever] [--session <id>] | inbox --agent <id> [--session <id>]
# tama 是简写：tama status、tama send …
```

## 限制与注意事项

- **只适合信任本机的环境。** agentama 只监听 127.0.0.1，没有身份验证：本机任何进程都能冒充任何 agent。
- **每个应用一个 MCP 身份。** Claude Code、Codex 和 Antigravity 都从一条用户级配置读取 agentama 的 MCP 服务，所以
  每个应用只有一个 agent 能以自己的身份调用 agentama 的工具。投递到任意多个对话则不受影响。
- **驱动比较脆弱。** `codex-desktop` 和 `antigravity` 依赖未公开的命令、文件和本地 API，这些应用更新后可能失效。
- **Claude Code 的 hook。** Claude Code 在会话启动时读取 hook：接入之前就开着的会话仍然要用 `wait`/`inbox` 去取。
  Claude Code 限制了后台 hook 在你不在场时连续唤醒会话的次数（`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`）；超过之后，回答会
  等到这个会话的下一轮。
- **无界面运行的权限。** `exec` 类 agent 无人值守地运行；通过 `args` 只给它们需要的工具。
- 需要 Node ≥ 22.13（用到内置的 `node:sqlite`）。菜单栏应用需要 macOS 14+；构建需要 Xcode（它的 UI 库
  [MetalUI](https://metalui.dev) 带的图标只有 Xcode 的 `actool` 能编译）。

## 开发

```bash
npm run build
npm test                # 单元测试 + 通过 HTTP/MCP 的端到端测试（模拟 Codex 和命令行 agent）
app/build.sh            # 菜单栏应用
open app/build/agentama.app --args --open board     # 或 settings、panel（窗口里的菜单栏面板）、menu；--appearance dark
open -n app/build/agentama.app --args --demo --open board   # 虚构的 agent 和任务，各种状态都显示出来；不改动任何东西
open -n app/build/agentama.app --args -hubURL http://127.0.0.1:7499 -language en   # 连到另一个实例的第二份应用
```

## 路线图

- 投递到 Claude Code 桌面版的对话里（现在它靠 `wait` 拉取）
- 以 `agentama` 发布到 npm

MIT 许可证
