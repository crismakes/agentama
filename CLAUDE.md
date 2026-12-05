# agentama (package currently named agent-hub, CLI `ahub`)

A lightweight, open-source coordination layer for coding agents that live in different harnesses
(Claude Code, Codex Desktop, Antigravity, Gemini CLI, …). Any agent can be the lead. The hub keeps
conversation state and wakes agents; it never runs models or hosts sessions.

## Design decisions (and why)

- **Hub manages state, not execution.** OpenAgents-style hosting of every harness was rejected as too heavy.
  Agents keep working in their own apps/sessions; the human can always step into any of them directly.
- **The human talks to the lead in the lead's own app.** No separate chat UI as the input. The dashboard /
  future menu bar app is for overview and notifications (human may post there too, e.g. broadcasts).
- **Threads + per-agent read cursors.** Delivery is 1:1 per session, but conversations are many-to-many:
  each agent gets only the messages new to it (delta context, saves tokens).
- **Only explicit `mention` wakes agents.** `@name` inside an agent's prose wakes nobody (a live run showed
  "ask @review when done" waking review too early). Text `@name` parsing applies to the human only.
- **Deterministic coordination, no LLM in the hub.** Wake rules, queues, turn limits, parallel-round
  barriers, stale alerts are plain code. Judgment stays with agents.
- **Fallback relay is FYI by default.** If a woken agent ends its turn without posting, its final output is
  recorded with mode=notify (wakes nobody). `relay_output: wake` for CLIs that cannot use MCP.
- **Drivers degrade to `manual`** (clipboard + notification) so any harness works on day one.
- **Interfaces: MCP (Streamable HTTP, identity via `?agent=`) + CLI.** stdio bridge for stdio-only clients.
  Claude-specific features (hooks, slash commands) are optional extras, never core.

## Layout

- `src/hub.ts` — all coordination logic (post, wake/dispatch, rounds, wait, limits)
- `src/store.ts` — SQLite via built-in `node:sqlite` (Node ≥ 22.13)
- `src/drivers/` — `pull`, `exec` (preset `claude-code`), `codex-desktop`, `antigravity` (both experimental), `manual`, `human`
- `src/server.ts` — HTTP: `/mcp`, `/api/*`, SSE `/api/events`, dashboard; `src/mcp.ts` — MCP tools
- `src/cli/index.ts` — `ahub` CLI; `templates/` — lead/member instruction blocks; `dashboard/index.html`
- `test/` — unit tests with fake drivers; e2e over HTTP/MCP with simulated Codex rollout and CLI agents

## Commands

```bash
npm install && npm run build && npm test
npm link            # puts `ahub` on PATH
```

## The owner's real workflow (the first target)

Claude Code (desktop, Code tab) as lead; Codex Desktop as developer; Antigravity for review/verification/research.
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
- Conversations are SQLite (`conversations/<id>.db`) with protobuf step blobs; `conversation_summaries.db` lags the API. Use the API.
- Real step data: `test/fixtures/antigravity-steps.json`.

## Next steps

1. ~~Verify `codex-desktop` against real Codex Desktop~~ — done 2026-12-05 (see facts above). Still untested live:
   a real user interrupt and the stall notification end to end (both covered by unit tests on real records).
2. ~~Antigravity driver~~ — done 2026-12-05 (`driver: antigravity`, see facts above). Still untested: a turn the user
   starts by hand, a turn waiting for a permission approval (status unknown), Antigravity restarting mid-turn, and
   whether the desktop app reads `agy mcp add` config (so Antigravity agents can `post` instead of relying on the
   fallback relay).
3. Try Claude Code desktop as lead (`driver: pull`): `wait` tool vs. `ahub wait --agent lead --forever` as a
   background command.
4. Rename package/CLI from agent-hub/ahub to agentama (npm name `agent-hub` is taken).
5. Later: tasks with dependencies on top of threads; macOS menu bar app (SwiftUI `MenuBarExtra`) reading the API.

Known gap: a headless reviewer in a live test could not run `git show` despite `--allowedTools Bash(git:*)`;
not investigated.
