# agentama (npm package `agentama`, CLI `agentama`, alias `tama`)

A lightweight, open-source bridge between coding agents that live in different apps (Claude Code, Codex Desktop,
Antigravity, Gemini CLI, …): they hand each other tasks, and answers come back to the conversation that asked.
The hub keeps tasks and delivers into each app's conversation; it never runs models or hosts sessions. A macOS menu
bar app shows the board and notifies the human.

## Design decisions (and why)

- **It is an open-source product, not our demo.** A new user must get from installing to working agents in the
  menu bar app without editing YAML or reading source.
- **A bridge, not a team (decided 2026-12-06).** The owner talks to each agent in its own app; what was missing is
  agents reaching each other. So: no lead, no groups, no threads, no @mentions, no roles (dropped 2026-12-08:
  the task text says what to do; a `role:` left in an old config is ignored). The unit is a **task** that records
  sender + sender's conversation id and assignee + assignee's conversation id. Agents are addressed by name or
  conversation id.
- **Answers always go back to the sender.** `reply(task, text)`, or — for a turn the hub started — the turn's final
  output. Several recipients: each answer as it comes, or `together` (one delivery once all are finished).
  This replaced "fallback relay is FYI by default", which left the asker without the answer.
- **The sender's conversation is the one calling, not the one the hub follows (2026-12-07).** The owner may talk to
  Codex or Antigravity in any conversation. On `send` (MCP/HTTP, `Hub.sendAsync`) the hub asks the sender's driver
  which conversations have a turn running (`runningConversations`); if the followed one is not among them, the
  newest running one is the sender's, and answers go there. Codex: threads active in the last 15 min whose rollout
  ends in `task_started`; Antigravity: summaries with a RUNNING status. Ids the hub has not seen are looked up with
  each push driver's `hasConversation` (Codex state db / rollout file, Antigravity `GetCascadeTrajectory`), so a
  conversation the owner opened by hand can be addressed by id. Not yet tried with a live turn.
- **Hand-offs keep the parent open.** `send` while working on task X makes a child of X; X is not closed by a turn end
  while a child is open. Depth is limited (`max_task_depth`) instead of a per-thread turn limit.
- **One new task per turn for push agents,** so a turn's final output belongs to one task. Answers to the agent's
  own tasks may ride along.
- **A new conversation per task (decided 2026-12-07),** where the driver can open one (Codex, Antigravity): one long
  conversation costs tokens on every turn and mixes unrelated work. Folder: the sender's `folder`, else the agent's
  current conversation's, else `cwd`. Same matter, same conversation: `to=<conversation id>`, or a task whose chain
  already went through that agent's conversation (hand-back). The agent moves to another conversation only once
  nothing is open in the current one (no task working, no answer awaited), so drivers watch one conversation at a time.
  Each new conversation starts with the agent's instruction block. `new_conversations: false` turns it off.
- **Turns the user starts in the app close nothing.** Only hub-started turns turn final output into answers.
- **Deliveries say where they come from** (`[agentama] … not from the user typing here`, sender + conversation id):
  Codex gets them as ordinary user messages, so the text is the only marker.
- **Users never see the word "hub" (decided 2026-12-08).** The product is agentama; the background process is
  "agentama" or "agentama's background service". `Hub` stays as the internal class name.
- **Deterministic, no LLM in the hub.** Routing, queues, depth limit, stale alerts are plain code.
- **Drivers degrade to `manual`** (clipboard + notification) so any harness works on day one.
- **Interfaces: MCP (Streamable HTTP, identity via `?agent=`, server name `agentama`) + CLI + HTTP API** for the app.
  stdio bridge for stdio-only clients. Claude-specific features are optional extras, never core.
- **One-click setup (decided 2026-12-08).** Like other tools: detect the apps, click Connect. Instructions go into each
  app's global instruction file instead of one conversation, so every conversation (also ones the user opens) knows
  agentama. No conversation to pick: tasks by name open new ones, and any conversation id works.
- **Native menu bar app instead of a web dashboard (decided 2026-12-06).** The human works in the agents' apps;
  agentama only needs a glanceable board and notifications. No task composer in the app (removed 2026-12-07): the
  owner tells one agent what to do and it hands out the work (`agentama send` and `POST /api/tasks` remain). The hub's JSON API stays, so other UIs can be built.
