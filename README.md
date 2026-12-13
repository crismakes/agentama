# agentama

English · [简体中文](README.zh-CN.md)

**A bridge between coding agents in different apps.**

You already talk to Claude Code, Codex, Antigravity… each in its own app, in its own conversations.
agentama lets them hand each other tasks: Claude Code asks Codex to fix a bug, the task lands in *that Codex
conversation*, and when Codex is done its answer comes back to the Claude Code conversation that asked — without
you copy-pasting between windows. A menu bar app shows who is working on what, and what is waiting for you.

It does **not** run models, host sessions, or replace any app. It keeps the tasks and knows how to deliver into
each app's conversation.

<p>
  <img src="docs/panel.png" alt="The menu bar panel" width="300">
  &nbsp;
  <img src="docs/board.png" alt="The desk window" width="560">
</p>

## How it works

```text
Claude Code conversation ──send(to="codex", …)──▶ agentama ──▶ Codex conversation 019a…
          ▲                                          │             works, then reply(task, …)
          └──────────── the answer, delivered ◀──────┘             (or just finishes its turn)
```

- **Every task knows both ends.** A task records who sent it and from which conversation, and who does it in which
  conversation. You can address an agent by name or by any of its conversation ids, also one the user opened by
  hand in the app.
- **Answers always come back.** The agent answers with `reply(task, text)`; if it just finishes its turn, its
  final answer is sent back instead. Several agents at once: each answer arrives as it is ready, or with
  `together: true` all of them in one message once every one is done.
- **Hand-offs.** An agent can pass part of a task on (`send`). Its own task stays open until the helper's answer
  is back and it has answered.
- **It says where a message comes from.** Deliveries start with `[agentama]` and name the sending agent and its
  conversation, so the agent can tell them from the user typing.
- **Delivered, also into Claude Code.** Codex and Antigravity get tasks and answers as new messages in their
  conversations, once their turn has ended. Nothing can post into a Claude Code conversation from outside, so
  agentama puts three hooks into Claude Code's settings: one names the session in each agentama call, one hands the
  session its answers when its turn ends, and one waits in the background and wakes the session when an answer
  arrives while it is idle. Each answer goes to the session that sent the task, also with several sessions open, and so
  does a question an agent sends to `claude` by name while working on that session's task. Any other task sent to
  `claude` by name waits until a session takes it (`inbox`); when something waits longer than
  `pull_notify_after_seconds` (60 s), you get a notification to tell Claude to look.
- **One task per turn.** An agent that is busy gets the next task when its turn ends.
- **A new conversation per task** (Codex, Antigravity). Each new task opens a fresh conversation, so contexts stay
  small. It works in the folder of the agent's current conversation; pass `folder` for another project. Follow-ups and fixes go on in the same conversation: send to its conversation id, and a task
  handed back within the same chain (codex → antigravity → codex) lands there by itself. An agent finishes what is open
  in one conversation before it starts the next. `new_conversations: false` keeps an agent in its one session.
- **Guards.** A chain of hand-offs is limited in depth (`max_task_depth`), agents busy too long and tool approvals
  waiting in an app raise a notification, and a task can be canceled from the desk.
- **Start anywhere.** There is no lead agent: open a conversation in whichever app you like and tell that agent
  what to do; it hands parts of the work to the other agents, and their answers come back to it. The menu bar app
  watches; agents can ask you (`send(to="human")`) and you answer there.

## Quick start

```bash
git clone https://github.com/crismakes/agentama && cd agentama
npm install && npm run build && npm link     # agentama's background service and the `agentama` / `tama` command (not yet on npm)
app/build.sh                                 # the menu bar app (macOS 14+, needs Xcode to build)
ditto app/build/agentama.app /Applications/agentama.app && open /Applications/agentama.app   # it starts agentama for you
```

The app lives in the menu bar only (no Dock icon, no window at launch). Later, open it from Spotlight (⌘Space,
"agentama"); to start it at login, add it in System Settings → General → Login Items. After pulling a new version,
build and copy it again.

Then click the menu bar icon → **Settings** → **Apps**. agentama lists the apps it found (Claude Code, Codex,
Antigravity); **Connect** (or **Connect All**) does the whole setup for each:

1. adds the agent (`claude`, `codex`, `antigravity`);
2. gives the app agentama's MCP tools for every conversation (`claude mcp add --scope user`, `codex mcp add`,
   `~/.gemini/config/mcp_config.json`);
