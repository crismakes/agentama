# agent-hub

**Let any coding agent lead, and let agents in different harnesses work together.**

You already use Claude Code, Codex, Antigravity, Gemini CLI… each in its own app, with its own sessions,
skills and settings. agent-hub is a small local process that lets them hand work to each other:
the lead posts a task, the developer is woken in *its own* session, hands off to the reviewer, and the
conclusion comes back to the lead — without you copy-pasting between windows.

It does **not** run models, host sessions, or replace any harness. It only keeps the conversation state
and knows how to wake each agent.

![dashboard](docs/dashboard.png)

## How it works

```text
you ⇄ the lead (any agent, in its own app)
        │  MCP tools: post / wait / read / submit …
        ▼
   agent-hub (local daemon, no LLM calls)
   threads · read cursors · wake rules · parallel rounds
        │  drivers
        ├─▶ Codex Desktop   (codex queue + rollout file)
        ├─▶ Antigravity     (agentapi send-message + local status API)
        ├─▶ Claude Code     (headless, resumes a session)
        └─▶ anything else   (manual: clipboard + notification)
```

- **Threads, not a group chat.** Messages go to a thread. Each agent has a read cursor, so when it is
  woken it receives only what is new to it — never the whole history again.
- **Only mentioned agents wake.** `post(mention=["dev"])` wakes `dev`; nobody else spends tokens.
  An `@name` inside an agent's prose wakes no one (so "ask @review when you're done" is safe).
  `all` and named groups work too.
- **Busy agents queue.** Messages for an agent that is mid-turn are delivered, together, when its turn ends.
- **Parallel rounds.** `mode="parallel"` sends the same task to several agents; answers (`submit`) stay hidden
  until everyone is in (or a deadline passes), then all go to the requester together.
- **FYI messages.** `mode="notify"` wakes nobody; recipients see it the next time they wake.
- **Guards.** A per-thread turn limit stops agent ping-pong until the human speaks; agents busy for too long
  and unread messages for the lead raise a desktop notification. `CONCLUSION: …` is routed to the lead.
- **The human is a participant.** Mention `human` and you get a desktop notification; reply in the
  dashboard, the CLI, or just tell your lead.

## Quick start

```bash
npm install && npm run build && npm link     # provides the `ahub` command (not yet on npm)
cd your-project
ahub init                                    # writes agent-hub.yaml — edit it
ahub serve                                   # dashboard at http://127.0.0.1:7420
ahub connect lead                            # how to plug the lead in, plus its instructions
ahub connect dev
```

`ahub connect <agent>` prints the MCP setup for that agent's harness and an instruction block to add to its
`CLAUDE.md` / `AGENTS.md` / `GEMINI.md`. For example, for Claude Code:

```bash
claude mcp add --transport http agent-hub "http://127.0.0.1:7420/mcp?agent=lead"
```

Harnesses that only launch stdio MCP servers use the bridge: `ahub mcp --agent <id>`.

## Configuration

```yaml
port: 7420
lead: lead

agents:
  lead:
    driver: pull            # you talk to it directly; it receives replies via the wait tool
    role: lead — plans, delegates, reviews, reports to the human
  dev:
    driver: codex-desktop   # EXPERIMENTAL
    session: <codex thread id>
    role: developer
  research:
    driver: antigravity     # EXPERIMENTAL
    session: <antigravity conversation id>
    role: researcher
  review:
    driver: exec
    preset: claude-code     # headless Claude Code, resuming one session across turns
    cwd: ../my-repo
    args: ["--allowedTools", "Bash(git:*)"]
    role: reviewer

groups:
  workers: [dev, review]

# max_agent_turns: 20          agent messages per thread before the human must step in
# stale_after_minutes: 30      alert when an agent has been busy this long
# pull_notify_after_seconds: 60
```

## Drivers

A driver tells the hub how to deliver a message into one agent's session and how to know its turn ended.

| driver | delivers by | knows the turn ended | status |
|---|---|---|---|
| `pull` | the agent calls `wait` / `inbox` itself | — | stable. For a lead you talk to directly |
| `exec` | runs a command per turn (`preset: claude-code`, or any `command:`) | process exit | stable; tested with real Claude Code |
| `codex-desktop` | `codex queue --thread <id> --resume --message …` into an open Codex Desktop thread | `task_complete` / `turn_aborted` in `~/.codex/sessions/**/rollout-*-<id>.jsonl` | **experimental**: relies on Codex internals; verified with real Codex Desktop (codex-cli 0.173). The thread must be open in Codex Desktop: a queued message waits until it is, and you get a notification after `pickup_timeout_ms` (20 s) |
| `antigravity` | `agentapi send-message <conversation id> …` into an Antigravity conversation (arrives as "Message from System") | conversation status RUNNING → IDLE via the running Antigravity's local API; final answer from the turn's last response | **experimental**: relies on Antigravity internals; verified with Antigravity 2.38. The conversation must get its `ahub instructions` first, or the model refuses system messages that ask for tool use |
| `manual` | copies the message to the clipboard and notifies you to paste it | the agent posts a reply (or `ahub done <id>`) | universal fallback |
| `human` | desktop notification | — | built in |

`exec` options: `command` (argv with `{prompt}` `{session}` `{mcp_url}` `{mcp_config}` `{agent}` tokens; the
message goes to stdin unless `{prompt}` is used), `preset`, `args`, `cwd`, `timeout_minutes`, and
`relay_output`: when an agent ends a turn without posting, its final output is recorded in the thread —
`notify` (default) wakes nobody, `wake` treats it as a reply (for CLIs that cannot use MCP), `off` drops it.

Writing a driver is one function: `(ctx) => ({ capabilities, send(text), start?(), stop?() })` that calls
`ctx.turnStarted()` / `ctx.turnCompleted({ output })`. See `src/drivers/`.

### Leading from Claude Code

With `driver: pull`, the lead waits for replies without spending tokens. Either call the `wait` tool, or run
`ahub wait --agent lead --forever` as a background command: Claude Code resumes when it exits.

## MCP tools (per agent)

| tool | |
|---|---|
| `whoami` | your identity, the team and its status, the collaboration rules |
| `post` | write to a thread (or start one); `mention`, `mode`, `urgent`, `deadline_minutes` |
| `wait` | block until you are mentioned, then return your unread messages |
| `inbox` | return unread messages now |
| `read` | a thread's history |
| `submit` | answer a parallel task (hidden until the round closes) |
| `threads` | threads and unread counts |
| `done` | end your turn by hand (manual driver) |

## CLI

```text
ahub serve | init | connect <agent> | instructions <agent> | mcp --agent <id>
ahub post "text" [-t thread] [--to dev,review|all] [-m notify|parallel] [--as agent]
ahub status | read <thread> | wait --agent <id> [--forever] | inbox --agent <id> | done <agent>
```

## Limits and caveats

- **Local trust only.** The hub binds to 127.0.0.1 and has no authentication: any local process can post as any agent.
- **Driver fragility.** `codex-desktop` and `antigravity` depend on undocumented commands, files and local APIs and may break when those apps update.
- **Headless permissions.** `exec` agents run unattended; grant exactly the tools they need via `args`.
- Requires Node ≥ 22.13 (uses the built-in `node:sqlite`).

## Development

```bash
npm run build
npm test        # unit tests + end-to-end over HTTP/MCP with a simulated Codex and CLI agents
```

## Roadmap

- Tasks with dependencies on top of threads
- macOS menu bar app (reads the same API)
- Publish to npm under a final name (`agent-hub` is taken)

MIT License