- **Archive, not delete (decided 2026-12-09).** Finished tasks can be archived (`archived_at`; board, panel's Clear
  All, `agentama archive`): gone from the board and the panel, still in the database, so `tasks(id)` and parent/child
  links keep working and unseen results are still delivered. Open tasks must be canceled first.
- **Prompt language (decided 2026-12-09):** `language: en | zh` (app: Settings → General) sets what agentama itself
  writes to agents: the instruction block (`templates/agent.md` / `agent.zh.md`), delivery framing, the answers it
  writes itself, MCP tool texts, the first message of a new conversation (all in `src/lang.ts`). The instructions
  and `whoami` also ask agents to write tasks and replies in it. Switching rewrites the instruction blocks already
  installed in the apps (`PUT /api/settings`); open conversations keep the block they read. Error messages stay English.
- **Instructions ask for agentama only when it is needed (2026-12-12):** "call `whoami` first" made Codex call it at the
  start of every turn, even for its own work, which looked like talking to other agents. The block and the tool text
  now say: use the tools when a task arrives or to hand work on. `agentama serve` rewrites installed blocks that differ
  from the current text on start, so an update reaches new conversations without reconnecting.
- **Each task records where both sides work (decided 2026-12-09):** `from_folder` at send, `to_folder` once
  delivered; the app shows the git project and branch (`src/places.ts`, cached a minute). Codex: the thread's `cwd`;
  Antigravity: the conversation's workspace, else the folder agentama opened it in, else what earlier tasks there saw;
  Claude Code (pull, cannot say which session calls): the `cwd` of the most recently written transcript in
  `~/.claude/projects`, a guess that is wrong when two sessions write at once. Old tasks are filled in on start from
  their conversations only.