3. writes agentama's instructions where every conversation of that app reads them: a marked block in
   `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`, and an `agentama` plugin in `~/.gemini/config/plugins/` for
   Antigravity. Your own content in those files is left alone;
4. for Claude Code, adds agentama's hooks to `~/.claude/settings.json` (they run `~/.agentama/claude-code-hook.sh`,
   a few lines around `curl`), next to your own settings and hooks.

<img src="docs/settings.png" alt="Settings: connect apps" width="420">

Left for you, because the apps only pick things up at certain moments: new Claude Code sessions get it (open ones do
not); quit and reopen Codex once; Antigravity asks once per conversation before its first agentama call.
Codex asks for your approval before every agentama call; once Codex is connected, **Allow** next to "Codex calls
agentama without asking" turns that prompt off (Connect never does it for you, since it is a safety prompt).
**Disconnect…** removes exactly what agentama wrote. Other apps (or Claude Code run headless) are added under
**Add by Hand…**.

Then just talk to any of them, for example in Codex: *"use tama to send this to antigravity: review the login
fix"*. The task opens a new Antigravity conversation, and its answer comes back to your Codex conversation. Starting
in Claude Code works the same way; there Claude waits for the answer with `wait` (see "Delivered, or picked up").

## The menu bar app

Drawn with [MetalUI](https://metalui.dev) ("Soft Hardware"); it follows the Mac's light or dark mode.

- **The panel** (click the icon): the desk in small: the agents with their lamps, what needs you, what is in
  progress and what just finished (Archive All). Click a task to open it on the desk.
- **The desk** (Open Desk): your agents as devices, each showing what it is on. Lines between them are the tasks
  handed from one to another, moving while the task is worked on; lines from the capsule at the top are tasks to or
  from you. Below: Needs you, In progress, Finished. Click a task and it opens in place: who sent it from which
  conversation and project (git repository and branch of the folder each side works in), the answer, the tasks it
  handed on. Answer questions agents asked you, cancel a task, or open the agent's conversation in its app.
  Finished tasks can be archived one by one (right-click, ⌫, or Archive) or all at once (the capsule's menu);
  Archived (same menu) lists them and Unarchive brings one back. Archiving only hides a task: agents can still look
  it up by id. ←/→/↑/↓ move between tasks, Return opens one, Esc closes it.
- **Settings**: connect and disconnect apps (Apps); the prompt language, and where agentama's
  service, config and log are (General).
- Notifications when an agent asks you something, when an app waits for your approval, and when an agent seems stuck.

## Configuration

agentama keeps its config in `~/.agentama/config.yaml` and its data in `~/.agentama/data.db` (set `AGENTAMA_HOME` to
move them); an `agentama.yaml` in the current folder or above takes precedence. Settings changed in the app are
written back, comments kept; you rarely need to open the file. Files from before the rename (`agent-hub.yaml`,
`.agent-hub/hub.db`) are moved over on start.

```yaml
port: 7420

agents:
  claude:
    driver: pull            # Claude Code: receives tasks and answers via the wait tool
    app: claude-code
  codex:
    driver: codex-desktop   # EXPERIMENTAL
    session: <codex thread id>
  antigravity:
    driver: antigravity     # EXPERIMENTAL
    session: <antigravity conversation id>
  tests:
    driver: exec
    preset: claude-code     # headless Claude Code, resuming one session across turns
    cwd: ../my-repo
    args: ["--allowedTools", "Bash(npm test:*)"]

# language: en                en or zh: what agentama writes to agents (instructions, message framing, tool texts),
#                              and the language agents are asked to write tasks and replies in
# max_task_depth: 6            how far tasks may be handed on (A → B → C …)
# stale_after_minutes: 30      alert when an agent has been busy this long
# pull_notify_after_seconds: 60
```

## Drivers

A driver tells agentama how to deliver into one agent's conversation and how to know its turn ended.

| driver | delivers by | knows the turn ended | status |
|---|---|---|---|
| `pull` | the agent calls `wait` / `inbox` itself | — | stable. For Claude Code desktop, or any app nothing can deliver into |
| `exec` | runs a command per turn (`preset: claude-code`, or any `command:`) | process exit | stable; tested with real Claude Code |
| `codex-desktop` | `codex queue --thread <id> --resume --message …` into an open Codex Desktop thread | `task_complete` / `turn_aborted` in `~/.codex/sessions/**/rollout-*-<id>.jsonl` | **experimental**: relies on Codex internals; verified with real Codex Desktop (codex-cli 0.173). The thread must be open in Codex Desktop: a queued message waits until it is, and you get a notification after `pickup_timeout_ms` (20 s) |
| `antigravity` | `agentapi send-message <conversation id> …` into an Antigravity conversation (arrives as "Message from System") | conversation status RUNNING → IDLE via the running Antigravity's local API; final answer from the turn's last response | **experimental**: relies on Antigravity internals; verified with Antigravity 2.38 and 2.39. A new task's conversation opens in the Antigravity project or worktree its folder belongs to (otherwise without a workspace, the folder named in the text). It needs agentama's instructions (the `agentama` plugin's rules, written by Connect), or the model refuses system messages that ask for tool use. MCP: the desktop app reads `~/.gemini/config/mcp_config.json`; the first tool call needs your approval in the conversation |
| `manual` | copies the task to the clipboard and notifies you to paste it | the agent answers with `reply` | universal fallback |
| `human` | notification; you answer on the desk | — | built in |

`exec` options: `command` (argv with `{prompt}` `{session}` `{mcp_url}` `{mcp_config}` `{agent}` tokens; the
delivery goes to stdin unless `{prompt}` is used), `preset`, `args`, `cwd`, `timeout_minutes`.

Writing a driver is one function: `(ctx) => ({ capabilities, send(text), start?(), stop?() })` that calls
`ctx.turnStarted()` / `ctx.turnCompleted({ output })`, and `ctx.attention(what)` when the app waits for the user.
See `src/drivers/`.

## MCP tools (per agent)

| tool | |
|---|---|
| `whoami` | your name and conversation, the other agents with their apps and conversations, how it works |
| `send` | hand a task to an agent (name or conversation id) or several; `together` for one combined answer |
| `reply` | answer a task you were given; it goes back to the sender |
| `tasks` | your open tasks, or one task in full |
| `wait` | block until a task or an answer arrives (no tokens while waiting). Only for agents that pick up (Claude Code); for the others it returns at once |
| `inbox` | take what is waiting now |

## CLI

Without the app: `agentama serve`, then `agentama connect <agent>` prints the setup steps,
`agentama send --to codex "…"` hands out a task and `agentama status` shows the board (`tama` is the same command).
Harnesses that only launch stdio MCP servers use `agentama mcp --agent <id>`.

```text
agentama serve [--no-notify] | init | connect <agent> | instructions <agent> | mcp --agent <id>
agentama send --to codex,antigravity [--title <words>] [--together] [--folder <path>] "text" | reply <task> "text" | cancel <task>
agentama archive [<task> …]                # finished tasks off the board; no ids: all finished ones
agentama status | show <task> | wait --agent <id> [--forever] [--session <id>] | inbox --agent <id> [--session <id>]
# tama is a short alias: tama status, tama send …
```

## Limits and caveats

- **Local trust only.** agentama binds to 127.0.0.1 and has no authentication: any local process can act as any agent.
- **One MCP identity per app.** Claude Code, Codex and Antigravity each get agentama's MCP server from one user-wide
  entry, so only one agent per app can call agentama's tools as itself. Delivery into any number of conversations
  works regardless.
- **Driver fragility.** `codex-desktop` and `antigravity` depend on undocumented commands, files and local APIs and
  may break when those apps update.
- **Claude Code hooks.** Claude Code reads hooks when a session starts: sessions opened before connecting keep picking
  up with `wait`/`inbox`. Claude Code limits how many times in a row a background hook may wake a session without you
  (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`); past that, the answer waits for the session's next turn.
- **Headless permissions.** `exec` agents run unattended; grant exactly the tools they need via `args`.
- Requires Node ≥ 22.13 (uses the built-in `node:sqlite`). The menu bar app needs macOS 14+; building it needs Xcode (its UI library, [MetalUI](https://metalui.dev), ships icons that only Xcode's `actool` compiles).

## Development

```bash
npm run build
npm test                # unit tests + end-to-end over HTTP/MCP with a simulated Codex and CLI agents
app/build.sh            # the menu bar app
open app/build/agentama.app --args --open board     # or settings, panel (the menu bar panel in a window), menu; --appearance dark
open -n app/build/agentama.app --args --demo --open board   # made-up agents and tasks, every state on screen; changes nothing
open -n app/build/agentama.app --args -hubURL http://127.0.0.1:7499 -language en   # a second copy against another instance
```

## Roadmap

- Deliver into Claude Code desktop conversations (today it pulls with `wait`)
- Publish on npm as `agentama`

MIT License