- **Claude Code gets answers through hooks (decided 2026-12-13).** Claude Code sent most tasks (37 of 58 on the
  owner's machine) but could only pull, and all its sessions shared one identity: answers went to whichever session
  called `wait` first. Connect now also writes three hooks into `~/.claude/settings.json` (`src/hooks.ts`, a curl shim
  at `~/.agentama/claude-code-hook.sh`): PreToolUse on `mcp__agentama__.*` announces the call (session, tool,
  arguments) and the MCP tool matches it when it arrives (`noteCall`/`sessionOfCall`), since MCP requests do not say
  which session calls; it does not change the call (first version did, with `updatedInput`: in auto mode Claude Code
  then refused every agentama call once and the model had to send it again, seen live 2026-12-13); Stop hands the session what is waiting for it (`decision:
  block`); Stop with `asyncRewake` long-polls `/api/hooks/claude-code/wait` and exits 2 with the answer, which wakes
  the idle session. Pull agents' deliveries are scoped by conversation (`Scope` in hub.ts): hooks take only what is
  the session's own (answers to tasks it sent, tasks sent to its id); a session calling inbox/wait itself also takes
  tasks sent by name. Verified live 2026-12-13 (Claude Code 2.1.345, desktop app): the PreToolUse rewrite (on Bash),
  the Stop block, and asyncRewake waking an idle session 35 s after its turn ended. Found then: hooks load when a
  session starts; the desktop app did not read a worktree's `.claude/settings.local.json`; `${CLAUDE_CODE_SESSION_ID}`
  in an MCP URL expands to nothing; Claude Code caps background wakes in a row (`CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`),
  so the Stop hook does nothing while `stop_hook_active`. Verified live after merging (2026-12-13, session f5d47d64): an answer
  woke the idle session 0 s after it came, and one that came during a turn was handed over 2 s after the turn ended.
  Not yet verified live: a wait longer than 5 min (hook timeout is 24 h; no maximum documented), whether a closed session's background hook
  is stopped.

## Layout

- `src/hub.ts` — all routing logic (send, reply, cancel, delivery, turn ends, wait, stale/pull alerts)
- `src/store.ts` — SQLite via built-in `node:sqlite` (Node ≥ 22.13): `tasks`, `agent_state`
- `src/drivers/` — `pull`, `exec` (preset `claude-code`), `codex-desktop`, `antigravity` (both experimental), `manual`, `human`
- `src/server.ts` — HTTP: `/mcp`, `/api/*` (state, tasks, agents, setup, connect, install-mcp), SSE `/api/events`;
  `src/mcp.ts` — MCP tools `whoami send reply tasks inbox wait`
- `src/hooks.ts` — Claude Code hooks: what each does (pre-tool, stop, wait), the hook script, adding them to and
  removing them from `~/.claude/settings.json`
- `src/lang.ts` — every text agentama writes to agents, in en and zh
- `src/connect.ts` — per-agent setup steps (MCP command or config entry, instructions), `installMcp` for Codex and
  Antigravity; shared by `agentama connect` and the app
- `src/onboard.ts` — one-click setup per app (`/api/setup/onboard[/:app]`): agent, user-wide MCP entry, instructions
  as a marked block in `~/.claude/CLAUDE.md` / `~/.codex/AGENTS.md`, or the `agentama` plugin in `~/.gemini/config/plugins/`
  (Antigravity loads plugins there; a plugin's `rules/AGENTS.md` is always on). Disconnect removes only those.
- `src/discover.ts` — local, read-only probes for the setup window: installed apps, Codex threads (`state_*.sqlite`,
  fallback `session_index.jsonl`), Antigravity conversations (its local API)
- `src/cli/index.ts` — `agentama` CLI (alias `tama`); `templates/agent.md` (`agent.zh.md`) — the instruction block every agent gets
- `app/` — SwiftUI menu bar app (macOS 14+) drawn with MetalUI (decided 2026-12-10, replacing "the Mac's own
  patterns" of 2026-12-08: the owner liked https://metalui.dev, "Soft Hardware"; colorway follows light/dark mode).
  Laid out by MetalUI's own ideas, not just its controls (owner, 2026-12-10: "用它的设计理念，甚至可以重新设计ui布局";
  chose the desk layout), following its `AI.md` rules: the board is a **desk** (`DeskView.swift`): agents are devices
  (app icon, name, a glass screen with lamp + words and what it is on), open hand-offs are connectors between them
  (moving where a task is working, amber when an agent asks you, from the top **island**, which stands for you),
  below three **lenses** (needs you · in progress · finished; live queries, nothing is dragged into them). The island
  is the place's one object on top (name, one fact, lamp; its menu: desk / archived, archive finished, settings).
  A task opens as its row morphing into a plate over the desk (ONE-SHAPE, `withMetalMorph`; Esc closes), no side
  detail pane. Archived is a second place from the island's menu. Lamps follow AI.md's LED table: green ready/done,
  amber working or a question for you (breathing only while something moves), red when an app waits for your
  approval or a task failed, never colour alone.
  AppKit shell: an `NSStatusItem` whose glyph is rendered through SwiftUI (AppKit cannot load MetalUI's symbols) and
  a borderless panel drawing its own surface (`StatusBar.swift`): the desk in small (the island capsule, agents as
  tiles, needs you / in progress / just finished rows, an icon toolbar). Settings (`ConnectView.swift`,
  `OnboardView.swift`): Apps with Connect / Disconnect… keys per app (not
  switches: AI.md says a change that needs confirming is not a switch), General on `MetalSettings`. Windows are
  `NSWindow`s with a hidden title bar (`AgentamaApp.swift`). Fixed positions, no dragging: agentama is for a glance.
  AppKit-hosted SwiftUI is in no scene, so `scenePhase` reads `.background` and MetalUI pauses its running
  animations there (connector current, breathing lamps, spinners stood still): every host wraps its root in
  `HostedScene` (`Theme.swift`), active while the window is on screen. Connector labels are drawn by us a third of
  the way from the sender, as MetalUI's recipe draws them, because lines crossing at their middles hid each other's.
  `Theme.swift` has what MetalUI's Swift port lacks (one-line field, row groups, code box; its sidebar, split pane,
  sheet and textarea are still placeholders there). Native notifications from SSE. Starts
  `agentama serve --no-notify` if nothing answers; `app/build.sh` makes `build/agentama.app` (ad-hoc signed).
  MetalUI 0.5.1 is alpha and pinned: `app/fetch-metalui.sh` clones it into `app/.metalui` (git-ignored) and applies
  `app/patches/metalui-0.5.1.patch` (one expression Swift 6.3 cannot type-check; resources looked up in
  Contents/Resources, since SwiftPM's `Bundle.module` only looks at the .app root, which signing refuses);
  `build.sh` copies the resource bundle there and compiles MetalUI's icon catalog with `actool` (Xcode), which
  `swift build` alone does not. Drop the patch once upstream fixes both.
  Dev flags: `--open board|settings|panel|menu` (panel = the menu bar panel in a window, menu = the real panel),
  `--task <id>`, `--tab general`, `--appearance light|dark`, `--demo` (made-up agents and tasks, no service; for
  screenshots: `docs/*.png` were taken with `-AppleLanguages '(en)' --demo`). zh when the system prefers Chinese.
- `test/` — unit tests with fake drivers; e2e over HTTP/MCP with simulated Codex rollout and CLI agents

## Commands

```bash
npm install && npm run build && npm test
npm link            # puts `agentama` and `tama` on PATH
app/build.sh        # menu bar app → app/build/agentama.app
```

## The owner's real workflow (the first target)

Claude Code (desktop, Code tab) where the owner plans and hands out work; Codex Desktop as developer; Antigravity for
review/verification/research, each in its own app and conversations.
Today Antigravity drives Codex by hand with:
`codex queue --thread <THREAD_ID> --resume --message '<task>'` (avoids the `already has an active writer` lock
that `codex exec resume` hits when the thread is open in Codex Desktop), then reads
`~/.codex/sessions/**/rollout-*-<THREAD_ID>.jsonl` for `task_started` (`turn_trigger: "queue"`) and
`task_complete`. The `codex-desktop` driver encodes exactly this.

### Codex Desktop facts (verified 2026-12-05, ChatGPT.app bundling codex-cli 0.173.0-alpha.4.1)

- Codex Desktop lives inside `ChatGPT.app`; `~/.local/bin/codex` links to its bundled CLI. Deep link `codex://threads/<id>` opens a thread.
- `codex queue` writes to `~/.codex/queue_1.sqlite`. Desktop drains it **only for threads it has loaded**; otherwise
  the message waits until the thread is opened. `--resume` always warns "could not resume … start a local daemon"
  and still exits 0, even when Desktop then runs the turn. So exit 0 ≠ delivered; the driver notifies after 20 s without `task_started`.
- Unknown thread id/name: exit 1 with a clear stderr message.
- Records are `{"type":"event_msg","payload":{"type":"task_started"|"task_complete"|"turn_aborted",…}}`.
  `turn_trigger` sits in `payload.turn_attribution` (`queue`, `composer`, `exec`, …), next to `parent_turn_id`.
  `last_agent_message` is on `task_complete`'s payload and can be `null`.
- `turn_aborted` (`reason: "interrupted"`) ends a turn without `task_complete`. An abort followed within ~100 ms by a
  child `task_started` whose `parent_turn_id` is the aborted turn is a hand-off, not the end of the turn.
- `task_complete` usually follows the final reply within 1 s, but waits for Desktop's `node_repl` `turn_ended`
  hook (timeout 600 s); in a freshly loaded thread that took ~3.5 min once.
- Sanitized real records: `test/fixtures/codex-rollout-desktop.jsonl`.
- New threads from outside (verified 2026-12-07, codex-cli 0.174): `codex exec --json -C <dir> <prompt>` makes a thread
  (`source = exec` in `state_5.sqlite`) that Codex Desktop lists and drives through `codex queue` like its own;
  stdout has `{"type":"thread.started","thread_id":…}`. The driver runs a short bootstrap turn with the instructions,
  then `open -g codex://threads/<id>` so Desktop loads the thread: the queued task started 4 s later. Model and
  reasoning effort are copied from the current thread. Open: exec threads are recorded read-only/`on-request`
  while the owner's own Desktop threads are `disabled`/`never`; whether Desktop applies the thread's record or its
  own setting to queued turns that write files is untested. Deep link `codex://threads/new` exists (params unknown).
- `codex mcp add` while Codex Desktop runs: an open thread does not get the new MCP server (verified 2026-12-06).
  The model then called the hub itself with a node script (MCP SDK), which needs network outside the sandbox, so
  each call waited for the user's approval in Codex. After quitting and reopening Codex Desktop the same thread had
  `mcp__agentama__*` tools and called `whoami`/`reply` natively (verified 2026-12-06). Each call still waited for the
  user's approval in Codex (an approval box; nothing in the rollout). "Always allow" writes
  `[mcp_servers.agentama.tools.<tool>] approval_mode = "approve"`; for the whole server there is
  `default_tools_approval_mode = "approve"` in `[mcp_servers.agentama]` (key found in the Codex binary and in
  `codex mcp get` output; not yet verified live). The app sets that only from its own
  button ("不再逐次询问", `POST /api/agents/:id/allow-tools`), never as part of install: it turns off a safety prompt. After a restart Desktop
  loads a thread only when it is opened: queued messages wait until then.
- A Codex agent once called `wait` after replying and blocked its turn for minutes, delaying the next delivery.
  `wait` now returns at once for agents agentama delivers into.

### Antigravity facts (verified 2026-12-05, Antigravity.app 2.38.0)

- Not VS Code-based any more: no `antigravity` CLI, no `chat` subcommand. Two CLIs: `~/.gemini/bin/agy` (a separate
  terminal agent, like `claude -p`; `agy mcp add` writes `~/.gemini/config/mcp_config.json`) and
  `~/.gemini/antigravity/bin/agentapi` (wraps `language_server agentapi`; talks to the running desktop app).
- `agentapi` needs `ANTIGRAVITY_LS_ADDRESS=127.0.0.1:<httpPort>` and `ANTIGRAVITY_CSRF_TOKEN`, both from
  `~/.gemini/antigravity/daemon/hub_<port>.json` (`{pid, httpsPort, httpPort, lsVersion, csrfToken}`; stale files
  of dead pids stay behind). It prints JSON `{response, error}`; some errors exit 0; echoed text may break the JSON.
- `agentapi send-message <conversation_id> <text>` arrives as a SYSTEM_MESSAGE step ("Message from System") and
  starts a turn synchronously (status is RUNNING when the command returns). `--as-user` is refused
  ("only … by a sidecar"); the driver does not try to get around that.
- Antigravity's model refused a system message asking for tool use ("instructions disguised as system messages")
  until the conversation's user had explained agent-hub. Hence the Antigravity `delivery_note` in the instructions.
- Status via the language server's Connect API: `POST http://127.0.0.1:<httpPort>/exa.language_server_pb.LanguageServerService/<Method>`,
  JSON body, header `x-antigravity-csrf-token`. `GetAllCascadeTrajectories` → `trajectorySummaries[id]`
  `{status: CASCADE_RUN_STATUS_IDLE|RUNNING|…, stepCount, latestExecutorTerminationReason}`; the reason is stale while
  running. `GetCascadeTrajectorySteps {cascadeId, stepOffset}` → steps; final answer = last non-empty
  `plannerResponse.response`. Multi-step tool turns stay RUNNING throughout. Cancel → IDLE with `USER_CANCELED` and
  the planner step `CORTEX_STEP_STATUS_CANCELED`.
- `agy --hub` (left running by the `agy` CLI) is a second language server with its own `hub_<port>.json` in the same
  daemon dir. It sees the same conversations but runs them apart from the desktop app (step counts differ). The
  driver prefers the server whose process is not `agy`; the newest file alone is not enough. The `agy` server keeps
  answering after the desktop app quits and comes back, so the driver once stayed on it overnight (2026-12-09): it
  saw neither the desktop app's running turn nor its new conversations, and an answer went to an old conversation.
  While on the `agy` server the driver now looks for the desktop app's every 10 s.
- MCP: the desktop app reads `~/.gemini/config/mcp_config.json` (`{"mcpServers": {"x": {"url": …}}}`, Streamable
  HTTP, `serverUrl` also accepted; `agy mcp add` writes the same file) and picked up a change without a restart.
  `GetMcpServerStates` shows `MCP_SERVER_STATUS_READY` + tools. The model calls tools via `call_mcp_tool`.
- First use of an MCP tool needs the user's approval: the turn stays RUNNING and a `CORTEX_STEP_TYPE_GENERIC` step
  sits in `CORTEX_STEP_STATUS_WAITING` with `requestedInteraction.permission.resource {action: "mcp", target:
  "agent-hub/whoami"}`. The driver notifies the human once per such step.
- Conversations are SQLite (`conversations/<id>.db`) with protobuf step blobs; `conversation_summaries.db` lags the API. Use the API.
- Real step data: `test/fixtures/antigravity-steps.json`.
- New conversations (verified 2026-12-07): `agentapi new-conversation [--title=] <prompt>` opens one and runs the
  prompt as its first USER_INPUT, but attaches no workspace (not even the caller's cwd), so the folder goes into the
  text. Connect `StartCascade {source: "CORTEX_TRAJECTORY_SOURCE_INTERACTIVE_CASCADE", workspaceUris: [...]}` does
  attach one, but `send-message` into such an empty conversation was silently dropped, and posting as the user is
  for sidecars only, so the driver does not use it. Each new conversation asks again before its first agentama
  tool call.
- New conversations with a workspace (verified 2026-12-10, Antigravity 2.39.0): Antigravity groups conversations in
  projects (`ListProjects` → ids, `ReadProject {id}` → root `projectResources` and `environments`, each a worktree
  under `~/.gemini/antigravity/worktrees/<project>/`, one per conversation by default; also in
  `~/.gemini/config/projects/*.json`). `POST /product.v1.ConversationService/CreateConversation {projectId,
  environmentId?, title, prompt: [{text}]}` (`prompt` is repeated `jetski.product.v1.Content`; a string or a single
  object is refused) opens one there with that workspace and runs the prompt as its first USER_INPUT, like
  `agentapi new-conversation`; `send-message` works in it afterwards. Response `{conversation: {id, …}}`;
  `DeleteConversation {conversationId}`. StartCascade with `projectEnvConfig {projectId, environmentId}` also attaches
  the workspace but still drops `send-message` into the empty conversation. The driver uses CreateConversation when
  the task's folder is a project root, an environment, or inside one; a git worktree kept elsewhere (Codex's under
  `~/.codex/worktrees/`) opens at the project root of its repository (`git rev-parse --git-common-dir`), the worktree
  named in the text (2026-12-11: task #54 had landed in no project). Otherwise, or if it fails, `new-conversation`.
  `agentapi --profile` is a customization bundle (rules, skills, MCP, plugins), not a workspace.

## Next steps

1. ~~Verify `codex-desktop` against real Codex Desktop~~ — done 2026-12-05 (see facts above). Still untested live:
   a real user interrupt and the stall notification end to end (both covered by unit tests on real records).
2. ~~Antigravity driver~~ — done 2026-12-05 (`driver: antigravity`, see facts above). Still untested: a turn the user
   starts by hand and Antigravity restarting mid-turn. MCP verified live 2026-12-05: after one approval in the
   conversation, the agent called `whoami`, then `post` (no second prompt), and its reply landed in the thread.
3. ~~Task model + menu bar app~~ — done 2026-12-06, run live the same day with real Codex Desktop and Antigravity
   (Claude Code side via `agentama send/wait --agent claude`): task → answer back, `together`, and a hand-off
   codex → review → codex → claude all worked. The app's buttons were checked by screenshots, not by clicking.
   Open from that run: Codex approval waits are not detected (no rollout record for them), so no notification;
   after a hub restart `recovering` lets the next turn end (even one the user started) answer the old task.
4. ~~Claude Code desktop as a receiver~~ — answers: done 2026-12-13 with hooks (see the design decision). Still open:
   a new task sent to `claude` by name has no session to go to; it waits for one to call `inbox`. One sent by name
   while working on a task a Claude Code session started goes to that session (2026-12-13).
5. ~~Rename package/CLI from agent-hub/ahub to agentama~~ — done 2026-12-08: package `agentama`, CLI `agentama` + `tama`,
   `~/.agentama/config.yaml` + `data.db` (project: `agentama.yaml` + `.agentama/data.db`); old `agent-hub.yaml` and
   `.agent-hub/hub.db` are still read and moved over on start; env `AGENTAMA_URL`/`AGENTAMA_AGENT` (old `AGENT_HUB_URL`
   still read by the CLI). User-facing text says agentama, not hub; code keeps the internal name `Hub`. Not on npm yet.
6. Distribution: signed/notarized app that bundles or installs the hub.

Known gap: a headless reviewer in a live test could not run `git show` despite `--allowedTools Bash(git:*)`;
not investigated.
